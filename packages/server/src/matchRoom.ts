import {
  castVote, closeRound, createRoom, IllegalTransitionError, openRound, setDisplay, validateRoom,
  type ClientMessage, type CreateMatchRequest, type McCommand, type RoomState, type ServerMessage, type TeamId,
} from "@don-oogiri/engine";
import type { Env } from "./env.js";

interface LegacyMatch {
  votingRoundId?: number;
  teams?: Partial<Record<TeamId, { name?: unknown }>>;
}

function migrate(match: LegacyMatch): RoomState {
  const red = match.teams?.red?.name;
  const blue = match.teams?.blue?.name;
  const id = match.votingRoundId;
  return createRoom({
    teams: { red: { name: typeof red === "string" ? red : "赤" }, blue: { name: typeof blue === "string" ? blue : "青" } },
    stage: "waiting", winner: null, endReason: null,
  }, id !== undefined && Number.isSafeInteger(id) && id >= 0 ? id : 0);
}

function applyCommand(room: RoomState, command: McCommand): RoomState {
  switch (command?.type) {
    case "SET_DISPLAY": return setDisplay(room, command.display);
    case "OPEN_VOTING": return openRound(room, command.roundId);
    case "CLOSE_VOTING": return closeRound(room, command.roundId);
    default: throw new IllegalTransitionError("invalid command");
  }
}

function send(ws: WebSocket, message: ServerMessage) {
  ws.send(JSON.stringify(message));
}

function errorMessage(error: unknown) {
  return error instanceof IllegalTransitionError ? error.message : "部屋を更新できませんでした";
}

export class MatchRoom implements DurableObject {
  private sessions = new Set<WebSocket>();
  private voterIds = new Map<WebSocket, string>();
  // 同一ラウンドの付け替え用。従来どおり DO 再起動でリセットされる。
  private votedTeamByVoter = new Map<string, { round: number; team: TeamId }>();
  private room: RoomState | null = null;
  private loaded = false;
  private mcToken: string | undefined;
  private pending: Promise<void> = Promise.resolve();

  constructor(private state: DurableObjectState, _env: Env) {}

  /** 読み込みから保存・配信までを入力順に処理する。 */
  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const result = this.pending.then(run);
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    const { storage } = this.state;
    await storage.deleteAlarm();
    let room = await storage.get<RoomState>("room");
    this.mcToken = await storage.get<string>("mcToken");
    if (room !== undefined) {
      validateRoom(room);
    } else {
      const old = await storage.get<LegacyMatch>("match");
      if (old) {
        room = migrate(old);
        await storage.put("room", room);
      }
    }
    this.room = room ?? null;
    this.loaded = true;
  }

  // 旧版が予約したアラームでは部屋を変更しない。
  alarm(): Promise<void> {
    return this.serialize(() => this.state.storage.deleteAlarm());
  }

  private async save(room: RoomState, mcToken?: string): Promise<void> {
    if (mcToken) {
      await this.state.storage.put({ room, mcToken });
      this.mcToken = mcToken;
    } else {
      await this.state.storage.put("room", room);
    }
    this.room = room;
    const payload = JSON.stringify({ type: "room", room } satisfies ServerMessage);
    for (const ws of this.sessions) {
      try {
        ws.send(payload);
      } catch {
        this.remove(ws);
      }
    }
  }

  private remove(ws: WebSocket) {
    this.sessions.delete(ws);
    this.voterIds.delete(ws);
  }

  private authorized(message: ClientMessage): message is Extract<ClientMessage, { type: "mc" }> {
    return message?.type === "mc" && !!this.mcToken && message.mcToken === this.mcToken;
  }

  fetch(request: Request): Promise<Response> {
    return this.serialize(async () => {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/ws")) return this.handleWebSocketUpgrade(request);
      try {
        await this.load();
      } catch {
        return Response.json({ error: "部屋を読み込めませんでした" }, { status: 500 });
      }
      if (pathname === "/state" && request.method === "GET") return Response.json(this.room);
      try {
        if (pathname === "/create" && request.method === "POST") {
          if (this.room || this.mcToken) return Response.json({ error: "room already exists" }, { status: 409 });
          const body = await request.json<CreateMatchRequest>();
          const room = createRoom(body?.display);
          const mcToken = crypto.randomUUID();
          await this.save(room, mcToken);
          return Response.json({ mcToken });
        }
        if (pathname === "/event" && request.method === "POST") {
          if (!this.room) return Response.json({ error: "room not created yet" }, { status: 404 });
          const message = await request.json<ClientMessage>();
          if (!this.authorized(message)) return Response.json({ error: "MCの操作権限がありません" }, { status: 403 });
          const next = applyCommand(this.room, message.command);
          if (next !== this.room) await this.save(next);
          return Response.json(next);
        }
      } catch (err) {
        return Response.json({ error: errorMessage(err) }, { status: 400 });
      }
      return new Response("Not found", { status: 404 });
    });
  }

  private async handleWebSocketUpgrade(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    const voterId = new URL(request.url).searchParams.get("voterId");
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    this.sessions.add(server);
    if (voterId !== null) this.voterIds.set(server, voterId);
    try {
      await this.load();
      if (this.room) send(server, { type: "room", room: this.room });
    } catch {
      send(server, { type: "error", message: "部屋を読み込めませんでした" });
    }
    server.addEventListener("message", event => void this.handleClientMessage(server, event.data));
    server.addEventListener("close", event => {
      this.remove(server);
      // ブラウザ側の close イベントまで完了させ、再接続を開始できるようにする。
      if (event.code !== 1006) server.close(1000);
    });
    server.addEventListener("error", () => this.remove(server));
    return new Response(null, { status: 101, webSocket: client });
  }

  private handleClientMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    return this.serialize(async () => {
      try {
        await this.load();
        const message: ClientMessage | { type: "event" } = JSON.parse(
          typeof data === "string" ? data : new TextDecoder().decode(data),
        );
        if (message?.type === "event") {
          return send(ws, { type: "error", code: "outdated_client",
            message: "このアプリの版は古いため使えません。MC・観客ページを更新してください" });
        }
        if (!this.room) return send(ws, { type: "error", message: "room not created yet" });
        if (message?.type === "vote") return await this.vote(ws, this.room, message.team);
        if (this.voterIds.has(ws) || !this.authorized(message)) {
          return send(ws, { type: "error", code: "forbidden", message: "MCの操作権限がありません" });
        }
        const next = applyCommand(this.room, message.command);
        if (next === this.room) return send(ws, { type: "room", room: next });
        await this.save(next);
      } catch (err) {
        send(ws, { type: "error", message: errorMessage(err) });
      }
    });
  }

  private async vote(ws: WebSocket, room: RoomState, team: TeamId): Promise<void> {
    const voterId = this.voterIds.get(ws);
    if (!voterId) return send(ws, { type: "vote_ack", accepted: false, reason: "voterId is required to vote" });
    const previous = this.votedTeamByVoter.get(voterId);
    try {
      const next = castVote(room, team, previous?.round === room.lastRoundId ? previous.team : undefined);
      if (next !== room) await this.save(next);
      this.votedTeamByVoter.set(voterId, { round: room.lastRoundId, team });
      send(ws, { type: "vote_ack", accepted: true });
    } catch (err) {
      send(ws, { type: "vote_ack", accepted: false, reason: errorMessage(err) });
    }
  }
}

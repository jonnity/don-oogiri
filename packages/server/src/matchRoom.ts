import {
  checkTimers,
  createMatch,
  IllegalTransitionError,
  nextWakeTime,
  validateMatch,
  isLegacyMatch,
  transition,
  type ClientMessage,
  type CreateMatchRequest,
  type MatchState,
  type ServerMessage,
  type TeamId,
} from "@don-oogiri/engine";
import type { Env } from "./env.js";

const STORAGE_KEY = "match";

/**
 * 過去のバージョンで保存されたMatchState(storage)には、その時点でまだ存在しなかった
 * フィールドが欠けていることがある。デシリアライズ直後に既定値で補い、壊れた状態で
 * 復元されるのを防ぐ。`initialFirstDone`は`bothWritingFirstDone`にリネームされたため、
 * 旧フィールド名で保存された試合中のデータもフォールバックとして拾う。
 */
function normalizeMatch(match: MatchState, now: number): MatchState {
  if (!isLegacyMatch(match)) {
    validateMatch(match, now);
    return match;
  }
  const legacy = match as MatchState & { initialFirstDone?: boolean; bothWritingFirstDone?: boolean };
  const normalized = {
    ...match,
    topic: match.topic ?? "",
    qrVisible: match.qrVisible ?? true,
    speedMultiplier: match.speedMultiplier ?? 1,
    bothWritingFirstDone: legacy.bothWritingFirstDone ?? legacy.initialFirstDone ?? false,
    currentAnswerer: match.currentAnswerer ?? { red: null, blue: null },
    // 制限時間はこのバージョンで追加されたフィールド。旧データはnull(制限時間なし/未開始)で
    // 補う。300000のような既定値で埋めると、進行中の旧試合が復元直後に強制終了しかねない。
    matchStartTime: match.matchStartTime ?? null,
    matchEndReason: match.matchEndReason ?? null,
    // 制限時間の消費量トラッキングもこのバージョンで追加されたフィールド。旧データは
    // まだ何も消費していない(0)として補う。
    timeLimitElapsedMs: match.timeLimitElapsedMs ?? 0,
    config: { ...match.config, matchTimeLimitMs: match.config.matchTimeLimitMs ?? null },
  };
  validateMatch(normalized, now);
  return normalized;
}

export class MatchRoom implements DurableObject {
  private state: DurableObjectState;
  private sessions = new Set<WebSocket>();
  /** 観客の投票dedup用。voterIdはURLクエリ(?voterId=)でWebSocket接続ごとに紐づける。 */
  private voterIds = new Map<WebSocket, string>();
  /** voterId -> このラウンドで最後に投票したチーム。同一ラウンド内の再選択（票の変更）を検知するために使う。
   * DO再起動でリセットされるが、イベント用途の緩い不正対策として許容する(spec: 不正対策はゆるくてよい)。 */
  private votedTeamByVoter = new Map<string, { round: number; team: TeamId }>();
  private match: MatchState | null = null;
  private loaded = false;
  private mcToken: string | undefined;
  private pending: Promise<void> = Promise.resolve();

  /** 読み込みから保存・アラーム更新・配信までを入力順に処理する。 */
  private serialize<T>(run: (now: number) => Promise<T>): Promise<T> {
    const result = this.pending.then(() => run(Date.now()));
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  constructor(state: DurableObjectState, _env: Env) {
    this.state = state;
  }

  private async load(now: number): Promise<void> {
    if (this.loaded) return;
    const stored = await this.state.storage.get<MatchState>(STORAGE_KEY);
    this.mcToken = await this.state.storage.get<string>("mcToken");
    this.match = stored ? normalizeMatch(stored, now) : null;
    this.loaded = true;
  }

  private async save(match: MatchState, now = Date.now(), token?: string): Promise<void> {
    // 新しい保存値には旧配信向けの補完を許さない。
    if (match.timeLimitElapsedMs === undefined) {
      throw new IllegalTransitionError("missing timeLimitElapsedMs");
    }
    validateMatch(match, now);
    if (token) {
      await this.state.storage.put({ [STORAGE_KEY]: match, mcToken: token });
      this.mcToken = token;
    } else {
      await this.state.storage.put(STORAGE_KEY, match);
    }
    this.match = match;
    await this.syncAlarm(match);
    this.broadcast(match, now);
  }

  private async settle(now: number): Promise<boolean> {
    await this.load(now);
    if (!this.match || isLegacyMatch(this.match)) return false;
    const next = checkTimers(this.match, now);
    if (next === this.match) return false;
    await this.save(next, now);
    return true;
  }

  private authorized(message: ClientMessage): boolean {
    return !!this.match && !isLegacyMatch(this.match) && !!this.mcToken && message?.mcToken === this.mcToken;
  }

  private async syncAlarm(match: MatchState): Promise<void> {
    const wakeTime = nextWakeTime(match);
    if (wakeTime === null) {
      await this.state.storage.deleteAlarm();
    } else {
      await this.state.storage.setAlarm(wakeTime);
    }
  }

  private broadcast(match: MatchState, now: number): void {
    const message: ServerMessage = {
      type: "state",
      state: match,
      serverTime: now,
    };
    const payload = JSON.stringify(message);
    for (const ws of this.sessions) {
      try {
        ws.send(payload);
      } catch {
        this.sessions.delete(ws);
      }
    }
  }

  fetch(request: Request): Promise<Response> {
    return this.serialize(now => this.handleRequest(request, now));
  }

  private async handleRequest(request: Request, now: number): Promise<Response> {
    try {
      await this.settle(now);
    } catch {
      return this.errorResponse(new Error("failed to load match"), 500);
    }
    const url = new URL(request.url);

    if (url.pathname.endsWith("/ws")) {
      return this.handleWebSocketUpgrade(request, now);
    }
    if (url.pathname === "/create" && request.method === "POST") {
      return this.handleCreate(request, now);
    }
    if (url.pathname === "/event" && request.method === "POST") {
      return this.handleEvent(request, now);
    }
    if (url.pathname === "/state" && request.method === "GET") {
      return this.jsonResponse(this.match);
    }
    return new Response("Not found", { status: 404 });
  }

  private handleWebSocketUpgrade(request: Request, now: number): Response {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    const voterId = new URL(request.url).searchParams.get("voterId");
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    this.sessions.add(server);
    if (voterId !== null) {
      this.voterIds.set(server, voterId);
    }

    if (this.match) {
      const message: ServerMessage = {
        type: "state",
        state: this.match,
        serverTime: now,
      };
      server.send(JSON.stringify(message));
    }

    server.addEventListener("message", (event) => {
      void this.handleClientMessage(server, event.data);
    });
    server.addEventListener("close", () => {
      this.sessions.delete(server);
      this.voterIds.delete(server);
    });
    server.addEventListener("error", () => {
      this.sessions.delete(server);
      this.voterIds.delete(server);
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  private handleClientMessage(
    ws: WebSocket,
    data: string | ArrayBuffer,
  ): Promise<void> {
    return this.serialize(async now => {
      try {
        await this.settle(now);
        await this.processMessage(ws, data, now);
      } catch {
        this.sendError(ws, "試合を読み込めませんでした");
      }
    });
  }

  private async processMessage(ws: WebSocket, data: string | ArrayBuffer, now: number): Promise<void> {
    let message: ClientMessage;
    try {
      message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
    } catch {
      this.sendError(ws, "invalid JSON message");
      return;
    }
    if (message?.type !== "event" || !message.event) {
      this.sendError(ws, "invalid event message");
      return;
    }
    if (!this.match) {
      this.sendError(ws, "match not created yet");
      return;
    }
    if (message.event.type === "AUDIENCE_VOTE_CAST") {
      await this.handleAudienceVoteCast(ws, message.event.team, now);
      return;
    }
    if (this.voterIds.has(ws) || !this.authorized(message)) {
      this.sendError(ws, "MCの操作権限がありません。新しいMCでセッションを作成してください", "forbidden");
      return;
    }
    try {
      const next = transition(this.match, message.event, now);
      await this.save(next, now);
    } catch (err) {
      this.sendError(ws, err instanceof IllegalTransitionError ? err.message : "unexpected error");
    }
  }

  /**
   * 観客の1票。voterId必須。同一ラウンド内であれば票の変更（再選択）を許容し、
   * 旧選択を取り消して新選択に付け替える。
   */
  private async handleAudienceVoteCast(ws: WebSocket, team: TeamId, now: number): Promise<void> {
    if (!this.match) return;
    const voterId = this.voterIds.get(ws);
    if (!voterId) {
      this.sendVoteAck(ws, false, "voterId is required to vote");
      return;
    }
    const previous = this.votedTeamByVoter.get(voterId);
    const previousTeam =
      previous && previous.round === this.match.votingRoundId ? previous.team : undefined;
    try {
      const next = transition(
        this.match,
        { type: "AUDIENCE_VOTE_CAST", team, previousTeam },
        now,
      );
      await this.save(next, now);
      // dedup記録はtransition成功後に行う。失敗時に投票権を失わせないため。
      this.votedTeamByVoter.set(voterId, { round: next.votingRoundId, team });
      this.sendVoteAck(ws, true);
    } catch (err) {
      this.sendVoteAck(
        ws,
        false,
        err instanceof IllegalTransitionError ? err.message : "unexpected error",
      );
    }
  }

  private sendError(ws: WebSocket, msg: string, code?: "forbidden"): void {
    const message: ServerMessage = { type: "error", message: msg, code };
    ws.send(JSON.stringify(message));
  }

  private sendVoteAck(ws: WebSocket, accepted: boolean, reason?: string): void {
    const message: ServerMessage = reason
      ? { type: "vote_ack", accepted, reason }
      : { type: "vote_ack", accepted };
    ws.send(JSON.stringify(message));
  }

  private async handleCreate(request: Request, now: number): Promise<Response> {
    try {
      const body = (await request.json()) as CreateMatchRequest;
      const match = createMatch(body.config, body.red, body.blue, body.topic);
      if (this.match || this.mcToken) return this.errorResponse(new Error("match already exists"), 409);
      const mcToken = crypto.randomUUID();
      await this.save(match, now, mcToken);
      return this.jsonResponse({ mcToken });
    } catch (err) {
      return this.errorResponse(err instanceof IllegalTransitionError ? err : new Error("試合を更新できませんでした"));
    }
  }

  private async handleEvent(request: Request, now: number): Promise<Response> {
    if (!this.match) {
      return this.errorResponse(new Error("match not created yet"), 404);
    }
    try {
      const message = (await request.json()) as ClientMessage;
      if (!this.authorized(message) || message.event?.type === "AUDIENCE_VOTE_CAST") {
        return this.errorResponse(new Error("MCの操作権限がありません"), 403);
      }
      if (message.type !== "event") throw new IllegalTransitionError("invalid event message");
      const next = transition(this.match, message.event, now);
      await this.save(next, now);
      return this.jsonResponse(next);
    } catch (err) {
      return this.errorResponse(err instanceof IllegalTransitionError ? err : new Error("試合を更新できませんでした"));
    }
  }

  alarm(): Promise<void> {
    return this.serialize(async now => {
      if (await this.settle(now)) return;
      // 未到達・未満了なら次の到達/満了予定時刻へアラームを再設定する
      if (this.match) await this.syncAlarm(this.match);
    });
  }

  private jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  private errorResponse(err: unknown, status = 400): Response {
    const message = err instanceof Error ? err.message : "unexpected error";
    return this.jsonResponse({ error: message }, status);
  }
}

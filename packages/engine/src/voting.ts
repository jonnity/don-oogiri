import { IllegalTransitionError, type MatchState, type TeamId } from "./types.js";

/** 観客ページに出す最小の表示。MC が作ってサーバーへ送り、サーバーは検証して中継するだけ（判定しない）。 */
export interface AudienceDisplay {
  teams: Record<TeamId, { name: string }>;
  /** 観客に見せる段階。投票の受付可否はこれではなく VotingRound.status で決める。 */
  stage: "waiting" | "lastAnswered" | "decision" | "finished";
  /** stage === "finished" のときだけ意味を持つ。引き分けは null。 */
  winner: TeamId | null;
  /** stage === "finished" のときだけ。観客ページの「（時間切れ）」表示用。 */
  endReason: "arrival" | "time_limit" | null;
}

export interface VotingRound {
  id: number;                       // 1以上の安全な整数
  status: "open" | "closed";
  tally: Record<TeamId, number>;    // 安全な非負整数
}

export interface RoomState {
  schemaVersion: 3;
  display: AudienceDisplay;
  /** これまでに開いた最大のラウンド番号。減らさない。 */
  lastRoundId: number;
  /** 最新のラウンド。まだ一度も開いていなければ null。 */
  round: VotingRound | null;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// 入力はそのまま配信するため、各階層で定義した項目だけを許す。
function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function team(value: unknown): value is TeamId {
  return value === "red" || value === "blue";
}

export function validateDisplay(value: unknown): asserts value is AudienceDisplay {
  if (!fields(value, "teams", "stage", "winner", "endReason") ||
      !fields(value.teams, "red", "blue") ||
      !fields(value.teams.red, "name") || typeof value.teams.red.name !== "string" ||
      !fields(value.teams.blue, "name") || typeof value.teams.blue.name !== "string") {
    throw new IllegalTransitionError("invalid display");
  }
  const { stage, winner, endReason } = value;
  if (stage === "finished") {
    if ((winner === null || team(winner)) && (endReason === "arrival" || endReason === "time_limit")) return;
  } else if ((stage === "waiting" || stage === "decision" || stage === "lastAnswered") &&
      winner === null && endReason === null) return;
  throw new IllegalTransitionError("invalid display stage or result");
}

export function validateRoom(value: unknown): asserts value is RoomState {
  if (!fields(value, "schemaVersion", "display", "lastRoundId", "round") ||
      value.schemaVersion !== 3 || !count(value.lastRoundId)) throw new IllegalTransitionError("invalid room");
  validateDisplay(value.display);
  const { round, lastRoundId } = value;
  if (round !== null && (!fields(round, "id", "status", "tally") ||
      round.id !== lastRoundId || lastRoundId === 0 ||
      (round.status !== "open" && round.status !== "closed") ||
      !fields(round.tally, "red", "blue") || !count(round.tally.red) || !count(round.tally.blue))) {
    throw new IllegalTransitionError("invalid round");
  }
}

export function createRoom(display: AudienceDisplay, lastRoundId = 0): RoomState {
  const room = { schemaVersion: 3, display, lastRoundId, round: null };
  validateRoom(room);
  return room;
}

export function setDisplay(room: RoomState, display: AudienceDisplay): RoomState {
  validateDisplay(display);
  return { ...room, display };
}

export function openRound(room: RoomState, id: number): RoomState {
  if (room.round?.status === "open" && room.round.id === id) return room;
  if (!count(id) || id <= room.lastRoundId) throw new IllegalTransitionError("invalid round id");
  return { ...room, lastRoundId: id, round: { id, status: "open", tally: { red: 0, blue: 0 } } };
}

export function castVote(room: RoomState, choice: TeamId, previousTeam?: TeamId): RoomState {
  const { round } = room;
  if (round?.status !== "open") throw new IllegalTransitionError("voting is closed");
  if (!team(choice) || (previousTeam !== undefined && !team(previousTeam))) {
    throw new IllegalTransitionError("invalid vote");
  }
  if (choice === previousTeam) return room;
  const tally = { ...round.tally };
  if (previousTeam) tally[previousTeam] = Math.max(0, tally[previousTeam] - 1);
  tally[choice]++;
  if (!count(tally[choice])) throw new IllegalTransitionError("invalid tally");
  return { ...room, round: { ...round, tally } };
}

export function closeRound(room: RoomState, id: number): RoomState {
  const { round } = room;
  if (!round || round.id !== id) throw new IllegalTransitionError("invalid round id");
  return round.status === "closed" ? room : { ...room, round: { ...round, status: "closed" } };
}

export function toAudienceDisplay(match: MatchState): AudienceDisplay {
  const { phase, teams, progress } = match;
  const stage = phase === "finished" || phase === "decision" ? phase :
    progress.kind === "lastAnswered" ? "lastAnswered" : "waiting";
  return {
    teams: { red: { name: teams.red.name }, blue: { name: teams.blue.name } },
    stage,
    winner: stage === "finished" ? match.winner : null,
    endReason: stage === "finished" ? match.matchEndReason : null,
  };
}

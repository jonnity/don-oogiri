import {
  IllegalTransitionError,
  type Boundary,
  type Progress,
  type Result,
  type Tally,
  type CreateTeamInput,
  type MatchConfig,
  type MatchEvent,
  type MatchState,
  type TeamId,
  type TeamRoster,
} from "./types.js";

const MIN_TEAM_SIZE = 1;
const MAX_TEAM_SIZE = 3;

const OTHER_TEAM: Record<TeamId, TeamId> = { red: "blue", blue: "red" };

function otherTeam(team: TeamId): TeamId {
  return OTHER_TEAM[team];
}

/** 進んでる側から見た前進方向。redは陣地端0→laneLength方向(+1)、blueはlaneLength→0方向(-1)。 */
function directionFor(advancingTeam: TeamId): 1 | -1 {
  return advancingTeam === "red" ? 1 : -1;
}

/** speedMultiplierはconfig.centerToEdgeMsを変更せずに前進速度を調整するための倍率（ライブ調整・リハーサル早送り用）。 */
function advanceSpeed(config: MatchConfig, speedMultiplier: number): number {
  // 中央(laneLength/2)から端まで centerToEdgeMs かかる = 距離/時間
  return (config.laneLength / 2 / config.centerToEdgeMs) * speedMultiplier;
}

function validateLimit(limit: unknown): asserts limit is number | null {
  if (limit !== null && (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0)) {
    throw new IllegalTransitionError("matchTimeLimitMs must be positive or null");
  }
}

export function createMatch(
  config: MatchConfig,
  red: CreateTeamInput,
  blue: CreateTeamInput,
  topic: string,
): MatchState {
  if (!config || !Number.isFinite(config.laneLength) || !Number.isFinite(config.centerToEdgeMs) ||
      config.laneLength <= 0 || config.centerToEdgeMs <= 0 || typeof topic !== "string") {
    throw new IllegalTransitionError(
      "laneLength and centerToEdgeMs must be positive",
    );
  }
  validateLimit(config.matchTimeLimitMs);
  for (const team of [red, blue]) {
    if (!team || typeof team.name !== "string" || !Array.isArray(team.members) ||
        team.members.some(name => typeof name !== "string") ||
        team.members.length < MIN_TEAM_SIZE || team.members.length > MAX_TEAM_SIZE) {
      throw new IllegalTransitionError(
        `team members must be between ${MIN_TEAM_SIZE} and ${MAX_TEAM_SIZE}, got ${team?.members?.length}`,
      );
    }
  }
  return {
    schemaVersion: 2,
    decisionId: 0,
    phase: "setup",
    config: {
      laneLength: config.laneLength, centerToEdgeMs: config.centerToEdgeMs,
      matchTimeLimitMs: config.matchTimeLimitMs,
    },
    teams: {
      red: { name: red.name, members: red.members, nextRunnerIndex: 0 },
      blue: { name: blue.name, members: blue.members, nextRunnerIndex: 0 },
    },
    movement: { status: "idle" },
    advancingTeam: null,
    defendingTeam: null,
    progress: { kind: "inactive" },
    winner: null,
    matchEndReason: null,
    matchStartTime: null,
    timeLimitElapsedMs: 0,
    currentAnswerer: { red: null, blue: null },
    audienceVotes: { red: 0, blue: 0 },
    votingRoundId: 0,
    topic,
    qrVisible: true,
    speedMultiplier: 1,
  };
}

/** マーカーの現在位置を計算する（クライアント側の補間描画と同じロジック）。 */
export function getMarkerPosition(state: MatchState, now: number): number {
  const boundary = nextBoundary(state);
  return positionAt(state, boundary ? Math.min(now, boundary.atMs) : now);
}

function positionAt(state: MatchState, now: number): number {
  const { movement, config } = state;
  if (movement.status === "idle") {
    return config.laneLength / 2;
  }
  if (movement.status === "frozen") {
    return movement.position;
  }
  const speed = advanceSpeed(config, state.speedMultiplier);
  const elapsed = Math.max(0, now - movement.startTime);
  const raw = movement.startPosition + movement.direction * speed * elapsed;
  requireValid(Number.isFinite(raw), "invalid marker position");
  return clamp(raw, 0, config.laneLength);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** advancing中のマーカーが端に到達する予定時刻。advancing中でなければnull。 */
export function nextArrivalTime(state: MatchState): number | null {
  const { movement, config } = state;
  if (movement.status !== "advancing") return null;
  const speed = advanceSpeed(config, state.speedMultiplier);
  const distanceToEdge =
    movement.direction === 1
      ? config.laneLength - movement.startPosition
      : movement.startPosition;
  const timeToArrive = Math.max(0, distanceToEdge) / speed;
  return movement.startTime + timeToArrive;
}

function requireValid(valid: boolean, message: string): asserts valid {
  if (!valid) throw new IllegalTransitionError(message);
}

function isTeam(value: unknown): value is TeamId {
  return value === "red" || value === "blue";
}

/** 版と進行情報が共に無い旧試合だけを閲覧専用として扱う。 */
export function isLegacyMatch(state: MatchState): boolean {
  return !("schemaVersion" in state) && !("progress" in state) && !("decisionId" in state);
}

export function activeTimerStart(state: MatchState): number | null {
  if (state.config.matchTimeLimitMs === null) return null;
  if (state.progress?.kind === "thinking") {
    requireValid(Number.isFinite(state.progress.thinkingSinceMs), "invalid thinking timer");
    return state.progress.thinkingSinceMs;
  }
  if (state.movement.status === "advancing" && (isLegacyMatch(state) || state.progress?.kind === "regular")) {
    return state.movement.startTime;
  }
  return null;
}

type Wake = { atMs: number; kind: Boundary | "cross" };

/** 丸め誤差で到達が1msずれる場合も、描画と同じ位置式で最初の整数msを選ぶ。 */
function firstReached(candidate: number, reached: (ms: number) => boolean): number {
  let at = Math.ceil(candidate);
  requireValid(Number.isSafeInteger(at), "invalid alarm time");
  if (reached(at) && !reached(at - 1)) return at;
  // 極端に遅い速度でも1msずつ探索しない。
  let low = -Number.MAX_SAFE_INTEGER;
  let high = Number.MAX_SAFE_INTEGER;
  requireValid(reached(high), "unreachable boundary");
  while (high - low > 1) {
    at = low + Math.floor((high - low) / 2);
    if (reached(at)) high = at;
    else low = at;
  }
  return high;
}

export function nextBoundary(state: MatchState): Wake | null {
  if (isLegacyMatch(state)) return null;
  const { movement, config, progress, timeLimitElapsedMs } = state;
  const start = activeTimerStart(state);
  let time: number | null = null;
  if (start !== null && config.matchTimeLimitMs !== null && timeLimitElapsedMs !== undefined) {
    const limit = config.matchTimeLimitMs;
    time = firstReached(start + (limit - timeLimitElapsedMs), ms => timeLimitElapsedMs + (ms - start) >= limit);
  }
  if (movement.status !== "advancing") return time === null ? null : { atMs: time, kind: "time" };
  const { direction, startPosition, startTime } = movement;
  const speed = advanceSpeed(config, state.speedMultiplier);
  requireValid(Number.isFinite(speed) && speed > 0, "invalid speed");
  const center = config.laneLength / 2;
  if (progress.kind === "overtime") {
    const distance = direction * (center - startPosition);
    const cross = startTime + Math.floor(distance / speed) + 1;
    const atMs = firstReached(cross, ms => ms >= startTime && direction * (positionAt(state, ms) - center) > 0);
    return { atMs, kind: "cross" };
  }
  const edge = direction === 1 ? config.laneLength : 0;
  const arrival = firstReached(nextArrivalTime(state)!, ms => ms >= startTime && positionAt(state, ms) === edge);
  if (time !== null && time < arrival) return { atMs: time, kind: "time" };
  return { atMs: arrival, kind: time === arrival ? "both" : "edge" };
}

/** 旧配信で累積がなくても、まだ一度も前進していない開始状態だけは消費量が確定する。 */
export function readTimerBudget(state: MatchState, now: number) {
  const { movement, phase } = state;
  requireValid(Number.isFinite(now), "invalid time");
  const limit = state.config.matchTimeLimitMs;
  validateLimit(limit);
  let elapsed = state.timeLimitElapsedMs;
  if (
    elapsed === undefined && isLegacyMatch(state) &&
    movement.status === "idle" &&
    (phase === "setup" || phase === "initial_writing")
  ) {
    elapsed = 0;
  }
  if (typeof elapsed !== "number" || !Number.isFinite(elapsed) || elapsed < 0) {
    throw new IllegalTransitionError("invalid timeLimitElapsedMs");
  }

  let consumedMs = elapsed;
  const start = activeTimerStart(state);
  if (start !== null) {
    if (!Number.isFinite(start)) {
      throw new IllegalTransitionError("invalid advancing time");
    }
    const segment = now - start;
    consumedMs += Math.max(0, segment);
    if (!Number.isFinite(segment) || !Number.isFinite(consumedMs)) {
      throw new IllegalTransitionError("invalid elapsed time");
    }
    const boundary = nextBoundary(state);
    if (boundary && now >= boundary.atMs) consumedMs = elapsed + (boundary.atMs - start);
    if (limit !== null) consumedMs = Math.min(limit, consumedMs);
  } else if (movement.status !== "idle" && movement.status !== "frozen" && movement.status !== "advancing") {
    throw new IllegalTransitionError("invalid movement status");
  }
  return { matchTimeLimitMs: limit, timeLimitElapsedMs: elapsed, consumedMs };
}

/**
 * 表示専用の残量。「オフ（制限時間なし）」と「不明（値が無く、正しい累積が分からない）」を
 * 区別して持つ。不明は null（オフ）や 0・満額に潰さず、表示側はタイマーを出さない。
 * サーバーの判定には使わない（判定は readTimerBudget / matchTimeLimitRemainingMs の厳密な経路）。
 */
export type TimerDisplay =
  | { kind: "off" }
  | { kind: "unknown" }
  | { kind: "known"; remainingMs: number };

/**
 * クライアント表示用。壊れた値（非有限・負・型違い）は従来どおり例外で拒否するが、
 * 「値が無い」場合は拒否せず次のとおり扱う。
 * - 制限なし（limit === null）: elapsed を検査せず off。
 * - 旧形式の elapsed 欠落かつ開始前（setup / initial_writing の idle）: 0 と確定。
 * - それ以外の elapsed 欠落: 累積が不明のため unknown。
 */
export function readTimerDisplay(state: MatchState, now: number): TimerDisplay {
  const limit = state.config.matchTimeLimitMs;
  validateLimit(limit);
  if (limit === null) return { kind: "off" };
  if (
    state.timeLimitElapsedMs === undefined &&
    !(
      isLegacyMatch(state) && state.movement.status === "idle" &&
      (state.phase === "setup" || state.phase === "initial_writing")
    )
  ) {
    return { kind: "unknown" };
  }
  const { consumedMs } = readTimerBudget(state, now);
  return { kind: "known", remainingMs: Math.max(0, limit - consumedMs) };
}

/**
 * 試合全体の制限時間の残り(ms)。制限時間なしならnull。両者思考と通常前進の実時間を
 * 消費するため（発表中/投票中の時間稼ぎは圧迫しない）、計時中はnowにつれて減っていき、
 * それ以外は静的な値を返す。0未満にはならない。
 */
export function matchTimeLimitRemainingMs(state: MatchState, now: number): number | null {
  const { matchTimeLimitMs: limit, consumedMs } = readTimerBudget(state, now);
  if (limit === null) return null;
  return Math.max(0, limit - consumedMs);
}

/**
 * 思考または通常前進から遷移する（＝進行が止まる）直前に呼び、その区間の経過時間を
 * timeLimitElapsedMsへ畳み込む。計時中でなければ何もしない。呼び出し側は、
 * startTimeを書き換える（rebaseする）場合も含め、計時の「区間」が終わる/切り替わる
 * すべての箇所でこれを通すこと。通さないと、rebase前の区間の消費分が silently 消える
 * （＝制限時間が水増しされる）。
 */
function foldElapsedTime(state: MatchState, now: number): number {
  return readTimerBudget(state, now).consumedMs;
}

/**
 * 端到達・時間満了・延長中の中央越えを、遅延実行（DOアラームの遅延等）が
 * あっても本来の到達時刻で再現する。前進中の端到達はラスト1答を残し、
 * 延長の中央越えだけ即finishedにする。投票の解決はMCの操作を待つ。
 */
export function checkTimers(state: MatchState, now: number): MatchState {
  const boundary = nextBoundary(state);
  if (!boundary || now < boundary.atMs) return state;
  const { atMs, kind } = boundary;
  const position = positionAt(state, atMs);
  if (kind === "cross") return finish(state, state.advancingTeam!, "time_limit", position);
  const timeLimitElapsedMs = foldElapsedTime(state, atMs);
  if (state.progress.kind === "thinking") {
    return { ...state, timeLimitElapsedMs, progress: { kind: "lastChoose" } };
  }
  return {
    ...state, timeLimitElapsedMs, movement: { status: "frozen", position },
    progress: { kind: "last", cause: kind },
  };
}

/**
 * サーバがアラームを仕込むべき次の時刻。停止中でも両者思考なら時間満了を予約する。
 * 発表中・投票中・確定待ち・finished後はnull。
 */
export function nextWakeTime(state: MatchState): number | null {
  return nextBoundary(state)?.atMs ?? null;
}

export function allowedResults(state: MatchState): Result[] {
  if (state.progress?.kind === "lastAnswered") return ["red", "blue", "draw"];
  if (state.progress?.kind === "decision") return [state.progress.result];
  return [];
}

function finish(state: MatchState, result: Result, reason: "arrival" | "time_limit", position: number): MatchState {
  return {
    ...state, phase: "finished", progress: { kind: "inactive" },
    advancingTeam: null, defendingTeam: null,
    winner: result === "draw" ? null : result, matchEndReason: reason,
    movement: { status: "frozen", position },
  };
}

export function laneLeader(state: MatchState): TeamId | null {
  const position = state.movement.status === "frozen" ? state.movement.position : state.config.laneLength / 2;
  if (position === state.config.laneLength / 2) return null;
  return position > state.config.laneLength / 2 ? "red" : "blue";
}

/**
 * VOTE_RESULT解決時、時間満了・端到達後の票から続行と決着を分ける。
 * 発表中/投票中は時間を消費しない。従来は前進の累積消費時間を投票解決時だけ
 * 検査していたが、両者思考でも時間が進むため満了した瞬間をアラームで検出する。
 * 到達や消化だけでは確定させず、阻止側のNOMINATEでラスト1答を許す。
 * 投票が解決した時点で次のように判定する。
 *   - 占有量の優勢側が得票でも勝つか同票なら逆転阻止。中央なら得票で決める。
 *   - まだ逆転の途上（劣勢側から押し返している最中）なら確定させず、
 *     次の回（阻止する側の次の指名→投票）まで継続する。
 *     制限時間消化後は逆転するか阻止する側が同票以上で止めるまで続く。
 *   - 端だけなら押し返しは通常時間に戻す。到達を即勝利にはしない。
 */
function resolveLastVote(state: MatchState, tally: Tally, winner: TeamId | null): Progress {
  const { progress } = state;
  requireValid(progress.kind === "last" || progress.kind === "overtime", "invalid last vote");
  const cause = progress.kind === "last" ? progress.cause : "overtime";
  const leader = laneLeader(state);
  if (winner && leader && winner !== leader) {
    // まだ逆転の途上：確定させず、次の指名・投票で改めて判定する
    if (cause === "edge") return { kind: "regular" };
    return { kind: "overtime", comebackTeam: winner };
  }
  return { kind: "decision", cause, tally, result: leader ?? winner ?? "draw" };
}

function startAdvancing(
  state: MatchState,
  advancingTeam: TeamId,
  startPosition: number,
  now: number,
): MatchState {
  const next: MatchState = {
    ...state,
    advancingTeam,
    defendingTeam: otherTeam(advancingTeam),
    movement: {
      status: "advancing",
      startPosition,
      startTime: now,
      direction: directionFor(advancingTeam),
    },
  };
  return checkTimers(next, now);
}

function applyStartMatch(state: MatchState, now: number): MatchState {
  if (state.phase !== "setup") {
    throw new IllegalTransitionError(
      `START_MATCH is only valid in 'setup', got '${state.phase}'`,
    );
  }
  return { ...state, phase: "initial_writing", matchStartTime: now, progress: thinking(state, now) };
}

function thinking(state: MatchState, now: number): Progress {
  return { kind: "thinking", thinkingSinceMs: state.config.matchTimeLimitMs === null ? null : now };
}

function nominateFirst(state: MatchState, team: TeamId, now: number): MatchState {
  const { kind } = state.progress;
  requireValid(isTeam(team) && (kind === "thinking" || kind === "lastChoose"), "invalid first nomination");
  return {
    ...state, timeLimitElapsedMs: foldElapsedTime(state, now),
    progress: { kind: "presenting", team, expired: kind === "lastChoose" },
  };
}

function completeFirstAnswer(state: MatchState, now: number): MatchState {
  requireValid(state.progress.kind === "presenting", "no presentation");
  const { team, expired } = state.progress;
  // startPositionはgetMarkerPositionで決まる: 試合開始直後(idle)なら中央、
  // tie_writing(frozen)なら同数になった時点のマーカー位置から書き直しが始まる。
  const startPosition = getMarkerPosition(state, now);
  const answered: MatchState = {
    ...state,
    progress: { kind: "regular" },
    currentAnswerer: {
      ...state.currentAnswerer,
      [team]: currentRunnerName(state.teams[team]),
    },
  };
  if (expired) {
    return { ...answered, progress: { kind: "lastAnswered", team }, decisionId: state.decisionId + 1 };
  }
  return startAdvancing(answered, team, startPosition, now);
}

/**
 * 阻止する側の前進停止と投票開始は同一アクション。回答完了を別クリックで待つ
 * ワンクッションは運用上不要（生大喜利では指名の瞬間に回答が出そろっている）と判断し、
 * 旧NOMINATE(前進停止のみ)と旧ANSWER_DONE(投票開始)を1つのイベントに統合した。
 */
function applyNominate(state: MatchState, now: number): MatchState {
  const { progress } = state;
  const solo = progress.kind === "lastAnswered";
  const advancing = solo ? progress.team : state.advancingTeam;
  requireValid(state.phase !== "voting" && advancing !== null, "NOMINATE requires a first answer");
  const position = getMarkerPosition(state, now);
  // 前進中はstartAdvancing済みのためdefendingTeamは常にセットされている。
  // 最後の1人だけ発表済みのときは、この指名で初めて両役を決める。
  const writer = otherTeam(advancing);
  // 制限時間の消化状況に関わらずNOMINATEは常に受理する（ラスト1答を許す）。
  // ここでadvancingが終わるため、この区間の消費分を畳み込んでおく。
  return {
    ...state,
    phase: "voting",
    advancingTeam: advancing, defendingTeam: writer,
    progress: solo ? { kind: "last", cause: "time" } : state.progress,
    movement: { status: "frozen", position },
    timeLimitElapsedMs: foldElapsedTime(state, now),
    audienceVotes: { red: 0, blue: 0 },
    votingRoundId: state.votingRoundId + 1,
    currentAnswerer: { ...state.currentAnswerer, [writer]: currentRunnerName(state.teams[writer]) },
  };
}

/**
 * previousTeamが指定された場合（同一投票ラウンド内での再選択）は、旧選択を取り消してから新選択を加える。
 * previousTeamとteamが同じ場合は変更なしのため何もしない。
 */
function applyAudienceVoteCast(
  state: MatchState,
  team: TeamId,
  previousTeam: TeamId | undefined,
): MatchState {
  if (state.phase !== "voting") {
    throw new IllegalTransitionError(
      `AUDIENCE_VOTE_CAST is only valid in 'voting', got '${state.phase}'`,
    );
  }
  requireValid(isTeam(team) && (previousTeam === undefined || isTeam(previousTeam)), "invalid vote");
  if (previousTeam === team) return state;
  const withoutPrevious = previousTeam
    ? {
        ...state.audienceVotes,
        [previousTeam]: Math.max(0, state.audienceVotes[previousTeam] - 1),
      }
    : state.audienceVotes;
  return {
    ...state,
    audienceVotes: {
      ...withoutPrevious,
      [team]: withoutPrevious[team] + 1,
    },
  };
}

function applyCloseVoting(state: MatchState, now: number): MatchState {
  if (state.phase !== "voting") {
    throw new IllegalTransitionError(
      `CLOSE_VOTING is only valid in 'voting', got '${state.phase}'`,
    );
  }
  return applyVoteResult(
    state,
    state.audienceVotes.red,
    state.audienceVotes.blue,
    now, "audience",
  );
}

function incrementRunner(state: MatchState, team: TeamId): MatchState {
  const roster = state.teams[team];
  const nextRunnerIndex = (roster.nextRunnerIndex + 1) % roster.members.length;
  return {
    ...state,
    teams: {
      ...state.teams,
      [team]: { ...roster, nextRunnerIndex },
    },
  };
}

function applyVoteResult(
  state: MatchState,
  redVotes: number,
  blueVotes: number,
  now: number,
  source: Tally["source"] = "manual",
): MatchState {
  if (state.phase !== "voting") {
    throw new IllegalTransitionError(
      `VOTE_RESULT is only valid in 'voting', got '${state.phase}'`,
    );
  }
  if (!validCount(redVotes) || !validCount(blueVotes)) {
    throw new IllegalTransitionError("vote counts must be non-negative");
  }
  const advancingTeam = state.advancingTeam;
  const defendingTeam = state.defendingTeam;
  if (!advancingTeam || !defendingTeam) {
    throw new IllegalTransitionError(
      "VOTE_RESULT requires advancingTeam and defendingTeam to be set",
    );
  }
  const frozenPosition = getMarkerPosition(state, now);
  // 通常以外の同数票は占有量で判定（阻止する側が上回る必要があるのは得票勝ちの場合）。
  let winner: TeamId | null = null;
  if (redVotes !== blueVotes) winner = redVotes > blueVotes ? "red" : "blue";
  let progress: Progress = { kind: "regular" };
  if (state.progress.kind !== "regular") {
    progress = resolveLastVote(state, { red: redVotes, blue: blueVotes, source }, winner);
    if (progress.kind === "decision") {
      return {
        ...state, phase: "decision", progress, decisionId: state.decisionId + 1,
        advancingTeam: null, defendingTeam: null,
      };
    }
  }

  if (!winner) {
    // 同数票 = 防衛成功（反転はしない）。ただし同じ顔合わせが続かないよう両チームとも
    // 次走者に交代し、initial_writingと同じ「両チーム同時執筆」の形でゼロから書き直す。
    // マーカーは同数になった時点の位置のまま(frozen)で止まっており、次の先答側の回答完了で
    // その位置から改めて前進が始まる。
    const withBothRotated = incrementRunner(
      incrementRunner(state, defendingTeam),
      advancingTeam,
    );
    const tieResult: MatchState = {
      ...withBothRotated,
      phase: "tie_writing",
      advancingTeam: null,
      defendingTeam: null,
      progress: thinking(state, now),
      currentAnswerer: { red: null, blue: null },
      movement: { status: "frozen", position: frozenPosition },
    };
    // 押している側がいないので両者の思考から再開。時間消化済みの同票は上で確認待ちにする。
    return tieResult;
  }

  // 進んでる側の勝ち: そのままchallenge_writing継続。負けた阻止側の次走者が執筆。
  // 阻止する側の勝ち（反転）: この位置から反転。負けた側(旧advancing)の次走者が新defenderとして執筆。
  const next = incrementRunner(state, otherTeam(winner));
  return startAdvancing({ ...next, phase: "challenge_writing", progress }, winner, frozenPosition, now);
}

/** お題の訂正（誤字修正など）。spec通り「1試合1お題固定」なのでゲーム進行上の変更ではなく、あくまで表記の訂正用途。 */
function applySetTopic(state: MatchState, topic: string): MatchState {
  requireValid(typeof topic === "string", "invalid topic");
  const trimmed = topic.trim();
  if (!trimmed) {
    throw new IllegalTransitionError("topic must not be empty");
  }
  return { ...state, topic: trimmed };
}

/** 投影画面のQRコード表示切り替え。常時表示ではなくMCが必要なタイミングだけ表示する運用のための操作。 */
function applySetQrVisible(state: MatchState, visible: boolean): MatchState {
  requireValid(typeof visible === "boolean", "invalid visibility");
  return { ...state, qrVisible: visible };
}

/**
 * 前進速度のライブ調整・リハーサル早送り用。config.centerToEdgeMsは変更しない。
 * advancing中に倍率を変えると速度の分母が変わるため、現在位置を基準に startPosition/startTime を
 * 引き継ぎ直す（そうしないと巻き戻り/急なジャンプが起きる）。frozen/idle中は位置が速度に依存しないため
 * 倍率を差し替えるだけでよい。
 */
function applySetSpeedMultiplier(
  state: MatchState,
  multiplier: number,
  now: number,
): MatchState {
  if (!Number.isFinite(multiplier) || multiplier <= 0) {
    throw new IllegalTransitionError("speed multiplier must be a positive number");
  }
  if (state.movement.status !== "advancing") {
    return { ...state, speedMultiplier: multiplier };
  }
  const currentPosition = getMarkerPosition(state, now);
  // startTimeをnowへrebaseする前に、この区間の消費分を畳み込んでおく
  // （畳み込まないと、rebaseのたびに消費済み時間が水増しでリセットされてしまう）。
  const rebased: MatchState = {
    ...state,
    speedMultiplier: multiplier,
    timeLimitElapsedMs: foldElapsedTime(state, now),
    movement: {
      status: "advancing",
      startPosition: currentPosition,
      startTime: now,
      direction: state.movement.direction,
    },
  };
  return checkTimers(rebased, now);
}

/**
 * マーカー位置の手動補正（トラブルリカバリ）。誤操作/回線トラブル等で位置がずれた場合に使う。
 * idle中は位置が常に中央固定でありそもそも補正の余地がないため対象外。
 * advancing中の補正で進行先の端(0/laneLength)を指定するとラスト1答になる。
 * MCが「もう到達したとみなす」ための操作で、勝者は直接指定しない。
 */
export function canCorrectMarker(state: MatchState): boolean {
  return state.movement.status !== "idle" &&
    ["initial_writing", "tie_writing", "challenge_writing", "voting"].includes(state.phase);
}

function applyCorrectMarkerPosition(
  state: MatchState,
  position: number,
  now: number,
): MatchState {
  requireValid(canCorrectMarker(state) && state.movement.status !== "idle", "marker cannot be corrected");
  if (!Number.isFinite(position)) {
    throw new IllegalTransitionError("position must be a finite number");
  }
  const clamped = clamp(position, 0, state.config.laneLength);
  if (state.movement.status === "frozen") {
    const corrected: MatchState = { ...state, movement: { status: "frozen", position: clamped } };
    const atEdge = clamped === 0 || clamped === state.config.laneLength;
    if (state.progress.kind === "regular" && atEdge) {
      return { ...corrected, progress: { kind: "last", cause: "edge" } };
    }
    if (state.progress.kind === "last" && state.progress.cause === "edge" && !atEdge) {
      const regular: MatchState = { ...corrected, progress: { kind: "regular" } };
      if (state.phase === "voting") return regular;
      return startAdvancing(regular, state.advancingTeam!, clamped, now);
    }
    return corrected;
  }
  // startTimeをnowへrebaseする前に、この区間の消費分を畳み込んでおく（理由はSET_SPEED_MULTIPLIER側と同様）。
  const rebased: MatchState = {
    ...state,
    timeLimitElapsedMs: foldElapsedTime(state, now),
    movement: {
      status: "advancing",
      startPosition: clamped,
      startTime: now,
      direction: state.movement.direction,
    },
  };
  return checkTimers(rebased, now);
}

/**
 * 試合リセット（トラブルリカバリ）。チーム名/メンバー/お題/パラメータはそのままに、
 * 進行状態だけをsetup直後の状態へ戻す。メンバー登録のやり直しを避けるための機能。
 * votingRoundIdはリセットしない: DO側の投票dedup(voterId -> 最後に投票したround)はメモリ上に残るため、
 * ここを0に戻すと直前のラウンドで投票済みの観客が「まだ投票していない」と誤認識されて二重投票が発生しうる。
 */
function applyResetMatch(state: MatchState): MatchState {
  return {
    ...state,
    phase: "setup",
    teams: {
      red: { ...state.teams.red, nextRunnerIndex: 0 },
      blue: { ...state.teams.blue, nextRunnerIndex: 0 },
    },
    movement: { status: "idle" },
    advancingTeam: null,
    defendingTeam: null,
    progress: { kind: "inactive" },
    winner: null,
    matchEndReason: null,
    matchStartTime: null,
    timeLimitElapsedMs: 0,
    currentAnswerer: { red: null, blue: null },
    audienceVotes: { red: 0, blue: 0 },
  };
}

/**
 * 同一セッション(matchId/DOルーム)を維持したまま、新しいチーム・お題で次の試合を始める。
 * createMatchと違いvotingRoundIdは引き継ぐ（0に戻さない）: RESET_MATCHと同じ理由で、
 * DO側の投票dedupや観客のlocalStorage記録が直前の試合のラウンド番号を覚えているため、
 * 0から採番し直すと番号が衝突し、次の試合の投票が「投票済み」と誤認識されてしまう。
 */
function applyNewMatch(
  state: MatchState,
  event: { config: MatchConfig; red: CreateTeamInput; blue: CreateTeamInput; topic: string },
): MatchState {
  const fresh = createMatch(event.config, event.red, event.blue, event.topic);
  return { ...fresh, votingRoundId: state.votingRoundId, decisionId: state.decisionId };
}

/** 状態機械の唯一のエントリポイント。不正な遷移は IllegalTransitionError を投げる。 */
export function transition(
  state: MatchState,
  event: MatchEvent,
  now: number,
): MatchState {
  // 前進中の端到達・制限時間満了は最優先。ラスト1答への指名も同じ時刻に受ける。
  // 延長で中央を越えてfinishedになった場合は、確定を優先して指名を拒否する。
  validateMatch(state, now);
  requireValid(!isLegacyMatch(state), "旧試合は閲覧専用です");
  const current = checkTimers(state, now);
  const next = applyEvent(current, event, now);
  validateMatch(next, now);
  return next;
}

function applyEvent(current: MatchState, event: MatchEvent, now: number): MatchState {
  requireValid(!!event && typeof event.type === "string", "invalid event");
  if ((event.type as string) === "FIRST_DONE") throw new IllegalTransitionError("旧操作です。MCを更新してください");
  switch (event.type) {
    case "START_MATCH":
      return applyStartMatch(current, now);
    case "NOMINATE_FIRST":
      return nominateFirst(current, event.team, now);
    case "COMPLETE_FIRST_ANSWER":
      return completeFirstAnswer(current, now);
    case "CONFIRM_MATCH_RESULT": {
      requireValid(current.decisionId === event.decisionId && allowedResults(current).includes(event.result),
        "この結果は確定できません");
      const arrival = current.progress.kind === "decision" && current.progress.cause === "edge";
      return finish(current, event.result, arrival ? "arrival" : "time_limit", getMarkerPosition(current, now));
    }
    case "NOMINATE":
      return applyNominate(current, now);
    case "VOTE_RESULT":
      return applyVoteResult(current, event.redVotes, event.blueVotes, now);
    case "AUDIENCE_VOTE_CAST":
      return applyAudienceVoteCast(current, event.team, event.previousTeam);
    case "CLOSE_VOTING":
      return applyCloseVoting(current, now);
    case "SET_TOPIC":
      return applySetTopic(current, event.topic);
    case "SET_QR_VISIBLE":
      return applySetQrVisible(current, event.visible);
    case "SET_SPEED_MULTIPLIER":
      return applySetSpeedMultiplier(current, event.multiplier, now);
    case "CORRECT_MARKER_POSITION":
      return applyCorrectMarkerPosition(current, event.position, now);
    case "RESET_MATCH":
      return applyResetMatch(current);
    case "NEW_MATCH":
      return applyNewMatch(current, event);
    default: {
      event satisfies never;
      throw new IllegalTransitionError("Unknown event");
    }
  }
}

/**
 * 現在のnextRunnerIndexが指す走者名。nextRunnerIndexはincrementRunnerで常に
 * members.lengthの範囲内に保たれるため、未定義になることはない。
 */
function currentRunnerName(roster: TeamRoster): string {
  const name = roster.members[roster.nextRunnerIndex];
  if (name === undefined) {
    throw new IllegalTransitionError(
      `nextRunnerIndex ${roster.nextRunnerIndex} is out of range for ${roster.members.length} members`,
    );
  }
  return name;
}

/**
 * 次に執筆すべき人（表示用、単一）。initial_writing/tie_writingで両チームがまだ
 * 同時執筆中（どちらも書き終えていない）の場合は1人に特定できないためnull
 * （その場合はcurrentWritersで両チーム分を取得する）。該当者がいなければnull。
 */
export function currentWriter(
  state: MatchState,
): { team: TeamId; name: string } | null {
  if (state.phase === "voting") return null;
  const defending = state.progress?.kind === "presenting" ? otherTeam(state.progress.team) : state.defendingTeam;
  if (!defending) return null;
  return { team: defending, name: currentRunnerName(state.teams[defending]) };
}

/**
 * 次に執筆すべき人（表示用、複数対応）。initial_writing/tie_writingで両チームが
 * 同時執筆中の間は両チーム分（最大2件）、それ以外はcurrentWriterと同じ1件（該当者なしなら0件）を返す。
 */
export function currentWriters(
  state: MatchState,
): { team: TeamId; name: string }[] {
  const inBothWritingPhase =
    state.phase === "initial_writing" || state.phase === "tie_writing";
  if (inBothWritingPhase && (state.progress?.kind === "thinking" || state.progress?.kind === "lastChoose")) {
    return (["red", "blue"] as const).map((team) => ({
      team,
      name: currentRunnerName(state.teams[team]),
    }));
  }
  const single = currentWriter(state);
  return single ? [single] : [];
}

function validCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** 画面では累積欠落だけを「不明」として許容し、判定・保存では必ず検証する。 */
export function validateMatch(state: MatchState, now: number, display = false): void {
  const { config, movement, phase, progress, advancingTeam, defendingTeam } = state;
  requireValid(!!config && !!movement, "missing marker data");
  const speed = advanceSpeed(config, state.speedMultiplier);
  requireValid(Number.isFinite(now) && Number.isFinite(config.laneLength) && config.laneLength > 0 &&
    Number.isFinite(config.centerToEdgeMs) && config.centerToEdgeMs > 0 &&
    Number.isFinite(state.speedMultiplier) && Number.isFinite(speed) && speed > 0, "invalid match settings");
  const inLane = (x: number) => Number.isFinite(x) && x >= 0 && x <= config.laneLength;
  if (movement.status === "advancing") {
    requireValid(Number.isFinite(movement.startTime) && inLane(movement.startPosition) &&
      isTeam(advancingTeam) && movement.direction === directionFor(advancingTeam), "invalid movement");
  } else {
    requireValid(movement.status === "idle" || (movement.status === "frozen" && inLane(movement.position)),
      "invalid stopped position");
  }
  validateLimit(config.matchTimeLimitMs);
  const missing = display && state.timeLimitElapsedMs === undefined;
  if (!missing) readTimerBudget(state, now);
  if (isLegacyMatch(state)) return;
  requireValid(state.schemaVersion === 2 && !!progress && validCount(state.decisionId) &&
    validCount(state.votingRoundId) && !!state.audienceVotes && validCount(state.audienceVotes.red) && validCount(state.audienceVotes.blue),
    "invalid match version or counters");
  requireValid(typeof state.topic === "string" && typeof state.qrVisible === "boolean" &&
    (phase === "setup" ? state.matchStartTime === null : Number.isFinite(state.matchStartTime)), "invalid match data");
  for (const team of ["red", "blue"] as const) {
    const roster = state.teams?.[team];
    const answerer = state.currentAnswerer?.[team];
    requireValid(!!roster && typeof roster.name === "string" && Array.isArray(roster.members) &&
      roster.members.length >= MIN_TEAM_SIZE && roster.members.length <= MAX_TEAM_SIZE &&
      roster.members.every(name => typeof name === "string") && validCount(roster.nextRunnerIndex) &&
      roster.nextRunnerIndex < roster.members.length && (answerer === null || roster.members.includes(answerer)),
      "invalid roster or answerer");
  }
  const both = phase === "initial_writing" || phase === "tie_writing";
  const voting = phase === "voting";
  const active = both || phase === "challenge_writing" || voting;
  const roles = isTeam(advancingTeam) && defendingTeam === otherTeam(advancingTeam);
  const stopped = movement.status === "frozen";
  const limit = config.matchTimeLimitMs;
  const expired = limit !== null && (missing || state.timeLimitElapsedMs === limit);
  const regular = limit === null || missing || state.timeLimitElapsedMs < limit;
  const edge = movement.status === "frozen" && (movement.position === 0 || movement.position === config.laneLength);
  const correctTime = (cause: string) => cause === "edge" ? regular && edge : expired;
  const playing = ["regular", "last", "overtime"].includes(progress.kind);
  requireValid(playing ? roles : advancingTeam === null && defendingTeam === null, "invalid team roles");
  if (phase !== "finished") {
    requireValid(state.winner === null && state.matchEndReason === null, "premature result");
  }
  if (both && !playing) {
    requireValid(phase === "initial_writing" ? movement.status === "idle" : stopped, "invalid writing position");
  }
  switch (progress.kind) {
    case "inactive":
      if (phase === "setup") {
        requireValid(movement.status === "idle" && (missing || state.timeLimitElapsedMs === 0), "invalid setup");
      } else {
        requireValid(phase === "finished" && stopped && (state.winner === null || isTeam(state.winner)) &&
          ((state.matchEndReason === "arrival" && edge && regular) ||
            (state.matchEndReason === "time_limit" && expired)), "invalid result");
      }
      break;
    case "thinking":
      requireValid(both && regular && (limit === null ? progress.thinkingSinceMs === null :
        Number.isFinite(progress.thinkingSinceMs)), "invalid thinking timer");
      break;
    case "lastChoose":
      requireValid(both && expired, "invalid last choice");
      break;
    case "presenting":
      requireValid(both && isTeam(progress.team) && typeof progress.expired === "boolean" &&
        (progress.expired ? expired : regular), "invalid presentation");
      break;
    case "lastAnswered":
      requireValid(both && expired && isTeam(progress.team) && state.decisionId > 0, "invalid last answer");
      break;
    case "regular":
      requireValid(active && regular && (voting ? stopped : movement.status === "advancing"), "invalid regular play");
      break;
    case "last":
      requireValid(active && stopped && ["edge", "both", "time"].includes(progress.cause) &&
        correctTime(progress.cause), "invalid last vote");
      break;
    case "overtime":
      requireValid(expired && advancingTeam === progress.comebackTeam &&
        ((phase === "challenge_writing" && movement.status === "advancing") || (voting && stopped)),
        "invalid overtime");
      break;
    case "decision": {
      const { cause, tally, result } = progress;
      requireValid(phase === "decision" && stopped && state.decisionId > 0 &&
        ["edge", "time", "both", "overtime"].includes(cause) && correctTime(cause) &&
        !!tally && validCount(tally.red) && validCount(tally.blue) &&
        ["audience", "manual"].includes(tally.source) && (isTeam(result) || result === "draw"), "invalid decision");
      const leader = laneLeader(state);
      const tied = tally.red === tally.blue;
      const mostVotes = tally.red > tally.blue ? "red" : "blue";
      requireValid(result === (tied ? leader ?? "draw" : mostVotes) &&
        (leader === null || result === leader), "inconsistent result");
      break;
    }
    default:
      throw new IllegalTransitionError("invalid progress");
  }
  nextBoundary(state);
}

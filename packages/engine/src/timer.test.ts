import { expect, it } from "vitest";
import { createMatch, matchTimeLimitRemainingMs, readTimerDisplay, transition } from "./engine.js";
import { IllegalTransitionError, type MatchState } from "./types.js";

const config = { laneLength: 100, centerToEdgeMs: 60_000, matchTimeLimitMs: 180_000 };
const red = { name: "赤", members: ["赤1", "赤2", "赤3"] };
const blue = { name: "青", members: ["青1", "青2", "青3"] };

function start() {
  return transition(createMatch(config, red, blue, "お題"), { type: "START_MATCH" }, 1000);
}

it("開始直後は消費量が0で、思考の10秒を消費する", () => {
  const state = start();
  expect(state.timeLimitElapsedMs).toBe(0);
  expect(matchTimeLimitRemainingMs(state, 1000)).toBe(180_000);
  expect(matchTimeLimitRemainingMs(state, 11_000)).toBe(170_000);
});

it("旧形式で消費量が欠けても、開始前と開始直後だけ0として読む", () => {
  for (const state of [createMatch(config, red, blue, "お題"), start()]) {
    const legacy = JSON.parse(JSON.stringify(state));
    delete legacy.schemaVersion;
    delete legacy.progress;
    delete legacy.decisionId;
    delete legacy.timeLimitElapsedMs;
    expect(matchTimeLimitRemainingMs(legacy, 11_000)).toBe(180_000);
    expect(legacy).not.toHaveProperty("timeLimitElapsedMs");
  }
});

it.each([undefined, "180000", 0, -1, NaN, Infinity, -Infinity])(
  "不正な制限時間 %s で作成・次試合を受理しない",
  (value) => {
    const invalid = { ...config, matchTimeLimitMs: value as number };
    expect(() => createMatch(invalid, red, blue, "お題")).toThrow(IllegalTransitionError);
    const event = { type: "NEW_MATCH", config: invalid, red, blue, topic: "次" } as const;
    expect(() => transition(start(), event, 1000)).toThrow(IllegalTransitionError);
    expect(() => matchTimeLimitRemainingMs({ ...start(), config: invalid }, 1000))
      .toThrow(IllegalTransitionError);
  },
);

function advance() {
  return transition(transition(start(), { type: "NOMINATE_FIRST", team: "red" }, 11_000),
    { type: "COMPLETE_FIRST_ANSWER" }, 11_000);
}

it("前進中・投票中は不明な消費量を0に戻さず、加算や時間切れ判定にも使わない", () => {
  const voting = transition(advance(), { type: "NOMINATE" }, 23_500);
  for (const value of [undefined, null, "0", -1, NaN, Infinity]) {
    const moving = { ...advance(), timeLimitElapsedMs: value as number };
    const stopped = { ...voting, timeLimitElapsedMs: value as number };
    expect(() => matchTimeLimitRemainingMs(moving, 23_500)).toThrow(IllegalTransitionError);
    expect(() => transition(moving, { type: "NOMINATE" }, 23_500)).toThrow(IllegalTransitionError);
    expect(() => transition(stopped, { type: "CLOSE_VOTING" }, 99_000)).toThrow(IllegalTransitionError);
  }
});

it("前進区間の時刻と計算結果が有限であることを確認する", () => {
  const state = advance();
  expect(matchTimeLimitRemainingMs(state, 10_999)).toBe(170_000);
  if (state.movement.status !== "advancing") throw new Error("前進していない");
  for (const value of [NaN, Infinity, -Infinity]) {
    const broken: MatchState = { ...state, movement: { ...state.movement, startTime: value } };
    expect(() => matchTimeLimitRemainingMs(broken, 11_000)).toThrow(IllegalTransitionError);
    expect(() => matchTimeLimitRemainingMs(state, value)).toThrow(IllegalTransitionError);
  }
  const overflow = { ...state, timeLimitElapsedMs: Number.MAX_VALUE };
  expect(() => matchTimeLimitRemainingMs(overflow, Number.MAX_VALUE)).toThrow(IllegalTransitionError);
});

it.each([
  { redVotes: 2, blueVotes: 1, team: "red" },
  { redVotes: 1, blueVotes: 2, team: "blue" },
  { redVotes: 1, blueVotes: 1, team: null },
])("指名と投票中は消費を止める（$redVotes 対 $blueVotes）", ({ redVotes, blueVotes, team }) => {
  const voting = transition(advance(), { type: "NOMINATE" }, 23_500);
  expect(voting.timeLimitElapsedMs).toBe(22_500);
  expect(matchTimeLimitRemainingMs(voting, 23_500)).toBe(157_500);
  expect(matchTimeLimitRemainingMs(voting, 999_000)).toBe(157_500);
  const next = transition(voting, { type: "VOTE_RESULT", redVotes, blueVotes }, 999_000);
  expect(next.advancingTeam).toBe(team);
  expect(matchTimeLimitRemainingMs(next, 1_000_000)).toBe(156_500);
});

it("速度変更と位置補正で前進区間を分割しても実時間を一度ずつ加算する", () => {
  const faster = transition(advance(), { type: "SET_SPEED_MULTIPLIER", multiplier: 2 }, 14_000);
  const corrected = transition(faster, { type: "CORRECT_MARKER_POSITION", position: 50 }, 19_000);
  expect(faster.timeLimitElapsedMs).toBe(13000);
  expect(corrected.timeLimitElapsedMs).toBe(18000);
  for (const state of [advance(), faster, corrected]) {
    expect(matchTimeLimitRemainingMs(state, 23_500)).toBe(157_500);
    expect(transition(state, { type: "NOMINATE" }, 23_500).timeLimitElapsedMs).toBe(22_500);
  }
});

it.each([180_000, null])("累積が欠落した旧形式の表示は拒否せず、不明・オフ・開始前0を区別する（制限 %s）", (limit) => {
  const cfg = { ...config, matchTimeLimitMs: limit };
  const setup = createMatch(cfg, red, blue, "お題");
  const started = transition(setup, { type: "START_MATCH" }, 1000);
  const moving = transition(transition(started, { type: "NOMINATE_FIRST", team: "red" }, 11_000),
    { type: "COMPLETE_FIRST_ANSWER" }, 11_000);
  const voting = transition(moving, { type: "NOMINATE" }, 23_500);
  const drop = (s: MatchState) => {
    const copy = JSON.parse(JSON.stringify(s));
    delete copy.schemaVersion;
    delete copy.progress;
    delete copy.decisionId;
    delete copy.timeLimitElapsedMs;
    return copy;
  };
  for (const s of [setup, started]) {
    expect(readTimerDisplay(drop(s), 5000)).toEqual(
      limit === null ? { kind: "off" } : { kind: "known", remainingMs: 180_000 },
    );
  }
  for (const s of [moving, voting]) {
    expect(readTimerDisplay(drop(s), 23_500)).toEqual(limit === null ? { kind: "off" } : { kind: "unknown" });
  }
  // 破損値は従来どおり拒否（サーバー判定の厳密な経路は変えない）
  if (limit !== null) {
    expect(() => readTimerDisplay({ ...moving, timeLimitElapsedMs: NaN }, 23_500))
      .toThrow(IllegalTransitionError);
  }
  expect(() => matchTimeLimitRemainingMs(drop(moving), 23_500)).toThrow(IllegalTransitionError);
});

it("思考・前進とも残り時間の厳密値と表示値を境界の前後で揃える", () => {
  const thinking = start();
  const presenting = transition(thinking, { type: "NOMINATE_FIRST", team: "blue" }, 11000);
  const moving = transition(presenting, { type: "COMPLETE_FIRST_ANSWER" }, 15000);
  expect(matchTimeLimitRemainingMs(presenting, 15000)).toBe(170000);
  expect(matchTimeLimitRemainingMs(moving, 27500)).toBe(157500);
  expect(matchTimeLimitRemainingMs(moving, 999999)).toBe(110000);
  for (const remainingMs of [60001, 60000, 59999, 30001, 30000, 1001, 1000, 1, 0]) {
    const rebased = { ...moving, timeLimitElapsedMs: 110000,
      config: { ...moving.config, centerToEdgeMs: 90000 } };
    for (const [state, now] of [[thinking, 181000 - remainingMs], [rebased, 85000 - remainingMs]] as const) {
      expect(matchTimeLimitRemainingMs(state, now)).toBe(remainingMs);
      expect(readTimerDisplay(state, now)).toEqual({ kind: "known", remainingMs });
    }
  }
});

it("思考中の起点が欠けても満額として扱わない", () => {
  const broken: MatchState = { ...start(), progress: { kind: "thinking", thinkingSinceMs: null } };
  expect(() => matchTimeLimitRemainingMs(broken, 11000)).toThrow(IllegalTransitionError);
});

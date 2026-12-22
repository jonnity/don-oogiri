import { expect, it } from "vitest";
import { createMatch, transition } from "./engine.js";
import { IllegalTransitionError, type MatchState } from "./types.js";
import { castVote, closeRound, createRoom, openRound, setDisplay, toAudienceDisplay, validateDisplay, validateRoom } from "./voting.js";

const team = { name: "赤", members: ["一"] };
const config = { laneLength: 100, centerToEdgeMs: 1000, matchTimeLimitMs: 1000 };
const match = createMatch(config, team, { ...team, name: "青" }, "お題");
const display = toAudienceDisplay(match);
const empty = createRoom(display, 3);

it("過去の番号は再利用せず、開閉の再送では票と参照を維持する", () => {
  const open = openRound(empty, 5);
  expect(open).toEqual({ ...empty, lastRoundId: 5, round: { id: 5, status: "open", tally: { red: 0, blue: 0 } } });
  const voted = castVote(open, "red");
  expect(openRound(voted, 5)).toBe(voted);
  expect(() => closeRound(voted, 4)).toThrow(IllegalTransitionError);
  const closed = closeRound(voted, 5);
  expect(closed.round).toEqual({ ...voted.round, status: "closed" });
  expect(closeRound(closed, 5)).toBe(closed);
  for (const id of [4, 5, 5.5, -1, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => openRound(closed, id)).toThrow(IllegalTransitionError);
  }
  expect(openRound(closed, 6).round?.tally).toEqual({ red: 0, blue: 0 });
});

it("受付中だけ投票でき、再選択は1票を付け替える", () => {
  const open = openRound(empty, 4);
  const voted = castVote(castVote(castVote(open, "red"), "red"), "blue");
  expect(voted.round?.tally).toEqual({ red: 2, blue: 1 });
  expect(castVote(voted, "red", "red")).toBe(voted);
  expect(castVote(voted, "blue", "red").round?.tally).toEqual({ red: 1, blue: 2 });
  for (const room of [empty, closeRound(open, 4)]) {
    expect(() => castVote(room, "red")).toThrow(IllegalTransitionError);
  }
  expect(() => castVote(open, "other" as "red")).toThrow(IllegalTransitionError);
});

it("表示・部屋の破損や余分な情報を拒否する", () => {
  for (const bad of [{ teams: { red: { name: 1 } } }, { stage: "voting" }, { winner: "red" },
    { endReason: "arrival" }, { mcToken: "secret" }, { stage: "finished", winner: "bad" }]) {
    const value = { ...display, ...bad };
    expect(() => validateDisplay(value)).toThrow(IllegalTransitionError);
    expect(() => setDisplay(empty, value as typeof display)).toThrow(IllegalTransitionError);
  }
  const open = openRound(empty, 4);
  for (const bad of [{ lastRoundId: -1 }, { lastRoundId: 1.5 }, { lastRoundId: 5 },
    { schemaVersion: 2 }, { round: { ...open.round, tally: { red: -1, blue: 0 } } }]) {
    expect(() => validateRoom({ ...open, ...bad })).toThrow(IllegalTransitionError);
  }
  expect(setDisplay(open, { ...display, stage: "decision" }).round).toBe(open.round);
});

it("すべての進行から観客用の4項目だけを取り出す", () => {
  for (const [phase, kind, stage] of [
    ["setup", "inactive", "waiting"], ["initial_writing", "thinking", "waiting"],
    ["tie_writing", "presenting", "waiting"], ["initial_writing", "lastChoose", "waiting"],
    ["initial_writing", "lastAnswered", "lastAnswered"], ["challenge_writing", "regular", "waiting"],
    ["challenge_writing", "last", "waiting"], ["voting", "overtime", "waiting"],
    ["decision", "decision", "decision"], ["finished", "inactive", "finished"],
  ] as const) {
    const result = toAudienceDisplay({ ...match, phase, progress: { kind }, winner: "blue", matchEndReason: "time_limit" } as MatchState);
    expect(Object.keys(result)).toEqual(["teams", "stage", "winner", "endReason"]);
    expect(result).toEqual({ teams: { red: { name: "赤" }, blue: { name: "青" } }, stage,
      winner: stage === "finished" ? "blue" : null, endReason: stage === "finished" ? "time_limit" : null });
    validateDisplay(result);
  }
});

it("作り直しの起点番号を検証し、次の指名から続ける", () => {
  for (const id of [-1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => createMatch(config, team, team, "", id)).toThrow(IllegalTransitionError);
  }
  let state = createMatch(config, team, team, "", 7);
  expect(state.votingRoundId).toBe(7);
  for (const event of [{ type: "START_MATCH" }, { type: "NOMINATE_FIRST", team: "red" },
    { type: "COMPLETE_FIRST_ANSWER" }, { type: "NOMINATE" }] as const) state = transition(state, event, 0);
  expect(state.votingRoundId).toBe(8);
});

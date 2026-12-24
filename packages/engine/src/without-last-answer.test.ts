import { describe, expect, it } from "vitest";
import { checkTimers, createMatch, getSkipCandidate, transition, validateMatch } from "./engine.js";
import { IllegalTransitionError, type MatchEvent, type MatchState, type TeamId } from "./types.js";

// レーン100、中央から端まで50,000ms、倍率1。先答は時刻0で回答完了。
function setup(limit: number | null) {
  return createMatch(
    { laneLength: 100, centerToEdgeMs: 50_000, matchTimeLimitMs: limit },
    { name: "赤チーム", members: ["赤1"] }, { name: "青チーム", members: ["青1"] }, "お題",
  );
}
function answered(limit: number | null, team: TeamId): MatchState {
  let s = transition(setup(limit), { type: "START_MATCH" }, 0);
  s = transition(s, { type: "NOMINATE_FIRST", team }, 0);
  return transition(s, { type: "COMPLETE_FIRST_ANSWER" }, 0);
}
const other = (t: TeamId): TeamId => (t === "red" ? "blue" : "red");
const skip = (s: MatchState): MatchEvent => {
  const c = getSkipCandidate(s)!;
  return { type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: c.decisionId, result: c.result };
};
/** 反転: 4,000ms に指名し、同時刻に先答と逆側が得票勝ち。 */
function reversed(limit: number, team: TeamId): MatchState {
  const voting = transition(answered(limit, team), { type: "NOMINATE" }, 4000);
  return transition(voting, { type: "VOTE_RESULT", redVotes: other(team) === "red" ? 1 : 0, blueVotes: other(team) === "blue" ? 1 : 0 }, 4000);
}

describe.each(["red", "blue"] as const)("ラスト1答なしで確定（先答 %s）", (team) => {
  const eastEdge = team === "red" ? 100 : 0;

  it.each([
    ["制限なしの端到達", null, 50_001, "edge", "arrival"],
    ["制限なしの端到達の境界ちょうど", null, 50_000, "edge", "arrival"],
    ["端より先の満了", 49_999, 999_000, "time", "time_limit"],
    ["端と満了が同時", 50_000, 999_000, "both", "time_limit"],
  ] as const)("%s: 候補1件・世代+1・確定で先答の勝ち", (_n, limit, at, cause, reason) => {
    const moving = answered(limit, team);
    expect(moving.decisionId).toBe(0);
    expect(getSkipCandidate(moving)).toBeNull();
    const last = checkTimers(moving, at);
    expect(last.progress).toEqual({ kind: "last", cause });
    expect(last.decisionId).toBe(1);
    expect(last.skipAvailable).toBe(true);
    validateMatch(last, at);
    const c = getSkipCandidate(last)!;
    expect(c).toEqual({ decisionId: 1, result: team, cause, reason });
    // 確認だけでは終了せず、再評価でも世代は増えない
    expect(checkTimers(last, at + 1000)).toBe(last);
    const done = transition(last, skip(last), at);
    expect(done.phase).toBe("finished");
    expect(done.winner).toBe(c.result);
    expect(done.matchEndReason).toBe(c.reason);
    expect(done.skipAvailable).toBeUndefined();
    expect("skipAvailable" in done).toBe(false);
    expect(done.decisionId).toBe(1);
    expect(done.votingRoundId).toBe(last.votingRoundId);
    validateMatch(done, at);
  });

  it("端と満了の同時成立は時間切れの1回として扱う", () => {
    const both = checkTimers(answered(50_000, team), 50_000);
    expect(both.decisionId).toBe(1);
    expect(getSkipCandidate(both)!.reason).toBe("time_limit");
    expect(getMarkerPositionOf(both)).toBe(eastEdge);
  });

  it("反転後の優勢満了は停止位置の優勢側（先答色と異なる）で、延長の中央越えと同じ表示・理由になる", () => {
    const back = reversed(8001, team);
    expect(back.advancingTeam).toBe(other(team));
    const stopped = checkTimers(back, 8001);
    expect(stopped.progress).toEqual({ kind: "last", cause: "time" });
    expect(getSkipCandidate(stopped)).toEqual({
      decisionId: back.decisionId + 1, result: other(team), cause: "time", reason: "time_limit",
    });
    const done = transition(stopped, skip(stopped), 8001);
    expect(done).toMatchObject({ winner: other(team), matchEndReason: "time_limit" });
  });

  it("中央ちょうどの満了は候補なし・専用イベントは拒否・指名はできる", () => {
    const back = reversed(8000, team);
    const mid = checkTimers(back, 8000);
    expect(mid.progress).toEqual({ kind: "last", cause: "time" });
    expect(mid.decisionId).toBe(back.decisionId);
    expect(getSkipCandidate(mid)).toBeNull();
    expect(mid.skipAvailable).toBeUndefined();
    expect(() => transition(mid, { type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: mid.decisionId, result: team }, 8000))
      .toThrow(IllegalTransitionError);
    expect(transition(mid, { type: "NOMINATE" }, 8000).phase).toBe("voting");
  });

  it("押し返し中の満了は延長で動き続け、中央一致でも候補なし。越えて止まると1件・時間切れ", () => {
    const back = reversed(6000, team);
    const over = checkTimers(back, 6000);
    expect(over.progress).toEqual({ kind: "overtime", comebackTeam: other(team) });
    expect(over.decisionId).toBe(back.decisionId);
    expect(getSkipCandidate(over)).toBeNull();
    const center = checkTimers(back, 8000);
    expect(getSkipCandidate(center)).toBeNull();
    expect(center.skipAvailable).toBeUndefined();
    const crossed = checkTimers(back, 8001);
    expect(crossed.progress).toEqual({ kind: "last", cause: "time" });
    expect(crossed.decisionId).toBe(back.decisionId + 1);
    const c = getSkipCandidate(crossed)!;
    expect(c.result).toBe(other(team) === "red" ? "red" : "blue");
    expect(c.reason).toBe("time_limit");
    // 満了と中央越えをまとめて処理した場合も発番は1回
    expect(checkTimers(back, 999_999).decisionId).toBe(back.decisionId + 1);
    validateMatch(crossed, 8001);
    const done = transition(crossed, skip(crossed), 8001);
    expect(done).toMatchObject({ phase: "finished", winner: c.result, matchEndReason: "time_limit" });
  });

  it("指名すると印は失効し、専用イベントは拒否される", () => {
    const last = checkTimers(answered(null, team), 50_000);
    const voting = transition(last, { type: "NOMINATE" }, 50_000);
    expect(voting.phase).toBe("voting");
    expect("skipAvailable" in voting).toBe(false);
    expect(getSkipCandidate(voting)).toBeNull();
    expect(voting.decisionId).toBe(last.decisionId);
    expect(() => transition(voting, { type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: 1, result: team }, 50_000))
      .toThrow(IllegalTransitionError);
  });

  it("不正な世代・結果・二重確定・既存確定との相互流用を拒否する", () => {
    const last = checkTimers(answered(null, team), 50_000);
    const bad = (e: unknown) => expect(() => transition(last, e as MatchEvent, 50_000)).toThrow(IllegalTransitionError);
    bad({ type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: 1, result: other(team) });
    bad({ type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: 1, result: "draw" });
    bad({ type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: 0, result: team });
    bad({ type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: 2, result: team });
    bad({ type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: -1, result: team });
    bad({ type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: 1.5, result: team });
    bad({ type: "CONFIRM_WITHOUT_LAST_ANSWER", result: team });
    bad({ type: "CONFIRM_MATCH_RESULT", decisionId: 1, result: team });
    const done = transition(last, skip(last), 50_000);
    expect(() => transition(done, skip(last), 50_000)).toThrow(IllegalTransitionError);
  });

  it("通常前進中・思考中・発表中・準備中は候補なしで拒否", () => {
    const moving = answered(null, team);
    expect(() => transition(moving, { type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: 0, result: team }, 1000))
      .toThrow(IllegalTransitionError);
    const ev = (s: MatchState): MatchEvent => ({ type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: s.decisionId, result: team });
    const thinking = transition(setup(60_000), { type: "START_MATCH" }, 0);
    const presenting = transition(thinking, { type: "NOMINATE_FIRST", team }, 0);
    for (const s of [setup(null), thinking, presenting]) {
      expect(getSkipCandidate(s)).toBeNull();
      expect(() => transition(s, ev(s), 0)).toThrow(IllegalTransitionError);
    }
  });

  it("思考満了からの指名・発表では対象にならない", () => {
    const expired = checkTimers(transition(setup(5000), { type: "START_MATCH" }, 0), 5000);
    expect(expired.progress.kind).toBe("lastChoose");
    expect(expired.decisionId).toBe(0);
    expect(getSkipCandidate(expired)).toBeNull();
    const answeredLast = transition(transition(expired, { type: "NOMINATE_FIRST", team }, 5000), { type: "COMPLETE_FIRST_ANSWER" }, 5000);
    expect(answeredLast.progress.kind).toBe("lastAnswered");
    expect(getSkipCandidate(answeredLast)).toBeNull();
  });

  it("位置の訂正: 逆端・内側・同位置の扱い", () => {
    const last = checkTimers(answered(null, team), 50_000);
    const same = transition(last, { type: "CORRECT_MARKER_POSITION", position: eastEdge }, 50_001);
    expect(same.skipAvailable).toBe(true);
    expect(getSkipCandidate(same)).toEqual(getSkipCandidate(last));
    const opposite = transition(last, { type: "CORRECT_MARKER_POSITION", position: 100 - eastEdge }, 50_001);
    expect(getSkipCandidate(opposite)).toBeNull();
    expect("skipAvailable" in opposite).toBe(false);
    expect(opposite.decisionId).toBe(last.decisionId);
    const inward = transition(last, { type: "CORRECT_MARKER_POSITION", position: 50 }, 50_001);
    expect(inward.progress.kind).toBe("regular");
    expect(getSkipCandidate(inward)).toBeNull();
    expect("skipAvailable" in inward).toBe(false);
    expect(inward.decisionId).toBe(last.decisionId);
    // 再到達は新しい世代
    const again = checkTimers(inward, 50_001 + 60_000);
    expect(again.decisionId).toBe(last.decisionId + 1);
    expect(getSkipCandidate(again)).toMatchObject({ decisionId: 2, result: team });
    // 旧世代は拒否
    expect(() => transition(again, skip(last), 200_000)).toThrow(IllegalTransitionError);
  });

  it("前進中に進行先の端へ補正すると停止時に発番し、同じ補正で中央越えだけなら延長中は出さない", () => {
    const moving = answered(null, team);
    const stopped = transition(moving, { type: "CORRECT_MARKER_POSITION", position: eastEdge }, 500);
    expect(stopped.progress).toEqual({ kind: "last", cause: "edge" });
    expect(stopped.decisionId).toBe(1);
    expect(getSkipCandidate(stopped)).toMatchObject({ result: team });
    const mid = transition(moving, { type: "CORRECT_MARKER_POSITION", position: 60 }, 500);
    expect(mid.progress.kind).toBe("regular");
    expect(mid.decisionId).toBe(0);
  });

  it("倍率変更で端に達した場合も1回だけ発番し、停止後の倍率・お題・QR変更で候補は変わらない", () => {
    const moving = answered(null, team);
    const fast = transition(moving, { type: "SET_SPEED_MULTIPLIER", multiplier: 10 }, 30_000);
    expect(fast.progress.kind).toBe("regular");
    const stopped = checkTimers(fast, 32_000);
    expect(stopped.decisionId).toBe(1);
    const before = getSkipCandidate(stopped);
    for (const e of [
      { type: "SET_TOPIC", topic: "別のお題" },
      { type: "SET_QR_VISIBLE", visible: false },
      { type: "SET_QR_VISIBLE", visible: true },
      { type: "SET_SPEED_MULTIPLIER", multiplier: 5 },
    ] as MatchEvent[]) {
      const next = transition(stopped, e, 33_000);
      expect(getSkipCandidate(next)).toEqual(before);
      expect(next.decisionId).toBe(1);
      expect(next.skipAvailable).toBe(true);
    }
    const late = transition(moving, { type: "SET_SPEED_MULTIPLIER", multiplier: 2 }, 60_000);
    expect(late.decisionId).toBe(1);
    expect(getSkipCandidate(late)).toMatchObject({ result: team, cause: "edge" });
  });

  it("リセット・終了後は印が残らず世代は保持される", () => {
    const last = checkTimers(answered(null, team), 50_000);
    const reset = transition(last, { type: "RESET_MATCH" }, 50_000);
    expect("skipAvailable" in reset).toBe(false);
    expect(reset.decisionId).toBe(1);
    expect(getSkipCandidate(reset)).toBeNull();
  });

  it("validateMatch は不正な印を拒否する", () => {
    const last = checkTimers(answered(null, team), 50_000);
    const v = (s: unknown) => () => validateMatch(s as MatchState, 50_000);
    expect(v({ ...last, skipAvailable: false })).toThrow(IllegalTransitionError);
    expect(v({ ...last, decisionId: 0 })).toThrow(IllegalTransitionError);
    expect(v({ ...last, movement: { status: "frozen", position: 50 } })).toThrow(IllegalTransitionError);
    expect(v({ ...last, movement: { status: "frozen", position: 100 - eastEdge } })).toThrow(IllegalTransitionError);
    expect(v({ ...answered(null, team), skipAvailable: true })).toThrow(IllegalTransitionError);
    const voting = transition(last, { type: "NOMINATE" }, 50_000);
    expect(v({ ...voting, skipAvailable: true })).toThrow(IllegalTransitionError);
    // 旧 v3（印なし）の last は表示可能
    const { skipAvailable: _s, ...legacy } = last;
    expect(v(legacy)).not.toThrow();
    expect(getSkipCandidate(legacy as MatchState)).toBeNull();
  });
});

function getMarkerPositionOf(s: MatchState): number {
  return s.movement.status === "frozen" ? s.movement.position : NaN;
}

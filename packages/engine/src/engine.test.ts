import { describe, expect, it } from "vitest";
import {
  activeTimerStart,
  createMatch,
  checkTimers,
  allowedResults,
  currentWriter,
  currentWriters,
  getMarkerPosition,
  laneLeader,
  matchTimeLimitRemainingMs,
  nextArrivalTime,
  nextBoundary,
  nextWakeTime,
  transition,
  validateMatch,
} from "./engine.js";
import { IllegalTransitionError, type MatchState } from "./types.js";

const CONFIG = { laneLength: 100, centerToEdgeMs: 90_000, matchTimeLimitMs: null };

function close(state: MatchState, redVotes: number, blueVotes: number, now: number) {
  return transition(state, { type: "CLOSE_VOTING", votingRoundId: state.votingRoundId, redVotes, blueVotes }, now);
}

function newMatch(): MatchState {
  return createMatch(
    CONFIG,
    { name: "赤チーム", members: ["赤1", "赤2", "赤3"] },
    { name: "青チーム", members: ["青1", "青2", "青3"] },
    "テストのお題",
  );
}

describe("createMatch", () => {
  it("starts in setup phase at center with no advancing team", () => {
    const match = newMatch();
    expect(match.phase).toBe("setup");
    expect(match.advancingTeam).toBeNull();
    expect(getMarkerPosition(match, 0)).toBe(50);
  });

  it("rejects non-positive config", () => {
    expect(() =>
      createMatch(
        { laneLength: 0, centerToEdgeMs: 1000, matchTimeLimitMs: null },
        { name: "赤", members: ["a", "b", "c"] },
        { name: "青", members: ["d", "e", "f"] },
        "お題",
      ),
    ).toThrow(IllegalTransitionError);
  });

  it("rejects a non-positive matchTimeLimitMs", () => {
    expect(() =>
      createMatch(
        { laneLength: 100, centerToEdgeMs: 1000, matchTimeLimitMs: 0 },
        { name: "赤", members: ["a", "b", "c"] },
        { name: "青", members: ["d", "e", "f"] },
        "お題",
      ),
    ).toThrow(IllegalTransitionError);
  });

  it("starts with the given topic, QR visible, and 1x speed", () => {
    const match = newMatch();
    expect(match.topic).toBe("テストのお題");
    expect(match.qrVisible).toBe(true);
    expect(match.speedMultiplier).toBe(1);
  });

  it("accepts team sizes from 1 (タイマン) to 3", () => {
    for (const size of [1, 2, 3]) {
      const members = Array.from({ length: size }, (_, i) => `member${i}`);
      const match = createMatch(
        CONFIG,
        { name: "赤", members },
        { name: "青", members },
        "お題",
      );
      expect(match.teams.red.members).toHaveLength(size);
    }
  });

  it("rejects team sizes outside 1-3", () => {
    expect(() =>
      createMatch(
        CONFIG,
        { name: "赤", members: [] },
        { name: "青", members: ["a"] },
        "お題",
      ),
    ).toThrow(IllegalTransitionError);
    expect(() =>
      createMatch(
        CONFIG,
        { name: "赤", members: ["a", "b", "c", "d"] },
        { name: "青", members: ["a"] },
        "お題",
      ),
    ).toThrow(IllegalTransitionError);
  });
});

function answer(state: MatchState, team: "red" | "blue", now: number) {
  const presenting = transition(state, { type: "NOMINATE_FIRST", team }, now);
  expect(presenting.movement).toEqual(state.movement);
  expect(currentWriter(presenting)?.team).toBe(team === "red" ? "blue" : "red");
  return transition(presenting, { type: "COMPLETE_FIRST_ANSWER" }, now);
}

function confirm(state: MatchState, now: number) {
  expect(state.phase).toBe("decision");
  expect(state.winner).toBeNull();
  expect(state.matchEndReason).toBeNull();
  return transition(state, {
    type: "CONFIRM_MATCH_RESULT", decisionId: state.decisionId, result: allowedResults(state)[0]!,
  }, now);
}

describe("initial_writing", () => {
  it("先答側の指名後、回答完了で前進する", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    expect(match.phase).toBe("initial_writing");

    match = answer(match, "red", 1_000);
    expect(match.advancingTeam).toBe("red");
    expect(match.defendingTeam).toBe("blue");
    expect(match.movement.status).toBe("advancing");

    // 前進を開始しているので、時間経過で位置が中央から動く
    const posAtStart = getMarkerPosition(match, 1_000);
    const posLater = getMarkerPosition(match, 46_000); // 45s経過
    expect(posAtStart).toBe(50);
    expect(posLater).toBeGreaterThan(50);
  });

  it("rejects a second NOMINATE_FIRST", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    expect(() => transition(match, { type: "NOMINATE_FIRST", team: "blue" }, 0)).toThrow(
      IllegalTransitionError,
    );
  });

  it("NOMINATE freezes the marker at its current interpolated position and opens voting immediately", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    // speed = 50 / 90000 per ms. after 9000ms -> +5
    match = transition(match, { type: "NOMINATE" }, 9_000);
    expect(match.movement).toEqual({ status: "frozen", position: 55 });
    // 前進停止と投票開始はワンクッションなく同一アクション(NOMINATE)で起きる
    expect(match.phase).toBe("voting");
    expect(match.votingRoundId).toBe(1);

    // 凍結後は時間が進んでも位置は変わらない
    expect(getMarkerPosition(match, 999_999)).toBe(55);
  });
});

function toVoting(advancingFirst: "red" | "blue", nominateAt = 9_000): MatchState {
  let match = newMatch();
  match = transition(match, { type: "START_MATCH" }, 0);
  match = answer(match, advancingFirst, 0);
  match = transition(match, { type: "NOMINATE" }, nominateAt);
  return match;
}

describe("VOTE_RESULT — advancing side wins", () => {
  it("keeps the same advancing team and resumes advancing from the frozen position", () => {
    let match = toVoting("red");
    const frozenPosition = 55; // 9s * (50/90000) = 5 -> 50+5
    match = transition(match, { type: "VOTE_RESULT", redVotes: 5, blueVotes: 3 }, 13_000);

    expect(match.phase).toBe("challenge_writing");
    expect(match.advancingTeam).toBe("red");
    expect(match.defendingTeam).toBe("blue");
    expect(match.movement).toMatchObject({
      status: "advancing",
      startPosition: frozenPosition,
      startTime: 13_000,
      direction: 1,
    });
  });

  it("rotates the defending team's next runner after a loss", () => {
    let match = toVoting("red");
    expect(match.teams.blue.nextRunnerIndex).toBe(0);
    match = transition(match, { type: "VOTE_RESULT", redVotes: 5, blueVotes: 1 }, 13_000);
    expect(match.teams.blue.nextRunnerIndex).toBe(1);
    expect(match.teams.red.nextRunnerIndex).toBe(0);
  });
});

describe("VOTE_RESULT — a tie (defense success, both teams rewrite)", () => {
  it("moves to tie_writing with the marker frozen at the tied position, both roles cleared", () => {
    let match = toVoting("red");
    const frozenPosition = 55; // 9s * (50/90000) = 5 -> 50+5
    match = transition(match, { type: "VOTE_RESULT", redVotes: 4, blueVotes: 4 }, 13_000);

    expect(match.phase).toBe("tie_writing");
    expect(match.advancingTeam).toBeNull();
    expect(match.defendingTeam).toBeNull();
    expect(match.progress.kind).toBe("thinking");
    expect(match.movement).toEqual({ status: "frozen", position: frozenPosition });
    // 位置は保持されたまま(前進も反転もしていない)ので同じ位置のままstillに見える
    expect(getMarkerPosition(match, 999_999)).toBe(frozenPosition);
  });

  it("rotates BOTH teams' next runner so the same matchup doesn't repeat", () => {
    let match = toVoting("red");
    expect(match.teams.red.nextRunnerIndex).toBe(0);
    expect(match.teams.blue.nextRunnerIndex).toBe(0);
    match = transition(match, { type: "VOTE_RESULT", redVotes: 4, blueVotes: 4 }, 13_000);
    expect(match.teams.red.nextRunnerIndex).toBe(1);
    expect(match.teams.blue.nextRunnerIndex).toBe(1);
  });

  it("both teams can NOMINATE_FIRST again in tie_writing, starting the winner from the tied position (not center)", () => {
    let match = toVoting("red");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 4, blueVotes: 4 }, 13_000);
    const tiedPosition = 55;

    match = answer(match, "blue", 14_000);
    expect(match.advancingTeam).toBe("blue");
    expect(match.defendingTeam).toBe("red");
    expect(match.progress.kind).toBe("regular");
    expect(match.movement).toMatchObject({
      status: "advancing",
      startPosition: tiedPosition,
      startTime: 14_000,
      direction: -1, // blueは0方向へ押し返す
    });
    // 中央(50)からではなく、同数になった時点の位置(55)から再開している
    expect(getMarkerPosition(match, 14_000)).toBe(tiedPosition);
  });

  it("rejects a second NOMINATE_FIRST within the same tie_writing round", () => {
    let match = toVoting("red");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 4, blueVotes: 4 }, 13_000);
    match = answer(match, "red", 14_000);
    expect(() => transition(match, { type: "NOMINATE_FIRST", team: "blue" }, 14_000)).toThrow(
      IllegalTransitionError,
    );
  });

  it("completes a full tie_writing round back into voting", () => {
    let match = toVoting("red");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 4, blueVotes: 4 }, 13_000);
    match = answer(match, "red", 14_000);
    match = transition(match, { type: "NOMINATE" }, 15_000);
    expect(match.phase).toBe("voting");
  });
});

describe("VOTE_RESULT — defending side wins (reversal)", () => {
  it("flips the advancing team and continues from the frozen position in the opposite direction", () => {
    let match = toVoting("red");
    const frozenPosition = 55;
    match = transition(match, { type: "VOTE_RESULT", redVotes: 2, blueVotes: 5 }, 13_000);

    expect(match.phase).toBe("challenge_writing");
    // 進んでる側が入れ替わる: blueが新たな進んでる側
    expect(match.advancingTeam).toBe("blue");
    expect(match.defendingTeam).toBe("red");
    expect(match.movement).toMatchObject({
      status: "advancing",
      startPosition: frozenPosition,
      startTime: 13_000,
      direction: -1, // blueは0方向へ押し返す
    });
  });

  it("rotates the old advancing team's next runner into the new defending role", () => {
    let match = toVoting("red");
    expect(match.teams.red.nextRunnerIndex).toBe(0);
    match = transition(match, { type: "VOTE_RESULT", redVotes: 1, blueVotes: 9 }, 13_000);
    expect(match.teams.red.nextRunnerIndex).toBe(1); // 旧advancing(red)の次走者
    expect(match.teams.blue.nextRunnerIndex).toBe(0); // 新advancing(blue)は変化なし
  });

  it("supports repeated reversals swapping sides back and forth", () => {
    let match = toVoting("red");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 1, blueVotes: 9 }, 13_000); // blue advancing now
    expect(match.advancingTeam).toBe("blue");

    match = transition(match, { type: "NOMINATE" }, 14_000);
    match = transition(match, { type: "VOTE_RESULT", redVotes: 9, blueVotes: 1 }, 16_000); // red reverses back
    expect(match.advancingTeam).toBe("red");
    expect(match.defendingTeam).toBe("blue");
  });
});

describe("marker arrival at the edge", () => {
  it("右端で最後の指名と集計、確認を経て終了する", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    // red advances from 50 toward 100 at 50/90000 per ms -> reaches 100 after 90_000ms
    const beforeArrival = transition(match, { type: "NOMINATE" }, 89_000);
    expect(beforeArrival.phase).toBe("voting"); // 到達前ならNOMINATEは通常通り投票を開ける（まだfinishedではない）

    // 同じ場面から今度は実際に投票へ進める
    match = transition(match, { type: "NOMINATE" }, 10_000);
    match = transition(match, { type: "VOTE_RESULT", redVotes: 5, blueVotes: 1 }, 12_000);
    // frozen position was 50 + (10000 * 50/90000) = ~55.56, resumes advancing from there
    expect(match.phase).toBe("challenge_writing");

    // 端(100)に到達する時刻を計算し、その時点以降でチェックすると最後の指名を受けられる
    const distanceLeft = 100 - (match.movement as { startPosition: number }).startPosition;
    const speed = 50 / 90_000;
    const timeToEdge = distanceLeft / speed;
    const nowAtEdge = 12_000 + timeToEdge + 1;

    const voting = transition(match, { type: "NOMINATE" }, nowAtEdge);
    expect(voting.progress).toEqual({ kind: "last", cause: "edge" });
    const finished = confirm(close(voting, 0, 0, nowAtEdge), nowAtEdge);
    expect(finished.phase).toBe("finished");
    expect(finished.winner).toBe("red");
    expect(finished.movement).toMatchObject({ status: "frozen", position: 100 });
  });

  it("finishes with the correct winner when blue pushes the marker down to 0", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "blue", 0);
    match = transition(match, { type: "NOMINATE" }, 9_000);
    match = transition(match, { type: "VOTE_RESULT", redVotes: 1, blueVotes: 9 }, 11_000);
    expect(match.advancingTeam).toBe("blue");

    const startPosition = (match.movement as { startPosition: number }).startPosition;
    const speed = 50 / 90_000;
    const timeToEdge = startPosition / speed;
    const nowAtEdge = 11_000 + timeToEdge + 1;

    const voting = transition(match, { type: "NOMINATE" }, nowAtEdge);
    expect(voting.progress).toEqual({ kind: "last", cause: "edge" });
    const finished = confirm(close(voting, 0, 0, nowAtEdge), nowAtEdge);
    expect(finished.phase).toBe("finished");
    expect(finished.winner).toBe("blue");
    expect(finished.movement).toMatchObject({ status: "frozen", position: 0 });
  });

  it("does not allow further transitions once finished", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(match, { type: "NOMINATE" }, 90_000);
    match = confirm(close(match, 0, 0, 90_000), 90_000);
    expect(match.phase).toBe("finished");
    expect(() =>
      transition(match, { type: "VOTE_RESULT", redVotes: 0, blueVotes: 0 }, 90_001),
    ).toThrow(IllegalTransitionError);
  });
});

describe("currentWriter", () => {
  it("is null while both teams write simultaneously at match start", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    expect(currentWriter(match)).toBeNull();
  });

  it("identifies the trailing team's writer once the first team is done", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    expect(currentWriter(match)).toEqual({ team: "blue", name: "青1" });
  });

  it("identifies the defending team's next runner during challenge_writing", () => {
    let match = toVoting("red");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 5, blueVotes: 1 }, 13_000);
    expect(currentWriter(match)).toEqual({ team: "blue", name: "青2" });
  });

  it("is null while both teams rewrite simultaneously in tie_writing", () => {
    let match = toVoting("red");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 4, blueVotes: 4 }, 13_000);
    expect(currentWriter(match)).toBeNull();
  });
});

describe("currentWriters", () => {
  it("returns both teams' next runner while writing simultaneously at match start", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    expect(currentWriters(match)).toEqual([
      { team: "red", name: "赤1" },
      { team: "blue", name: "青1" },
    ]);
  });

  it("returns both teams' next runner while rewriting after a tie", () => {
    let match = toVoting("red");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 4, blueVotes: 4 }, 13_000);
    expect(currentWriters(match)).toEqual([
      { team: "red", name: "赤2" },
      { team: "blue", name: "青2" },
    ]);
  });

  it("returns a single entry once one side is done writing", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    expect(currentWriters(match)).toEqual([{ team: "blue", name: "青1" }]);
  });

  it("returns an empty array when nobody is currently expected to write", () => {
    let match = newMatch();
    expect(currentWriters(match)).toEqual([]);
  });
});

describe("currentAnswerer (今の回答者)", () => {
  it("starts as null for both teams before anyone has finished writing", () => {
    const match = newMatch();
    expect(match.currentAnswerer).toEqual({ red: null, blue: null });
  });

  it("records the champion's writer via COMPLETE_FIRST_ANSWER and the challenger's writer via NOMINATE", () => {
    let match = toVoting("red");
    expect(match.currentAnswerer).toEqual({ red: "赤1", blue: "青1" });
  });

  it("keeps the champion's currentAnswerer unchanged while they keep winning (they don't rewrite)", () => {
    let match = toVoting("red");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 5, blueVotes: 1 }, 13_000); // red wins, stays champion
    expect(match.currentAnswerer.red).toBe("赤1"); // 変わらない(答え直さない)
    match = transition(match, { type: "NOMINATE" }, 14_000); // blueの次走者(青2)が新しい挑戦回答を書く
    expect(match.currentAnswerer).toEqual({ red: "赤1", blue: "青2" });
  });

  it("updates the reversed champion's currentAnswerer to the winning challenger", () => {
    let match = toVoting("red");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 1, blueVotes: 9 }, 13_000); // blue reverses, becomes champion
    expect(match.currentAnswerer).toEqual({ red: "赤1", blue: "青1" }); // blueの回答はそのまま新チャンピオン回答に
  });

  it("通常同票では前の回答者を空にして書き直す", () => {
    let match = toVoting("red");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 4, blueVotes: 4 }, 13_000);
    expect(match.currentAnswerer).toEqual({ red: null, blue: null }); // 直前の回答者の表示を解除する

    match = answer(match, "blue", 14_000);
    expect(match.currentAnswerer).toEqual({ red: null, blue: "青2" }); // blueだけ更新される
    match = transition(match, { type: "NOMINATE" }, 15_000);
    expect(match.currentAnswerer).toEqual({ red: "赤2", blue: "青2" }); // redも書き終えて更新される
  });
});

describe("audience voting", () => {
  it("starts each voting round with an incremented round id", () => {
    let match = toVoting("red");
    expect(match.votingRoundId).toBe(1);
  });

  it("別ラウンドの締切を拒否する", () => {
    expect(() => transition(toVoting("red"), {
      type: "CLOSE_VOTING", votingRoundId: 2, redVotes: 0, blueVotes: 1,
    }, 13_000)).toThrow(IllegalTransitionError);
  });

  it("CLOSE_VOTING resolves using the current tally like a manual VOTE_RESULT (reversal case)", () => {
    let match = toVoting("red");
    match = close(match, 1, 2, 13_300);

    expect(match.phase).toBe("challenge_writing");
    expect(match.advancingTeam).toBe("blue"); // 1票 vs 2票で阻止する側(blue)が勝ち反転
  });

  it("CLOSE_VOTING with a 0-0 tally falls through to the tie rule (both teams rewrite)", () => {
    let match = toVoting("red");
    match = close(match, 0, 0, 13_000);
    expect(match.phase).toBe("tie_writing");
    expect(match.advancingTeam).toBeNull();
  });

  it("bumps the round id again on the following round", () => {
    let match = toVoting("red");
    match = close(match, 1, 0, 13_100); // advancing(red) wins, back to challenge_writing
    expect(match.votingRoundId).toBe(1);

    match = transition(match, { type: "NOMINATE" }, 14_000);
    expect(match.votingRoundId).toBe(2);
  });
});

describe("SET_TOPIC", () => {
  it("corrects the topic text", () => {
    let match = newMatch();
    match = transition(match, { type: "SET_TOPIC", topic: "修正後のお題" }, 0);
    expect(match.topic).toBe("修正後のお題");
  });

  it("rejects an empty topic", () => {
    const match = newMatch();
    expect(() =>
      transition(match, { type: "SET_TOPIC", topic: "   " }, 0),
    ).toThrow(IllegalTransitionError);
  });
});

describe("SET_QR_VISIBLE", () => {
  it("toggles qrVisible", () => {
    let match = newMatch();
    expect(match.qrVisible).toBe(true);
    match = transition(match, { type: "SET_QR_VISIBLE", visible: false }, 0);
    expect(match.qrVisible).toBe(false);
  });
});

describe("SET_SPEED_MULTIPLIER", () => {
  it("keeps the interpolated position continuous across a live speed change while advancing", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    const posBefore = getMarkerPosition(match, 9_000);

    match = transition(
      match,
      { type: "SET_SPEED_MULTIPLIER", multiplier: 5 },
      9_000,
    );
    expect(match.speedMultiplier).toBe(5);
    const posJustAfter = getMarkerPosition(match, 9_000);
    expect(posJustAfter).toBeCloseTo(posBefore, 10);

    // 5倍速なので、その後の同じ経過時間でより速く進む
    const posLater = getMarkerPosition(match, 10_000);
    expect(posLater - posJustAfter).toBeCloseTo(5 * (50 / 90_000) * 1_000, 5);
  });

  it("rejects a non-positive multiplier", () => {
    const match = newMatch();
    expect(() =>
      transition(match, { type: "SET_SPEED_MULTIPLIER", multiplier: 0 }, 0),
    ).toThrow(IllegalTransitionError);
  });

  it("速度変更に合わせて次の期限（nextArrivalTime）を更新する", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    const arrivalAt1x = nextArrivalTime(match)!;

    match = transition(
      match,
      { type: "SET_SPEED_MULTIPLIER", multiplier: 10 },
      0,
    );
    const arrivalAt10x = nextArrivalTime(match)!;
    expect(arrivalAt10x).toBeLessThan(arrivalAt1x);
  });
});

describe("CORRECT_MARKER_POSITION", () => {
  it("updates a frozen marker's position directly", () => {
    let match = toVoting("red");
    match = transition(
      match,
      { type: "CORRECT_MARKER_POSITION", position: 70 },
      13_000,
    );
    expect(match.movement).toEqual({ status: "frozen", position: 70 });
  });

  it("rebases an advancing marker so its position stays continuous going forward", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(
      match,
      { type: "CORRECT_MARKER_POSITION", position: 80 },
      9_000,
    );
    expect(getMarkerPosition(match, 9_000)).toBeCloseTo(80, 10);
    expect(getMarkerPosition(match, 10_000)).toBeGreaterThan(80);
  });

  it("範囲外を端に丸めてラスト1答を残す", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(
      match,
      { type: "CORRECT_MARKER_POSITION", position: 999 },
      9_000,
    );
    expect(match.progress).toEqual({ kind: "last", cause: "edge" });
    expect(match.winner).toBeNull();
  });

  it("rejects correction while idle (no marker has moved yet)", () => {
    let match = newMatch();
    match = transition(match, { type: "START_MATCH" }, 0);
    expect(() =>
      transition(match, { type: "CORRECT_MARKER_POSITION", position: 60 }, 0),
    ).toThrow(IllegalTransitionError);
  });
});

describe("RESET_MATCH", () => {
  it("returns to setup while preserving teams, topic, config, and votingRoundId", () => {
    let match = toVoting("red");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 5, blueVotes: 1 }, 13_000);
    const roundIdBeforeReset = match.votingRoundId;

    match = transition(match, { type: "RESET_MATCH" }, 20_000);

    expect(match.phase).toBe("setup");
    expect(match.movement).toEqual({ status: "idle" });
    expect(match.advancingTeam).toBeNull();
    expect(match.defendingTeam).toBeNull();
    expect(match.progress.kind).toBe("inactive");
    expect(match.winner).toBeNull();
    expect(match.currentAnswerer).toEqual({ red: null, blue: null });
    expect(match.teams.red.nextRunnerIndex).toBe(0);
    expect(match.teams.blue.nextRunnerIndex).toBe(0);
    expect(match.teams.red.name).toBe("赤チーム");
    expect(match.topic).toBe("テストのお題");
    expect(match.config).toEqual(CONFIG);
    // votingRoundIdはリセットしない: DO側の投票dedupが直前のラウンドを覚えているため、
    // 0に戻すと直前ラウンドの投票者が二重投票できてしまう。
    expect(match.votingRoundId).toBe(roundIdBeforeReset);
  });

  it("allows a fresh START_MATCH after reset", () => {
    let match = toVoting("red");
    match = transition(match, { type: "RESET_MATCH" }, 20_000);
    match = transition(match, { type: "START_MATCH" }, 20_000);
    expect(match.phase).toBe("initial_writing");
  });
});

describe("NEW_MATCH", () => {
  it("replaces teams/topic/config with a fresh setup state, but keeps votingRoundId", () => {
    let match = toVoting("red");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 5, blueVotes: 1 }, 13_000);
    const roundIdBeforeNewMatch = match.votingRoundId;
    expect(roundIdBeforeNewMatch).toBeGreaterThan(0);

    const newConfig = { laneLength: 100, centerToEdgeMs: 30_000, matchTimeLimitMs: null };
    match = transition(
      match,
      {
        type: "NEW_MATCH",
        config: newConfig,
        red: { name: "新赤チーム", members: ["新赤1"] },
        blue: { name: "新青チーム", members: ["新青1"] },
        topic: "次のお題",
      },
      20_000,
    );

    expect(match.phase).toBe("setup");
    expect(match.config).toEqual(newConfig);
    expect(match.teams.red.name).toBe("新赤チーム");
    expect(match.teams.red.members).toEqual(["新赤1"]);
    expect(match.teams.blue.name).toBe("新青チーム");
    expect(match.topic).toBe("次のお題");
    expect(match.movement).toEqual({ status: "idle" });
    expect(match.winner).toBeNull();
    // votingRoundIdは0に戻さない: 直前の試合と同じmatchId(DOルーム)を使い回すため、
    // 0から採番し直すと観客側のlocalStorage記録と衝突し、次の試合の投票が
    // 「投票済み」と誤認識されてしまう(RESET_MATCHと同じ理由)。
    expect(match.votingRoundId).toBe(roundIdBeforeNewMatch);
  });

  it("allows a fresh START_MATCH after NEW_MATCH", () => {
    let match = toVoting("red");
    match = transition(
      match,
      {
        type: "NEW_MATCH",
        config: CONFIG,
        red: { name: "赤チーム", members: ["赤1", "赤2", "赤3"] },
        blue: { name: "青チーム", members: ["青1", "青2", "青3"] },
        topic: "テストのお題",
      },
      20_000,
    );
    match = transition(match, { type: "START_MATCH" }, 20_000);
    expect(match.phase).toBe("initial_writing");
  });
});

function newTlMatch(matchTimeLimitMs: number): MatchState {
  return createMatch(
    { laneLength: 100, centerToEdgeMs: 90_000, matchTimeLimitMs },
    { name: "赤チーム", members: ["赤1"] },
    { name: "青チーム", members: ["青1"] },
    "テストのお題",
  );
}

describe("match time limit", () => {
  it("grants a last answer past expiry (NOMINATE always succeeds), then waits for MC confirmation", () => {
    let match = newTlMatch(20_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    // speed = 50/90000 per ms; at t=20000 position = 50 + 20000*(50/90000) ≈ 61.11 (budget already exhausted)
    match = transition(match, { type: "NOMINATE" }, 20_000);
    expect(match.phase).toBe("voting"); // NOMINATE was honored despite time being up ("last answer")

    // red (already the lane leader) wins the vote outright: no reversal, stable state, so this is
    // the checkpoint where the result is proposed to the MC.
    const finished = confirm(transition(match, { type: "VOTE_RESULT", redVotes: 5, blueVotes: 1 }, 20_000), 20_000);
    expect(finished.phase).toBe("finished");
    expect(finished.winner).toBe("red");
    expect(finished.matchEndReason).toBe("time_limit");
    expect(finished.movement.status).toBe("frozen");
  });

  it("resolves correctly even after a very long voting deliberation, since voting itself never consumes budget", () => {
    let match = newTlMatch(5_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(match, { type: "NOMINATE" }, 5_000); // exhausts the budget exactly, freezes at 52.78
    expect(match.phase).toBe("voting");
    // a long audience deliberation before CLOSE_VOTING must not matter: voting doesn't consume budget
    const finished = confirm(close(match, 0, 0, 999_000), 999_000);
    expect(finished.phase).toBe("finished");
    expect(finished.matchEndReason).toBe("time_limit");
  });

  it("複数回の延長で中央を越えたらラスト1答になり、確定で終わる", () => {
    let match = newTlMatch(10_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(match, { type: "NOMINATE" }, 9_000); // frozen at 55, budget not yet exhausted (1000ms left)

    // blue wins the vote (reversal): blue becomes advancingTeam, resuming from 55 toward 0.
    // Not exhausted yet, so this round doesn't even reach the stability check.
    match = transition(match, { type: "VOTE_RESULT", redVotes: 1, blueVotes: 9 }, 9_000);
    expect(match.phase).toBe("challenge_writing");
    expect(match.advancingTeam).toBe("blue");

    // by t=10_000 blue has only pulled the marker back to ~54.44 — still on red's side of
    // center — and budget is now exhausted exactly here.
    // 満了と同時に赤の次走者を指名できる。青がまだ劣勢なので延長投票になり、青の得票勝ちで押し返しが続く。
    match = transition(match, { type: "NOMINATE" }, 10_000); // frozen at 54.44
    expect(match.phase).toBe("voting");
    expect(match.progress).toEqual({ kind: "overtime", comebackTeam: "blue" });
    match = transition(match, { type: "VOTE_RESULT", redVotes: 1, blueVotes: 5 }, 10_000);
    expect(match.phase).toBe("challenge_writing"); // not finished: blue is still lane-behind red
    expect(match.advancingTeam).toBe("blue");

    // blue keeps pushing and eventually crosses center (at t≈18_000). red's writer nominates
    // again before blue takes the lead and loses again.
    match = transition(match, { type: "NOMINATE" }, 15_000);
    expect(match.phase).toBe("voting");
    match = transition(match, { type: "VOTE_RESULT", redVotes: 1, blueVotes: 5 }, 15_000);
    const last = checkTimers(match, 20_000);
    expect(last).toMatchObject({ phase: "challenge_writing", progress: { kind: "last", cause: "time" }, winner: null });
    expect(getMarkerPosition(last, 20_000)).toBeLessThan(50);
    const vote = transition(last, { type: "NOMINATE" }, 20_000);
    const decision = transition(vote, { type: "VOTE_RESULT", redVotes: 1, blueVotes: 5 }, 20_000);
    expect(decision.progress).toMatchObject({ kind: "decision", result: "blue" });
    const finished = confirm(decision, 20_000);
    expect(finished.phase).toBe("finished");
    expect(finished.matchEndReason).toBe("time_limit");
    expect(finished.winner).toBe("blue");
  });

  it("waits for MC confirmation on an exhausted tie, crediting whichever side occupies more of the lane (nobody is actively contesting it)", () => {
    let match = newTlMatch(5_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(match, { type: "NOMINATE" }, 6_000); // frozen at 52.78, budget exhausted
    const finished = confirm(transition(match, { type: "VOTE_RESULT", redVotes: 3, blueVotes: 3 }, 6_000), 6_000);
    expect(finished.phase).toBe("finished");
    expect(finished.matchEndReason).toBe("time_limit");
    expect(finished.winner).toBe("red");
    expect(finished.movement).toMatchObject({ status: "frozen" });
  });

  it("遅延で端を過ぎても最初の中央越えの位置でラスト1答になる", () => {
    let match = newTlMatch(1_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(match, { type: "NOMINATE" }, 9_000); // frozen at expiry, well past the 1000ms budget
    // blue wins the vote (reversal), still a comeback (position > center) so time_limit doesn't fire here
    match = transition(match, { type: "VOTE_RESULT", redVotes: 1, blueVotes: 9 }, 9_000);
    expect(match.phase).toBe("challenge_writing");
    const last = transition(match, { type: "SET_TOPIC", topic: "確認" }, 9_000 + 55 * 1_800);
    expect(last).toMatchObject({ topic: "確認", progress: { kind: "last", cause: "time" }, winner: null });
    expect(last.phase).not.toBe("finished");
    expect(getMarkerPosition(last, 999_999)).toBeGreaterThan(49);
    expect(getMarkerPosition(last, 999_999)).toBeLessThan(50);
  });

  it("clears matchStartTime, matchEndReason and the consumed budget on RESET_MATCH, and restarts the clock on the next START_MATCH", () => {
    let match = newTlMatch(5_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(match, { type: "RESET_MATCH" }, 100);
    expect(match.matchStartTime).toBeNull();
    expect(match.matchEndReason).toBeNull();
    expect(match.timeLimitElapsedMs).toBe(0);

    match = transition(match, { type: "START_MATCH" }, 9_000);
    expect(match.matchStartTime).toBe(9_000);
    expect(matchTimeLimitRemainingMs(match, 9_000)).toBe(5_000);
  });

  it("resets matchStartTime, matchEndReason and the consumed budget for the fresh match on NEW_MATCH", () => {
    let match = newTlMatch(5_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(
      match,
      {
        type: "NEW_MATCH",
        config: { laneLength: 100, centerToEdgeMs: 90_000, matchTimeLimitMs: 5_000 },
        red: { name: "新赤", members: ["a"] },
        blue: { name: "新青", members: ["b"] },
        topic: "次のお題",
      },
      100,
    );
    expect(match.matchStartTime).toBeNull();
    expect(match.matchEndReason).toBeNull();
    expect(matchTimeLimitRemainingMs(match, 100)).toBe(5_000);
  });
});

describe("time limit budget survives startTime rebases", () => {
  it("SET_SPEED_MULTIPLIER folds the in-flight advancing segment instead of refunding it", () => {
    let match = newTlMatch(20_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    expect(matchTimeLimitRemainingMs(match, 10_000)).toBe(10_000); // 10s consumed so far

    match = transition(match, { type: "SET_SPEED_MULTIPLIER", multiplier: 5 }, 10_000);
    // immediately after the rebase, the consumed total must be unchanged (not reset to 0)
    expect(matchTimeLimitRemainingMs(match, 10_000)).toBe(10_000);
    // 2s further after the rebase: 10s (pre-rebase) + 2s (post-rebase) = 12s consumed, 8s left —
    // NOT 18s left, which is what an unfolded rebase would silently refund.
    expect(matchTimeLimitRemainingMs(match, 12_000)).toBe(8_000);
  });

  it("CORRECT_MARKER_POSITION folds the in-flight advancing segment instead of refunding it", () => {
    let match = newTlMatch(20_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(match, { type: "CORRECT_MARKER_POSITION", position: 80 }, 7_000);
    expect(matchTimeLimitRemainingMs(match, 7_000)).toBe(13_000);
    expect(matchTimeLimitRemainingMs(match, 9_000)).toBe(11_000);
  });
});

describe("matchTimeLimitRemainingMs", () => {
  it("is null when there is no configured time limit", () => {
    const started = transition(newMatch(), { type: "START_MATCH" }, 0); // CONFIG has matchTimeLimitMs: null
    expect(matchTimeLimitRemainingMs(started, 100)).toBeNull();
  });

  it("is the full budget, statically, before the match starts", () => {
    const match = newTlMatch(5_000); // still in setup
    expect(matchTimeLimitRemainingMs(match, 0)).toBe(5_000);
    expect(matchTimeLimitRemainingMs(match, 999_999)).toBe(5_000);
  });

  it("is static while paused (frozen during voting), regardless of how much wall-clock time passes", () => {
    let match = newTlMatch(5_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(match, { type: "NOMINATE" }, 1_000);
    expect(matchTimeLimitRemainingMs(match, 1_000)).toBe(4_000);
    expect(matchTimeLimitRemainingMs(match, 500_000)).toBe(4_000);
  });

  it("ticks down in real time while advancing", () => {
    let match = newTlMatch(5_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    expect(matchTimeLimitRemainingMs(match, 0)).toBe(5_000);
    expect(matchTimeLimitRemainingMs(match, 2_000)).toBe(3_000);
  });

  it("clamps at 0 rather than going negative once advancing runs well past the budget", () => {
    let match = newTlMatch(5_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    expect(matchTimeLimitRemainingMs(match, 999_999)).toBe(0);
  });
});

describe("nextWakeTime", () => {
  it("端より先に時間切れを予約する", () => {
    let match = newTlMatch(5_000); // time limit far earlier than arrival at the edge (~90s)
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    expect(nextWakeTime(match)).toBe(5_000);
    expect(nextWakeTime(match)).not.toBeNull();
  });

  it("returns null while frozen (voting), even with an exhausted time limit", () => {
    let match = newTlMatch(5_000);
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(match, { type: "NOMINATE" }, 6_000); // budget exhausted, but frozen (voting)
    expect(match.phase).toBe("voting");
    expect(nextWakeTime(match)).toBeNull();
  });

  it("returns null while idle (setup, not yet started)", () => {
    const idleMatch = newTlMatch(5_000);
    expect(nextWakeTime(idleMatch)).toBeNull();
  });

  it("returns null once the match has finished via marker arrival while a time limit was configured", () => {
    let match = newTlMatch(200_000); // time limit far later than arrival at the edge (~90s)
    match = transition(match, { type: "START_MATCH" }, 0);
    match = answer(match, "red", 0);
    match = transition(match, { type: "NOMINATE" }, 90_000); // reaches the edge (100)
    match = confirm(close(match, 0, 0, 90_000), 90_000);
    expect(match.phase).toBe("finished");
    expect(match.matchEndReason).toBe("arrival");
    expect(nextWakeTime(match)).toBeNull();
  });
});

describe.each(["red", "blue"] as const)("ラスト1答と延長（先答 %s）", (team) => {
  const other = team === "red" ? "blue" : "red";
  const win = (winner: "red" | "blue") => ({
    type: "VOTE_RESULT", redVotes: Number(winner === "red"), blueVotes: Number(winner === "blue"),
  } as const);
  function start(limit: number | null) {
    const config = { ...CONFIG, matchTimeLimitMs: limit, centerToEdgeMs: 50_000 };
    return transition({ ...newMatch(), config }, { type: "START_MATCH" }, 0);
  }
  const nominate = { type: "NOMINATE" } as const;

  // 先答側が4秒進み、通常投票で反転するか、同票後に相手が先答して中央へ戻す。
  const position = (lead: number) => team === "red" ? 50 + lead : 50 - lead;
  function comeback(limit = 6000, tie = false, audience = false) {
    const vote = transition(answer(start(limit), team, 0), nominate, 4000);
    const result = tie ? { type: "VOTE_RESULT", redVotes: 0, blueVotes: 0 } as const : win(other);
    const next = audience ? close(vote, result.redVotes, result.blueVotes, 4000) : transition(vote, result, 4000);
    return tie ? answer(next, other, 4000) : next;
  }

  it.each([[false, false], [false, true], [true, false], [true, true]])(
    "押し返し中の満了では同じ軌道のまま延長する（同票後 %s、観客票 %s）", (tie, audience) => {
      const moving = comeback(6000, tie, audience);
      const before = structuredClone(moving);
      expect(moving.phase).toBe(tie ? "tie_writing" : "challenge_writing");
      expect(moving.progress.kind).toBe("regular");
      expect(laneLeader(moving)).toBeNull();
      expect(nextBoundary(moving)).toEqual({ kind: "time", atMs: 6000 });
      expect(checkTimers(moving, 5999)).toBe(moving);
      expect(matchTimeLimitRemainingMs(moving, 5999)).toBe(1);
      expect(getMarkerPosition(moving, 5999)).toBeCloseTo(position(2.001), 9);
      const overtime = checkTimers(moving, 6000);
      expect(moving).toEqual(before);
      expect(overtime).not.toBe(moving);
      expect(overtime).toEqual({
        ...before, phase: "challenge_writing", timeLimitElapsedMs: 6000,
        progress: { kind: "overtime", comebackTeam: other },
      });
      validateMatch(overtime, 6000);
      expect(activeTimerStart(overtime)).toBeNull();
      expect(allowedResults(overtime)).toEqual([]);
      expect(nextBoundary(overtime)).toEqual({ kind: "cross", atMs: 8001 });
      for (const at of [6000, 6001, 7000, 8000]) {
        expect(checkTimers(overtime, at)).toBe(overtime);
        expect(getMarkerPosition(overtime, at)).toBeCloseTo(position((8000 - at) / 1000), 9);
        expect(matchTimeLimitRemainingMs(overtime, at)).toBe(0);
      }
    },
  );

  it("遅れても満了と中央越えを順に処理し、操作より先に反映する", () => {
    const moving = comeback();
    const overtime = checkTimers(moving, 6000);
    const last = checkTimers(overtime, 8001);
    expect(last).toMatchObject({ progress: { kind: "last", cause: "time" }, winner: null,
      movement: { status: "frozen", position: position(-0.001) } });
    expect(nextWakeTime(last)).toBeNull();
    for (const at of [6000, 6001, 7000, 8000, 8001, 999_999]) {
      const direct = checkTimers(moving, at);
      expect(direct).toEqual(at < 8001 ? overtime : last);
      expect(checkTimers(direct, at)).toBe(direct);
      expect(transition(moving, { type: "SET_TOPIC", topic: "訂正" }, at)).toEqual({ ...direct, topic: "訂正" });
    }
    const fast = transition(moving, { type: "SET_SPEED_MULTIPLIER", multiplier: 2 }, 7000);
    expect(getMarkerPosition(fast, 7000)).toBe(position(1));
    expect(fast.timeLimitElapsedMs).toBe(6000);
    expect(matchTimeLimitRemainingMs(fast, 7501)).toBe(0);
    expect(nextWakeTime(fast)).toBe(7501);
  });

  it("満了前に変えた速度のまま延長に入り、通常前進の消費を一度だけ計上する", () => {
    const fast = transition(comeback(), { type: "SET_SPEED_MULTIPLIER", multiplier: 2 }, 5000);
    expect(fast.timeLimitElapsedMs).toBe(5000);
    expect(nextWakeTime(fast)).toBe(6000);
    const overtime = checkTimers(fast, 6000);
    expect(overtime.speedMultiplier).toBe(2);
    expect(overtime.timeLimitElapsedMs).toBe(6000);
    expect(getMarkerPosition(overtime, 6000)).toBe(position(1));
    expect(getMarkerPosition(overtime, 6250)).toBe(position(0.5));
    expect(nextBoundary(overtime)).toEqual({ kind: "cross", atMs: 6501 });
  });

  it.each([5999, 6000, 7000, 8000, 8001, 999_999])("指名とタイマーの先着順で投票が変わらない（%i ms）", at => {
    const moving = comeback();
    const vote = transition(moving, nominate, at);
    expect(vote).toEqual(transition(checkTimers(moving, at), nominate, at));
    expect(vote.phase).toBe("voting");
    expect(vote.votingRoundId).toBe(moving.votingRoundId + 1);
    expect(checkTimers(vote, 1_000_000)).toBe(vote);
    expect(getMarkerPosition(vote, at)).toBeCloseTo(position((8000 - Math.min(at, 8001)) / 1000), 9);
    if (at < 6000) {
      expect(vote.progress.kind).toBe("regular");
      return;
    }
    if (at > 8000) {
      expect(vote.progress).toEqual({ kind: "last", cause: "time" });
      expect(transition(vote, win(team), at).progress).toEqual({ kind: "overtime", comebackTeam: team });
    } else {
      expect(vote.progress).toEqual({ kind: "overtime", comebackTeam: other });
      expect(allowedResults(transition(vote, win(team), at))).toEqual([team]);
      const result = transition(vote, win(other), at);
      if (at === 8000) expect(allowedResults(result)).toEqual([other]);
      else expect(result.progress).toEqual(vote.progress);
    }
    const decision = close(vote, 0, 0, at);
    const leader = laneLeader(vote);
    expect(allowedResults(decision)).toEqual([leader ?? "draw"]);
    expect(checkTimers(decision, 1_000_000)).toBe(decision);
    expect(() => transition(decision, { type: "CONFIRM_MATCH_RESULT", result: leader ?? "draw",
      decisionId: vote.decisionId }, at)).toThrow(IllegalTransitionError);
    const end = confirm(decision, at);
    expect(end.winner).toBe(leader);
    expect(end.matchEndReason).toBe("time_limit");
    expect(checkTimers(end, 1_000_000)).toBe(end);
  });

  it.each([8000, 8001])("通常時間内に中央に着くか越えたら満了で最後の投票を残す（%i ms）", limit => {
    const last = checkTimers(comeback(limit), 999_999);
    expect(last.progress).toEqual({ kind: "last", cause: "time" });
    expect(getMarkerPosition(last, limit)).toBe(position((8000 - limit) / 1000));
    const vote = transition(last, nominate, 999_999);
    expect(vote.progress).toEqual(last.progress);
    expect(allowedResults(close(vote, 0, 0, 999_999))).toEqual([limit === 8000 ? "draw" : other]);
  });

  it("満了前は補正後の軌道で優劣を判定し、同時なら満了を先に処理する", () => {
    const correct = (lead: number) => ({ type: "CORRECT_MARKER_POSITION", position: position(lead) } as const);
    const moving = answer(start(6000), team, 0);
    const corrected = transition(moving, correct(-3), 5000);
    const overtime = checkTimers(corrected, 6000);
    expect(overtime.progress).toEqual({ kind: "overtime", comebackTeam: team });
    expect(getMarkerPosition(overtime, 6000)).toBe(position(-2));
    expect(checkTimers(transition(comeback(), correct(-1), 5000), 6000).progress.kind).toBe("last");
    expect(transition(moving, correct(-3), 6000).progress).toEqual({ kind: "last", cause: "time" });
    expect(transition(comeback(), correct(1), 6000).progress.kind).toBe("overtime");
    expect(transition(comeback(), correct(-1), 6000).progress.kind).toBe("last");
  });

  it("指名と発表完了を分け、誤操作・旧イベントを拒否する", () => {
    const thinking = start(5000);
    const first = { type: "NOMINATE_FIRST", team } as const;
    const complete = { type: "COMPLETE_FIRST_ANSWER" } as const;
    const presenting = transition(thinking, first, 1000);
    expect(checkTimers(presenting, 99_000)).toBe(presenting);
    expect(matchTimeLimitRemainingMs(presenting, 99_000)).toBe(4000);
    expect(nextWakeTime(presenting)).toBeNull();
    expect(currentWriters(presenting).map(w => w.team)).toEqual([other]);
    const moving = transition(presenting, complete, 99_000);
    expect(nextWakeTime(moving)).toBe(103_000);
    for (const [state, event] of [[thinking, complete], [thinking, { type: "FIRST_DONE", team }],
      [thinking, { ...first, team: "bad" }], [presenting, first], [presenting, nominate],
      [moving, complete], [moving, { type: "CLOSE_VOTING", votingRoundId: 0, redVotes: 0, blueVotes: 0 }]] as const) {
      expect(() => transition(state, event as Parameters<typeof transition>[1], 1000)).toThrow(IllegalTransitionError);
    }
  });

  it.each([false, true])("思考中の時間切れで単独裁定と追加指名を排他にする（同票後 %s）", (tie) => {
    let state = start(5000);
    if (tie) state = close(transition(answer(state, team, 0), nominate, 1000), 0, 0, 1000);
    expect(checkTimers(state, 4999)).toBe(state);
    const lastChoose = checkTimers(state, 5000);
    expect(lastChoose.progress.kind).toBe("lastChoose");
    const presenting = transition(lastChoose, { type: "NOMINATE_FIRST", team }, 5000);
    expect(presenting.progress).toEqual({ kind: "presenting", team, expired: true });
    const solo = answer(state, team, 5000);
    for (const stopped of [lastChoose, presenting, solo]) expect(checkTimers(stopped, 99_000)).toBe(stopped);
    expect(currentWriters(solo)).toEqual([]);
    expect(solo.progress).toEqual({ kind: "lastAnswered", team });
    expect(solo.votingRoundId).toBe(Number(tie));
    expect(allowedResults(solo)).toEqual(["red", "blue", "draw"]);
    const voting = transition(solo, nominate, 6000);
    expect(voting.votingRoundId).toBe(solo.votingRoundId + 1);
    const decision = close(voting, 0, 0, 7000);
    expect(allowedResults(decision)).toEqual([tie ? team : "draw"]);
    expect(transition(voting, win(other), 7000).progress.kind).toBe(tie ? "overtime" : "decision");
    for (const result of allowedResults(solo)) {
      const event = { type: "CONFIRM_MATCH_RESULT", result, decisionId: solo.decisionId } as const;
      const end = transition(solo, event, 6100);
      expect(end.winner).toBe(result === "draw" ? null : result);
      for (const invalid of [voting, decision, end, transition(end, { type: "RESET_MATCH" }, 8000)]) {
        expect(() => transition(invalid, event, 8000)).toThrow(IllegalTransitionError);
      }
    }
    expect(() => transition(decision, {
      type: "CONFIRM_MATCH_RESULT", decisionId: decision.decisionId, result: other,
    }, 8000)).toThrow(IllegalTransitionError);
  });

  it.each([null, 50_001, 50_000, 49_999])("最初の境界でだけ止まり、内向きに再開できる（%s）", (limit) => {
    const moving = answer(start(limit), team, 0);
    const last = checkTimers(moving, 999_000);
    let cause = "edge";
    if (limit === 50_000) cause = "both";
    if (limit === 49_999) cause = "time";
    expect(last.progress).toEqual({ kind: "last", cause });
    expect(matchTimeLimitRemainingMs(last, 999_000)).toBe(limit === null ? null : Math.max(0, limit - 50_000));
    expect(nextWakeTime(last)).toBeNull();
    expect(checkTimers(last, 1_000_000)).toBe(last);
    const voting = transition(moving, nominate, 999_000);
    expect(voting.progress).toEqual(last.progress);
    for (const decision of [transition(voting, win(team), 999_000), close(voting, 0, 0, 999_000)]) {
      expect(allowedResults(decision)).toEqual([team]);
      expect(decision.teams).toEqual(voting.teams);
      expect(confirm(decision, 999_000).matchEndReason).toBe(cause === "edge" ? "arrival" : "time_limit");
    }
    const back = transition(voting, win(other), 999_000);
    expect(back.advancingTeam).toBe(other);
    expect(back.movement).toMatchObject({ status: "advancing", direction: team === "red" ? -1 : 1 });
    expect(back.progress.kind).toBe(cause === "edge" ? "regular" : "overtime");
    expect(checkTimers(back, 999_000)).toBe(back);
  });

  it("中央一致ではまだ指名でき、最初に越えたmsでラスト1答になる", () => {
    const voting = transition(answer(start(5000), team, 0), nominate, 5000);
    const overtime = transition(voting, win(other), 6000);
    expect(nextWakeTime(overtime)).toBe(11_001);
    expect(checkTimers(overtime, 11_000)).toBe(overtime);
    expect(getMarkerPosition(overtime, 11_000)).toBe(50);
    for (const at of [10_999, 11_000]) {
      const vote = transition(overtime, nominate, at);
      expect(allowedResults(close(vote, 0, 0, at))).toEqual([at === 11_000 ? "draw" : team]);
      expect(allowedResults(transition(vote, win(team), at))).toEqual([team]);
      expect(transition(vote, win(other), at).progress.kind).toBe(at === 11_000 ? "decision" : "overtime");
    }
    const vote = transition(overtime, nominate, 11_001);
    expect(vote).toMatchObject({ phase: "voting", progress: { kind: "last", cause: "time" },
      votingRoundId: overtime.votingRoundId + 1 });
    for (const decision of [close(vote, 0, 0, 12_000), transition(vote, win(other), 12_000)]) {
      expect(decision.progress).toMatchObject({ kind: "decision", result: other });
    }
    const back = transition(vote, win(team), 12_000);
    expect(back.progress).toEqual({ kind: "overtime", comebackTeam: team });
    expect(nextWakeTime(back)).toBe(12_002);
    expect(checkTimers(back, 12_002).progress.kind).toBe("last");
    for (const at of [11_001, 11_002, 999_999]) {
      expect(checkTimers(overtime, at)).toMatchObject({
        phase: "challenge_writing", winner: null, progress: { kind: "last", cause: "time" },
      });
    }
    const end = checkTimers(overtime, 999_999);
    expect(getMarkerPosition(end, 999_999)).toBeCloseTo(team === "red" ? 49.999 : 50.001, 9);
    const fast = transition(overtime, { type: "SET_SPEED_MULTIPLIER", multiplier: 100_000 }, 6000);
    expect(checkTimers(fast, 6001).progress).toEqual({ kind: "last", cause: "time" });
    expect(nextWakeTime(transition(overtime, { type: "SET_SPEED_MULTIPLIER", multiplier: 3 }, 6000))).toBe(7667);
  });

  it("両端・同票後・時間切れ後も補正でき、投票中は番号を保持する", () => {
    const correct = (position: number) => ({ type: "CORRECT_MARKER_POSITION", position } as const);
    const moving = answer(start(5000), team, 0);
    const edge = team === "red" ? 100 : 0;
    expect(transition(moving, correct(100 - edge), 500).movement.status).toBe("advancing");
    const vote = transition(moving, nominate, 1000);
    const corrected = transition(vote, correct(edge), 2000);
    expect(corrected.progress).toEqual({ kind: "last", cause: "edge" });
    expect(corrected.votingRoundId).toBe(vote.votingRoundId);
    const tied = transition(vote, { type: "VOTE_RESULT", redVotes: 1, blueVotes: 1 }, 2000);
    for (const state of [tied, checkTimers(moving, 5000), checkTimers(tied, 6000)]) {
      expect(getMarkerPosition(transition(state, correct(20), 3000), 3000)).toBe(20);
    }
  });
});

it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("不正な手入力票数を拒否する（%s）", (n) => {
  for (const red of [false, true]) {
    const event = { type: "VOTE_RESULT", redVotes: red ? n : 0, blueVotes: red ? 0 : n } as const;
    expect(() => transition(toVoting("red"), event, 9000)).toThrow(IllegalTransitionError);
  }
});

it("端の補正を取り消すと元の投票・通常前進に戻り、延長の中央越えはラスト1答になる", () => {
  const moving = answer(transition(newTlMatch(120_000), { type: "START_MATCH" }, 0), "red", 0);
  const correct = (position: number) => ({ type: "CORRECT_MARKER_POSITION", position } as const);
  const edge = transition(moving, correct(100), 1000);
  const resumed = transition(edge, correct(55), 5000);
  expect(resumed.movement).toMatchObject({ status: "advancing", startTime: 5000, startPosition: 55 });
  expect(resumed.timeLimitElapsedMs).toBe(1000);
  const voting = transition(edge, { type: "NOMINATE" }, 2000);
  expect(transition(voting, correct(90), 5000).progress.kind).toBe("regular");
  const timed = { ...moving, config: { ...moving.config, matchTimeLimitMs: 9000 } };
  const last = transition(timed, { type: "NOMINATE" }, 9000);
  const overtime = transition(last, { type: "VOTE_RESULT", redVotes: 0, blueVotes: 1 }, 9000);
  expect(transition(overtime, correct(50), 9001).phase).toBe("challenge_writing");
  expect(transition(overtime, correct(49), 9001)).toMatchObject({
    phase: "challenge_writing", movement: { status: "frozen", position: 49 }, progress: { kind: "last", cause: "time" },
  });
});

it("人数差があっても連続同票時は各チームの人数で走者を巡回する", () => {
  let state = transition(createMatch(CONFIG, { name: "赤", members: ["赤1"] },
    { name: "青", members: ["青1", "青2"] }, "お題"), { type: "START_MATCH" }, 0);
  for (let round = 1; round <= 3; round++) {
    const voting = transition(answer(state, "blue", round), { type: "NOMINATE" }, round);
    state = close(voting, 0, 0, round);
    expect(state.votingRoundId).toBe(round);
    expect(state.teams.red.nextRunnerIndex).toBe(0);
    expect(state.teams.blue.nextRunnerIndex).toBe(round % 2);
    expect(state.currentAnswerer).toEqual({ red: null, blue: null });
  }
});

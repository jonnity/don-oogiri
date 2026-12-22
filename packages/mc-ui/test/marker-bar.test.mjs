import assert from "node:assert/strict";
import test from "node:test";
import { checkTimers, createMatch, nextBoundary, transition } from "@don-oogiri/engine";
import { describeStatus, secondsToStop } from "../src/MarkerBar.tsx";

const config = { laneLength: 100, centerToEdgeMs: 50_000, matchTimeLimitMs: 5000 };
const red = { name: "赤", members: ["赤1", "赤2"] };
const blue = { name: "青", members: ["青1", "青2"] };
const status = (state, now) => describeStatus(state, secondsToStop(state, now));

function regular(first = "red", settings = config) {
  let s = transition(createMatch(settings, red, blue, "お題"), { type: "START_MATCH" }, 0);
  s = transition(s, { type: "NOMINATE_FIRST", team: first }, 0);
  return transition(s, { type: "COMPLETE_FIRST_ANSWER" }, 0);
}

/**
 * 時間切れ（5000ms）→最後の投票で逆転側が勝ち、中央へ押し返す延長（10000ms開始）。
 * comeback="blue": 赤が55で時間切れ、青が direction=-1 で中央へ。
 * comeback="red": 青が45で時間切れ、赤が direction=+1 で中央へ。
 */
function overtime(comeback = "blue") {
  let s = checkTimers(regular(comeback === "blue" ? "red" : "blue"), 5000);
  s = transition(s, { type: "NOMINATE" }, 6000);
  const votes = comeback === "blue" ? { redVotes: 0, blueVotes: 1 } : { redVotes: 1, blueVotes: 0 };
  s = transition(s, { type: "VOTE_RESULT", ...votes }, 10_000);
  assert.equal(s.progress.kind, "overtime");
  assert.equal(s.movement.status, "advancing");
  assert.equal(s.advancingTeam, comeback);
  return s;
}

test("通常の前進中は今までどおり「端まで」", () => {
  const s = regular();
  assert.equal(status(s, 0), "🔴進行中（端まで50.0秒）");
  assert.equal(status(s, 1000), "🔴進行中（端まで49.0秒）");
  assert.equal(describeStatus(s), "🔴進行中");
});

test("通常投票で反転して延長に直行すると、中央越えまでの秒数が0.0でも越えるまでは前進する", () => {
  const moving = regular("red", { ...config, matchTimeLimitMs: 6000 });
  const vote = transition(moving, { type: "NOMINATE" }, 4000);
  const back = transition(vote, { type: "VOTE_RESULT", redVotes: 0, blueVotes: 1 }, 4000);
  assert.equal(status(back, 5999), "🔵進行中（端まで52.0秒）");
  const direct = checkTimers(back, 6000);
  for (const [now, seconds, label] of [
    [6000, 2.001, "2.0"], [7000, 1.001, "1.0"], [7950, 0.051, "0.1"],
    [7952, 0.049, "0.0"], [8000, 0.001, "0.0"],
  ]) {
    assert.equal(checkTimers(direct, now), direct);
    assert.equal(secondsToStop(direct, now), seconds);
    assert.equal(status(direct, now), `延長・🔵進行中（中央まで${label}秒）`);
  }
  assert.equal(status(checkTimers(direct, 8001), 8001), "ラスト1答・時間切れ");
});

test("延長の前進中は「中央まで」を小数1桁で出し、時刻とともに減る", () => {
  const s = overtime();
  const { atMs, kind } = nextBoundary(s);
  assert.equal(kind, "cross");
  // 中央(50)にちょうど着くのは15000ms。engine は「中央を厳密に越えた最初のms」で止めるので +1ms。
  assert.equal(atMs, 15_001);
  assert.equal(status(s, 10_000), "延長・🔵進行中（中央まで5.0秒）");
  assert.equal(status(s, 13_000), "延長・🔵進行中（中央まで2.0秒）");
  assert.equal(status(s, 14_900), "延長・🔵進行中（中央まで0.1秒）");
  assert.ok(secondsToStop(s, 12_000) > secondsToStop(s, 12_001));
  assert.equal(secondsToStop(s, atMs), 0);
  assert.equal(secondsToStop(s, atMs + 1000), 0);
  // 秒数なしの呼び出し元（操作卓のフェーズ説明）は従来の短い形。
  assert.equal(describeStatus(s), "延長・🔵進行中");
});

test("延長でも止まっている間・投票中・ラスト1答では秒数を出さない", () => {
  const s = overtime();
  const voting = transition(s, { type: "NOMINATE" }, 12_000);
  assert.equal(secondsToStop(voting, 12_500), null);
  assert.equal(status(voting, 12_500), "延長・投票中");
  const last = checkTimers(s, 15_001);
  assert.equal(last.progress.kind, "last");
  assert.equal(secondsToStop(last, 15_001), null);
  assert.equal(status(last, 15_001), "ラスト1答・時間切れ");
  const lastVoting = transition(last, { type: "NOMINATE" }, 15_500);
  assert.equal(status(lastVoting, 15_500), "ラスト1答・投票中");
});

test("赤側（direction=+1）の延長も「中央まで」が同じように減る", () => {
  const s = overtime("red");
  assert.equal(s.movement.direction, 1);
  const { atMs, kind } = nextBoundary(s);
  assert.equal(kind, "cross");
  // 45→50 に着くのは15000ms。engine の「中央を厳密に越える」定義で +1ms。
  assert.equal(atMs, 15_001);
  assert.equal(status(s, 10_000), "延長・🔴進行中（中央まで5.0秒）");
  assert.equal(status(s, 13_000), "延長・🔴進行中（中央まで2.0秒）");
  assert.equal(secondsToStop(s, atMs), 0);
  const last = checkTimers(s, atMs);
  assert.equal(last.progress.kind, "last");
  assert.equal(status(last, atMs), "ラスト1答・時間切れ");
});

test("延長中に速度倍率を変えると、その時点の位置から秒数を再計算する", () => {
  const s = overtime("red");
  assert.equal(status(s, 12_000), "延長・🔴進行中（中央まで3.0秒）");
  const fast = transition(s, { type: "SET_SPEED_MULTIPLIER", multiplier: 2 }, 12_000);
  assert.equal(fast.progress.kind, "overtime");
  // 47 から中央まで残り3を倍速で → 1.5秒（+1ms は厳密に越える定義のぶん）。
  assert.equal(nextBoundary(fast).atMs, 13_501);
  assert.equal(status(fast, 12_000), "延長・🔴進行中（中央まで1.5秒）");
  assert.equal(status(fast, 13_000), "延長・🔴進行中（中央まで0.5秒）");
});

test("延長中の手動補正: 中央を越えない位置なら秒数を再計算、越える位置ならラスト1答で秒数なし", () => {
  const s = overtime("red");
  const near = transition(s, { type: "CORRECT_MARKER_POSITION", position: 48 }, 11_000);
  assert.equal(near.progress.kind, "overtime");
  assert.equal(near.movement.status, "advancing");
  // 48 から中央まで残り2 → 2.0秒（atMs は厳密に越える定義で +1ms）。
  assert.equal(nextBoundary(near).atMs, 13_001);
  assert.equal(status(near, 11_000), "延長・🔴進行中（中央まで2.0秒）");
  const beyond = transition(s, { type: "CORRECT_MARKER_POSITION", position: 52 }, 11_000);
  assert.equal(beyond.progress.kind, "last");
  assert.equal(secondsToStop(beyond, 11_000), null);
  assert.equal(status(beyond, 11_000), "ラスト1答・時間切れ");
});

test("延長の投票で勝敗が決まった（勝敗確認）ときは秒数を出さない", () => {
  const s = overtime("red");
  let decided = transition(s, { type: "NOMINATE" }, 12_000);
  // 位置で前にいる青（47 < 50）が投票でも勝つ → 確定。
  decided = transition(decided, { type: "VOTE_RESULT", redVotes: 0, blueVotes: 1 }, 13_000);
  assert.equal(decided.phase, "decision");
  assert.equal(secondsToStop(decided, 13_000), null);
  assert.equal(status(decided, 13_000), "勝敗確認中");
});

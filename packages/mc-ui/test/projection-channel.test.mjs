import assert from "node:assert/strict";
import test from "node:test";
import { createMatch, transition } from "@don-oogiri/engine";
import { openProjectionChannel, readProjectionSnapshot } from "../src/projectionChannel.ts";

const request = {
  config: { laneLength: 100, centerToEdgeMs: 60_000, matchTimeLimitMs: 180_000 },
  red: { name: "赤", members: ["赤1", "赤2", "赤3"] },
  blue: { name: "青", members: ["青1", "青2", "青3"] },
  topic: "お題",
};

function setup() {
  return createMatch({ ...request.config }, request.red, request.blue, request.topic);
}

test("不正な時差・計時値を採用せず次の配信で回復する", () => {
  const frame = { type: "state", matchId: "m", state: transition(setup(), { type: "START_MATCH" }, 0), sentAt: 100 };
  const first = readProjectionSnapshot(frame, 50, -Infinity);
  assert.equal(first.clockOffset, 50);
  assert.equal(readProjectionSnapshot({ ...frame, state: null }, 50, -Infinity).state, null);
  const presenting = transition(frame.state, { type: "NOMINATE_FIRST", team: "red" }, 50);
  const moving = { ...frame, state: transition(presenting, { type: "COMPLETE_FIRST_ANSWER" }, 60) };
  const voting = { ...frame, state: transition(moving.state, { type: "NOMINATE" }, 90) };
  const state = moving.state;
  for (const bad of [
    null, { ...frame, state: undefined }, { ...frame, sentAt: Infinity },
    { ...frame, sentAt: "0" }, { ...frame, sentAt: undefined },
    ...[
      { config: null }, { config: {} }, { config: { ...state.config, matchTimeLimitMs: 0 } },
      { config: { matchTimeLimitMs: 180_000 } }, { movement: { status: "frozen" } },
      { movement: { status: "advancing", startTime: 0 } },
      { movement: null }, { movement: {} }, { movement: { ...state.movement, startTime: "0" } },
      { timeLimitElapsedMs: -1 }, { timeLimitElapsedMs: NaN }, { timeLimitElapsedMs: "0" },
      { timeLimitElapsedMs: null }, { ...voting.state, timeLimitElapsedMs: Infinity },
    ].map((patch) => ({ ...moving, state: { ...state, ...patch } })),
  ]) {
    assert.throws(() => readProjectionSnapshot(bad, frame.sentAt, first.clockOffset));
  }
  assert.throws(() => readProjectionSnapshot({ ...frame, sentAt: Number.MAX_VALUE }, -Number.MAX_VALUE, 50));
  const next = readProjectionSnapshot(moving, moving.sentAt - 10, first.clockOffset);
  assert.equal(next.state, state);
  assert.equal(next.clockOffset, 50);
  assert.equal(readProjectionSnapshot(voting, voting.sentAt - 80, next.clockOffset).clockOffset, 80);
});

test("累積欠落・進行の破損は制限オフでも拒否する", () => {
  const state = transition(setup(), { type: "START_MATCH" }, 0);
  const snapshot = patch => readProjectionSnapshot({
    type: "state", state: { ...state, ...patch }, sentAt: 50,
  }, 10, -Infinity);
  assert.throws(() => snapshot({ timeLimitElapsedMs: undefined }));
  for (const patch of [
    { schemaVersion: undefined }, { decisionId: undefined }, { progress: undefined },
    { progress: { kind: "thinking", thinkingSinceMs: null } }, { timeLimitElapsedMs: 180001 },
    { config: { ...state.config, matchTimeLimitMs: null }, progress: { kind: "lastChoose" } },
    { teams: null }, { currentAnswerer: null }, { matchStartTime: NaN },
    { speedMultiplier: "1" }, { topic: {} }, { qrVisible: 1 },
  ]) assert.throws(() => snapshot(patch), JSON.stringify(patch));
  assert.equal(snapshot({}).clockOffset, 40);
});

test("BroadcastChannel で hello と状態を往復する", { timeout: 3000 }, async t => {
  const hello = { type: "hello", matchId: "m" };
  const snapshot = { type: "state", matchId: "m", state: setup(), sentAt: 123 };
  const mc = await openProjectionChannel("m", message => {
    assert.deepEqual(message, hello);
    mc.send(snapshot);
  });
  t.after(() => mc.close());
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  const projection = await openProjectionChannel("m", resolve);
  t.after(() => projection.close());
  projection.send(hello);
  assert.deepEqual(await promise, snapshot);
});

test("Tauri はセッションを分け、投影と main のラベルを指定する", async () => {
  const calls = [], received = [];
  const channel = await openProjectionChannel("m", m => received.push(m), {
    async listen(name, handler) {
      assert.equal(name, "don-oogiri:projection");
      handler({ payload: { type: "hello", matchId: "other" } });
      handler({ payload: { type: "hello", matchId: "m" } });
      return () => calls.push("close");
    },
    async emitTo(...args) { calls.push(args); },
  });
  const state = { type: "state", matchId: "m", state: null, sentAt: 0 };
  const hello = { type: "hello", matchId: "m" };
  channel.send(state);
  channel.send(hello);
  channel.close();
  assert.deepEqual(received, [hello]);
  assert.deepEqual(calls, [["projection", "don-oogiri:projection", state], ["main", "don-oogiri:projection", hello], "close"]);
});

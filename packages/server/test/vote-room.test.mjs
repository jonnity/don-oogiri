import assert from "node:assert/strict";
import test from "node:test";
import { createRoom, openRound } from "@don-oogiri/engine";
import { fakeRoom, fetchRoom, connect, restore } from "./support/fakeRoom.mjs";

const display = { teams: { red: { name: "赤" }, blue: { name: "青" } }, stage: "waiting", winner: null, endReason: null };
const open = (roundId = 1) => ({ type: "OPEN_VOTING", roundId });
const mc = (mcToken, command = open()) => ({ type: "mc", mcToken, command });
const vote = team => ({ type: "vote", team });

test("作成時だけ鍵を返し、HTTP・WS の権限と旧クライアントを検査する", async () => {
  const { room, storage, post } = fakeRoom();
  const { matchId, mcToken } = await (await post("", { display })).json();
  assert.equal(matchId, "room");
  assert.ok(mcToken);
  assert.deepEqual(storage.writes, [{ room: createRoom(display), mcToken }]);
  assert.equal((await post("", { display })).status, 409);
  const observer = await connect(room);
  const voter = await connect(room, "one");
  for (const token of [undefined, "", "other"]) {
    assert.equal((await post("/room/events", mc(token))).status, 403);
    assert.equal((await observer.send(mc(token))).code, "forbidden");
  }
  assert.equal((await voter.send(mc(mcToken))).code, "forbidden");
  assert.equal((await observer.send(vote("red"))).accepted, false);
  for (const event of [{ type: "START_MATCH" }, { type: "AUDIENCE_VOTE_CAST", team: "red" }]) {
    const error = await voter.send({ type: "event", event });
    assert.equal(error.code, "outdated_client");
    assert.match(error.message, /更新/);
  }
  assert.equal(storage.writes.length, 1);
  const result = await post("/room/events", mc(mcToken));
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), openRound(createRoom(display), 1));
  assert.ok(!JSON.stringify([observer.frames, voter.frames, storage.room]).includes(mcToken));
  const restored = restore(storage);
  assert.deepEqual(await (await fetchRoom(restored, "state")).json(), storage.room);
  assert.deepEqual((await connect(restored)).frames, [{ type: "room", room: storage.room }]);
  assert.deepEqual(storage.alarms, []);
});

test("不正な表示を保存・配信しない", async () => {
  const { room, storage, post } = fakeRoom();
  const invalid = { ...display, stage: "playing" };
  assert.equal((await post("", { display: invalid })).status, 400);
  assert.equal(storage.writes.length, 0);
  const { mcToken } = await (await post("", { display })).json();
  const sender = await connect(room);
  const watcher = await connect(room);
  assert.equal((await sender.send(mc(mcToken, { type: "SET_DISPLAY", display: invalid }))).type, "error");
  assert.equal(watcher.frames.length, 1);
  assert.equal(storage.writes.length, 1);
});

test("再送・付け替え・旧アラーム・10時間経過・締切後の拒否", async t => {
  const { room, storage } = fakeRoom();
  const { mcToken } = await (await fetchRoom(room, "create", { display })).json();
  const sender = await connect(room);
  const voter = await connect(room, "one");
  assert.equal((await voter.send(vote("red"))).accepted, false);
  await sender.send(mc(mcToken, open(2)));
  for (const team of ["red", "red", "blue"]) assert.equal((await voter.send(vote(team))).accepted, true);
  const before = structuredClone(storage.room);
  assert.deepEqual(before.round.tally, { red: 0, blue: 1 });
  const writes = storage.writes.length;
  const frames = voter.frames.length;
  assert.equal((await sender.send(mc(mcToken, open(1)))).type, "error");
  assert.deepEqual(await sender.send(mc(mcToken, open(2))), { type: "room", room: before });
  const later = Date.now() + 10 * 3600_000;
  t.mock.method(Date, "now", () => later);
  await room.alarm();
  assert.deepEqual(await (await fetchRoom(room, "state")).json(), before);
  assert.equal(before.round.status, "open");
  assert.equal(voter.frames.length, frames);
  assert.equal(storage.writes.length, writes);
  const close = mc(mcToken, { type: "CLOSE_VOTING", roundId: 2 });
  await sender.send(close);
  await sender.send(close);
  assert.equal(storage.writes.length, writes + 1);
  assert.equal(storage.room.round.status, "closed");
  assert.equal((await voter.send(vote("red"))).accepted, false);
  assert.deepEqual(room.votedTeamByVoter.get("one"), { round: 2, team: "blue" });
  assert.equal((await (await connect(room, "two")).send(vote("red"))).accepted, false);
  assert.equal(room.votedTeamByVoter.has("two"), false);
  assert.deepEqual(storage.alarms, []);
});

test("旧試合は名前と番号だけを移し、旧トークンを維持する", async () => {
  const match = { votingRoundId: 7, teams: { red: { name: "A" }, blue: { name: 3 } } };
  const { room, storage } = fakeRoom({ match, mcToken: "key" });
  const sender = await connect(room);
  assert.deepEqual(storage.room, createRoom({ ...display, teams: { red: { name: "A" }, blue: { name: "青" } } }, 7));
  assert.equal((await sender.send(mc("key", open(7)))).type, "error");
  assert.equal((await sender.send(mc("key", open(8)))).room.round.id, 8);
  assert.deepEqual(storage.match, match);
  assert.equal(storage.deletions, 1);
  assert.deepEqual(storage.alarms, []);
  const fallback = fakeRoom({ match: { votingRoundId: -1 } });
  assert.deepEqual(await (await fetchRoom(fallback.room, "state")).json(), createRoom(display));
});

test("破損した部屋は保存せず、修復後は同じインスタンスで再読込できる", async () => {
  const valid = openRound(createRoom(display), 1);
  for (const patch of [{ lastRoundId: -1 }, { lastRoundId: NaN }, { display: undefined },
    { round: { ...valid.round, tally: { red: 0.5, blue: 0 } } }]) {
    const { room, storage } = fakeRoom({ room: { ...valid, ...patch } });
    assert.equal((await fetchRoom(room, "state")).status, 500);
    assert.equal(storage.deletions, 1);
    const client = await connect(room);
    assert.equal(client.frames[0].type, "error");
    assert.equal((await client.send(vote("red"))).type, "error");
    storage.room = valid;
    assert.deepEqual(await (await fetchRoom(room, "state")).json(), valid);
    assert.deepEqual(storage.writes, []);
    assert.deepEqual(storage.alarms, []);
  }
});

test("観客の切断に応答し、以後の配信から外す", async () => {
  const { room } = fakeRoom({ room: createRoom(display), mcToken: "key" });
  const voter = await connect(room, "one");
  voter.close();
  const sender = await connect(room);
  await sender.send(mc("key"));
  assert.equal(voter.frames.length, 1);
  assert.equal(room.voterIds.size, 0);
});

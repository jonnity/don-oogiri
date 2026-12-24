import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMatch, getSkipCandidate, toAudienceDisplay } from "@don-oogiri/engine";
import { PhaseView } from "../../audience-ui/src/PhaseView.tsx";
import { connect, fakeRoom } from "../../server/test/support/fakeRoom.mjs";
import { createMatchController } from "../src/matchController.ts";
import { parseRoomFrame } from "../src/useRoomSocket.ts";

const setup = {
  config: { laneLength: 100, matchTimeLimitMs: 6000, centerToEdgeMs: 50000 },
  red: { name: "赤", members: ["赤1", "赤2"] }, blue: { name: "青", members: ["青1", "青2"] }, topic: "題",
};
const first = { type: "NOMINATE_FIRST", team: "red" };
const complete = { type: "COMPLETE_FIRST_ANSWER" };
const nominate = { type: "NOMINATE" };
const begin = [{ type: "START_MATCH" }, first, complete];
const close = roundId => ({ type: "CLOSE_VOTING", roundId });
const open = roundId => ({ type: "OPEN_VOTING", roundId });

async function session(t) {
  const { room, storage, post } = fakeRoom();
  const local = createMatch(setup.config, setup.red, setup.blue, setup.topic);
  const { matchId, mcToken } = await (await post("", { display: toAudienceDisplay(local) })).json();
  assert.equal(matchId, "room");
  let socket = await connect(room);
  const voter = await connect(room, "one");
  const commands = [], pending = [], timers = new Map();
  const h = { now: 0, online: true, storage, commands, room };
  const makeController = () => createMatchController({
    now: () => h.now,
    setTimer(cb, ms) { timers.set(cb, h.now + ms); return cb; },
    clearTimer(id) { timers.delete(id); },
    sendCommand(command) {
      if (!h.online) return false;
      commands.push(command);
      pending.push(socket.send({ type: "mc", mcToken, command }));
      return true;
    },
    publish() {}, onChange() {},
  });
  h.mc = makeController();
  t?.after(() => {
    h.mc.dispose();
    socket.close();
    voter.close();
  });
  // 実 DO の入力キューと、応答からさらに送られるコマンドをすべて処理する。
  async function flush() {
    while (pending.length || socket.frames.length) {
      await Promise.all(pending.splice(0));
      for (const frame of socket.frames.splice(0)) {
        const parsed = parseRoomFrame(JSON.stringify(frame));
        assert.equal(parsed.kind, "room", JSON.stringify(frame));
        if (h.online) h.mc.onRoom(parsed.room);
      }
    }
    assert.deepEqual(storage.alarms, []);
    assert.doesNotMatch(JSON.stringify(storage.room), /"[^"]*(Ms|Time|elapsed)[^"]*":/);
    if (!h.mc.state) return;
    assert.ok(storage.room.lastRoundId <= h.mc.state.votingRoundId);
    if (h.online && h.mc.state.phase === "voting") {
      assert.equal(storage.room.lastRoundId, h.mc.state.votingRoundId);
      assert.equal(storage.room.round.status, "open");
    }
  }
  async function send(...events) {
    for (const event of events) {
      h.mc.dispatch(event);
      assert.equal(h.mc.lastError, null);
      await flush();
    }
  }
  async function resume() {
    const initial = parseRoomFrame(JSON.stringify(socket.frames.shift()));
    assert.equal(initial.kind, "room");
    h.mc.onRoom(initial.room);
    h.online = true;
    h.mc.onConnectionChange(true);
    await flush();
  }
  await resume();
  assert.equal(h.mc.room.lastRoundId, 0);
  assert.equal(h.mc.state, null);
  assert.deepEqual(commands, []);
  h.mc.adopt(local);
  assert.equal(h.mc.state, local);
  assert.deepEqual(commands, []);
  return Object.assign(h, {
    send, flush,
    async fire(at, due) {
      h.now = at;
      assert.deepEqual([...timers.values()], [due]);
      const [cb] = timers.keys();
      timers.delete(cb);
      cb();
      await flush();
    },
    async vote(team, client = voter) {
      const ack = await client.send({ type: "vote", team });
      assert.equal(ack.type, "vote_ack");
      await flush();
      return ack.accepted;
    },
    audience: () => voter.frames.findLast(frame => frame.type === "room").room,
    async closeRound() {
      const id = h.mc.state.votingRoundId;
      h.mc.requestClose();
      assert.deepEqual(commands.at(-1), close(id));
      await flush();
      assert.equal(storage.room.round.status, "closed");
      assert.equal(h.mc.closing, null);
    },
    disconnect() {
      h.online = false;
      h.mc.onConnectionChange(false);
    },
    async reconnect(restart = false) {
      if (restart) {
        h.mc.dispose();
        h.mc = makeController();
      }
      socket.close();
      socket = await connect(room);
      await resume();
    },
  });
}

test("延長に直行しても投票ルームと観客は待機のまま、次の指名でだけ受付を開く", async t => {
  const h = await session(t);
  const { mc, commands, storage } = h;
  await h.send(...begin);
  h.now = 4000;
  await h.send(nominate);
  assert.equal(await h.vote("blue"), true);
  await h.closeRound();
  const before = structuredClone(storage.room);
  const writes = storage.writes.length;
  const count = commands.length;
  await h.fire(6000, 6000);
  assert.deepEqual(mc.state.progress, { kind: "overtime", comebackTeam: "blue" });
  assert.equal(mc.state.votingRoundId, 1);
  assert.equal(commands.length, count);
  assert.deepEqual(storage.room, before);
  assert.equal(storage.writes.length, writes);
  assert.equal(h.audience().display.stage, "waiting");
  const html = renderToStaticMarkup(createElement(PhaseView, { room: h.audience(), matchId: "room" }));
  assert.match(html, /投票開始をお待ちください/);
  assert.doesNotMatch(html, /button|延長|中央まで|\d+:\d\d/);
  assert.equal(await h.vote("red"), false);
  h.now = 7000;
  await h.send(nominate);
  assert.deepEqual(commands.slice(count), [open(2)]);
  assert.equal(await h.vote("red"), true);
  await h.closeRound();
  assert.deepEqual(mc.state.progress.tally, { red: 1, blue: 0, source: "audience" });
  assert.equal(mc.state.progress.cause, "overtime");
  assert.equal(h.audience().display.stage, "decision");
  assert.equal(h.audience().display.winner, null);
  await h.send({ type: "CONFIRM_MATCH_RESULT", decisionId: mc.state.decisionId, result: "red" });
  assert.equal(h.audience().display.winner, "red");
  assert.equal(h.audience().display.endReason, "time_limit");
});

for (const next of [false, true]) {
  test(`切断中に手入力で反転して延長に直行し、再接続で旧受付だけを閉じる（次の指名 ${next}）`, async t => {
    const h = await session(t);
    await h.send(...begin);
    h.now = 4000;
    await h.send(nominate);
    h.disconnect();
    await h.send({ type: "VOTE_RESULT", redVotes: 0, blueVotes: 1 });
    await h.fire(6000, 6000);
    assert.equal(h.mc.state.progress.kind, "overtime");
    assert.deepEqual(h.commands, [open(1)]);
    assert.equal(await h.vote("red"), true);
    if (next) await h.send(nominate);
    const local = h.mc.state;
    await h.reconnect();
    assert.equal(h.mc.state, local);
    assert.equal(h.mc.state.advancingTeam, "blue");
    assert.deepEqual(h.commands.slice(1).filter(c => c.type !== "SET_DISPLAY"), next ? [close(1), open(2)] : [close(1)]);
    if (next) {
      assert.deepEqual(h.storage.room.round, { id: 2, status: "open", tally: { red: 0, blue: 0 } });
    } else {
      assert.equal(h.storage.room.round.status, "closed");
      assert.equal(await h.vote("blue"), false);
    }
  });
}

for (const stop of [true, false]) {
  test(`同票→時間切れ→観客票→延長→${stop ? "阻止" : "中央越えとラスト1答"}→MC確定`, async () => {
    const h = await session();
    const { storage, mc, send, commands } = h;
    await send(...begin);
    h.now = 1000;
    await send(nominate);
    assert.deepEqual(storage.room.round, { id: 1, status: "open", tally: { red: 0, blue: 0 } });
    await h.closeRound();
    assert.equal(mc.state.phase, "tie_writing");
    await send({ type: "CORRECT_MARKER_POSITION", position: 51 });
    h.now = 2000;
    await send(first, complete);
    const before = storage.room;
    await h.fire(8000, 6000);
    assert.deepEqual(mc.state.movement, { status: "frozen", position: 55 });
    assert.equal(mc.state.progress.kind, "last");
    assert.equal(storage.room, before);
    await send(nominate);
    assert.equal(storage.room.round.id, 2);
    for (const team of ["red", "red", "blue"]) assert.equal(await h.vote(team), true);
    assert.deepEqual(mc.room.round.tally, { red: 0, blue: 1 });
    await h.closeRound();
    assert.equal(mc.state.progress.kind, "overtime");
    if (stop) {
      h.now = 12000;
      await send(nominate);
    } else {
      const count = commands.length;
      await h.fire(13001, 13001);
      assert.deepEqual(mc.state.progress, { kind: "last", cause: "time" });
      assert.equal(mc.state.phase, "challenge_writing");
      assert.equal(mc.state.winner, null);
      assert.deepEqual(mc.state.movement, { status: "frozen", position: 49.999 });
      assert.equal(commands.length, count);
      assert.equal(storage.room.round.status, "closed");
      assert.equal(h.audience().display.stage, "waiting");
      assert.equal(h.audience().display.winner, null);
      const late = await connect(h.room, "late");
      assert.equal(await h.vote("blue", late), false);
      assert.equal(h.room.votedTeamByVoter.has("late"), false);
      await send(nominate);
      assert.equal(await h.vote("blue", late), true);
    }
    assert.equal(storage.room.round.id, 3);
    await h.closeRound();
    const result = stop ? "red" : "blue";
    assert.equal(mc.state.phase, "decision");
    assert.equal(mc.state.progress.result, result);
    assert.deepEqual(mc.state.progress.tally, { red: 0, blue: Number(!stop), source: "audience" });
    assert.equal(h.audience().display.stage, "decision");
    assert.equal(h.audience().display.winner, null);
    await send({ type: "CONFIRM_MATCH_RESULT", decisionId: mc.state.decisionId, result });
    assert.equal(mc.state.phase, "finished");
    assert.equal(h.audience().display.winner, result);
    assert.equal(h.audience().display.endReason, "time_limit");
    assert.deepEqual(commands.filter(c => c.type === "SET_DISPLAY").map(c => c.display.stage), ["decision", "finished"]);
  });
}

test("締切の応答を失っても、再接続で一度だけ集計する", async () => {
  const h = await session();
  await h.send(...begin, nominate);
  h.mc.requestClose();
  h.disconnect();
  await h.flush();
  assert.equal(h.mc.state.phase, "voting");
  assert.equal(h.storage.room.round.status, "closed");
  await h.reconnect();
  const after = h.mc.state;
  assert.equal(after.phase, "tie_writing");
  h.mc.onRoom(h.storage.room);
  assert.equal(h.mc.state, after);
});

test("MC不在中は最後の受付を維持し、作り直して同じ端末で次の番号に投票する", async () => {
  const h = await session();
  await h.send(...begin, nominate);
  h.disconnect();
  assert.equal(await h.vote("blue"), true);
  await h.reconnect(true);
  assert.equal(h.mc.state, null);
  assert.equal(h.storage.room.round.status, "open");
  h.mc.create(setup);
  await h.flush();
  assert.equal(h.storage.room.round.status, "closed");
  await h.send(...begin, nominate);
  assert.deepEqual(h.commands.at(-1), open(2));
  assert.equal(await h.vote("red"), true);
  assert.deepEqual(h.storage.room.round.tally, { red: 1, blue: 0 });
});

for (const next of [false, true]) {
  test(`切断中の手入力後に再接続（次の指名 ${next}）`, async () => {
    const h = await session();
    await h.send(...begin, nominate);
    h.disconnect();
    await h.send({ type: "VOTE_RESULT", redVotes: 3, blueVotes: 1 });
    assert.equal(await h.vote("blue"), true);
    assert.equal(h.mc.state.advancingTeam, "red");
    if (next) await h.send(nominate);
    h.commands.length = 0;
    await h.reconnect();
    assert.deepEqual(h.commands.filter(c => c.type !== "SET_DISPLAY"), next ? [close(1), open(2)] : [close(1)]);
    if (next) {
      assert.deepEqual(h.storage.room.round, { id: 2, status: "open", tally: { red: 0, blue: 0 } });
      assert.equal(await h.vote("blue"), true);
      assert.deepEqual(h.storage.room.round.tally, { red: 0, blue: 1 });
    } else {
      assert.equal(h.storage.room.round.status, "closed");
      const html = renderToStaticMarkup(createElement(PhaseView, { room: h.audience(), matchId: "room" }));
      assert.doesNotMatch(html, /button/);
      assert.match(html, /投票開始をお待ちください/);
      assert.equal(h.mc.state.advancingTeam, "red");
    }
  });
}

test("回線断中に手入力で再開して時間切れになっても、DO の受付は開いたまま", async () => {
  const h = await session();
  await h.send(...begin, nominate);
  h.disconnect();
  await h.send({ type: "VOTE_RESULT", redVotes: 1, blueVotes: 0 });
  const before = h.storage.room;
  await h.fire(6000, 6000);
  assert.deepEqual(h.mc.state.progress, { kind: "last", cause: "time" });
  assert.equal(h.storage.room, before);
  assert.equal(h.storage.room.round.status, "open");
  await h.reconnect();
  assert.equal(h.storage.room.round.status, "closed");
  assert.equal(h.mc.state.progress.kind, "last");
});

test("リセット・次の試合とも受付を閉じ、次の投票で番号を増やす", async () => {
  const h = await session();
  await h.send(...begin, nominate);
  for (const event of [{ type: "RESET_MATCH" }, { type: "NEW_MATCH", ...setup }]) {
    const id = h.storage.room.lastRoundId;
    await h.send(event);
    assert.equal(h.storage.room.round.status, "closed");
    assert.equal(h.mc.state.votingRoundId, id);
    await h.send(...begin, nominate);
    assert.equal(h.storage.room.round.id, id + 1);
  }
});

for (const [name, at, endReason, banner] of [["優勢満了", 6000, "time_limit", /時間切れ/], ["端到達", 50000, "arrival", /🔴 赤 の勝ち/]]) {
  test(`ラスト1答なしで確定（${name}）: 確定まで観客は待機のまま、確定後に結果を反映し受付は作らない`, async t => {
    const h = await session(t);
    const { mc, commands, storage } = h;
    if (at === 50000) {
      // 制限時間なしの別試合で端到達を作る
      h.mc.adopt(createMatch({ ...setup.config, matchTimeLimitMs: null }, setup.red, setup.blue, setup.topic));
    }
    await h.send(...begin);
    await h.fire(at, at);
    assert.equal(mc.state.progress.kind, "last");
    assert.equal(mc.state.skipAvailable, true);
    assert.equal(h.audience().display.stage, "waiting");
    assert.equal(h.audience().display.winner, null);
    const count = commands.length;
    const candidate = getSkipCandidate(mc.state);
    await h.send({ type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: candidate.decisionId, result: candidate.result });
    assert.equal(mc.state.phase, "finished");
    assert.equal(mc.state.winner, "red");
    assert.equal(mc.state.matchEndReason, endReason);
    assert.equal(mc.state.votingRoundId, 0);
    assert.equal(commands.slice(count).some(c => c.type === "OPEN_VOTING" || c.type === "CLOSE_VOTING"), false);
    assert.equal(storage.room.display.winner, "red");
    assert.equal(storage.room.display.endReason, endReason);
    assert.equal(storage.room.lastRoundId, 0);
    const html = renderToStaticMarkup(createElement(PhaseView, { room: h.audience(), matchId: "room" }));
    assert.match(html, banner);
    assert.doesNotMatch(html, /決定する/);
    // 切断中の確定→再接続後の照合は別の試験で扱う。再接続しても表示は終了のまま
    await h.reconnect();
    assert.equal(h.audience().display.winner, "red");
  });
}

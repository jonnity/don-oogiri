import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMatch, matchTimeLimitRemainingMs, transition } from "@don-oogiri/engine";
import { MatchRoom } from "../../server/src/matchRoom.ts";
import { MatchTimer } from "../src/MatchTimer.tsx";
import { readSnapshot } from "../src/useMatchSocket.ts";
import { resolveLastMatchConfig, setLastMatchConfig, toMatchTimeLimitMs } from "../src/settings.ts";

const request = {
  config: { laneLength: 100, centerToEdgeMs: 60_000, matchTimeLimitMs: 180_000 },
  red: { name: "赤", members: ["赤1", "赤2", "赤3"] },
  blue: { name: "青", members: ["青1", "青2", "青3"] },
  topic: "お題",
};

function render(state) {
  return renderToStaticMarkup(createElement(MatchTimer, { state, clockOffset: 0 }));
}

function roomWithStorage(value) {
  const storage = {
    value,
    writes: [],
    alarms: [],
    get() { return structuredClone(this.value); },
    put(key, state) {
      assert.equal(key, "match");
      this.value = structuredClone(state);
      this.writes.push(this.value);
    },
    setAlarm(time) { this.alarms.push(time); },
    deleteAlarm() { this.alarms.push(null); },
  };
  return { room: new MatchRoom({ storage }, {}), storage };
}

function fetchRoom(room, path, body) {
  const init = body && { method: "POST", body: JSON.stringify(body) };
  return room.fetch(new Request("https://room/" + path, init));
}

// NodeのResponseは101非対応。upgrade部分だけ差し替え、初回送信も実際のDOを通す。
async function connect(room) {
  const frames = [];
  const socket = { accept() {}, addEventListener() {}, send(data) { frames.push(JSON.parse(data)); } };
  const { WebSocketPair, Response } = globalThis;
  try {
    globalThis.WebSocketPair = class {
      0 = {};
      1 = socket;
    };
    globalThis.Response = class {
      constructor(_, init) { this.status = init.status; }
    };
    const response = await room.fetch(new Request("https://room/ws", {
      headers: { Upgrade: "websocket" },
    }));
    assert.equal(response.status, 101);
  } finally {
    globalThis.Response = Response;
    if (WebSocketPair === undefined) delete globalThis.WebSocketPair;
    else globalThis.WebSocketPair = WebSocketPair;
  }
  return {
    frames,
    async send(event) {
      await room.handleClientMessage(socket, JSON.stringify({ type: "event", event }));
      return frames.at(-1);
    },
  };
}

for (const legacy of [false, true]) {
  test(`通常の試合開始（${legacy ? "旧形式" : "現行"}）`, async (t) => {
    t.mock.method(Date, "now", () => 1000);
    const { room, storage } = roomWithStorage();
    assert.equal((await fetchRoom(room, "create", request)).status, 200);
    const client = await connect(room);
    const update = await client.send({ type: "START_MATCH" });
    assert.equal(client.frames.length, 2);
    for (const frame of client.frames) {
      assert.equal(frame.type, "state");
      assert.equal(frame.serverTime, 1000);
      assert.equal(frame.state.timeLimitElapsedMs, 0);
    }
    assert.equal(storage.value.timeLimitElapsedMs, 0);
    const state = structuredClone(update.state);
    if (legacy) delete state.timeLimitElapsedMs;
    assert.equal(state.phase, "initial_writing");
    assert.equal(state.movement.status, "idle");
    assert.equal(state.config.matchTimeLimitMs, 180_000);
    await t.test("残量は有限の180000ms", () => {
      const remaining = matchTimeLimitRemainingMs(state, Date.now());
      assert.ok(Number.isFinite(remaining), String(remaining));
      assert.equal(remaining, 180_000);
    });
    await t.test("タイマーが1個、3:00と表示される", () => {
      assert.equal(render(state), '<p class="match-timer">3:00</p>');
    });
    assert.equal(Object.hasOwn(state, "timeLimitElapsedMs"), !legacy);
  });
}

function setup() {
  return createMatch({ ...request.config }, request.red, request.blue, request.topic);
}

test("作成・HTTP開始・WS指名・再接続と別DOへの復元で同じ累積を配信する", async (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const { room, storage } = roomWithStorage();
  await fetchRoom(room, "create", request);
  const client = await connect(room);
  assert.deepEqual(client.frames[0].state, setup());
  assert.deepEqual(storage.writes[0], setup());
  const response = await fetchRoom(room, "event", { type: "event", event: { type: "START_MATCH" } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), client.frames[1].state);
  assert.equal(client.frames[1].state.timeLimitElapsedMs, 0);
  assert.deepEqual(await (await fetchRoom(room, "state")).json(), storage.value);
  now += 10_000;
  await client.send({ type: "FIRST_DONE", team: "red" });
  now += 12_500;
  assert.equal(render((await connect(room)).frames[0].state), '<p class="match-timer">2:48</p>');
  const { state } = await client.send({ type: "NOMINATE" });
  assert.equal(state.timeLimitElapsedMs, 12_500);
  assert.deepEqual(storage.value, state);
  assert.deepEqual(storage.alarms, [null, null, 71_000, null]);
  now += 60_000;
  for (const instance of [room, roomWithStorage(storage.value).room]) {
    const [frame] = (await connect(instance)).frames;
    assert.equal(frame.serverTime, now);
    assert.deepEqual(frame.state, state);
    assert.deepEqual(await (await fetchRoom(instance, "state")).json(), state);
    assert.equal(matchTimeLimitRemainingMs(frame.state, now), 167_500);
    assert.equal(render(frame.state), '<p class="match-timer">2:48</p>');
  }
});

test("旧storageは復元時だけ欠落を補い、再復元しても同じ", async () => {
  for (const limit of [180_000, undefined]) {
    const legacy = setup();
    delete legacy.timeLimitElapsedMs;
    if (limit === undefined) delete legacy.config.matchTimeLimitMs;
    const { room } = roomWithStorage(legacy);
    const [frame] = (await connect(room)).frames;
    assert.equal(frame.state.timeLimitElapsedMs, 0);
    assert.equal(frame.state.config.matchTimeLimitMs, limit ?? null);
    assert.equal(Object.hasOwn(legacy, "timeLimitElapsedMs"), false);
    const restored = roomWithStorage(frame.state).room;
    assert.deepEqual(await (await fetchRoom(restored, "state")).json(), frame.state);
  }
  const { room } = roomWithStorage({ ...setup(), timeLimitElapsedMs: null });
  assert.equal((await connect(room)).frames[0].state.timeLimitElapsedMs, 0);
});

test("制限時間の省略や型違いはHTTP 400・WS errorで、保存も再配信もしない", async () => {
  for (const matchTimeLimitMs of [undefined, "180000", 0, -10]) {
    const body = { ...request, config: { ...request.config, matchTimeLimitMs } };
    const { room, storage } = roomWithStorage(setup());
    const client = await connect(room);
    const observer = await connect(room);
    assert.equal((await fetchRoom(room, "create", body)).status, 400);
    const event = { type: "NEW_MATCH", ...body };
    assert.equal((await fetchRoom(room, "event", { type: "event", event })).status, 400);
    assert.equal((await client.send(event)).type, "error");
    assert.equal(observer.frames.length, 1);
    assert.deepEqual(storage.writes, []);
    assert.deepEqual(storage.alarms, []);
  }
});

test("破損した復元値を判定・保存せず、修復後は同じDOで再読込できる", async () => {
  for (const bad of [
    { timeLimitElapsedMs: -1 }, { timeLimitElapsedMs: NaN }, { timeLimitElapsedMs: Infinity },
    { config: { ...request.config, matchTimeLimitMs: "3" } },
    { movement: { status: "advancing", startTime: NaN, startPosition: 50, direction: 1 } },
  ]) {
    const { room, storage } = roomWithStorage({ ...setup(), ...bad });
    assert.equal((await fetchRoom(room, "state")).status, 500);
    await assert.rejects(room.alarm());
    assert.deepEqual(storage.writes, []);
    assert.deepEqual(storage.alarms, []);
    storage.value = setup();
    assert.deepEqual(await (await fetchRoom(room, "state")).json(), setup());
    const client = await connect(room);
    await assert.rejects(room.save({ ...setup(), ...bad }));
    const missing = setup();
    delete missing.timeLimitElapsedMs;
    await assert.rejects(room.save(missing));
    assert.deepEqual(await (await fetchRoom(room, "state")).json(), setup());
    assert.equal(client.frames.length, 1);
    assert.deepEqual(storage.writes, []);
    assert.deepEqual(storage.alarms, []);
  }
});

test("受信時は旧形式の開始だけ複製し、不正な時差・計時値を採用せず次の配信で回復する", async () => {
  const { room } = roomWithStorage(setup());
  const client = await connect(room);
  const frame = await client.send({ type: "START_MATCH" });
  const legacy = structuredClone(frame);
  delete legacy.state.timeLimitElapsedMs;
  const first = readSnapshot(legacy, frame.serverTime - 50, -Infinity);
  assert.equal(first.clockOffset, 50);
  assert.deepEqual(first.state, frame.state);
  assert.equal(Object.hasOwn(legacy.state, "timeLimitElapsedMs"), false);
  const moving = await client.send({ type: "FIRST_DONE", team: "red" });
  const voting = await client.send({ type: "NOMINATE" });
  const state = moving.state;
  for (const bad of [
    null, { ...frame, state: null }, { ...frame, serverTime: Infinity },
    { ...frame, serverTime: "0" }, { ...frame, serverTime: undefined },
    ...[
      { config: null }, { config: {} }, { config: { ...state.config, matchTimeLimitMs: 0 } },
      { config: { matchTimeLimitMs: 180_000 } }, { movement: { status: "frozen" } },
      { movement: { status: "advancing", startTime: 0 } },
      { movement: null }, { movement: {} }, { movement: { ...state.movement, startTime: "0" } },
      { timeLimitElapsedMs: -1 }, { timeLimitElapsedMs: NaN }, { timeLimitElapsedMs: "0" },
      { timeLimitElapsedMs: null }, { ...voting.state, timeLimitElapsedMs: Infinity },
    ].map((patch) => ({ ...moving, state: { ...state, ...patch } })),
  ]) {
    assert.throws(() => readSnapshot(bad, frame.serverTime, first.clockOffset));
  }
  assert.throws(() => readSnapshot({ ...frame, serverTime: Number.MAX_VALUE }, -Number.MAX_VALUE, 50));
  const next = readSnapshot(moving, moving.serverTime - 10, first.clockOffset);
  assert.equal(next.state, state);
  assert.equal(next.clockOffset, 50);
  assert.equal(readSnapshot(voting, voting.serverTime - 80, next.clockOffset).clockOffset, 80);
});

test("秒は切り上げ、30秒以下を強調し、延長・時間切れ・到達を区別する", () => {
  const state = transition(setup(), { type: "START_MATCH" }, 0);
  for (const [remaining, text, modifier = ""] of [
    [60_001, "1:01"], [60_000, "1:00"], [59_999, "1:00"], [30_001, "0:31"],
    [30_000, "0:30", "urgent"], [1001, "0:02", "urgent"], [1000, "0:01", "urgent"],
    [1, "0:01", "urgent"], [0, "延長中", "overtime"],
  ]) {
    const className = modifier ? "match-timer match-timer--" + modifier : "match-timer";
    assert.equal(render({ ...state, timeLimitElapsedMs: 180_000 - remaining }),
      `<p class="${className}">${text}</p>`);
  }
  const finished = { ...state, phase: "finished", timeLimitElapsedMs: 180_001 };
  assert.equal(render({ ...finished, matchEndReason: "time_limit" }),
    '<p class="match-timer match-timer--expired">0:00</p>');
  assert.equal(render({ ...finished, matchEndReason: "arrival" }), "");
});

test("保存値の欠落、壊れたJSON、型違い、非有限数とms変換のオーバーフローを除外する", (t) => {
  const saved = mockSettings(t);
  const valid = { teamSize: 3, edgeToEdgeSeconds: 120, timeLimitEnabled: true, matchTimeLimitMinutes: 5 };
  for (const raw of [
    null, "{", "{}", JSON.stringify({ ...valid, matchTimeLimitMinutes: "5" }),
    JSON.stringify({ ...valid, matchTimeLimitMinutes: 0 }),
    JSON.stringify({ ...valid, matchTimeLimitMinutes: 1e305 }),
    JSON.stringify(valid).replace('"teamSize":3', '"teamSize":1e309'),
    JSON.stringify(valid).replace('"edgeToEdgeSeconds":120', '"edgeToEdgeSeconds":1e309'),
    JSON.stringify(valid).replace('"matchTimeLimitMinutes":5', '"matchTimeLimitMinutes":1e309'),
  ]) {
    saved.set("donOogiri.lastMatchConfig", raw);
    assert.equal(resolveLastMatchConfig(), null);
  }
  assert.equal(saved.get("donOogiri.matchId"), "same");
});

function mockSettings(t) {
  const original = globalThis.window;
  const saved = new Map([["donOogiri.matchId", "same"]]);
  globalThis.window = { localStorage: {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
  } };
  t.after(() => {
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  });
  return saved;
}

for (const enabled of [true, false]) {
  test(`保存設定（${enabled ? "5分" : "オフ"}）で次試合・リセット・再開始・再接続`, async (t) => {
    let now = 1000;
    t.mock.method(Date, "now", () => now);
    const saved = mockSettings(t);
    const settings = {
      teamSize: 3, edgeToEdgeSeconds: 120, timeLimitEnabled: enabled, matchTimeLimitMinutes: 5,
    };
    setLastMatchConfig(settings);
    const loaded = resolveLastMatchConfig();
    assert.deepEqual(loaded, settings);
    const limit = enabled ? 300_000 : null;
    const matchTimeLimitMs = loaded.timeLimitEnabled ? toMatchTimeLimitMs(loaded.matchTimeLimitMinutes) : null;
    const body = { ...request, config: { ...request.config, matchTimeLimitMs } };
    const { room } = roomWithStorage();
    await fetchRoom(room, "create", body);
    const client = await connect(room);
    function check(state, remaining, text) {
      assert.equal(state.config.matchTimeLimitMs, limit);
      assert.equal(matchTimeLimitRemainingMs(state, now), enabled ? remaining : null);
      assert.equal(render(state), enabled && text ? `<p class="match-timer">${text}</p>` : "");
    }
    check(client.frames[0].state, 300_000, "5:00");
    for (const type of ["RESET_MATCH", "NEW_MATCH"]) {
      check((await client.send({ type: "START_MATCH" })).state, 300_000, "5:00");
      const moving = await client.send({ type: "FIRST_DONE", team: "red" });
      now += 12_500;
      check(moving.state, 287_500, "4:48");
      const voting = await client.send({ type: "NOMINATE" });
      now += 60_000;
      check(voting.state, 287_500, "4:48");
      check((await connect(room)).frames[0].state, 287_500, "4:48");
      const continued = await client.send({ type: "VOTE_RESULT", redVotes: 2, blueVotes: 1 });
      check(continued.state, 287_500, "4:48");
      now += 60_000;
      await room.alarm();
      const finished = client.frames.at(-1).state;
      assert.equal(finished.matchEndReason, "arrival");
      check(finished, 287_500, "");
      const reset = await client.send(type === "NEW_MATCH" ? { type, ...body } : { type });
      assert.equal(reset.state.votingRoundId, voting.state.votingRoundId);
      check(reset.state, 300_000, "5:00");
    }
    check((await client.send({ type: "START_MATCH" })).state, 300_000, "5:00");
    assert.equal(saved.get("donOogiri.matchId"), "same");
  });
}

// 旧形式（累積の欠落）は、配信全体を拒否せず state を更新する。残量不明・オフは欄なし、開始前は 3:00。
for (const limit of [180_000, null]) {
  test(`累積が欠落した旧形式の配信を受理し、NaN を出さない（制限 ${limit}）`, async () => {
    const { room } = roomWithStorage(createMatch(
      { ...request.config, matchTimeLimitMs: limit }, request.red, request.blue, request.topic));
    const client = await connect(room);
    const started = await client.send({ type: "START_MATCH" });
    const moving = await client.send({ type: "FIRST_DONE", team: "red" });
    const voting = await client.send({ type: "NOMINATE" });
    const setupFrame = { ...started, state: { ...createMatch(
      { ...request.config, matchTimeLimitMs: limit }, request.red, request.blue, request.topic) } };
    for (const [frame, expected] of [
      [setupFrame, limit === null ? "" : '<p class="match-timer">3:00</p>'],
      [started, limit === null ? "" : '<p class="match-timer">3:00</p>'],
      [moving, ""], [voting, ""],
    ]) {
      const legacy = structuredClone(frame);
      delete legacy.state.timeLimitElapsedMs;
      const snapshot = readSnapshot(legacy, legacy.serverTime, -Infinity);
      assert.equal(snapshot.state.phase, frame.state.phase);
      assert.equal(snapshot.state.movement.status, frame.state.movement.status);
      assert.notEqual(snapshot.state, undefined);
      const html = render(snapshot.state);
      assert.ok(!html.includes("NaN"), html);
      assert.equal(html, expected, frame.state.phase + "/" + frame.state.movement.status);
      // 受信値への書き戻しは開始前（0確定）のときだけ
      const filled = Object.hasOwn(snapshot.state, "timeLimitElapsedMs");
      assert.equal(filled, limit !== null && frame.state.movement.status === "idle");
    }
  });
}

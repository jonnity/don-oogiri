import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { canCorrectMarker, checkTimers, createMatch, matchTimeLimitRemainingMs, readTimerDisplay, transition } from "@don-oogiri/engine";
import app from "../../server/src/index.ts";
import { MatchRoom } from "../../server/src/matchRoom.ts";
import { MatchTimer } from "../src/MatchTimer.tsx";
import { readSnapshot } from "../src/useMatchSocket.ts";
import { mcKey, readMcToken, storeMcToken, resolveLastMatchConfig, setLastMatchConfig, toMatchTimeLimitMs } from "../src/settings.ts";

const request = {
  config: { laneLength: 100, centerToEdgeMs: 60_000, matchTimeLimitMs: 180_000 },
  red: { name: "赤", members: ["赤1", "赤2", "赤3"] },
  blue: { name: "青", members: ["青1", "青2", "青3"] },
  topic: "お題",
};

function render(state) {
  return renderToStaticMarkup(createElement(MatchTimer, { state, clockOffset: 0 }));
}

function asLegacy(state) {
  delete state.schemaVersion;
  delete state.progress;
  delete state.decisionId;
  return state;
}

const keys = new WeakMap();
function roomWithStorage(value) {
  const storage = {
    value,
    mcToken: value && "test-key",
    writes: [],
    alarms: [],
    get(key) { return structuredClone(key === "match" ? this.value : this.mcToken); },
    put(key, state) {
      if (typeof key === "object") {
        this.mcToken = key.mcToken;
        state = key.match;
      } else assert.equal(key, "match");
      this.value = structuredClone(state);
      this.writes.push(this.value);
    },
    setAlarm(time) { this.alarms.push(time); },
    deleteAlarm() { this.alarms.push(null); },
  };
  return { room: restore(storage), storage };
}

function restore(storage) {
  const room = new MatchRoom({ storage }, {});
  keys.set(room, storage);
  return room;
}

function fetchRoom(room, path, body) {
  if (path === "event") body = { mcToken: keys.get(room).mcToken, ...body };
  const init = body && { method: "POST", body: JSON.stringify(body) };
  return room.fetch(new Request("https://room/" + path, init));
}

// NodeのResponseは101非対応。upgrade部分だけ差し替え、初回送信も実際のDOを通す。
async function connect(room, voterId = "") {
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
    const response = await room.fetch(new Request("https://room/ws" + (voterId ? "?voterId=" + voterId : ""), {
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
    async send(event, mcToken = keys.get(room).mcToken) {
      await room.handleClientMessage(socket, JSON.stringify({ type: "event", event, mcToken }));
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
    if (legacy) delete asLegacy(state).timeLimitElapsedMs;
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
  let client = await connect(room);
  assert.deepEqual(client.frames[0].state, setup());
  assert.deepEqual(storage.writes[0], setup());
  const response = await fetchRoom(room, "event", { type: "event", event: { type: "START_MATCH" } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), client.frames[1].state);
  assert.equal(client.frames[1].state.timeLimitElapsedMs, 0);
  assert.deepEqual(await (await fetchRoom(room, "state")).json(), storage.value);
  now += 10_000;
  await client.send({ type: "NOMINATE_FIRST", team: "red" });
  now += 4000;
  assert.equal(render(storage.value), '<p class="match-timer">2:50</p>');
  client = await connect(restore(storage));
  await client.send({ type: "COMPLETE_FIRST_ANSWER" });
  now += 12_500;
  assert.equal(render((await connect(restore(storage))).frames[0].state), '<p class="match-timer">2:38</p>');
  const { state } = await client.send({ type: "NOMINATE" });
  assert.equal(state.timeLimitElapsedMs, 22_500);
  assert.deepEqual(storage.value, state);
  assert.deepEqual(storage.alarms, [null, 181_000, null, 75_000, null]);
  now += 60_000;
  for (const instance of [restore(storage), roomWithStorage(storage.value).room]) {
    const [frame] = (await connect(instance)).frames;
    assert.equal(frame.serverTime, now);
    assert.deepEqual(frame.state, state);
    assert.deepEqual(await (await fetchRoom(instance, "state")).json(), state);
    assert.equal(matchTimeLimitRemainingMs(frame.state, now), 157_500);
    assert.equal(render(frame.state), '<p class="match-timer">2:38</p>');
  }
});

test("旧storageは復元時だけ欠落を補い、再復元しても同じ", async () => {
  for (const limit of [180_000, undefined]) {
    const legacy = asLegacy(setup());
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
  const { room } = roomWithStorage(asLegacy({ ...setup(), timeLimitElapsedMs: null }));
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
    { timeLimitElapsedMs: undefined }, { timeLimitElapsedMs: null }, { progress: undefined },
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
  delete asLegacy(legacy.state).timeLimitElapsedMs;
  const first = readSnapshot(legacy, frame.serverTime - 50, -Infinity);
  assert.equal(first.clockOffset, 50);
  assert.deepEqual(first.state, asLegacy(structuredClone(frame.state)));
  assert.equal(Object.hasOwn(legacy.state, "timeLimitElapsedMs"), false);
  await client.send({ type: "NOMINATE_FIRST", team: "red" });
  const moving = await client.send({ type: "COMPLETE_FIRST_ANSWER" });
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

test("秒は切り上げ、30秒以下を強調し、延長・時間切れ・到達を区別する", (t) => {
  t.mock.method(Date, "now", () => 0);
  const state = transition(setup(), { type: "START_MATCH" }, 0);
  for (const [remaining, text, modifier = ""] of [
    [60_001, "1:01"], [60_000, "1:00"], [59_999, "1:00"], [30_001, "0:31"],
    [30_000, "0:30", "urgent"], [1001, "0:02", "urgent"], [1000, "0:01", "urgent"],
    [1, "0:01", "urgent"], [0, "0:00", "expired"],
  ]) {
    const className = modifier ? "match-timer match-timer--" + modifier : "match-timer";
    const sample = { ...state, timeLimitElapsedMs: 180_000 - remaining };
    assert.equal(matchTimeLimitRemainingMs(sample, 0), remaining);
    assert.equal(render(sample),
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
    removeItem: key => saved.delete(key),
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
      await client.send({ type: "NOMINATE_FIRST", team: "red" });
      const moving = await client.send({ type: "COMPLETE_FIRST_ANSWER" });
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
      const last = client.frames.at(-1).state;
      check(last, 240_000, "4:00");
      assert.equal(last.progress.kind, "last");
      await client.send({ type: "NOMINATE" });
      const { state: decision } = await client.send({ type: "CLOSE_VOTING" });
      check(decision, 240_000, "4:00");
      const { state: finished } = await client.send({
        type: "CONFIRM_MATCH_RESULT", decisionId: decision.decisionId, result: "red",
      });
      assert.equal(finished.matchEndReason, "arrival");
      check(finished, 240_000, "");
      const reset = await client.send(type === "NEW_MATCH" ? { type, ...body } : { type });
      assert.equal(reset.state.votingRoundId, voting.state.votingRoundId + 1);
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
    await client.send({ type: "NOMINATE_FIRST", team: "red" });
    const moving = await client.send({ type: "COMPLETE_FIRST_ANSWER" });
    const voting = await client.send({ type: "NOMINATE" });
    const setupFrame = { ...started, state: { ...createMatch(
      { ...request.config, matchTimeLimitMs: limit }, request.red, request.blue, request.topic) } };
    for (const [frame, expected] of [
      [setupFrame, limit === null ? "" : '<p class="match-timer">3:00</p>'],
      [started, limit === null ? "" : '<p class="match-timer">3:00</p>'],
      [moving, ""], [voting, ""],
    ]) {
      const legacy = structuredClone(frame);
      delete asLegacy(legacy.state).timeLimitElapsedMs;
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

test("Workerが鍵を一度だけ返し、HTTP・投影・観客からの進行と廃止操作を拒否する", async () => {
  const { room, storage } = roomWithStorage();
  const env = { MATCH_ROOM: {
    newUniqueId: () => "room", idFromString: id => id,
    get: () => ({ fetch: (url, init) => room.fetch(new Request(url, init)) }),
  } };
  const post = (path, body) => app.request("/api/matches" + path, {
    method: "POST", body: JSON.stringify(body),
  }, env);
  const { matchId, mcToken } = await (await post("", request)).json();
  assert.equal(matchId, "room");
  assert.ok(mcToken && mcToken === storage.mcToken);
  assert.equal((await post("", request)).ok, false);
  const body = { type: "event", event: { type: "START_MATCH" } };
  for (const token of [undefined, "", "other"]) {
    assert.equal((await post("/room/events", { ...body, mcToken: token })).status, 403);
  }
  const observer = await connect(room);
  const voter = await connect(room, "one");
  assert.equal((await observer.send(body.event, null)).type, "error");
  assert.equal((await voter.send(body.event)).type, "error");
  assert.equal((await voter.send({ type: "AUDIENCE_VOTE_CAST", team: "blue" })).accepted, false);
  assert.equal((await post("/room/events", {
    ...body, mcToken, event: { type: "AUDIENCE_VOTE_CAST", team: "red" },
  })).status, 403);
  const old = { type: "FIRST_DONE", team: "blue" };
  assert.equal((await post("/room/events", { ...body, mcToken, event: old })).status, 400);
  assert.match((await observer.send(old)).message, /更新/);
  assert.equal(storage.writes.length, 1);
  assert.equal((await post("/room/events", { ...body, mcToken })).status, 200);
  assert.ok(!JSON.stringify([observer.frames, voter.frames, storage.writes]).includes(mcToken));
});

for (const stop of [false, true]) {
  test(`同票→時間切れ→観客票→延長→${stop ? "阻止と確認" : "無操作で逆転"}`, async (t) => {
    let now = 0;
    t.mock.method(Date, "now", () => now);
    const { room, storage } = roomWithStorage();
    await fetchRoom(room, "create", { ...request, config: { ...request.config, matchTimeLimitMs: 6000, centerToEdgeMs: 50000 } });
    const mc = await connect(room);
    const voter = await connect(room, "one");
    const send = event => mc.send(event);
    const first = { type: "NOMINATE_FIRST", team: "red" };
    const complete = { type: "COMPLETE_FIRST_ANSWER" };
    const nominate = { type: "NOMINATE" };
    const close = { type: "CLOSE_VOTING" };
    await send({ type: "START_MATCH" });
    await send(first);
    await send(complete);
    now = 1000;
    await send(nominate);
    await send(close);
    assert.equal(storage.value.phase, "tie_writing");
    await send({ type: "CORRECT_MARKER_POSITION", position: 51 });
    now = 2000;
    await send(first);
    await send(complete);
    now = 5999;
    await room.alarm();
    assert.equal(storage.alarms.at(-1), 6000);
    now = 8000;
    await room.alarm();
    assert.deepEqual(storage.value.movement, { status: "frozen", position: 55 });
    assert.match(render(storage.value), /0:00/);
    await send(nominate);
    for (const team of ["red", "red", "blue"]) {
      assert.equal((await voter.send({ type: "AUDIENCE_VOTE_CAST", team })).accepted, true);
    }
    assert.deepEqual(storage.value.audienceVotes, { red: 0, blue: 1 });
    await send(close);
    assert.match(render(storage.value), /延長中/);
    assert.equal(storage.alarms.at(-1), 13001);
    if (stop) {
      now = 12000;
      await send(nominate);
      const { state } = await send(close);
      assert.equal(state.phase, "decision");
      assert.equal(state.winner, null);
      now = 999999;
      const restored = await connect(restore(storage));
      assert.deepEqual(restored.frames[0].state, state);
      const event = { type: "CONFIRM_MATCH_RESULT", decisionId: state.decisionId, result: "red" };
      assert.equal((await restored.send({ ...event, result: "blue" })).type, "error");
      assert.equal((await restored.send(event)).state.winner, "red");
      assert.equal((await restored.send(event)).type, "error");
    } else {
      now = 999999;
      await room.alarm();
      assert.equal(voter.frames.at(-1).state.winner, "blue");
      assert.equal(storage.value.movement.position, 49.999);
      const count = storage.writes.length;
      await room.alarm();
      assert.equal(storage.writes.length, count);
    }
  });
}

test("思考期限の先着経路と裁定の世代・競合を検査する", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  for (const path of ["state", "ws", "event", "alarm"]) {
    now = 0;
    const { room, storage } = roomWithStorage();
    await fetchRoom(room, "create", request);
    const mc = await connect(room);
    await mc.send({ type: "START_MATCH" });
    now = 180000;
    if (path === "ws") await connect(room);
    if (path === "alarm") await room.alarm();
    if (path === "state") await fetchRoom(room, path);
    if (path === "event") assert.equal((await mc.send({ type: "NOMINATE" })).type, "error");
    assert.equal(storage.value.progress.kind, "lastChoose");
    await mc.send({ type: "NOMINATE_FIRST", team: "red" });
    await mc.send({ type: "COMPLETE_FIRST_ANSWER" });
    const event = { type: "CONFIRM_MATCH_RESULT", decisionId: 1, result: "draw" };
    const restored = await connect(restore(storage));
    assert.deepEqual(restored.frames[0].state, storage.value);
    for (const decisionId of [undefined, null, 0]) {
      assert.equal((await restored.send({ ...event, decisionId })).type, "error");
    }
    await Promise.all([restored.send({ type: "NOMINATE" }), restored.send(event)]);
    assert.equal(storage.value.phase, "voting");
    await restored.send({ type: "VOTE_RESULT", redVotes: 2, blueVotes: 2 });
    assert.deepEqual(storage.value.progress.tally, { red: 2, blue: 2, source: "manual" });
    assert.equal((await restored.send(event)).type, "error");
    assert.equal((await restored.send({ ...event, decisionId: 2 })).state.phase, "finished");
  }
});

test("累積欠落は新形式では不明、進行の破損は制限オフでも拒否する", () => {
  const state = transition(setup(), { type: "START_MATCH" }, 0);
  const snapshot = patch => readSnapshot({
    type: "state", state: { ...state, ...patch }, serverTime: 50,
  }, 10, -Infinity);
  assert.equal(render(snapshot({ timeLimitElapsedMs: undefined }).state), "");
  for (const patch of [
    { schemaVersion: undefined }, { decisionId: undefined }, { progress: undefined },
    { progress: { kind: "thinking", thinkingSinceMs: null } }, { timeLimitElapsedMs: 180001 },
    { config: { ...state.config, matchTimeLimitMs: null }, progress: { kind: "lastChoose" } },
    { teams: null }, { currentAnswerer: null }, { matchStartTime: NaN },
    { speedMultiplier: "1" }, { topic: {} }, { qrVisible: 1 },
  ]) assert.throws(() => snapshot(patch), JSON.stringify(patch));
  assert.equal(snapshot({}).clockOffset, 40);
});

test("旧試合を閲覧しても新ルールで操作・期限処理を行わない", async () => {
  const old = asLegacy(transition(setup(), { type: "START_MATCH" }, 0));
  const { room, storage } = roomWithStorage(old);
  const client = await connect(room);
  await room.alarm();
  assert.equal((await client.send({ type: "RESET_MATCH" })).type, "error");
  assert.equal(storage.value.phase, "initial_writing");
  assert.deepEqual(storage.writes, []);
  assert.deepEqual(storage.alarms, [null]);
});

test("MCの単独裁定を復元し、リセット・次試合後に過去の世代を拒否する", async (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const { room, storage } = roomWithStorage();
  await fetchRoom(room, "create", request);
  let mc = await connect(room);
  let previous;
  for (const result of ["red", "blue", "draw"]) {
    await mc.send({ type: "START_MATCH" });
    now += 180000;
    const response = await fetchRoom(restore(storage), "event", {
      type: "event", event: { type: "NOMINATE_FIRST", team: "blue" },
    });
    assert.equal(response.status, 200);
    assert.equal(storage.value.progress.expired, true);
    mc = await connect(restore(storage));
    const { state } = await mc.send({ type: "COMPLETE_FIRST_ANSWER" });
    assert.equal(state.votingRoundId, 0);
    const event = { type: "CONFIRM_MATCH_RESULT", result, decisionId: state.decisionId };
    if (previous) assert.equal((await mc.send(previous)).type, "error");
    assert.equal((await mc.send(event)).state.winner, result === "draw" ? null : result);
    assert.equal((await mc.send({ type: "NOMINATE" })).type, "error");
    previous = event;
    const reset = result === "red" ? { type: "RESET_MATCH" } : { type: "NEW_MATCH", ...request };
    assert.equal((await mc.send(reset)).state.decisionId, state.decisionId);
  }
});

test("延長中の中央越えを遅着入力より優先し、拒否した観客票を記録しない", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const { room, storage } = roomWithStorage();
  await fetchRoom(room, "create", { ...request, config: { ...request.config, matchTimeLimitMs: 1000 } });
  const mc = await connect(room);
  const voter = await connect(room, "one");
  await mc.send({ type: "START_MATCH" });
  await mc.send({ type: "NOMINATE_FIRST", team: "blue" });
  await mc.send({ type: "COMPLETE_FIRST_ANSWER" });
  now = 1000;
  await mc.send({ type: "NOMINATE" });
  await mc.send({ type: "VOTE_RESULT", redVotes: 1, blueVotes: 0 });
  now = storage.alarms.at(-1);
  const writes = storage.writes.length;
  assert.equal((await voter.send({ type: "AUDIENCE_VOTE_CAST", team: "blue" })).accepted, false);
  assert.equal(storage.writes.length, writes + 1);
  assert.equal(storage.value.winner, "red");
  assert.equal(room.votedTeamByVoter.size, 0);
  assert.equal((await mc.send({ type: "NOMINATE" })).type, "error");
});

test("補正の可否が画面とサーバーで一致し、拒否時に予約・状態を変えない", async (t) => {
  t.mock.method(Date, "now", () => 0);
  const start = transition(setup(), { type: "START_MATCH" }, 0);
  const present = transition(start, { type: "NOMINATE_FIRST", team: "red" }, 0);
  const moving = transition(present, { type: "COMPLETE_FIRST_ANSWER" }, 0);
  const nominate = state => transition(state, { type: "NOMINATE" }, 0);
  const close = state => transition(state, { type: "CLOSE_VOTING" }, 0);
  const vote = nominate(moving);
  const tie = close(vote);
  const last = checkTimers(moving, 100000);
  const decision = close(nominate(last));
  const overtime = transition(nominate({ ...last, progress: { kind: "last", cause: "both" },
    timeLimitElapsedMs: 180000 }), { type: "VOTE_RESULT", redVotes: 0, blueVotes: 1 }, 0);
  for (const state of [setup(), start, present, moving, vote, tie, last, nominate(last), decision,
    checkTimers(tie, 180000), overtime, nominate(overtime), checkTimers(overtime, 999999)]) {
    const { room, storage } = roomWithStorage(state);
    const client = await connect(room);
    const response = await client.send({ type: "CORRECT_MARKER_POSITION", position: 55 });
    assert.equal(response.type === "state", canCorrectMarker(state));
    if (!canCorrectMarker(state)) {
      assert.deepEqual(storage.value, state);
      assert.deepEqual(storage.alarms, []);
    } else {
      assert.equal(storage.value.votingRoundId, state.votingRoundId);
      assert.deepEqual(storage.value.audienceVotes, state.audienceVotes);
    }
  }
});

test("MCの操作権限を接続先と試合ごとに分け、破棄時はその鍵だけ削除する", (t) => {
  const saved = mockSettings(t);
  const key = mcKey("https://one", "same");
  storeMcToken(key, "only-one");
  assert.equal(readMcToken(key), "only-one");
  assert.equal(readMcToken(mcKey("https://two", "same")), null);
  assert.equal(readMcToken(mcKey("https://one", "other")), null);
  storeMcToken(key, null);
  assert.equal(readMcToken(key), null);
  assert.equal(saved.get("donOogiri.matchId"), "same");
});

test("同じ時差で思考・前進の表示を切り上げ、0と残り30秒の境界も揃える", (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const thinking = transition({ ...setup(), config: { ...request.config, centerToEdgeMs: 200000 } },
    { type: "START_MATCH" }, 0);
  const presenting = transition(thinking, { type: "NOMINATE_FIRST", team: "red" }, 0);
  const moving = transition(presenting, { type: "COMPLETE_FIRST_ANSWER" }, 0);
  for (const [remaining, label] of [[60001, "1:01"], [60000, "1:00"], [59999, "1:00"],
    [30001, "0:31"], [30000, "0:30"], [1001, "0:02"], [1000, "0:01"], [1, "0:01"], [0, "0:00"]]) {
    const serverTime = 180000 - remaining;
    now = serverTime - 75;
    for (const state of [thinking, moving]) {
      const props = readSnapshot({ type: "state", state, serverTime }, now, -Infinity);
      const html = renderToStaticMarkup(createElement(MatchTimer, props));
      assert.equal(matchTimeLimitRemainingMs(state, now + props.clockOffset), remaining);
      assert.equal(readTimerDisplay(state, serverTime).remainingMs, remaining);
      assert.ok(html.includes(">" + label + "<"), html);
      assert.equal(html.includes("--urgent"), remaining > 0 && remaining <= 30000);
    }
  }
});

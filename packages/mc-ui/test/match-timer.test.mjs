import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMatch, createRoom, toAudienceDisplay, matchTimeLimitRemainingMs, readTimerDisplay, transition } from "@don-oogiri/engine";
import { MatchTimer } from "../src/MatchTimer.tsx";
import { readProjectionSnapshot } from "../src/projectionChannel.ts";
import { parseRoomFrame } from "../src/useRoomSocket.ts";
import { createMatchController } from "../src/matchController.ts";
import { mcKey, readMcToken, storeMcToken, resolveLastMatchConfig } from "../src/settings.ts";

const request = {
  config: { laneLength: 100, centerToEdgeMs: 60_000, matchTimeLimitMs: 180_000 },
  red: { name: "赤", members: ["赤1", "赤2", "赤3"] },
  blue: { name: "青", members: ["青1", "青2", "青3"] },
  topic: "お題",
};

function render(state, clock = () => 0) {
  return renderToStaticMarkup(createElement(MatchTimer, { state, clock }));
}

function setup() {
  return createMatch({ ...request.config }, request.red, request.blue, request.topic);
}

test("秒は切り上げ、30秒以下を強調し、延長・時間切れ・到達を区別する", () => {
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

test("同じ時差で思考・前進の表示を切り上げ、0と残り30秒の境界も揃える", () => {
  const thinking = transition({ ...setup(), config: { ...request.config, centerToEdgeMs: 200000 } },
    { type: "START_MATCH" }, 0);
  const presenting = transition(thinking, { type: "NOMINATE_FIRST", team: "red" }, 0);
  const moving = transition(presenting, { type: "COMPLETE_FIRST_ANSWER" }, 0);
  for (const [remaining, label] of [[60001, "1:01"], [60000, "1:00"], [59999, "1:00"],
    [30001, "0:31"], [30000, "0:30"], [1001, "0:02"], [1000, "0:01"], [1, "0:01"], [0, "0:00"]]) {
    const sentAt = 180000 - remaining;
    const now = sentAt - 75;
    for (const state of [thinking, moving]) {
      const props = readProjectionSnapshot({ type: "state", state, sentAt }, now, -Infinity);
      const html = render(props.state, () => now + props.clockOffset);
      assert.equal(html, render(state, () => sentAt));
      assert.equal(matchTimeLimitRemainingMs(state, now + props.clockOffset), remaining);
      assert.equal(readTimerDisplay(state, sentAt).remainingMs, remaining);
      assert.ok(html.includes(">" + label + "<"), html);
      assert.equal(html.includes("--urgent"), remaining > 0 && remaining <= 30000);
    }
  }
});

test("旧サーバーの累積なしの配信を無視し、ローカルの残り時間を描く", () => {
  const mc = createMatchController({ now: () => 0, setTimer() {}, clearTimer() {},
    sendCommand: () => false, publish() {}, onChange() {} });
  const local = setup();
  const room = createRoom(toAudienceDisplay(local));
  const frame = parseRoomFrame(JSON.stringify({ type: "room", room }));
  assert.deepEqual(frame, { kind: "room", room });
  mc.onRoom(frame.room);
  mc.adopt(local);
  mc.dispatch({ type: "START_MATCH" });
  const before = mc.state;
  const legacy = { ...before, schemaVersion: 2 };
  delete legacy.timeLimitElapsedMs;
  for (const message of [{ type: "state", state: legacy, serverTime: 5000 }, { type: "vote_ack" }, { type: "other" }]) {
    const parsed = parseRoomFrame(JSON.stringify(message));
    if (parsed.kind === "room") mc.onRoom(parsed.room);
    assert.deepEqual(parsed, { kind: "ignored" });
    assert.equal(mc.state, before);
    assert.equal(render(mc.state), '<p class="match-timer">3:00</p>');
  }
  assert.throws(() => parseRoomFrame("{"));
  assert.throws(() => parseRoomFrame('{"type":"room","room":{}}'));
  assert.deepEqual(parseRoomFrame('{"type":"error","message":"NG","code":"forbidden"}'),
    { kind: "error", message: "NG", code: "forbidden" });
});

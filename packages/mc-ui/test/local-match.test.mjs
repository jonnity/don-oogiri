import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { canCorrectMarker, checkTimers, closeRound, createMatch, createRoom, matchTimeLimitRemainingMs,
  openRound, toAudienceDisplay, transition } from "@don-oogiri/engine";
import { createMatchController } from "../src/matchController.ts";
import { createMatchClock } from "../src/matchClock.ts";
import { getHotkeyActions, MatchControls } from "../src/MatchControls.tsx";
import { MatchTimer } from "../src/MatchTimer.tsx";
import { describeStatus, MarkerBar } from "../src/MarkerBar.tsx";
import { readProjectionSnapshot } from "../src/projectionChannel.ts";
import { SetupForm } from "../src/SetupForm.tsx";
import { PasteRosterContent } from "../src/PasteRosterDialog.tsx";
import { swallowFollowUpClicks } from "../src/followUpGuard.ts";
import { applyPaste, parsePaste, reviewPaste } from "../src/rosterPaste.ts";
import { resolveLastMatchConfig, resolveParticipantRoster, setLastMatchConfig, setParticipantRoster, toMatchTimeLimitMs } from "../src/settings.ts";

const request = {
  config: { laneLength: 100, centerToEdgeMs: 60_000, matchTimeLimitMs: 180_000 },
  red: { name: "赤", members: ["赤1", "赤2"] }, blue: { name: "青", members: ["青1", "青2"] }, topic: "お題",
};
const setup = () => createMatch(request.config, request.red, request.blue, request.topic);
const empty = createRoom(toAudienceDisplay(setup()));
const open = id => openRound(empty, id);
const closed = id => closeRound(open(id), id);
const start = { type: "START_MATCH" };
const first = { type: "NOMINATE_FIRST", team: "red" };
const complete = { type: "COMPLETE_FIRST_ANSWER" };
const nominate = { type: "NOMINATE" };
const manual = (redVotes, blueVotes) => ({ type: "VOTE_RESULT", redVotes, blueVotes });
const confirm = (result, decisionId = 1) => ({ type: "CONFIRM_MATCH_RESULT", decisionId, result });
const opening = roundId => ({ type: "OPEN_VOTING", roundId });
const closing = roundId => ({ type: "CLOSE_VOTING", roundId });

function harness(initial = setup()) {
  const timers = new Map(), commands = [], published = [];
  const h = { now: 0, sending: true, commands, published, timers };
  const clock = createMatchClock(() => h.now);
  const mc = createMatchController({
    now: clock,
    setTimer(cb, ms) { timers.set(cb, clock() + ms); return cb; },
    clearTimer(id) { timers.delete(id); },
    sendCommand(command) {
      if (!h.sending) return false;
      assert.doesNotMatch(JSON.stringify(command), /"[^"]*(Ms|Time|elapsed)[^"]*":/);
      commands.push(command);
      return true;
    },
    publish(state, sentAt) { published.push({ state, sentAt }); },
    onChange() {},
  });
  mc.onConnectionChange(true);
  if (initial) {
    mc.onRoom(empty);
    mc.adopt(initial);
  }
  return Object.assign(h, {
    mc, send: (...events) => events.forEach(event => mc.dispatch(event)),
    render: () => renderToStaticMarkup(createElement(MatchTimer, { state: mc.state, clock })),
    fire(at, due = at) {
      h.now = at;
      const cb = [...timers].find(([, time]) => time === due)?.[0];
      assert.ok(cb, '予約なし ' + due + ' / ' + [...timers.values()]);
      timers.delete(cb);
      cb();
    },
    due: () => [...timers.values()],
  });
}

test("同じ時計で思考と前進だけを計時し、投影へ状態変化を送る", () => {
  const h = harness();
  h.now = 1000;
  h.send(start);
  assert.equal(h.mc.state.timeLimitElapsedMs, 0);
  assert.match(h.render(), /3:00/);
  assert.deepEqual(h.due(), [181000]);
  h.now = 11000;
  assert.match(h.render(), /2:50/);
  h.send(first);
  assert.deepEqual(h.due(), []);
  h.now = 15000;
  assert.match(h.render(), /2:50/);
  h.send(complete);
  assert.deepEqual(h.due(), [75000]);
  h.now = 27500;
  assert.match(h.render(), /2:38/);
  h.send(nominate);
  assert.equal(h.mc.state.timeLimitElapsedMs, 22500);
  assert.deepEqual(h.commands, [opening(1)]);
  h.mc.onRoom(open(1));
  assert.deepEqual(h.due(), []);
  h.now += 60000;
  assert.match(h.render(), /2:38/);
  assert.deepEqual(h.published.map(p => p.sentAt), [0, 1000, 11000, 15000, 27500]);
  assert.equal(h.published.at(-1).state, h.mc.state);
});

test("時計は巻き戻らず、前に進んだ分は消費する", () => {
  const samples = [5, 3, 4, 7, 90000];
  const clock = createMatchClock(() => samples.shift());
  assert.deepEqual(Array.from({ length: 5 }, clock), [5, 5, 5, 7, 90000]);
});

for (const moving of [false, true]) {
  test(`早発火で同じ参照でも1件だけ再予約し、期限で止まる（前進 ${moving}）`, () => {
    const h = harness();
    h.send(start);
    if (moving) h.send(first, complete);
    const due = moving ? 60000 : 180000;
    const before = h.mc.state;
    h.fire(due - 1, due);
    assert.equal(h.mc.state, before);
    assert.deepEqual(h.due(), [due]);
    h.fire(due);
    assert.equal(h.mc.state.progress.kind, moving ? "last" : "lastChoose");
    assert.notEqual(h.mc.state.phase, "finished");
    assert.deepEqual(h.due(), []);
  });
}

const short = { ...request, config: { ...request.config, centerToEdgeMs: 50000, matchTimeLimitMs: 5000 } };

function pushingBack(t) {
  const h = harness(createMatch({ ...short.config, matchTimeLimitMs: 6000 }, request.red, request.blue, request.topic));
  t.after(() => h.mc.dispose());
  h.send(start, first, complete);
  h.now = 4000;
  h.send(nominate);
  h.mc.onRoom(open(1));
  h.send(manual(0, 1));
  h.mc.onRoom(closed(1));
  assert.deepEqual(h.due(), [6000]);
  assert.deepEqual(h.commands, [opening(1), closing(1)]);
  h.commands.length = 0;
  return h;
}

function checkScreens(h, timer, status) {
  const message = { type: "state", matchId: "m", ...structuredClone(h.published.at(-1)) };
  const projection = readProjectionSnapshot(message, message.sentAt, -Infinity);
  const render = state => [MatchTimer, MarkerBar].map(component =>
    renderToStaticMarkup(createElement(component, { state, clock: () => h.now })));
  const mc = render(h.mc.state);
  assert.deepEqual(render(projection.state), mc);
  assert.match(mc[0], timer);
  assert.match(mc[1], status);
  return mc[1];
}

function checkNomination(state, label) {
  const actions = getHotkeyActions(state);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].label, label);
  assert.deepEqual(actions[0].intent, { kind: "event", event: nominate });
  assert.deepEqual(actions[0].keys, ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);
  const controls = renderToStaticMarkup(createElement(MatchControls, { state, enabled: true }));
  assert.ok(controls.includes("<button>" + label));
  return controls;
}

test("押し返し中は満了で延長だけを配信し、MCと投影で同じ位置・時計を表示する", t => {
  const h = pushingBack(t);
  const count = h.published.length;
  h.fire(5999, 6000);
  assert.deepEqual(h.due(), [6000]);
  assert.equal(h.published.length, count);
  checkScreens(h, /0:01/, /🔵進行中（端まで/);
  h.fire(6000);
  assert.deepEqual(h.published.slice(count), [{ state: h.mc.state, sentAt: 6000 }]);
  assert.deepEqual(h.mc.state.progress, { kind: "overtime", comebackTeam: "blue" });
  assert.equal(h.mc.state.movement.status, "advancing");
  assert.deepEqual(h.due(), [8001]);
  const bar = checkScreens(h, /延長中/, /延長・🔵進行中（中央まで2\.0秒）/);
  assert.match(bar, /marker-bar__status--blue/);
  assert.match(bar, /left:52%;transition-duration:0ms/);
  assert.doesNotMatch(checkNomination(h.mc.state, "指名（前進ストップ→投票開始）"), /ラスト1答/);
  h.now = 7000;
  h.mc.onHello();
  assert.deepEqual(h.published.slice(count + 1), [{ state: h.mc.state, sentAt: 7000 }]);
  assert.match(checkScreens(h, /延長中/, /中央まで1\.0秒/), /left:51%/);
  h.fire(8001);
  assert.deepEqual(h.due(), []);
  assert.deepEqual(h.commands, []);
  assert.doesNotMatch(checkScreens(h, /0:00/, /ラスト1答・時間切れ/), /まで/);
  checkNomination(h.mc.state, "指名（ラスト1答→投票開始）");
});

test("満了の処理が中央越えまで遅れたら最後の状態だけを投影に送る", t => {
  const h = pushingBack(t);
  const count = h.published.length;
  h.fire(999_999, 6000);
  assert.deepEqual(h.published.slice(count), [{ state: h.mc.state, sentAt: 999_999 }]);
  assert.deepEqual(h.mc.state.movement, { status: "frozen", position: 49.999 });
  checkScreens(h, /0:00/, /ラスト1答・時間切れ/);
  assert.deepEqual(h.due(), []);
  assert.deepEqual(h.commands, []);
});

for (const at of [6000, 7000, 8000, 8001]) {
  test(`押し返し中の指名はタイマーとどちらが先でも1回だけ投票を開く（${at}）`, t => {
    const states = [false, true].map(timerFirst => {
      const h = pushingBack(t);
      h.now = at;
      if (timerFirst) h.fire(at, 6000);
      h.send(nominate);
      assert.deepEqual(h.commands, [opening(2)]);
      h.mc.onRoom(open(2));
      assert.deepEqual(h.due(), []);
      assert.equal(h.mc.state.votingRoundId, 2);
      if (at <= 8000) {
        assert.doesNotMatch(checkScreens(h, /延長中/, /延長・投票中/), /まで/);
      } else {
        checkScreens(h, /0:00/, /ラスト1答・投票中/);
      }
      return h.mc.state;
    });
    assert.deepEqual(states[0], states[1]);
  });
}

test("試合作成の説明で劣勢側の前進中の延長とラスト1答を区別する", t => {
  mockSettings(t);
  const html = renderToStaticMarkup(createElement(SetupForm, { isSubmitting: false }));
  assert.match(html, /制限時間\(分\)。.*劣勢側が前進中ならそのまま延長.*それ以外の時間切れ・端到達ではラスト1答/);
  assert.doesNotMatch(html, /時間切れ・端到達でラスト1答です/);
  assert.match(html, /試合を作成/);
});

for (const delay of [0, 5000, "指名"]) {
  test(`延長の中央越えは時間切れのラスト1答で停止（${delay}）`, () => {
    const h = harness(null);
    h.mc.onRoom(empty);
    h.mc.create(short);
    h.send(start, first, complete);
    h.fire(10000, 5000);
    assert.deepEqual(h.mc.state.movement, { status: "frozen", position: 55 });
    assert.equal(h.mc.state.timeLimitElapsedMs, 5000);
    assert.equal(h.mc.state.progress.kind, "last");
    h.send(nominate);
    h.mc.onRoom(open(1));
    h.send(manual(0, 1));
    h.mc.onRoom(closed(1));
    assert.match(h.render(), /延長中/);
    assert.deepEqual(h.due(), [15001]);
    h.commands.length = 0;
    if (delay === "指名") h.now = 15002;
    else {
      h.fire(15001 + delay, 15001);
      assert.deepEqual(h.commands, []);
      assert.deepEqual(h.due(), []);
      assert.equal(h.mc.state.phase, "challenge_writing");
      assert.equal(describeStatus(h.mc.state), "ラスト1答・時間切れ");
      assert.match(h.render(), /0:00/);
    }
    h.send(nominate);
    assert.equal(h.mc.state.phase, "voting");
    assert.deepEqual(h.mc.state.progress, { kind: "last", cause: "time" });
    assert.deepEqual(h.mc.state.movement, { status: "frozen", position: 49.999 });
    assert.deepEqual(h.commands, [opening(2)]);
    h.send(manual(0, 1));
    assert.equal(h.mc.state.phase, "decision");
    assert.equal(h.mc.state.winner, null);
    h.send(confirm("blue"));
    assert.equal(h.mc.state.phase, "finished");
    assert.equal(h.mc.state.winner, "blue");
  });
}

function voting() {
  const h = harness();
  h.send(start, first, complete, nominate);
  h.mc.onRoom(open(1));
  return h;
}

test("締切要求を重複させず、切断・5秒経過・送信失敗でやり直せる", () => {
  const h = voting(), { mc } = h;
  mc.requestClose();
  mc.requestClose();
  assert.equal(mc.closing, 1);
  assert.deepEqual(h.commands, [opening(1), closing(1)]);
  assert.deepEqual(getHotkeyActions(mc.state)[0].intent, { kind: "closeVoting" });
  const controls = () => renderToStaticMarkup(createElement(MatchControls, {
    state: mc.state, room: mc.room, enabled: true, roomReady: h.sending, closing: mc.closing,
  }));
  assert.match(controls(), /class="close-voting"[^>]*disabled="">締め切り中…/);
  mc.onConnectionChange(false);
  assert.equal(mc.closing, null);
  assert.deepEqual(h.due(), []);
  mc.onConnectionChange(true);
  mc.requestClose();
  h.fire(5000);
  assert.equal(mc.closing, null);
  assert.match(mc.lastError, /締切を確認できません/);
  h.sending = false;
  mc.requestClose();
  assert.equal(mc.closing, null);
  assert.match(mc.lastError, /接続していない/);
  assert.match(controls(), /接続していない/);
  h.sending = true;
  mc.requestClose();
  assert.equal(mc.closing, 1);
  mc.onRoom(closed(1));
  const after = mc.state;
  assert.equal(after.phase, "tie_writing");
  assert.equal(mc.closing, null);
  mc.onRoom(closed(1));
  assert.equal(mc.state, after);
});

test("手入力とリセットは保留を解除し、遅れた締切を適用しない", () => {
  for (const event of [manual(1, 0), { type: "RESET_MATCH" }, { type: "NEW_MATCH", ...request }]) {
    const { mc, send } = voting();
    mc.requestClose();
    send(event);
    const state = mc.state;
    assert.equal(mc.closing, null);
    mc.onRoom(closed(1));
    assert.equal(mc.state, state);
    assert.equal(state.votingRoundId, 1);
  }
});

test("作り直すまで開いていた受付を維持し、番号を引き継ぐ", () => {
  const h = harness(null);
  assert.throws(() => h.mc.create(request));
  h.mc.onRoom(open(5));
  assert.throws(() => h.mc.create({ ...request, config: { ...request.config, matchTimeLimitMs: "3" } }));
  assert.equal(h.mc.state, null);
  assert.deepEqual(h.due(), []);
  assert.deepEqual(h.commands, []);
  h.mc.create(request);
  assert.deepEqual(h.commands, [closing(5)]);
  h.send(start, first, complete, nominate);
  assert.deepEqual(h.commands, [closing(5), opening(6)]);
});

test("adopt 前後の hello と公開、番号の巻き戻り拒否", () => {
  const h = harness(null);
  h.mc.onHello();
  const state = setup();
  h.mc.onRoom(empty);
  h.mc.adopt(state);
  h.mc.onHello();
  assert.deepEqual(h.published, [null, state, state].map(state => ({ state, sentAt: 0 })));
  const other = harness(null);
  other.mc.onRoom(open(3));
  other.mc.adopt(state);
  assert.equal(other.mc.state, null);
  assert.ok(other.mc.lastError);
  assert.deepEqual(other.published, []);
});

test("古い受付の締切は重複させず、タイムアウト・切断後に再送する", () => {
  const h = voting();
  h.send(manual(1, 0));
  h.mc.onRoom(open(1));
  h.mc.onRoom(open(1));
  assert.deepEqual(h.commands, [opening(1), closing(1)]);
  h.fire(5000);
  h.mc.onRoom(open(1));
  assert.equal(h.commands.length, 3);
  h.mc.onConnectionChange(false);
  h.mc.onConnectionChange(true);
  h.mc.onRoom(open(1));
  assert.deepEqual(h.commands.slice(2).filter(c => c.type === "CLOSE_VOTING"), [closing(1), closing(1)]);
});

test("送信失敗時は開閉を保留せず、次の照合で旧締切→新受付を各1回送る", () => {
  const h = voting();
  h.sending = false;
  h.send(manual(1, 0), nominate);
  assert.deepEqual(h.due(), []);
  h.sending = true;
  h.commands.length = 0;
  h.mc.onRoom(open(1));
  h.mc.onRoom(closed(1));
  assert.deepEqual(h.commands, [closing(1), opening(2)]);
  h.fire(5000);
  h.mc.onRoom(closed(1));
  assert.deepEqual(h.commands.at(-1), opening(2));
  assert.equal(h.commands.length, 3);
  h.mc.onRoom(open(2));
  assert.deepEqual(h.due(), []);
});

test("通信なしでも手入力で最後まで進め、表示の相違は再接続後に直す", () => {
  const h = harness();
  h.sending = false;
  h.send(start, first, complete);
  h.fire(60000);
  h.send(nominate, manual(2, 0), confirm("red"));
  assert.equal(h.mc.state.phase, "finished");
  assert.deepEqual(h.commands, []);
  h.sending = true;
  h.mc.onRoom(empty);
  assert.deepEqual(h.commands, [{ type: "SET_DISPLAY", display: toAudienceDisplay(h.mc.state) }]);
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


test("補正の可否が画面とローカル進行で一致し、拒否時に予約・状態を変えない", () => {
  const start = transition(setup(), { type: "START_MATCH" }, 0);
  const present = transition(start, { type: "NOMINATE_FIRST", team: "red" }, 0);
  const moving = transition(present, { type: "COMPLETE_FIRST_ANSWER" }, 0);
  const nominate = state => transition(state, { type: "NOMINATE" }, 0);
  const close = state => transition(state, { type: "CLOSE_VOTING", votingRoundId: state.votingRoundId, redVotes: 0, blueVotes: 0 }, 0);
  const vote = nominate(moving);
  const tie = close(vote);
  const last = checkTimers(moving, 100000);
  const decision = close(nominate(last));
  const overtime = transition(nominate({ ...last, progress: { kind: "last", cause: "both" },
    timeLimitElapsedMs: 180000 }), { type: "VOTE_RESULT", redVotes: 0, blueVotes: 1 }, 0);
  for (const state of [setup(), start, present, moving, vote, tie, last, nominate(last), decision,
    checkTimers(tie, 180000), overtime, nominate(overtime), checkTimers(overtime, 999999)]) {
    const h = harness(state);
    const before = [...h.timers], commands = [...h.commands];
    h.send({ type: "CORRECT_MARKER_POSITION", position: 55 });
    assert.equal(h.mc.lastError === null, canCorrectMarker(state));
    if (!canCorrectMarker(state)) {
      assert.equal(h.mc.state, state);
      assert.deepEqual([...h.timers], before);
      assert.deepEqual(h.commands, commands);
    } else {
      assert.equal(h.mc.state.votingRoundId, state.votingRoundId);
    }
  }
});

for (const enabled of [true, false]) {
  test(`保存設定（${enabled ? "5分" : "オフ"}）で次試合・リセット・再開始・再接続`, t => {
    const saved = mockSettings(t);
    const settings = { teamSize: 3, edgeToEdgeSeconds: 120, timeLimitEnabled: enabled, matchTimeLimitMinutes: 5 };
    setLastMatchConfig(settings);
    const loaded = resolveLastMatchConfig();
    assert.deepEqual(loaded, settings);
    const matchTimeLimitMs = loaded.timeLimitEnabled ? toMatchTimeLimitMs(loaded.matchTimeLimitMinutes) : null;
    const body = { ...request, config: { ...request.config, matchTimeLimitMs } };
    const h = harness(null), { mc, send } = h;
    mc.onRoom(empty);
    mc.create(body);
    function check(remaining, text) {
      assert.equal(mc.state.config.matchTimeLimitMs, enabled ? 300000 : null);
      assert.equal(matchTimeLimitRemainingMs(mc.state, h.now), enabled ? remaining : null);
      assert.equal(h.render(), enabled && text ? `<p class="match-timer">${text}</p>` : "");
    }
    check(300000, "5:00");
    for (const type of ["RESET_MATCH", "NEW_MATCH"]) {
      send(start, first, complete);
      h.now += 12500;
      check(287500, "4:48");
      send(nominate);
      const id = mc.state.votingRoundId;
      mc.onConnectionChange(false);
      h.now += 60000;
      mc.onConnectionChange(true);
      assert.deepEqual(h.commands.slice(-2), [{ type: "SET_DISPLAY", display: empty.display }, opening(id)]);
      check(287500, "4:48");
      mc.onRoom(open(id));
      send(manual(2, 1));
      mc.onRoom(closed(id));
      check(287500, "4:48");
      h.fire(h.now + 60000, h.now + 47500);
      assert.equal(mc.state.progress.kind, "last");
      check(240000, "4:00");
      send(nominate);
      mc.onRoom(closed(id + 1));
      check(240000, "4:00");
      send(confirm("red", mc.state.decisionId));
      assert.equal(mc.state.matchEndReason, "arrival");
      check(240000, "");
      send(type === "NEW_MATCH" ? { type, ...body } : { type });
      assert.equal(mc.state.votingRoundId, id + 1);
      check(300000, "5:00");
    }
    send(start);
    check(300000, "5:00");
    assert.equal(saved.get("donOogiri.matchId"), "same");
  });
}

test("思考期限にタイマーと操作のどちらが先着しても、裁定と追加指名が競合しない", () => {
  for (const timerFirst of [false, true]) {
    const h = harness(), { mc, send } = h;
    send(start);
    h.now = 180000;
    if (timerFirst) h.fire(h.now);
    send(first);
    assert.equal(mc.state.progress.expired, true);
    send(complete);
    for (const decisionId of [undefined, null, 0]) {
      send({ ...confirm("draw"), decisionId });
      assert.ok(mc.lastError);
    }
    send(nominate, confirm("draw"));
    assert.ok(mc.lastError);
    assert.equal(mc.state.phase, "voting");
    send(manual(2, 2), confirm("draw"));
    assert.deepEqual(mc.state.progress.tally, { red: 2, blue: 2, source: "manual" });
    assert.ok(mc.lastError);
    send(confirm("draw", 2));
    assert.equal(mc.state.phase, "finished");
  }
});

test("単独裁定はリセット・次試合後に過去の世代を拒否する", () => {
  const h = harness(), { mc, send } = h;
  let previous;
  for (const result of ["red", "blue", "draw"]) {
    send(start);
    h.now += 180000;
    send({ ...first, team: "blue" }, complete);
    assert.equal(mc.state.votingRoundId, 0);
    const event = confirm(result, mc.state.decisionId);
    if (previous) {
      send(previous);
      assert.ok(mc.lastError);
    }
    send(event);
    assert.equal(mc.state.winner, result === "draw" ? null : result);
    send(nominate);
    assert.ok(mc.lastError);
    previous = event;
    send(result === "red" ? { type: "RESET_MATCH" } : { type: "NEW_MATCH", ...request });
    assert.equal(mc.state.decisionId, event.decisionId);
  }
});

test("発表済みの通知が戻る前に投票を始めても、待機表示を受付より先に送る", () => {
  const h = harness();
  h.send(start);
  h.fire(180000);
  h.send(first, complete, nominate);
  assert.deepEqual(h.commands.map(c => c.display?.stage ?? c.type), ["lastAnswered", "waiting", "OPEN_VOTING"]);
});

test("前の締切の確認が遅れても、新しい締切の5秒待ちは解除しない", () => {
  const h = voting();
  h.send(manual(1, 0), nominate);
  h.mc.requestClose();
  h.mc.onRoom(closed(1));
  h.mc.onRoom(open(2));
  assert.equal(h.mc.closing, 2);
  h.fire(5000);
  assert.equal(h.mc.closing, null);
  assert.match(h.mc.lastError, /締切を確認できません/);
});

test("未確認の受付では前ラウンドの票を表示せず、手入力を案内する", () => {
  const h = voting();
  h.send(manual(1, 0), nominate);
  const html = renderToStaticMarkup(createElement(MatchControls, {
    state: h.mc.state, room: h.mc.room, enabled: true, roomReady: false, closing: null,
  }));
  assert.doesNotMatch(html, /現在の集計/);
  assert.match(html, /受付を開始できていません/);
  assert.match(html, /票数の手入力は使えます/);
  assert.match(html, /class="close-voting"[^>]*disabled/);
});

test("受付の開始が送信成功・応答なしなら5秒ごとに再送し、3回で諦めて手入力を案内する", () => {
  const h = voting();
  h.send(manual(1, 0));
  h.mc.onRoom(closed(1));
  h.commands.length = 0;
  h.send(nominate);
  assert.deepEqual(h.commands, [opening(2)]);
  // サーバーが拒否して error だけ返した場合など、部屋の更新が来ないまま5秒経つ。
  h.fire(5000);
  assert.deepEqual(h.commands, [opening(2), opening(2)]);
  assert.equal(h.mc.lastError, null);
  h.fire(10000);
  assert.deepEqual(h.commands, [opening(2), opening(2), opening(2)]);
  h.fire(15000);
  assert.equal(h.commands.length, 3);
  assert.deepEqual(h.due(), []);
  assert.match(h.mc.lastError, /受付を開始できませんでした.*手入力/);
  // 部屋の更新が来ても諦めた番号は再送しない。再接続で改めて試す。
  h.mc.onRoom(closed(1));
  assert.equal(h.commands.length, 3);
  h.mc.onConnectionChange(false);
  h.mc.onConnectionChange(true);
  const opens = () => h.commands.filter(c => c.type === "OPEN_VOTING").length;
  assert.deepEqual(h.commands.at(-1), opening(2));
  assert.equal(opens(), 4);
  h.mc.onRoom(open(2));
  assert.deepEqual(h.due(), []);
  assert.equal(opens(), 4);
});

test("途中で受付が確認できれば再送を止める", () => {
  const h = voting();
  h.send(manual(1, 0));
  h.mc.onRoom(closed(1));
  h.commands.length = 0;
  h.send(nominate);
  h.fire(5000);
  assert.equal(h.commands.length, 2);
  h.mc.onRoom(open(2));
  assert.deepEqual(h.due(), []);
  assert.equal(h.commands.length, 2);
  assert.equal(h.mc.lastError, null);
});

test("受付開始の待ち中に投票を抜けたら、待ち切れても失敗を案内しない", () => {
  const h = voting();
  h.send(manual(1, 0));
  h.mc.onRoom(closed(1));
  h.send(nominate);
  h.fire(5000);
  h.fire(10000);
  h.send(manual(1, 0));
  h.fire(15000);
  assert.notEqual(h.mc.state.phase, "voting");
  assert.equal(h.mc.lastError, null);
});

test("期限が setTimeout の上限を超えても、上限で予約して早発火後に再予約する", () => {
  const max = 2 ** 31 - 1;
  const h = harness(null);
  h.mc.onRoom(empty);
  h.mc.create({ ...request, config: { ...request.config, matchTimeLimitMs: 1e10 } });
  h.send(start);
  assert.deepEqual(h.due(), [max]);
  const before = h.mc.state;
  h.fire(max);
  assert.equal(h.mc.state, before);
  assert.deepEqual(h.due(), [2 * max]);
});

const rosterKey = "donOogiri.participantRoster";
const pasteRows = names => names.map(name => ({ name, included: true }));
const pasteHtml = (roster, draft, rejected = false) =>
  renderToStaticMarkup(createElement(PasteRosterContent, { roster, draft, rejected }));

test("名簿一括 T1 改行と空白", () => {
  for (const input of ["", " \n\t\r\n　\r\uFEFF"]) assert.deepEqual(parsePaste(input), []);
  assert.deepEqual(parsePaste("　甲 \r\n\r乙\n 1. A\t B \nhttps://example.com"),
    ["甲", "乙", "1. A\t B", "https://example.com"]);
  assert.deepEqual(parsePaste("\uFEFF甲　\r\n乙\r甲\n\n"), ["甲", "乙", "甲"]);
  const variants = ["A", "a", "Ａ", "A B", "A  B", "A\tB"];
  assert.deepEqual(parsePaste(variants.join("\n")), variants);
  assert.deepEqual(reviewPaste([], pasteRows(variants), false).duplicates, []);
  const many = Array.from({ length: 100 }, (_, i) => "名".repeat(200) + i);
  for (const names of [["甲"], many]) {
    const rows = pasteRows(parsePaste(names.join("\r\n")));
    for (const roster of [[], ["既存"]]) {
      assert.deepEqual(reviewPaste(roster, rows, false).names, names);
    }
  }
});

test("名簿一括 T2 確定と取消", t => {
  const saved = mockSettings(t);
  const original = ["山田"];
  const rows = pasteRows([" 山田", "佐藤　", "佐藤"]);
  const excluded = { name: "山田", included: false };
  const blank = { name: "　", included: true };
  const cases = [
    { rows, duplicates: ["山田", "佐藤"] },
    { rows, duplicates: ["山田", "佐藤"], approved: true, added: ["山田", "佐藤", "佐藤"] },
    { rows: [rows[0]], duplicates: ["山田"] },
    { rows: [excluded, rows[1], rows[2]], duplicates: ["佐藤"] },
    { rows: [excluded, rows[1], { ...rows[2], included: false }], added: ["佐藤"] },
    { rows: [excluded, rows[1], { ...rows[2], name: " 鈴木 " }], added: ["佐藤", "鈴木"] },
    { rows: pasteRows(["甲", "甲", "甲", "山田"]), duplicates: ["甲", "山田"] },
    { rows: pasteRows(["甲", "乙"]), roster: [], added: ["甲", "乙"] },
    { rows: [blank, excluded, blank], emptyRows: [1, 3], approved: true },
    { rows: [rows[1], { ...blank, included: false }], added: ["佐藤"] },
    { rows: [] },
    { rows: [excluded] },
    { rows, approved: true, duplicates: ["山田", "佐藤"], cancel: true },
  ];
  for (const { roster = original, rows, approved = false, duplicates = [], emptyRows = [], added, cancel } of cases) {
    const before = [...roster], updates = [], writes = [];
    saved.set(rosterKey, JSON.stringify(before));
    const review = reviewPaste(roster, rows, approved);
    assert.deepEqual(review.duplicates, duplicates);
    assert.deepEqual([...review.emptyRows], emptyRows);
    const action = cancel ? { type: "cancel" } : { type: "confirm", rows, approved };
    const result = applyPaste(roster, action, next => updates.push(next), next => {
      writes.push(next);
      setParticipantRoster(next);
    });
    assert.deepEqual(roster, before);
    const stored = resolveParticipantRoster();
    const html = pasteHtml(roster, { step: "review", text: "", rows, approved });
    assert.equal(/<button[^>]*disabled[^>]*>この内容で追加/.test(html), !review.canAdd);
    if (added) {
      const expected = [...before, ...added];
      assert.equal(result, "added");
      assert.deepEqual(updates, [expected]);
      assert.deepEqual(writes, [expected]);
      assert.equal(updates[0], writes[0]);
      assert.deepEqual(stored, expected);
      assert.equal(Number(html.match(/追加対象: (\d+)人/)[1]), stored.length - before.length);
    } else {
      assert.equal(result, cancel ? "cancelled" : "rejected");
      assert.deepEqual(updates, []);
      assert.deepEqual(writes, []);
      assert.deepEqual(stored, before);
    }
  }
});

test("名簿一括 T3 各段の表示", t => {
  const saved = mockSettings(t);
  const count = (html, pattern) => [...html.matchAll(pattern)].length;
  for (const roster of [[], ["甲", "甲"]]) {
    saved.set(rosterKey, JSON.stringify(roster));
    for (const isSubmitting of [false, true]) {
      for (const onCancel of [undefined, () => {}]) {
        const html = renderToStaticMarkup(createElement(SetupForm, { isSubmitting, onCancel }));
        assert.equal(count(html, /参加者名を入力して追加/g), 1);
        assert.equal(count(html, /<button[^>]*>追加<\/button>/g), 1);
        assert.equal(count(html, /<button type="button"[^>]*>複数行を貼り付け/g), 1);
        assert.equal(count(html, /<datalist /g), 1);
        assert.equal(count(html, /<option /g), roster.length);
        assert.equal(count(html, /<li /g), roster.length);
        assert.equal(count(html, /<button[^>]*disabled[^>]*>作成中\.\.\./g), Number(isSubmitting));
        assert.equal(count(html, /キャンセル/g), Number(!!onCancel));
        assert.doesNotMatch(html, /<dialog|貼り付け登録/);
      }
    }
  }
  const input = pasteHtml([], { step: "input", text: "甲\n乙" });
  assert.match(input, /<textarea[^>]*>甲\n乙<\/textarea>/);
  assert.equal(count(input, /内容を確認/g), 1);
  assert.doesNotMatch(input, /追加対象|この内容で追加|入力へ戻る|同名/);
  const checkCommon = html => {
    assert.equal(count(html, /貼り付け登録/g), 1);
    assert.equal(count(html, />取消<\/button>/g), 1);
    assert.equal(count(html, /<button /g), count(html, /<button type="button"/g));
  };
  checkCommon(input);
  for (const [rows, n, duplicate, approved, enabled] of [
    [[], 0, false, false, false],
    [[{ name: "甲", included: false }], 0, false, false, false],
    [pasteRows(["乙"]), 1, false, false, true],
    [pasteRows(["甲", "乙", "乙"]), 3, true, false, false],
    [pasteRows(["甲", "乙", "乙"]), 3, true, true, true],
    [pasteRows(["　"]), 1, false, false, false],
  ]) {
    const draft = { step: "review", text: "", rows, approved };
    const html = pasteHtml(["甲"], draft);
    checkCommon(html);
    assert.doesNotMatch(html, /<textarea|内容を確認/);
    assert.equal(count(html, /追加対象:/g), 1);
    assert.match(html, new RegExp(`追加対象: ${n}人`));
    assert.equal(count(html, /同名: 甲、乙/g), Number(duplicate));
    assert.equal(count(html, /同名でも追加する/g), Number(duplicate));
    assert.equal(count(html, /この内容で追加/g), 1);
    assert.equal(count(html, /入力へ戻る/g), 1);
    assert.equal(/<button[^>]*disabled[^>]*>この内容で追加/.test(html), !enabled);
    rows.forEach((row, i) => {
      for (const suffix of ["を追加", "の名前"]) {
        assert.equal(count(html, new RegExp(`aria-label="${i + 1}行目${suffix}"`, "g")), 1);
      }
      if (!row.name.trim()) {
        assert.match(html, /aria-describedby="([^"]+)".*id="\1"[^>]*>名前が空です。修正または除外してください/);
      }
    });
    assert.match(pasteHtml(["甲"], draft, true), /追加できませんでした/);
  }
});

test("名簿一括 T6 保存互換性", t => {
  const saved = mockSettings(t);
  for (const invalid of [undefined, "{", "null", "42", "{}"]) {
    saved.set(rosterKey, invalid);
    assert.deepEqual(resolveParticipantRoster(), []);
  }
  saved.set("donOogiri.serverUrl", "http://mc.test");
  saved.set("donOogiri.audienceBaseUrl", "http://audience.test");
  saved.set('donOogiri.mc.["http://mc.test","same"]', "token");
  saved.set("donOogiri.lastMatchConfig", "{}");
  saved.set(rosterKey, JSON.stringify([" 旧名　", null, 1, "甲", "甲", ""]));
  const roster = resolveParticipantRoster();
  assert.deepEqual(roster, [" 旧名　", "甲", "甲", ""]);
  const rows = pasteRows(["旧名", "乙"]);
  assert.deepEqual(reviewPaste(roster, rows, false).duplicates, ["旧名"]);
  const action = { type: "confirm", rows, approved: true };
  const expected = new Map(saved);
  expected.set(rosterKey, JSON.stringify([" 旧名　", "甲", "甲", "", "旧名", "乙"]));
  assert.equal(applyPaste(roster, action, () => {}, setParticipantRoster), "added");
  assert.deepEqual(saved, expected);
  const fail = () => { throw new Error("保存不可"); };
  window.localStorage.getItem = fail;
  window.localStorage.setItem = fail;
  assert.deepEqual(resolveParticipantRoster(), []);
  const updates = [];
  assert.equal(applyPaste([], action, next => updates.push(next), setParticipantRoster), "added");
  assert.deepEqual(updates, [["旧名", "乙"]]);
  assert.deepEqual(saved, expected);
});

test("名簿一括 T7 ダイアログが閉じた直後の連打だけを背面へ届けない", () => {
  const fake = () => {
    const handlers = new Map();
    const captures = [];
    return {
      handlers,
      captures,
      addEventListener: (type, fn, capture) => { captures.push([type, capture]); handlers.set(type, { fn, capture }); },
      removeEventListener: (type, fn, capture) => {
        assert.equal(handlers.get(type)?.fn, fn);
        assert.equal(capture, true);
        handlers.delete(type);
      },
    };
  };
  const send = (target, type, detail) => {
    const log = { prevented: false, stopped: false };
    target.handlers.get(type)?.fn({ detail, preventDefault: () => { log.prevented = true; }, stopPropagation: () => { log.stopped = true; } });
    return log;
  };
  const target = fake();
  swallowFollowUpClicks(target);
  assert.equal(target.handlers.size, 3);
  assert.deepEqual(target.captures, [["mousedown", true], ["mouseup", true], ["click", true]]);
  // キー操作（detail 0）は止めない。
  assert.deepEqual(send(target, "click", 0), { prevented: false, stopped: false });
  // 2回目以降は止める。
  for (const type of ["mousedown", "mouseup", "click"]) {
    assert.deepEqual(send(target, type, 2), { prevented: true, stopped: true });
  }
  assert.deepEqual(send(target, "click", 3), { prevented: true, stopped: true });
  // 最初の通常クリックは通し、以後は外れる。
  assert.deepEqual(send(target, "mousedown", 1), { prevented: false, stopped: false });
  assert.equal(target.handlers.size, 0);
  // 手動解除と、detail 1 の click での解除。
  const again = fake();
  swallowFollowUpClicks(again)();
  assert.equal(again.handlers.size, 0);
  const byClick = fake();
  swallowFollowUpClicks(byClick);
  assert.deepEqual(send(byClick, "click", 1), { prevented: false, stopped: false });
  assert.equal(byClick.handlers.size, 0);
});

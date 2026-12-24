import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { canCorrectMarker, checkTimers, closeRound, createMatch, createRoom, getSkipCandidate, matchTimeLimitRemainingMs,
  openRound, toAudienceDisplay, transition } from "@don-oogiri/engine";
import { createMatchController } from "../src/matchController.ts";
import { createMatchClock } from "../src/matchClock.ts";
import { getHotkeyActions, MatchControls, sendOnce, submitResult } from "../src/MatchControls.tsx";
import { MatchTimer } from "../src/MatchTimer.tsx";
import { describeStatus, MarkerBar } from "../src/MarkerBar.tsx";
import { readProjectionSnapshot } from "../src/projectionChannel.ts";
import { SetupForm } from "../src/SetupForm.tsx";
import { PasteTopicContent } from "../src/PasteTopicDialog.tsx";
import { PasteRosterContent } from "../src/PasteRosterDialog.tsx";
import { swallowFollowUpClicks } from "../src/followUpGuard.ts";
import { applyPaste, parsePaste, reviewPaste } from "../src/rosterPaste.ts";
import { TopicList, TopicListView, TopicWarnings } from "../src/TopicList.tsx";
import { appendTopics, createTopicSuccess, isAdopted, isCreated, markUsed, pickTopic, restore, summarize } from "../src/topicListModel.ts";
import { readTopicList, writeTopicList } from "../src/topicStorage.ts";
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
    h.send(confirm("blue", h.mc.state.decisionId));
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
  h.send(nominate, manual(2, 0));
  h.send(confirm("red", h.mc.state.decisionId));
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

// ---- お題リスト（#25）----
const item = (id, text, used = false) => ({ id, text, used });
const list = (...items) => ({ version: 1, nextId: items.length + 1, items });
const rowsOf = (...names) => names.map(name => ({ name, included: true }));
const spyStore = () => {
  const calls = { update: [], save: [] };
  return { calls, update: next => calls.update.push(next), save: next => calls.save.push(next) };
};
const sample = list(item(1, "甲", true), item(2, "乙"), item(3, "甲"));

test("お題リスト T1 貼り付けの解析と確定", () => {
  assert.deepEqual(parsePaste("　甲 \r\n\r乙\n 1. A\t B "), ["甲", "乙", "1. A\t B"]);
  assert.deepEqual(parsePaste(" \t\n\n"), []);
  const cases = [
    // [現在, 行, 承認, 期待結果, 追加後の本文]
    [list(), rowsOf("甲", "乙"), false, "added", ["甲", "乙"]],
    [list(item(1, "甲")), rowsOf("乙", "甲"), false, "rejected", null],
    [list(item(1, "甲", true)), rowsOf("甲"), false, "rejected", null],
    [list(item(1, "甲")), rowsOf("乙", "甲"), true, "added", ["甲", "乙", "甲"]],
    [list(), rowsOf("丙", "丙", "丙"), false, "rejected", null],
    [list(), rowsOf("丙", "丙", "丙"), true, "added", ["丙", "丙", "丙"]],
    [list(), [{ name: "甲", included: false }], false, "rejected", null],
    [list(), [{ name: "  ", included: true }], true, "rejected", null],
    [list(), [], false, "rejected", null],
  ];
  for (const [current, rows, approved, expected, texts] of cases) {
    const s = spyStore();
    const before = JSON.stringify(current);
    assert.equal(appendTopics(current, { type: "confirm", rows, approved }, s.update, s.save), expected);
    assert.equal(JSON.stringify(current), before);
    if (expected === "added") {
      assert.equal(s.calls.update.length, 1);
      assert.equal(s.calls.save.length, 1);
      assert.equal(s.calls.update[0], s.calls.save[0]);
      const next = s.calls.save[0];
      assert.deepEqual(next.items.map(r => r.text), texts);
      assert.equal(next.items.length - current.items.length, rows.filter(r => r.included).length);
      assert.equal(next.nextId, current.nextId + (next.items.length - current.items.length));
      assert.equal(new Set(next.items.map(r => r.id)).size, next.items.length);
      assert.ok(next.items.slice(current.items.length).every((r, i) => r.id === current.nextId + i && !r.used));
    } else {
      assert.deepEqual([s.calls.update.length, s.calls.save.length], [0, 0]);
    }
  }
  const s = spyStore();
  assert.equal(appendTopics(list(), { type: "cancel" }, s.update, s.save), "cancelled");
  assert.deepEqual([s.calls.update.length, s.calls.save.length], [0, 0]);
  // 確認後に既存リストへ同文が増えた場合は再判定で拒否される
  const stale = rowsOf("甲");
  assert.equal(appendTopics(list(), { type: "confirm", rows: stale, approved: false }, s.update, s.save), "added");
  assert.equal(appendTopics(list(item(1, "甲")), { type: "confirm", rows: stale, approved: false }, s.update, s.save), "rejected");
  assert.equal(s.calls.save.length, 1);
  // #23 の判定と同じ関数を共用している
  assert.deepEqual(reviewPaste(["甲"], rowsOf("甲"), false).duplicates, ["甲"]);
});

test("お題リスト T2 永続化", t => {
  const saved = mockSettings(t);
  assert.deepEqual(readTopicList(), { kind: "ok", data: { version: 1, nextId: 1, items: [] } });
  assert.equal(saved.has("donOogiri.topicList"), false);
  assert.equal(writeTopicList(sample), true);
  assert.equal(saved.get("donOogiri.topicList"), '{"version":1,"nextId":4,"items":[{"id":1,"text":"甲","used":true},{"id":2,"text":"乙","used":false},{"id":3,"text":"甲","used":false}]}');
  assert.deepEqual(readTopicList(), { kind: "ok", data: sample });
  const bad = [
    "{", "null", "[]", '{"version":2,"nextId":1,"items":[]}', '{"version":1,"nextId":1}',
    '{"version":1,"nextId":1,"items":[{"id":1,"text":"甲","used":false}]}',
    '{"version":1,"nextId":3,"items":[{"id":1,"text":"甲","used":false},{"id":1,"text":"乙","used":false}]}',
    '{"version":1,"nextId":3,"items":[{"id":1,"text":"","used":false}]}',
    '{"version":1,"nextId":3,"items":[{"id":1,"text":" 甲","used":false}]}',
    '{"version":1,"nextId":3,"items":[{"id":1,"text":"甲\\n乙","used":false}]}',
    '{"version":1,"nextId":3,"items":[{"id":1,"text":"甲","used":"no"}]}',
    '{"version":1,"nextId":3,"items":[{"id":0,"text":"甲","used":false}]}',
    '{"version":1,"nextId":1.5,"items":[]}',
  ];
  for (const raw of bad) {
    saved.set("donOogiri.topicList", raw);
    assert.deepEqual(readTopicList(), { kind: "invalid" }, raw);
    assert.equal(saved.get("donOogiri.topicList"), raw);
  }
  const roster = '["山田"]';
  saved.set("donOogiri.participantRoster", roster);
  writeTopicList(sample);
  assert.equal(saved.get("donOogiri.participantRoster"), roster);
  // 例外
  const original = globalThis.window.localStorage;
  globalThis.window.localStorage = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("quota"); } };
  assert.deepEqual(readTopicList(), { kind: "unavailable" });
  assert.equal(writeTopicList(sample), false);
  globalThis.window.localStorage = original;
  assert.equal(writeTopicList(sample), true);
});

test("お題リスト T3 選択と印", () => {
  assert.deepEqual(summarize([]), { total: 0, used: 0, remaining: 0, next: null });
  assert.deepEqual(summarize([item(1, "甲", true)]), { total: 1, used: 1, remaining: 0, next: null });
  const s = summarize(sample.items);
  assert.deepEqual([s.total, s.used, s.remaining, s.next.id, s.next.text], [3, 1, 2, 2, "乙"]);
  assert.deepEqual(summarize([item(1, "a"), item(2, "b", true), item(3, "c")]).next.id, 1);
  assert.deepEqual(pickTopic(s.next), { id: 2, text: "乙" });
  // 連打しても同じ
  assert.deepEqual(pickTopic(summarize(sample.items).next), pickTopic(summarize(sample.items).next));
  // 乙で成功すると ID 2 だけが変わる
  const afterOtsu = markUsed(sample, { id: 2, text: "乙" }, "乙");
  assert.deepEqual(afterOtsu.items.map(r => [r.id, r.used]), [[1, true], [2, true], [3, false]]);
  const s2 = summarize(afterOtsu.items);
  assert.deepEqual([s2.remaining, s2.next.id, s2.next.text], [1, 3, "甲"]);
  // ID 3 を手選択して成功しても ID 2 が次
  const afterThree = markUsed(sample, { id: 3, text: "甲" }, "甲");
  assert.deepEqual(afterThree.items.map(r => r.used), [true, false, true]);
  assert.equal(summarize(afterThree.items).next.id, 2);
  // 復帰は順序を保ち1件だけ
  const back = restore(sample, 1);
  assert.deepEqual(back.items.map(r => [r.id, r.used]), [[1, false], [2, false], [3, false]]);
  assert.equal(summarize(back.items).next.id, 1);
  // 変化なしは同じ参照
  assert.equal(restore(sample, 2), sample);
  assert.equal(restore(sample, 99), sample);
  assert.equal(markUsed(sample, { id: 1, text: "甲" }, "甲"), sample);
  assert.equal(markUsed(sample, { id: 99, text: "甲" }, "甲"), sample);
  assert.equal(markUsed(sample, { id: 2, text: "乙" }, "別"), sample);
  assert.equal(markUsed(sample, { id: 2, text: "甲" }, "甲"), sample);
});

test("お題リスト T4 作成経路", () => {
  const made = (data = sample) => {
    const s = spyStore();
    let current = data;
    const update = next => { current = next; s.update(next); };
    return { s, get current() { return current; }, update };
  };
  // 初回: adopt 成功
  {
    const h = harness(null);
    h.mc.onRoom(empty);
    const local = setup();
    h.mc.adopt(local);
    assert.equal(isAdopted(local, h.mc.state, h.mc.lastError), true);
    const m = made();
    const success = createTopicSuccess({ id: 2, text: "乙" }, "乙", () => m.current, m.update, m.s.save);
    success("乙");
    success("乙");
    assert.equal(m.s.calls.save.length, 1);
    assert.equal(m.current.items[1].used, true);
  }
  // 初回: 古い番号で拒否
  {
    const h = harness(null);
    h.mc.onRoom(openRound(empty, 5));
    const local = setup();
    h.mc.adopt(local);
    assert.equal(isAdopted(local, h.mc.state, h.mc.lastError), false);
  }
  // 次試合
  {
    const h = harness();
    const prev = h.mc.state;
    h.send({ type: "NEW_MATCH", ...request, topic: "乙" });
    assert.equal(isCreated(prev, h.mc.state, h.mc.lastError, "乙"), true);
    const bad = harness();
    const before = bad.mc.state;
    bad.send({ type: "NEW_MATCH", ...request, topic: "乙" });
    bad.send({ type: "START_MATCH" });
    const mid = bad.mc.state;
    bad.send({ type: "NEW_MATCH", ...request, topic: "乙" });
    assert.notEqual(before, mid);
    assert.equal(isCreated(mid, bad.mc.state, bad.mc.lastError, "丙"), false);
    assert.equal(isCreated(null, null, null, "乙"), false);
    const same = harness();
    assert.equal(isCreated(same.mc.state, same.mc.state, null, "お題"), false);
  }
  // 次試合の不正設定: 状態は同一参照のまま lastError が立つ
  {
    const h = harness();
    h.send(start);
    const prev = h.mc.state;
    h.send({ type: "NEW_MATCH", ...request, config: { ...request.config, centerToEdgeMs: -1 }, topic: "乙" });
    assert.equal(isCreated(prev, h.mc.state, h.mc.lastError, "乙"), h.mc.state !== prev && h.mc.lastError === null);
  }
  // 状態なし
  {
    const h = harness(null);
    h.send({ type: "NEW_MATCH", ...request, topic: "乙" });
    assert.equal(isCreated(null, h.mc.state, h.mc.lastError, "乙"), false);
  }
  // 作り直し: 成功と部屋なし
  {
    const h = harness(null);
    h.mc.onRoom(empty);
    const prev = h.mc.state;
    h.mc.create({ ...request, topic: "乙" });
    assert.equal(isCreated(prev, h.mc.state, h.mc.lastError, "乙"), true);
    const none = harness(null);
    assert.throws(() => none.mc.create({ ...request, topic: "乙" }));
    assert.equal(isCreated(null, none.mc.state, none.mc.lastError, "乙"), false);
  }
  // 保存失敗でも更新は行われ、本文が違えば無更新
  {
    const m = made();
    createTopicSuccess({ id: 2, text: "乙" }, "乙", () => m.current, m.update, () => { throw new Error("quota"); });
    const ok = createTopicSuccess({ id: 2, text: "乙" }, "乙", () => m.current, m.update, m.s.save);
    ok("丙");
    ok("乙");
    assert.equal(m.s.calls.save.length, 0);
    const none = made();
    createTopicSuccess(null, "乙", () => none.current, none.update, none.s.save)("乙");
    assert.equal(none.s.calls.save.length, 0);
  }
});

test("お題リスト T5 描画", t => {
  mockSettings(t);
  const noop = () => {};
  const props = { onPick: noop, onAppend: () => "added", onRestore: noop, isSubmitting: false, loadError: null };
  const render = p => renderToStaticMarkup(createElement(TopicList, { ...props, items: sample.items, selectedId: null, ...p }));
  const ready = render({});
  assert.match(ready, /残り 2 件/);
  assert.match(ready, /お題リスト（3 件・使用済み 1）/);
  assert.equal(ready.match(/複数行を貼り付け（お題）/g).length, 1);
  assert.match(ready, /aria-label="1件目を未使用に戻す"/);
  assert.match(ready, /aria-label="2件目をこのお題にする"/);
  assert.doesNotMatch(ready, /aria-label="1件目をこのお題にする"/);
  assert.match(ready, /<button type="button">次のお題<\/button>/);
  assert.match(render({ selectedId: 2 }), /選択中/);
  const none = render({ items: [] });
  assert.match(none, /未使用のお題はありません/);
  assert.match(none, /disabled=""[^>]*>次のお題/);
  assert.match(none, /お題は登録されていません/);
  assert.match(render({ items: [item(1, "甲", true)] }), /未使用のお題はありません/);
  assert.match(render({ isSubmitting: true }), /disabled=""[^>]*>次のお題/);
  // 警告は折りたたみ（details）の外・SetupFormの外に出す。閉じた状態でも、フォーム非表示でも見える。
  const warn = p => renderToStaticMarkup(createElement(TopicWarnings, { saveWarning: false, loadError: null, ...p }));
  assert.match(warn({ saveWarning: true }), /お題リストを保存できません。再起動すると今回の変更は失われます/);
  assert.match(warn({ loadError: "invalid" }), /読み取れない/);
  assert.match(warn({ loadError: "unavailable" }), /読み込めない/);
  assert.equal(warn({}), "");
  for (const p of [{ loadError: "invalid", items: [] }, { loadError: "unavailable", items: [] }, {}]) {
    assert.doesNotMatch(render(p), /role="alert"|保存できません|読み取れない|読み込めない/);
  }
  assert.doesNotMatch(renderToStaticMarkup(createElement(SetupForm, { isSubmitting: false, topicLoadError: "invalid" })), /読み取れない/);
  const ids = [...ready.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  // SetupForm: 手入力欄・作成ボタンは残り、リスト未指定でも描画できる
  const form = renderToStaticMarkup(createElement(SetupForm, { isSubmitting: false, topics: sample.items }));
  assert.match(form, /placeholder="例: 意外な二刀流"/);
  assert.match(form, /次のお題/);
  assert.match(form, /試合を作成/);
  assert.match(renderToStaticMarkup(createElement(SetupForm, { isSubmitting: true })), /作成中\.\.\./);
  assert.match(renderToStaticMarkup(createElement(SetupForm, { isSubmitting: false })), /お題は登録されていません/);
  // 貼り付け: 入力段・確認段
  const content = draft => renderToStaticMarkup(createElement(PasteTopicContent, {
    topics: ["甲"], draft, rejected: false, onChange: noop, onAction: noop }));
  const input = content({ step: "input", text: "" });
  assert.match(input, /貼り付けるお題（1行に1題）/);
  assert.match(input, /内容を確認/);
  assert.doesNotMatch(input, /この内容で追加/);
  const review = content({ step: "review", text: "", approved: false, rows: rowsOf("甲", "丙", "丙") });
  assert.match(review, /追加対象: 3件/);
  assert.match(review, /重複するお題: 甲、丙/);
  assert.match(review, /重複するお題も追加する/);
  assert.match(review, /disabled=""[^>]*>この内容で追加/);
  assert.match(review, /aria-label="3行目のお題"/);
  assert.doesNotMatch(review, /貼り付けるお題/);
  const approved = content({ step: "review", text: "", approved: true, rows: rowsOf("甲", "丙", "丙") });
  assert.doesNotMatch(approved, /disabled=""[^>]*>この内容で追加/);
  assert.match(content({ step: "review", text: "", approved: false, rows: rowsOf("") }), /お題が空です/);
  assert.match(content({ step: "review", text: "", approved: false, rows: [] }), /追加対象: 0件/);
});

test("お題リスト T6 隔離と手入力", t => {
  mockSettings(t);
  // 一覧操作は試合へ何も送らない: 純関数は更新先の spy だけを呼ぶ
  const h = harness();
  const sent = h.commands.length, published = h.published.length;
  const s = spyStore();
  appendTopics(sample, { type: "confirm", rows: rowsOf("丙"), approved: false }, s.update, s.save);
  pickTopic(sample.items[1]);
  restore(sample, 1);
  createTopicSuccess({ id: 2, text: "乙" }, "乙", () => sample, s.update, s.save)("乙");
  assert.equal(h.commands.length, sent);
  assert.equal(h.published.length, published);
  // 手入力と選択で、同じ本文なら試合の状態は同じ
  const manualState = createMatch(request.config, request.red, request.blue, "乙");
  const pickedState = createMatch(request.config, request.red, request.blue, pickTopic(sample.items[1]).text);
  assert.deepEqual(manualState, pickedState);
  assert.doesNotMatch(JSON.stringify(toAudienceDisplay(pickedState)), /"id":2|used|nextId/);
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
        assert.equal(count(html, /<button type="button"[^>]*>複数行を貼り付け</g), 1);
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


test("お題一括 連打対策が名簿の貼り付けダイアログ（#23）と同じ方式である", async () => {
  const { readFileSync } = await import("node:fs");
  const topic = readFileSync(new URL("../src/PasteTopicDialog.tsx", import.meta.url), "utf8");
  const list = readFileSync(new URL("../src/TopicList.tsx", import.meta.url), "utf8");
  // 段切替直後の抑止・捕捉段階の打ち消し・閉じた後の追従クリック吸収を使う。
  for (const part of ["afterStepChange", "onMouseDownCapture", "onClickCapture", "swallowFollowUpClicks()", "e.detail > 0 && startedOutside.current"]) {
    assert.ok(topic.includes(part), part);
  }
  assert.ok(!topic.includes("onPointerDown"));
  // 旧い document リスナーによる連打対策と、確定ボタン側の detail 判定は持たない。
  assert.ok(!list.includes("document.addEventListener"));
  assert.ok(!topic.includes("e.detail < 2"));
});

// ---- ラスト1答なしで確定（#24） ----

const skipEvent = c => ({ type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: c.decisionId, result: c.result });
const noop = () => {};
function renderControls(state, props = {}) {
  return renderToStaticMarkup(createElement(MatchControls, {
    state, room: empty, onSend: noop, onCloseVoting: noop, closing: null, roomReady: true, enabled: true, ...props,
  }));
}
/** 先答 team が start の制限・倍率で止まるまで進めた MC。 */
function stopped(team, limit, at) {
  const config = { laneLength: 100, centerToEdgeMs: 50_000, matchTimeLimitMs: limit };
  const h = harness(createMatch(config, request.red, request.blue, request.topic));
  h.send(start, { type: "NOMINATE_FIRST", team }, complete);
  h.fire(at, at);
  return h;
}

for (const [name, team, limit, at, reason, winnerText] of [
  ["赤の端到達", "red", null, 50_000, "端到達（ラスト1答なし）", "端まで押し込んだ 🔴 赤 の勝ち"],
  ["青の端到達", "blue", null, 50_000, "端到達（ラスト1答なし）", "端まで押し込んだ 🔵 青 の勝ち"],
  ["赤の優勢満了", "red", 30_000, 30_000, "時間切れ（ラスト1答なし）", "停止位置で優勢な 🔴 赤 の勝ち"],
  ["青の優勢満了", "blue", 30_000, 30_000, "時間切れ（ラスト1答なし）", "停止位置で優勢な 🔵 青 の勝ち"],
  ["赤の端と満了の同時", "red", 50_000, 50_000, "時間切れ（ラスト1答なし）", "停止位置で優勢な 🔴 赤 の勝ち"],
]) {
  test(`${name}: 指名の下段に確認つきの新操作を出し、確定で終了と3画面の公表`, () => {
    const h = stopped(team, limit, at);
    const state = h.mc.state;
    const c = getSkipCandidate(state);
    assert.equal(c.result, team);
    // 確認前は終了せず、勝者も公表されない
    assert.equal(state.phase, "initial_writing");
    const html = renderControls(state);
    assert.equal(html.match(/ラスト1答なしで確定<\/button>/g).length, 1);
    assert.equal(html.match(/<dialog/g).length, 1);
    assert.equal(html.match(/指名（ラスト1答→投票開始）/g).length >= 1, true);
    // 指名ボタンより後ろ・同じ操作欄の別段
    assert.ok(html.indexOf("actions__skip") > html.indexOf("指名（ラスト1答→投票開始）<span"));
    const dialog = html.match(/<dialog[\s\S]*?<\/dialog>/)[0];
    assert.match(dialog, /試合結果の確認/);
    assert.match(dialog, /🔴 赤 vs 🔵 青/);
    assert.ok(dialog.includes(reason), dialog);
    assert.ok(dialog.includes(winnerText), dialog);
    assert.match(dialog, /確定すると試合が終了します。/);
    assert.match(dialog, /戻る/);
    assert.match(dialog, /この結果で確定/);
    assert.doesNotMatch(dialog, /type="radio"|票/);
    assert.doesNotMatch(html, /winner-banner/);
    // 送信引数は候補と厳密一致。ref を共有する再呼出しは増えない
    const sent = [], ref = { current: null };
    const onSend = e => { sent.push(e); return h.mc.dispatch(e); };
    const outcome = submitResult({ event: skipEvent(c), sending: false,
      send: e => sendOnce(ref, state, true, onSend, e), onAccepted: noop, onRejected: noop });
    assert.equal(outcome, "accepted");
    assert.deepEqual(sent, [{ type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: c.decisionId, result: c.result }]);
    assert.equal(sendOnce(ref, state, true, onSend, skipEvent(c)), "ignored");
    assert.equal(sent.length, 1);
    // 終了結果は候補と一致し、MC・投影・観客表示へ反映
    const done = h.mc.state;
    assert.equal(done.phase, "finished");
    assert.equal(done.winner, c.result);
    assert.equal(done.matchEndReason, c.reason);
    assert.equal(done.votingRoundId, state.votingRoundId);
    assert.match(renderControls(done), team === "red" ? /勝者: 🔴 赤/ : /勝者: 🔵 青/);
    assert.equal(/（時間切れ）/.test(renderControls(done)), c.reason === "time_limit");
    assert.doesNotMatch(renderControls(done), /ラスト1答なしで確定/);
    const message = { type: "state", matchId: "m", ...structuredClone(h.published.at(-1)) };
    const projection = readProjectionSnapshot(message, message.sentAt, -Infinity);
    assert.equal(projection.state.winner, c.result);
    assert.equal(projection.state.matchEndReason, c.reason);
    const display = h.commands.filter(x => x.type === "SET_DISPLAY").at(-1).display;
    assert.equal(display.winner, c.result);
    assert.equal(display.endReason, c.reason);
    assert.equal(h.commands.some(x => x.type === "OPEN_VOTING"), false);
  });
}

test("指名後・権限なし・止まっていない状態では新操作を出さない", () => {
  const h = stopped("red", null, 50_000);
  const state = h.mc.state;
  assert.equal(renderControls(state, { enabled: false }).includes("ラスト1答なしで確定"), false);
  assert.equal(renderControls(state, { enabled: false }).includes("<dialog"), false);
  // 矢印キーは指名のまま、新操作はキーに割り当てない
  assert.deepEqual(getHotkeyActions(state).map(a => a.label), ["指名（ラスト1答→投票開始）"]);
  h.send(nominate);
  assert.equal(renderControls(h.mc.state).includes("ラスト1答なしで確定"), false);
  assert.equal(h.mc.dispatch(skipEvent({ decisionId: state.decisionId, result: "red" })), false);
  assert.ok(h.mc.lastError);
  const moving = harness();
  moving.send(start, first, complete);
  assert.equal(renderControls(moving.mc.state).includes("ラスト1答なしで確定"), false);
});

test("押し返し中の満了と延長の中央一致では出さず、中央を越えて止まると出る", () => {
  const h = pushingBack({ after() {} });
  // 反転して延長へ入る。満了時点では新操作なし
  h.fire(6000, 6000);
  assert.equal(h.mc.state.progress.kind, "overtime");
  assert.equal(renderControls(h.mc.state).includes("ラスト1答なしで確定"), false);
  assert.equal(getSkipCandidate(h.mc.state), null);
  assert.deepEqual(h.due(), [8001]);
  // 中央に並んだ 8000ms では動き続け、新操作は出ない
  assert.equal(checkTimers(h.mc.state, 8000), h.mc.state);
  h.fire(8001, 8001);
  assert.equal(h.mc.state.progress.kind, "last");
  assert.equal(h.mc.state.progress.cause, "time");
  assert.equal(getSkipCandidate(h.mc.state).result, "blue");
  assert.match(renderControls(h.mc.state), /停止位置で優勢な 🔵 青 の勝ち/);
});

test("中央ちょうどでの満了は指名のみ", () => {
  const h = harness(createMatch({ ...short.config, matchTimeLimitMs: 8000 }, request.red, request.blue, request.topic));
  h.send(start, first, complete);
  h.now = 4000;
  h.send(nominate);
  h.mc.onRoom(open(1));
  h.send(manual(0, 1));
  h.fire(8000, 8000);
  assert.deepEqual(h.mc.state.movement, { status: "frozen", position: 50 });
  assert.equal(getSkipCandidate(h.mc.state), null);
  assert.equal(renderControls(h.mc.state).includes("ラスト1答なしで確定"), false);
  assert.equal(h.mc.dispatch(skipEvent({ decisionId: h.mc.state.decisionId, result: "blue" })), false);
});

test("同一文言の拒否が続いても毎回抑止を解き、3回目の正しい確定が通る", () => {
  for (const mode of ["skip", "decision", "lastAnswered"]) {
    let h, event;
    if (mode === "skip") {
      h = stopped("red", null, 50_000);
      event = skipEvent(getSkipCandidate(h.mc.state));
    } else if (mode === "decision") {
      h = stopped("red", null, 50_000);
      h.send(nominate, manual(1, 0));
      event = confirm("red", h.mc.state.decisionId);
    } else {
      h = harness(createMatch({ ...request.config, matchTimeLimitMs: 5000 }, request.red, request.blue, request.topic));
      h.send(start);
      h.fire(5000, 5000);
      h.send(first, complete);
      event = confirm("red", h.mc.state.decisionId);
    }
    const state = h.mc.state, ref = { current: null }, sent = [];
    let cancels = 0, accepted = 0, tries = 0;
    const onSend = e => { sent.push(e); return h.mc.dispatch(++tries <= 2 ? { ...e, decisionId: 0 } : e); };
    const attempt = () => submitResult({ event, sending: false,
      send: e => sendOnce(ref, state, true, onSend, e), onAccepted: () => accepted++, onRejected: () => cancels++ });
    const errors = [];
    for (let i = 0; i < 2; i++) {
      assert.equal(attempt(), "rejected", mode);
      assert.ok(h.mc.lastError);
      errors.push(h.mc.lastError);
      assert.equal(h.mc.state, state);
      assert.equal(ref.current, null);
    }
    assert.equal(errors[0], errors[1]);
    assert.equal(cancels, 2);
    assert.equal(accepted, 0);
    assert.equal(attempt(), "accepted", mode);
    assert.equal(sent.length, 3);
    assert.equal(h.mc.lastError, null);
    assert.equal(h.mc.state.phase, "finished");
    assert.equal(accepted, 1);
    // 旧 state での再呼出しは無視（再送も解除もしない）
    assert.equal(attempt(), "ignored");
    assert.equal(sent.length, 3);
  }
});

test("確定が拒否されても、指名・手入力の再送は抑止されない", () => {
  const h = stopped("red", null, 50_000);
  const state = h.mc.state, ref = { current: null };
  const onSend = e => h.mc.dispatch(e);
  assert.equal(sendOnce(ref, state, true, onSend, { type: "CONFIRM_WITHOUT_LAST_ANSWER", decisionId: 0, result: "red" }), "rejected");
  assert.equal(sendOnce(ref, state, false, onSend, nominate), "ignored");
  assert.equal(sendOnce(ref, state, true, onSend, nominate), "accepted");
  assert.equal(h.mc.state.phase, "voting");
  assert.equal(h.mc.dispatch({ type: "UNKNOWN" }), false);
  assert.equal(harness(null).mc.dispatch(start), false);
});

test("切断中でも新操作はローカルで確定でき、再接続後に表示を照合する", () => {
  const h = stopped("blue", null, 50_000);
  h.mc.onConnectionChange(false);
  h.commands.length = 0;
  assert.match(renderControls(h.mc.state), /ラスト1答なしで確定/);
  assert.equal(h.mc.dispatch(skipEvent(getSkipCandidate(h.mc.state))), true);
  assert.deepEqual(h.commands, []);
  h.mc.onConnectionChange(true);
  const display = h.commands.filter(x => x.type === "SET_DISPLAY").at(-1).display;
  assert.equal(display.winner, "blue");
  assert.equal(display.endReason, "arrival");
});

test("投影は印付きの停止状態も、印の消えた終了状態も受信できる", () => {
  const h = stopped("red", null, 50_000);
  const read = () => {
    const message = { type: "state", matchId: "m", ...structuredClone(h.published.at(-1)) };
    return readProjectionSnapshot(message, message.sentAt, -Infinity);
  };
  assert.equal(read().state.skipAvailable, true);
  const bad = structuredClone(h.published.at(-1));
  bad.state.skipAvailable = false;
  assert.throws(() => readProjectionSnapshot({ type: "state", matchId: "m", ...bad }, bad.sentAt, -Infinity));
  h.mc.dispatch(skipEvent(getSkipCandidate(h.mc.state)));
  assert.equal("skipAvailable" in read().state, false);
  assert.equal(read().state.phase, "finished");
});

test("お題リスト 閲覧のみ（#28）", async t => {
  mockSettings(t);
  const view = p => renderToStaticMarkup(createElement(TopicListView, { items: sample.items, loadError: null, ...p }));
  const count = (html, re) => (html.match(re) ?? []).length;
  // T1 ready: 登録順・使用済み・次のお題
  const ready = view({});
  assert.match(ready, /お題リスト（3 件・使用済み 1）/);
  assert.ok(ready.indexOf("1.") < ready.indexOf("2.") && ready.indexOf("2.") < ready.indexOf("3."));
  assert.equal(count(ready, /使用済み<\/span>/g), 1);
  assert.equal(count(ready, /topic-list__row--used/g), 1);
  assert.equal(count(ready, /次のお題/g), 1);
  const lis = ready.split("<li").slice(1);
  assert.match(lis[0], /topic-list__row--used/);
  assert.match(lis[0], /使用済み/);
  assert.match(lis[1], /次のお題/);
  assert.doesNotMatch(lis[0] + lis[2], /次のお題/);
  // T2 操作なし
  for (const re of [/<button/, /このお題にする/, /戻す/, /複数行を貼り付け/, /role="alert"/, / id="/]) {
    assert.doesNotMatch(ready, re);
  }
  // T3 empty / 全使用済み
  const empty = view({ items: [] });
  assert.match(empty, /お題は登録されていません/);
  assert.match(empty, /（0 件・使用済み 0）/);
  assert.doesNotMatch(empty, /次のお題/);
  const allUsed = view({ items: [item(1, "甲", true)] });
  assert.doesNotMatch(allUsed, /次のお題/);
  assert.equal(count(allUsed, /使用済み<\/span>/g), 1);
  // T4 error
  for (const loadError of ["invalid", "unavailable"]) {
    const html = view({ loadError });
    assert.equal(count(html, /お題リストを読み込めないため、一覧は表示できません。/g), 1);
    assert.doesNotMatch(html, /<details|role="alert"/);
  }
  // T5 配置（ソース検査）
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const side = app.slice(app.indexOf("app-layout__side"));
  assert.ok(side.includes("<TopicListView"));
  assert.ok(side.includes("items={topics.items}"));
  assert.ok(side.includes("loadError={topicLoadError}"));
});

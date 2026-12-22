import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PhaseView } from "../src/PhaseView.tsx";
import { setLastVotedTeam } from "../src/voterId.ts";

function render(stage, status, id = 3, winner = null, endReason = null) {
  const display = { stage, winner, endReason, teams: { red: { name: "赤組" }, blue: { name: "青組" } } };
  const room = { display, round: { status, id, tally: { red: 0, blue: 0 } }, lastRoundId: id, schemaVersion: 3 };
  const html = renderToStaticMarkup(createElement(PhaseView, { room, matchId: "m" }));
  assert.doesNotMatch(html, /\d+:\d\d/);
  return html;
}

test("受付中のラウンド番号が投票記録と一致するときだけ投票済み", t => {
  const saved = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
  setLastVotedTeam("m", 2, "red");
  assert.match(render("waiting", "open", 2), /投票済み: 🔴 赤組/);
  const next = render("waiting", "open");
  assert.match(next, /button.*赤組.*button.*青組.*決定する/);
  assert.doesNotMatch(next, /投票済み/);
});

for (const status of ["closed", "open"]) {
  test(`観客向けの段階・勝者表示を優先する（${status}）`, () => {
    for (const [stage, label] of [["waiting", "投票開始をお待ちください"], ["decision", "勝敗確認中"], ["lastAnswered", "ラスト1答・発表済み"]]) {
      if (status === "open" && stage === "waiting") continue;
      const html = render(stage, status);
      assert.ok(html.includes(label));
      assert.doesNotMatch(html, /button/);
    }
    const end = render("finished", status, 3, "blue", "time_limit");
    assert.match(end, /🏆 🔵 青組 の勝ち！（時間切れ）/);
    assert.doesNotMatch(end, /button/);
    assert.doesNotMatch(render("finished", status, 3, "blue", "arrival"), /時間切れ/);
    assert.match(render("finished", status, 3, null, "time_limit"), /🤝 引き分け/);
  });
}

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import app from "../../server/src/index.ts";
import { fetchServerVersion, parseServerVersion } from "../src/api.ts";
import { ConnectionSettings } from "../src/ConnectionSettings.tsx";
import { ServerVersionLine } from "../src/ServerVersionLine.tsx";

test("サーバー: GET / が版を返す", async () => {
  const res = await app.request("/", undefined, { SERVER_VERSION: "abc1234" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.version, "abc1234");
  assert.equal(body.name, "don-oogiri-server");
  assert.equal(body.status, "ok");
  assert.ok(Array.isArray(body.endpoints));
});

test("サーバー: 版が無い・空なら version は null", async () => {
  for (const env of [{}, { SERVER_VERSION: "" }]) {
    const res = await app.request("/", undefined, env);
    assert.equal((await res.json()).version, null);
  }
});

test("parseServerVersion", () => {
  assert.deepEqual(parseServerVersion({ version: "abc1234" }), { kind: "ok", version: "abc1234" });
  const old = { name: "x", status: "ok", endpoints: [] };
  for (const b of [old, { version: null }, { version: "" }, { version: "<script>" }]) {
    assert.deepEqual(parseServerVersion(b), { kind: "unknown" });
  }
  for (const b of ["text", null]) {
    assert.deepEqual(parseServerVersion(b), { kind: "error" });
  }
});

function fakeFetch(res, calls = []) {
  return (url, init) => {
    calls.push(url);
    return typeof res === "function" ? res(url, init) : Promise.resolve(res);
  };
}
const jsonRes = (body, status = 200) => ({ ok: status < 400, status, json: () => Promise.resolve(body) });

test("fetchServerVersion", async () => {
  const calls = [];
  assert.deepEqual(
    await fetchServerVersion("https://a.example/", fakeFetch(jsonRes({ version: "abc1234" }), calls)),
    { kind: "ok", version: "abc1234" },
  );
  assert.deepEqual(calls, ["https://a.example/"]);
  assert.deepEqual(await fetchServerVersion("https://a.example", fakeFetch(jsonRes({ name: "x" }))), {
    kind: "unknown",
  });
  assert.deepEqual(await fetchServerVersion("https://a.example", fakeFetch(jsonRes({}, 500))), {
    kind: "error",
  });
  const badJson = { ok: true, status: 200, json: () => Promise.reject(new Error("x")) };
  assert.deepEqual(await fetchServerVersion("https://a.example", fakeFetch(badJson)), { kind: "error" });
  assert.deepEqual(
    await fetchServerVersion("https://a.example", fakeFetch(() => Promise.reject(new Error("net")))),
    { kind: "error" },
  );
  const hang = (_u, init) =>
    new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(new Error("abort"))));
  assert.deepEqual(await fetchServerVersion("https://a.example", hang, 20), { kind: "error" });
});

test("ServerVersionLine: 全状態の文言", () => {
  const r = (status) => renderToStaticMarkup(createElement(ServerVersionLine, { status }));
  assert.match(r({ kind: "unset" }), /接続先サーバーの版: 未設定/);
  assert.match(r({ kind: "loading" }), /接続先サーバーの版: 確認中…/);
  assert.match(r({ kind: "ok", version: "abc1234" }), /接続先サーバーの版: <code>abc1234<\/code>/);
  assert.match(r({ kind: "unknown" }), /接続先サーバーの版: 不明（版を返さないサーバー）/);
  assert.match(r({ kind: "error" }), /接続先サーバーの版: 取得できませんでした/);
});

test("ConnectionSettings: 版の行があり、既存の操作が残る", () => {
  const r = (url) =>
    renderToStaticMarkup(
      createElement(ConnectionSettings, {
        initialServerUrl: url,
        initialAudienceBaseUrl: "https://v.example",
        onSave() {},
        onCancel() {},
      }),
    );
  const empty = r("");
  const filled = r("https://a.example");
  assert.match(empty, /接続先サーバーの版: 未設定/);
  assert.match(filled, /接続先サーバーの版: 確認中…/);
  for (const html of [empty, filled]) {
    assert.match(html, /サーバURL/);
    assert.match(html, /観客投票ページURL/);
    assert.match(html, />保存</);
    assert.match(html, />キャンセル</);
  }
});

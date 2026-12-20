import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildDeployArgs } from "../scripts/deploy.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (p) => readFileSync(root + p, "utf8");

test("buildDeployArgs: SERVER_VERSIONが未設定・形式違いなら失敗する", () => {
  for (const v of [undefined, "", "abc123", "abc12345", "ABC1234", "abcxyz1"]) {
    assert.throws(() => buildDeployArgs({ SERVER_VERSION: v }, []), /SERVER_VERSION/);
  }
  assert.throws(() => buildDeployArgs({}, []), /SERVER_VERSION/);
});

test("buildDeployArgs: 7桁の版を--varで渡す", () => {
  assert.deepEqual(buildDeployArgs({ SERVER_VERSION: "abc1234" }, []), [
    "deploy",
    "--var",
    "SERVER_VERSION:abc1234",
  ]);
  assert.deepEqual(
    buildDeployArgs({ SERVER_VERSION: "abc1234" }, ["--dry-run", "--outdir", "x"]),
    ["deploy", "--var", "SERVER_VERSION:abc1234", "--dry-run", "--outdir", "x"],
  );
});

test("buildDeployArgs: 先頭の--は取り除く", () => {
  assert.deepEqual(buildDeployArgs({ SERVER_VERSION: "abc1234" }, ["--", "--dry-run"]), [
    "deploy",
    "--var",
    "SERVER_VERSION:abc1234",
    "--dry-run",
  ]);
});

test("server の deploy スクリプトはガード付きスクリプトを指す", () => {
  const pkg = JSON.parse(read("packages/server/package.json"));
  assert.equal(pkg.scripts.deploy, "node scripts/deploy.mjs");
});

function workflowPaths() {
  const lines = read(".github/workflows/deploy.yml").split("\n");
  const i = lines.findIndex((l) => /^\s*paths:\s*$/.test(l));
  assert.notEqual(i, -1, "paths: が無い");
  const out = [];
  for (const l of lines.slice(i + 1)) {
    const m = /^\s*-\s*"([^"]+)"\s*$/.exec(l);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

test("workflow の paths と DEPLOY.md の git log 一覧が一致する", () => {
  const wf = workflowPaths();
  assert.equal(wf.length, 7);
  const rows = read("DEPLOY.md")
    .split("\n")
    .filter((l) => l.includes("git log -1 --first-parent"));
  assert.equal(rows.length, 1);
  const tail = rows[0].split(" -- ")[1];
  assert.ok(tail, "-- 以降が無い");
  const doc = [...tail.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(doc, wf);
});

test("deploy 経路の静的確認", () => {
  const wf = read(".github/workflows/deploy.yml");
  assert.ok(wf.includes("pnpm --filter @don-oogiri/server run deploy"));
  assert.ok(wf.includes("GITHUB_SHA::7"));
  assert.doesNotMatch(wf, /exec wrangler deploy\b/);
  const doc = read("DEPLOY.md");
  assert.doesNotMatch(doc, /exec wrangler deploy\b/);
  assert.ok(
    doc.includes(
      "SERVER_VERSION=$(git rev-parse HEAD | cut -c1-7) pnpm --filter @don-oogiri/server run deploy",
    ),
  );
});

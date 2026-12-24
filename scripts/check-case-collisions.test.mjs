import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findCaseCollisions } from "./case-collisions.mjs";

const scriptsDir = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const entry = join(scriptsDir, "check-case-collisions.mjs");
const OK_LINE = "no case-only collisions";

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

function git(cwd, args) {
  execFileSync("git", args, { cwd, env, stdio: "ignore" });
}

function makeCollidingRepo() {
  const dir = mkdtempSync(join(tmpdir(), "case-coll-"));
  git(dir, ["init", "-q"]);
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "topicList.ts"), "export {};\n");
  writeFileSync(join(dir, "src", "TopicList.tsx"), "export {};\n");
  git(dir, ["add", "."]);
  return dir;
}

function run(script, cwd) {
  return spawnSync(process.execPath, [script], { cwd, env, encoding: "utf8" });
}

test("1. old layout collides", () => {
  assert.deepEqual(
    findCaseCollisions([
      "packages/mc-ui/src/topicList.ts",
      "packages/mc-ui/src/TopicList.tsx",
      "packages/mc-ui/src/topicList.css",
    ]),
    [["packages/mc-ui/src/TopicList", "packages/mc-ui/src/topicList"]],
  );
});

test("2. new layout does not collide", () => {
  assert.deepEqual(
    findCaseCollisions([
      "packages/mc-ui/src/topicListModel.ts",
      "packages/mc-ui/src/TopicList.tsx",
      "packages/mc-ui/src/TopicList.css",
    ]),
    [],
  );
});

test("3. full path differs only by case", () => {
  assert.equal(findCaseCollisions(["README.md", "readme.md"]).length > 0, true);
});

test("4. directory differs only by case", () => {
  assert.deepEqual(findCaseCollisions(["Docs/a.md", "docs/b.md"]), [["Docs/", "docs/"]]);
});

test("5. no false positives", () => {
  assert.deepEqual(
    findCaseCollisions([
      "a/x.ts",
      "a/x.ts",
      ".gitignore",
      ".github/workflows/x.yml",
      "a.ts",
      "a.test.ts",
      "foo.ts",
      "foo.css",
    ]),
    [],
  );
});

test("6. NFC vs NFD collide", () => {
  const nfc = "\u304C.md".normalize("NFC");
  const nfd = "\u304C.md".normalize("NFD");
  assert.notEqual(nfc, nfd);
  assert.equal(findCaseCollisions([nfc, nfd]).length > 0, true);
});

test("7. CLI in a temp repo", async () => {
  const dir = makeCollidingRepo();
  try {
    const r = run(entry, dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /src\/TopicList <-> src\/topicList/);
    assert.equal(r.stdout.includes(OK_LINE), false);
    git(dir, ["mv", "src/topicList.ts", "src/topicListModel.ts"]);
    const r2 = run(entry, dir);
    assert.equal(r2.status, 0);
    assert.equal(r2.stdout.split("\n").includes(OK_LINE), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("8. real repository has no collisions", () => {
  const r = run(entry, repoRoot);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split("\n").includes(OK_LINE), true);
});

test("9. launched through a symlinked directory", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "case-link-"));
  let dir;
  try {
    try {
      symlinkSync(scriptsDir, join(tmp, "linked-scripts"), "dir");
    } catch (e) {
      if (e && (e.code === "EPERM" || e.code === "EACCES")) {
        t.skip(`symlink creation not permitted: ${e.code}`);
        return;
      }
      throw e;
    }
    const linked = join(tmp, "linked-scripts", "check-case-collisions.mjs");
    dir = makeCollidingRepo();
    const a = run(linked, dir);
    assert.equal(a.status, 1);
    assert.match(a.stderr, /src\/TopicList <-> src\/topicList/);
    const b = run(linked, repoRoot);
    assert.equal(b.status, 0, b.stderr);
    assert.equal(b.stdout.split("\n").includes(OK_LINE), true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

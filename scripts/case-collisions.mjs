import { execFileSync } from "node:child_process";

/**
 * 大文字小文字だけが違うパスの組を探す。
 * フルパス・ディレクトリ部分・最後の拡張子を除いたパスを、大文字小文字を無視して比べる。
 * @param {Iterable<string>} paths git ls-files の出力（"/" 区切り・リポジトリ相対）
 * @returns {string[][]} 綴りが 2 通り以上ある組（各組は昇順、組同士も昇順）
 */
export function findCaseCollisions(paths) {
  /** @type {Map<string, Set<string>>} */
  const seen = new Map();
  const add = (key) => {
    const folded = key.normalize("NFC").toLowerCase();
    let set = seen.get(folded);
    if (!set) {
      set = new Set();
      seen.set(folded, set);
    }
    set.add(key);
  };

  for (const p of new Set(paths)) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) add(`${parts.slice(0, i).join("/")}/`);
    add(p);
    const base = parts[parts.length - 1];
    const dot = base.lastIndexOf(".");
    if (dot > 0) {
      parts[parts.length - 1] = base.slice(0, dot);
      add(parts.join("/"));
    }
  }

  return [...seen.values()]
    .filter((set) => set.size >= 2)
    .map((set) => [...set].sort())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/**
 * git ls-files -z を cwd で動かして検査し、終了コードを返す。process.exit は呼ばない。
 * @param {{ cwd?: string, stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown } }} [opts]
 * @returns {0 | 1 | 2}
 */
export function main({ cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr } = {}) {
  let out;
  try {
    out = execFileSync("git", ["ls-files", "-z"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    stderr.write(`check-case-collisions: git ls-files failed: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const groups = findCaseCollisions(out.split("\0").filter((p) => p !== ""));
  if (groups.length === 0) {
    stdout.write("no case-only collisions\n");
    return 0;
  }
  for (const g of groups) stderr.write(`case-only collision: ${g.join(" <-> ")}\n`);
  return 1;
}

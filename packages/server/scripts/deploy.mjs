// サーバーのデプロイ用ラッパー。
// 版（コミットIDの先頭7文字）を環境変数 SERVER_VERSION で受け取り、wrangler deploy の --var で注入する。
// SERVER_VERSION が無い・形式違いの場合は wrangler を呼ばずに失敗する（版の無いサーバーを出さないため）。
// 版の経路は環境変数に一本化している。引数に --var が含まれていても拒否はしない（wrangler 側の解釈に任せる）。
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const VERSION_PATTERN = /^[0-9a-f]{7}$/;

export function buildDeployArgs(env, argv) {
  const version = env.SERVER_VERSION;
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    throw new Error(
      `SERVER_VERSION が未設定か形式が違います。コミットIDの先頭7文字を渡してください（例: SERVER_VERSION=$(git rev-parse HEAD | cut -c1-7) pnpm --filter @don-oogiri/server run deploy）（受け取った値: ${String(version)}）`,
    );
  }
  // pnpm 10 は `run deploy -- x` の `--` をそのまま渡してくるので先頭だけ落とす
  const rest = argv[0] === "--" ? argv.slice(1) : argv;
  return ["deploy", "--var", `SERVER_VERSION:${version}`, ...rest];
}

function main() {
  let args;
  try {
    args = buildDeployArgs(process.env, process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  // .bin や Windows の .cmd の名前解決に依存しないよう、wrangler の実体を node で直接起動する
  const bin = createRequire(import.meta.url).resolve("wrangler/bin/wrangler.js");
  const result = spawnSync(process.execPath, [bin, ...args], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

import { main } from "./case-collisions.mjs";

// 判定なしで必ず検査する（シンボリックリンク経由の起動でも黙って飛ばさない）。
// process.exit ではなく exitCode にして、stdout/stderr を書き切ってから終わる。
process.exitCode = main();

export interface Env {
  MATCH_ROOM: DurableObjectNamespace;
  /** デプロイ時に `pnpm --filter @don-oogiri/server run deploy`（scripts/deploy.mjs）が環境変数 SERVER_VERSION（コミットIDの先頭7文字）を --var で注入する。wrangler dev では未設定。 */
  SERVER_VERSION?: string;
}

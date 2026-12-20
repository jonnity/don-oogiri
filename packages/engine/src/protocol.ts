/**
 * サーバ(DO)とクライアント(MC操作卓/観客ページ)間で共有するメッセージ形状。
 * WebSocketの配線に依存しない純粋な型定義のみを置く。
 */
import type { CreateTeamInput, MatchConfig, MatchEvent, MatchState } from "./types.js";

export interface CreateMatchRequest {
  config: MatchConfig;
  red: CreateTeamInput;
  blue: CreateTeamInput;
  topic: string;
}

export interface CreateMatchResponse {
  matchId: string;
  mcToken: string;
}

/** サーバ→クライアント。stateは常にスナップショット全体。serverTimeはクライアントのクロックオフセット計算用。 */
export type ServerMessage =
  | { type: "state"; state: MatchState; serverTime: number }
  | { type: "error"; message: string; code?: "forbidden" }
  /** AUDIENCE_VOTE_CASTを送った本人にのみ返す個別応答（ブロードキャストしない）。 */
  | { type: "vote_ack"; accepted: boolean; reason?: string };

/** クライアント→サーバ。 */
export type ClientMessage = { type: "event"; mcToken?: string; event: MatchEvent };

/** `GET /` のヘルスチェック応答。versionは版を返さない旧サーバーでは存在しない。 */
export interface ServerInfoResponse {
  name: string;
  status: "ok";
  /** デプロイ時に埋め込んだコミット短縮ID（先頭7文字）。版を付けずに動かしている場合（wrangler dev 等）はnull。 */
  version?: string | null;
  endpoints: string[];
}

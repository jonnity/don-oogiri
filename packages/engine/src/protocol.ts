import type { TeamId } from "./types.js";
import type { AudienceDisplay, RoomState } from "./voting.js";

export interface CreateMatchRequest { display: AudienceDisplay }   // 試合設定はサーバーへ送らない
export interface CreateMatchResponse { matchId: string; mcToken: string }

export type McCommand =
  | { type: "SET_DISPLAY"; display: AudienceDisplay }
  | { type: "OPEN_VOTING"; roundId: number }
  | { type: "CLOSE_VOTING"; roundId: number };

export type ClientMessage =
  | { type: "mc"; mcToken: string; command: McCommand }
  | { type: "vote"; team: TeamId };          // voterId は今どおり WS の ?voterId=

export type ServerMessage =
  | { type: "room"; room: RoomState }
  | { type: "error"; message: string; code?: "forbidden" | "outdated_client" }
  | { type: "vote_ack"; accepted: boolean; reason?: string };

/** `GET /` のヘルスチェック応答。versionは版を返さない旧サーバーでは存在しない。 */
export interface ServerInfoResponse {
  name: string;
  status: "ok";
  /** デプロイ時に埋め込んだコミット短縮ID（先頭7文字）。版を付けずに動かしている場合（wrangler dev 等）はnull。 */
  version?: string | null;
  endpoints: string[];
}

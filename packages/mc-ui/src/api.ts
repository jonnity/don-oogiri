import type { CreateMatchRequest, CreateMatchResponse } from "@don-oogiri/engine";

export async function createMatch(
  baseUrl: string,
  req: CreateMatchRequest,
): Promise<CreateMatchResponse> {
  const res = await fetch(`${baseUrl}/api/matches`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ display: req.display }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`試合の作成に失敗しました (${res.status}): ${body}`);
  }
  const result = await res.json() as CreateMatchResponse;
  if (typeof result?.matchId !== "string" || !result.matchId ||
      typeof result.mcToken !== "string" || !result.mcToken) {
    throw new Error("MCの操作権限を取得できません。接続先サーバーの版を確認してください");
  }
  return result;
}

export type ServerVersionStatus =
  | { kind: "unset" } // サーバURLが未設定
  | { kind: "loading" } // 取得中
  | { kind: "ok"; version: string }
  | { kind: "unknown" } // 応答はあるが版が無い（旧サーバー・開発サーバー・wranglerを直接呼んだデプロイ）
  | { kind: "error" }; // 通信失敗・HTTPエラー・JSONでない・タイムアウト

/** `GET /` の応答本文から版の状態を決める。表示側は寛容に受け、不正な文字を含む値は不明扱いにする。 */
export function parseServerVersion(body: unknown): ServerVersionStatus {
  if (typeof body !== "object" || body === null) return { kind: "error" };
  const version = (body as { version?: unknown }).version;
  if (typeof version === "string" && /^[0-9A-Za-z._-]{1,40}$/.test(version)) {
    return { kind: "ok", version };
  }
  return { kind: "unknown" };
}

export async function fetchServerVersion(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5000,
): Promise<ServerVersionStatus> {
  // AbortSignal.timeout は古いWebViewに無い可能性があるので使わない
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/`, { signal: controller.signal });
    if (!res.ok) return { kind: "error" };
    return parseServerVersion(await res.json());
  } catch {
    return { kind: "error" };
  } finally {
    clearTimeout(timer);
  }
}

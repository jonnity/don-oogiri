import { useEffect, useState } from "react";
import { fetchServerVersion, type ServerVersionStatus } from "./api.js";

/** 保存済みサーバURLの版を取得する。URLが空なら未設定。URL変更・アンマウント時は結果を捨てる。 */
export function useServerVersion(serverUrl: string): ServerVersionStatus {
  const [fetched, setFetched] = useState<{ url: string; status: ServerVersionStatus } | null>(null);
  useEffect(() => {
    if (!serverUrl) return;
    let cancelled = false;
    fetchServerVersion(serverUrl).then((status) => {
      if (!cancelled) setFetched({ url: serverUrl, status });
    });
    return () => {
      cancelled = true;
    };
  }, [serverUrl]);
  if (!serverUrl) return { kind: "unset" };
  if (fetched && fetched.url === serverUrl) return fetched.status;
  return { kind: "loading" };
}

function valueOf(status: ServerVersionStatus) {
  switch (status.kind) {
    case "unset":
      return "未設定";
    case "loading":
      return "確認中…";
    case "ok":
      return <code>{status.version}</code>;
    case "unknown":
      return "不明（版を返さないサーバー）";
    case "error":
      return "取得できませんでした";
  }
}

/** 接続先サーバーの版を1行で表示する（表示専用）。 */
export function ServerVersionLine({ status }: { status: ServerVersionStatus }) {
  return (
    <p className="connection-settings__server-version" aria-live="polite">
      接続先サーバーの版: {valueOf(status)}
    </p>
  );
}

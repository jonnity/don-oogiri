import { useEffect, useRef, useState } from "react";
import { validateMatch, readTimerDisplay, type ClientMessage, type MatchEvent, type MatchState } from "@don-oogiri/engine";

export type ConnectionStatus = "idle" | "connecting" | "open" | "closed";

export interface MatchSocket {
  state: MatchState | null;
  /** serverTime - Date.now() at the moment the last snapshot arrived。マーカー補間で現在時刻に加算して使う。 */
  clockOffset: number;
  status: ConnectionStatus;
  lastError: string | null;
  denied: boolean;
  sendEvent: (event: MatchEvent) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasMarkerData(value: unknown): value is Pick<MatchState, "config" | "movement"> {
  if (!isRecord(value) || !isRecord(value.config) || !isRecord(value.movement)) return false;
  const { config, movement } = value;
  if (!Number.isFinite(config.laneLength) || !Number.isFinite(config.centerToEdgeMs)) {
    return false;
  }
  switch (movement.status) {
    case "idle":
      return true;
    case "frozen":
      return Number.isFinite(movement.position);
    case "advancing":
      return Number.isFinite(movement.startPosition) &&
        (movement.direction === 1 || movement.direction === -1);
    default:
      return false;
  }
}

/** 状態と時差は両方を検証してから一緒に採用する。旧配信の補完は受信値に書き戻さない。 */
export function readSnapshot(message: unknown, receivedAt: number, bestOffset: number) {
  if (
    !isRecord(message) || message.type !== "state" ||
    typeof message.serverTime !== "number" || !Number.isFinite(message.serverTime) ||
    !hasMarkerData(message.state)
  ) {
    throw new Error("invalid snapshot");
  }
  const sample = message.serverTime - receivedAt;
  const clockOffset = Math.max(bestOffset, sample);
  const now = receivedAt + clockOffset;
  if (!Number.isFinite(sample) || !Number.isFinite(now)) {
    throw new Error("invalid clock offset");
  }
  const state = message.state as MatchState;
  // 壊れた値はここで拒否。値が無いだけの旧形式は拒否せず受け、残量不明（unknown）は表示側で非表示にする。
  validateMatch(state, now, true);
  const display = readTimerDisplay(state, now);
  // 開始前の旧形式（known）だけ消費量0を補う。off・unknown の受信値は書き換えない。
  const complete = display.kind === "known" && state.timeLimitElapsedMs === undefined;
  return {
    state: complete ? { ...state, timeLimitElapsedMs: 0 } : state,
    clockOffset,
  };
}

export function useMatchSocket(baseUrl: string, matchId: string | null, mcToken?: string | null): MatchSocket {
  const [state, setState] = useState<MatchState | null>(null);
  const [clockOffset, setClockOffset] = useState(0);
  const [status, setStatus] = useState<ConnectionStatus>("idle");
  const [lastError, setLastError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const wsRef = useRef<WebSocket | null>(null);
  const bestClockOffsetRef = useRef(-Infinity);

  useEffect(() => {
    if (!matchId) {
      setState(null);
      setStatus("idle");
      return;
    }

    setState(null);
    setDenied(false);
    setLastError(null);
    bestClockOffsetRef.current = -Infinity;
    const wsUrl = `${baseUrl.replace(/^http/, "ws")}/api/matches/${matchId}/ws`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;
    setStatus("connecting");

    let retry: number | undefined;
    ws.addEventListener("close", () => {
      if (wsRef.current !== ws) return;
      setStatus("closed");
      retry = window.setTimeout(() => setAttempt(n => n + 1), 2000);
    });
    ws.addEventListener("error", () => {
      if (wsRef.current === ws) setStatus("closed");
    });
    ws.addEventListener("message", (event) => {
      if (wsRef.current !== ws) return;
      try {
        const message: unknown = JSON.parse(event.data);
        if (!isRecord(message)) throw new Error("invalid message");
        if (message.type === "error" && typeof message.message === "string") {
          if (message.code === "forbidden") setDenied(true);
          setLastError(message.message);
          return;
        }
        // vote_ackはAUDIENCE_VOTE_CASTを送るクライアント(観客ページ)向け。MC操作卓は無視してよい。
        if (message.type === "vote_ack") return;
        // serverTime - Date.now() は「真のクロックオフセット - 片道ネットワーク遅延」を表す。
        // 遅延は毎回変動しノイズになるので、遅延が最小だった（＝この値が最大だった）サンプルを
        // 採用し続けることで、マーカー位置補間が遅延ジッターで一瞬後退して見える現象を防ぐ。
        const snapshot = readSnapshot(message, Date.now(), bestClockOffsetRef.current);
        bestClockOffsetRef.current = snapshot.clockOffset;
        setClockOffset(snapshot.clockOffset);
        setState(snapshot.state);
        setStatus("open");
        setLastError(null);
      } catch {
        setLastError("試合の計時データを読み込めませんでした");
      }
    });

    return () => {
      window.clearTimeout(retry);
      wsRef.current = null;
      ws.close();
    };
  }, [baseUrl, matchId, attempt]);

  function sendEvent(event: MatchEvent): void {
    const ws = wsRef.current;
    if (denied || !ws || !mcToken || status !== "open" || ws.readyState !== WebSocket.OPEN) return;
    setLastError(null);
    const message: ClientMessage = { type: "event", event, mcToken };
    ws.send(JSON.stringify(message));
  }

  return { state, clockOffset, status, lastError, sendEvent, denied };
}

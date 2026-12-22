import { useEffect, useState, type MutableRefObject } from "react";
import { validateRoom, type ClientMessage, type McCommand, type RoomState } from "@don-oogiri/engine";
import type { MatchController } from "./matchController.js";

export type RoomFrame =
  | { kind: "room"; room: RoomState }
  | { kind: "error"; message: string; code?: "forbidden" | "outdated_client" }
  | { kind: "ignored" };

export function parseRoomFrame(data: string): RoomFrame {
  const message: unknown = JSON.parse(data);
  if (!message || typeof message !== "object" || !("type" in message)) return { kind: "ignored" };
  if (message.type === "room") {
    if (!("room" in message)) throw new Error("missing room");
    validateRoom(message.room);
    return { kind: "room", room: message.room };
  }
  if (message.type === "error" && "message" in message && typeof message.message === "string") {
    const code = "code" in message ? message.code : undefined;
    return { kind: "error", message: message.message,
      code: code === "forbidden" || code === "outdated_client" ? code : undefined };
  }
  return { kind: "ignored" };
}

type ConnectionStatus = "idle" | "connecting" | "open" | "closed";

export function useRoomSocket(
  baseUrl: string, matchId: string | null, mcToken: string | null, controller: MatchController,
  sender: MutableRefObject<(command: McCommand) => boolean>,
) {
  const [status, setStatus] = useState<ConnectionStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);

  useEffect(() => {
    setError(null);
    setDenied(false);
    if (!matchId || !mcToken) {
      setStatus("idle");
      return;
    }
    const url = `${baseUrl.replace(/^http/, "ws")}/api/matches/${matchId}/ws`;
    let current: WebSocket | null = null;
    let retry: number | undefined;
    let forbidden = false;
    sender.current = command => {
      if (forbidden || current?.readyState !== WebSocket.OPEN) return false;
      try {
        current.send(JSON.stringify({ type: "mc", mcToken, command } satisfies ClientMessage));
        return true;
      } catch {
        return false;
      }
    };

    function connect() {
      setStatus("connecting");
      const ws = new WebSocket(url);
      current = ws;
      let ready = false;
      ws.onmessage = event => {
        if (ws !== current || forbidden) return;
        try {
          const frame = parseRoomFrame(event.data);
          if (frame.kind === "ignored") return;
          if (frame.kind === "error") {
            setError(`サーバーエラー: ${frame.message}`);
            if (frame.code === "forbidden") {
              forbidden = true;
              setDenied(true);
              controller.onConnectionChange(false);
              ws.close();
            }
            return;
          }
          // 再接続時には必ず最新の部屋を照合してから再送する。
          controller.onRoom(frame.room);
          if (!ready) {
            ready = true;
            controller.onConnectionChange(true);
            setStatus("open");
          }
          setError(null);
        } catch {
          setError("投票の情報を読み込めませんでした");
        }
      };
      ws.onerror = () => ws.close();
      ws.onclose = () => {
        if (current !== ws) return;
        current = null;
        controller.onConnectionChange(false);
        setStatus("closed");
        if (!forbidden) retry = window.setTimeout(connect, 2000);
      };
    }
    connect();
    return () => {
      window.clearTimeout(retry);
      sender.current = () => false;
      const ws = current;
      current = null;
      ws?.close();
      // onclose は current 不一致で無視されるため、ここで切断を伝えて保留中の開閉待ちを解く。
      controller.onConnectionChange(false);
    };
  }, [baseUrl, matchId, mcToken, controller, sender]);
  return { status, error, denied };
}

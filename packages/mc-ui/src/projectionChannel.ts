import { validateMatch, type MatchState } from "@don-oogiri/engine";
import { isTauri } from "./settings.js";

export type ProjectionMessage =
  | { type: "state"; matchId: string; state: MatchState | null; sentAt: number }
  | { type: "hello"; matchId: string };

export interface ProjectionChannel {
  send(message: ProjectionMessage): void;
  close(): void;
}

const EVENT = "don-oogiri:projection";
type Events = Pick<typeof import("@tauri-apps/api/event"), "listen" | "emitTo">;

export async function openProjectionChannel(
  matchId: string,
  receive: (message: ProjectionMessage) => void,
  events?: Events,
): Promise<ProjectionChannel> {
  function deliver(message: ProjectionMessage) {
    if (message?.matchId === matchId) receive(message);
  }
  if (events || isTauri()) {
    const { listen, emitTo } = events ?? await import("@tauri-apps/api/event");
    const close = await listen<ProjectionMessage>(EVENT, event => deliver(event.payload));
    return {
      send(message) {
        const target = message.type === "hello" ? "main" : "projection";
        void emitTo(target, EVENT, message).catch(console.error);
      },
      close,
    };
  }
  const channel = new BroadcastChannel(EVENT + ":" + matchId);
  channel.onmessage = event => deliver(event.data);
  return { send: message => channel.postMessage(message), close: () => channel.close() };
}

/** 遅延の最も小さいサンプルを採用し、状態の検証が済むまで時差も更新しない。 */
export function readProjectionSnapshot(message: unknown, receivedAt: number, bestOffset: number) {
  if (!message || typeof message !== "object" || !("type" in message) || message.type !== "state" ||
      !("sentAt" in message) || typeof message.sentAt !== "number" || !Number.isFinite(message.sentAt) ||
      !("state" in message)) throw new Error("invalid snapshot");
  const sample = message.sentAt - receivedAt;
  const clockOffset = Math.max(bestOffset, sample);
  const now = receivedAt + clockOffset;
  if (!Number.isFinite(sample) || !Number.isFinite(now)) throw new Error("invalid clock offset");
  const state = message.state as MatchState | null;
  if (state !== null) validateMatch(state, now);
  return { state, clockOffset };
}

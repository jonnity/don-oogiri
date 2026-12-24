import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { MatchState, McCommand } from "@don-oogiri/engine";
import { createMatchClock } from "./matchClock.js";
import { createMatchController } from "./matchController.js";
import { openProjectionChannel, type ProjectionChannel } from "./projectionChannel.js";
import { isAdopted } from "./topicListModel.js";
import { useRoomSocket } from "./useRoomSocket.js";

export function useLocalMatch(baseUrl: string, matchId: string | null, mcToken: string | null) {
  const [clock] = useState(() => createMatchClock());
  const [, redraw] = useReducer(n => n + 1, 0);
  const sender = useRef<(command: McCommand) => boolean>(() => false);
  const projection = useRef<ProjectionChannel | null>(null);
  const [pending, setPending] = useState<{
    baseUrl: string; matchId: string; state: MatchState; onAdopted?: () => void;
  } | null>(null);

  // セッションごとに1つ。WS の再接続では試合も時計も作り直さない。
  const controller = useMemo(() => createMatchController({
    now: clock,
    setTimer: (cb, ms) => window.setTimeout(cb, ms),
    clearTimer: id => window.clearTimeout(id as number),
    sendCommand: command => sender.current(command),
    publish(state, sentAt) {
      if (matchId) projection.current?.send({ type: "state", matchId, state, sentAt });
    },
    onChange: redraw,
  }), [baseUrl, matchId, clock]);

  const socket = useRoomSocket(baseUrl, matchId, mcToken, controller, sender);
  const waiting = pending?.matchId === matchId && pending?.baseUrl === baseUrl;
  const { room } = controller;
  useEffect(() => {
    if (pending && waiting && room) {
      controller.adopt(pending.state);
      if (isAdopted(pending.state, controller.state, controller.lastError)) pending.onAdopted?.();
      setPending(null);
    }
  }, [pending, waiting, room, controller]);

  useEffect(() => {
    let disposed = false;
    if (matchId) {
      void openProjectionChannel(matchId, message => {
        if (!disposed && message.type === "hello") controller.onHello();
      }).then(channel => {
        if (disposed) return channel.close();
        projection.current = channel;
        // MC の再読込時や、投影の hello が購読開始に先行した場合にも通知する。
        controller.onHello();
      }).catch(console.error);
    }
    return () => {
      disposed = true;
      projection.current?.close();
      projection.current = null;
      controller.dispose();
    };
  }, [controller, matchId]);

  return { ...socket, controller, clock, waiting, setPending };
}

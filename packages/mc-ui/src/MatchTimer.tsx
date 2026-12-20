import { useEffect, useState } from "react";
import { activeTimerStart, readTimerDisplay, type MatchState } from "@don-oogiri/engine";

interface MatchTimerProps {
  state: MatchState;
  clockOffset: number;
}

const URGENT_THRESHOLD_MS = 30_000;
const TICK_INTERVAL_MS = 250;

function formatMs(ms: number): string {
  const totalSeconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

/**
 * 試合全体の制限時間の残り表示。両者思考と通常前進の実時間だけを消費するため
 * （発表中/投票中の時間稼ぎは圧迫しない）、計時の起点があるときだけ更新し、
 * それ以外（未開始・発表中・投票中）は残り時間を静的に表示する。
 * 消化後も逆転するか阻止されるまで試合は続く。最後の投票を経て
 * エンジンが延長と判定したときだけ「延長中」を表示する。
 */
export function MatchTimer({ state, clockOffset }: MatchTimerProps) {
  const start = activeTimerStart(state);
  const [, setTick] = useState(0);

  useEffect(() => {
    if (start === null) return undefined;
    const tick = () => setTick(previous => previous + 1);
    const id = setInterval(tick, TICK_INTERVAL_MS);
    return () => clearInterval(id);
  }, [start, clockOffset, state.phase]);

  // オフ（off）も残量不明（unknown）も欄を出さない。不明を NaN・0・満額で表示しない。
  const display = readTimerDisplay(state, Date.now() + clockOffset);
  if (display.kind !== "known") return null;
  const { remainingMs } = display;

  if (state.phase === "finished") {
    if (state.matchEndReason !== "time_limit") return null;
    return <p className="match-timer match-timer--expired">{formatMs(0)}</p>;
  }

  const isOvertime = state.progress?.kind === "overtime";
  if (!isOvertime && remainingMs === 0) return <p className="match-timer match-timer--expired">0:00</p>;
  const isUrgent = !isOvertime && remainingMs <= URGENT_THRESHOLD_MS;
  const className = [
    "match-timer",
    isUrgent && "match-timer--urgent",
    isOvertime && "match-timer--overtime",
  ]
    .filter(Boolean)
    .join(" ");

  return <p className={className}>{isOvertime ? "延長中" : formatMs(remainingMs)}</p>;
}

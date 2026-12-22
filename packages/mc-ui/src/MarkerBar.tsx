import type { Clock } from "./matchClock.js";
import { useEffect, useRef, useState } from "react";
import { getMarkerPosition, nextArrivalTime, nextBoundary, type MatchState, type TeamId } from "@don-oogiri/engine";

interface MarkerBarProps {
  state: MatchState;
  clock: Clock;
}

/**
 * どんじゃんけん演出: 初回の回答完了の瞬間だけ「自陣の端から一気に伸びる」スナップで見せ、
 * advancing中はMC ローカルの位置（`getMarkerPosition`）を毎フレーム補間して滑らかに追従させる。
 */
export function MarkerBar({ state, clock }: MarkerBarProps) {
  const [now, setNow] = useState(() => clock());
  const [snapFrom, setSnapFrom] = useState<number | null>(null);
  const prevStatusRef = useRef(state.movement.status);

  useEffect(() => {
    const prevStatus = prevStatusRef.current;
    prevStatusRef.current = state.movement.status;
    if (prevStatus === "idle" && state.movement.status === "advancing" && state.advancingTeam) {
      setSnapFrom(edgePosition(state.advancingTeam, state.config.laneLength));
      const raf = requestAnimationFrame(() => setSnapFrom(null));
      return () => cancelAnimationFrame(raf);
    }
    setSnapFrom(null);
    return undefined;
  }, [state]);

  // タイマーと同じ単調化した時計で補間し、時刻補正による後退を防ぐ。
  useEffect(() => {
    setNow(prev => Math.max(prev, clock()));
    if (state.movement.status !== "advancing") return undefined;
    let raf: number;
    const tick = () => {
      setNow((prev) => Math.max(prev, clock()));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [state, clock]);

  const renderPosition = snapFrom ?? getMarkerPosition(state, now);
  const percent = (renderPosition / state.config.laneLength) * 100;
  const hasStarted = state.movement.status !== "idle";
  const seconds = secondsToStop(state, now);
  // advancing中は毎フレーム実位置を反映するので、CSS transitionに頼らず即時反映する
  // （450msのtransitionに16ms間隔で新しい目標値を与え続けると、レンダラによっては
  // リターゲティングが追いつかず視覚的に静止して見えることがあるため）。
  const isTicking = snapFrom === null && state.movement.status === "advancing";
  const noTransitionStyle = isTicking ? { transitionDuration: "0ms" } : undefined;

  return (
    <div className="marker-bar">
      <div className="marker-bar__track">
        <span className="marker-bar__edge marker-bar__edge--red">
          🔴 {state.teams.red.name}
        </span>
        <div className="marker-bar__rail">
          {hasStarted && (
            <>
              <div
                className="marker-bar__fill marker-bar__fill--red"
                style={{ width: `${percent}%`, ...noTransitionStyle }}
              />
              <div
                className="marker-bar__fill marker-bar__fill--blue"
                style={{ width: `${100 - percent}%`, ...noTransitionStyle }}
              />
            </>
          )}
          <div
            className="marker-bar__marker"
            style={{ left: `${percent}%`, ...noTransitionStyle }}
          />
        </div>
        <span className="marker-bar__edge marker-bar__edge--blue">
          🔵 {state.teams.blue.name}
        </span>
      </div>
      <p className={`marker-bar__status marker-bar__status--${statusTone(state)}`}>
        {describeStatus(state, seconds)}
      </p>
    </div>
  );
}

function edgePosition(team: TeamId, laneLength: number): number {
  return team === "red" ? 0 : laneLength;
}

/**
 * 前進中に「あと何秒で止まるか」。通常は進行先の端に着くまで、延長は中央を厳密に越えるまで
 * （engine の nextBoundary が返す cross の時刻。MC 操作卓がラスト1答に止めるのと同じミリ秒）。
 * 前進していなければ null。
 */
export function secondsToStop(state: MatchState, now: number): number | null {
  if (state.movement.status !== "advancing") return null;
  let stopAt: number | null;
  if (state.progress?.kind === "overtime") {
    const boundary = nextBoundary(state);
    stopAt = boundary?.kind === "cross" ? boundary.atMs : null;
  } else {
    stopAt = nextArrivalTime(state);
  }
  return stopAt === null ? null : Math.max(0, (stopAt - now) / 1000);
}

/** ステータス表示の色調（バッジのCSS用）。advancing中はそのチーム色、それ以外は中立色。 */
function statusTone(state: MatchState): "red" | "blue" | "neutral" {
  if (state.movement.status === "advancing" && state.advancingTeam) {
    return state.advancingTeam;
  }
  return "neutral";
}

/**
 * 短い一言ステータス。「🔴進行中」「🔵進行中」「両チーム考え中」「投票中」の
 * トンマナに合わせる。止まるまでの残り秒数（通常は端まで、延長は中央まで）は進行中の場合のみ
 * 補足として括弧書きで添える（secondsを渡さない呼び出し元では括弧書きなしの短い形になる）。
 * 後攻のNOMINATE(前進停止)と投票開始は同一アクション。先答側だけは発表中を挟む。
 * idle(試合開始直後)やfrozen(同数書き直し直前など)でも進行によって
 * 両チームが考え中か、片方が発表中か、ラスト1答かを区別する。
 */
export function describeStatus(state: MatchState, seconds: number | null = null): string {
  if (state.phase === "setup") return "準備中";
  if (state.phase === "finished") return "試合終了";
  if (state.phase === "decision") return "勝敗確認中";
  const { progress } = state;
  if (state.phase === "voting") {
    if (progress.kind === "last") return "ラスト1答・投票中";
    if (progress.kind === "overtime") return "延長・投票中";
    return "投票中";
  }
  if (progress.kind === "presenting") {
    const team = state.teams[progress.team];
    const prefix = progress.expired ? "ラスト1答・" : "";
    return `${prefix}${teamEmoji(progress.team)} ${team.members[team.nextRunnerIndex]} 発表中（相手は執筆可）`;
  }
  if (progress.kind === "lastAnswered") return "ラスト1答・発表済み";
  if (progress.kind === "lastChoose") return "ラスト1答・時間切れ";
  if (progress.kind === "last") {
    const reason = { time: "時間切れ", edge: "端到達", both: "時間切れ・端到達" };
    return "ラスト1答・" + reason[progress.cause];
  }
  if (state.movement.status === "advancing" && state.advancingTeam) {
    const overtime = progress.kind === "overtime";
    const target = overtime ? "中央" : "端";
    const countdown = seconds !== null ? `（${target}まで${seconds.toFixed(1)}秒）` : "";
    const prefix = overtime ? "延長・" : "";
    return `${prefix}${teamEmoji(state.advancingTeam)}進行中${countdown}`;
  }
  return state.phase === "tie_writing" ? "同票・両チーム考え中" : "両チーム考え中";
}

function teamEmoji(team: TeamId): string {
  return team === "red" ? "🔴" : "🔵";
}

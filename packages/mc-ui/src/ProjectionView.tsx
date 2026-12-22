import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { currentWriters, type MatchState, type TeamId } from "@don-oogiri/engine";
import { buildAudienceUrl } from "./AudienceLink.js";
import { MarkerBar } from "./MarkerBar.js";
import { MatchTimer } from "./MatchTimer.js";
import { createMatchClock } from "./matchClock.js";
import { openProjectionChannel, readProjectionSnapshot, type ProjectionChannel } from "./projectionChannel.js";

interface ProjectionViewProps {
  serverUrl: string;
  audienceBaseUrl: string;
  matchId: string;
}

/**
 * プロジェクター投影用の画面（装飾はPhase4）。会場の別モニタ/プロジェクターに
 * 表示する想定で、MC操作卓の入力UIは持たず状態の閲覧とQRコード表示のみ行う。
 */
export function ProjectionView({ audienceBaseUrl, matchId }: ProjectionViewProps) {
  const [state, setState] = useState<MatchState | null>(null);
  const [invalid, setInvalid] = useState(false);
  const offset = useRef(-Infinity);
  const [clock] = useState(() => createMatchClock(() => Date.now() + offset.current));
  useEffect(() => {
    let disposed = false;
    let channel: ProjectionChannel | undefined;
    void openProjectionChannel(matchId, message => {
      if (disposed || message.type !== "state") return;
      try {
        const snapshot = readProjectionSnapshot(message, Date.now(), offset.current);
        offset.current = snapshot.clockOffset;
        setState(snapshot.state);
        setInvalid(false);
      } catch {
        setInvalid(true);
      }
    }).then(opened => {
      if (disposed) return opened.close();
      channel = opened;
      channel.send({ type: "hello", matchId });
    }).catch(() => { if (!disposed) setInvalid(true); });
    return () => {
      disposed = true;
      channel?.close();
    };
  }, [matchId]);
  const error = invalid && <p className="error">試合の計時データを読み込めませんでした</p>;
  const audienceUrl = buildAudienceUrl(audienceBaseUrl, matchId);

  if (!state) {
    return (
      <main className="projection">
        {error}
        <p>MC操作卓からの状態を待っています</p>
      </main>
    );
  }

  const writers = currentWriters(state);
  const presenting = (team: TeamId) => state.progress?.kind === "presenting" && state.progress.team === team;
  const nextWriterFor = (team: TeamId) => {
    if (presenting(team)) return state.teams[team].members[state.teams[team].nextRunnerIndex];
    return writers.find(w => w.team === team)?.name ?? state.currentAnswerer[team] ?? "-";
  };
  const label = (team: TeamId) => {
    if (presenting(team)) return "発表中";
    return writers.some(w => w.team === team) ? "次の回答者" : "今の回答者";
  };

  return (
    <main className="projection">
      {error}
      <div className="projection__timer">
        <MatchTimer state={state} clock={clock} />
      </div>
      <p className="projection__topic">
        <span className="projection__topic-label">お題</span>
        {state.topic}
      </p>
      <MarkerBar state={state} clock={clock} />
      <div className="projection__next-writers">
        <div className="projection__next-writer projection__next-writer--red">
          <span className="projection__next-writer-label">{label("red")}</span>
          <span className="projection__next-writer-name">{nextWriterFor("red") ?? "-"}</span>
        </div>
        <div className="projection__next-writer projection__next-writer--blue">
          <span className="projection__next-writer-label">{label("blue")}</span>
          <span className="projection__next-writer-name">{nextWriterFor("blue") ?? "-"}</span>
        </div>
      </div>
      {state.phase === "finished" && (
        <p className="projection__winner">
          {state.winner
            ? `🏆 勝者: ${state.winner === "red" ? "🔴" : "🔵"} ${state.teams[state.winner].name}`
            : "🤝 引き分け"}
          {state.matchEndReason === "time_limit" && "（時間切れ）"}
        </p>
      )}
      {state.qrVisible && (
        <div className="projection__qr">
          <QRCodeSVG value={audienceUrl} size={200} />
          <p>スマホで投票に参加</p>
        </div>
      )}
    </main>
  );
}

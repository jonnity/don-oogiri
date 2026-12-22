import React, { useEffect, useState } from "react";
import type { AudienceDisplay, RoomState, TeamId } from "@don-oogiri/engine";
import { getLastVotedTeam, setLastVotedTeam } from "./voterId.js";
import type { VoteAck } from "./useAudienceSocket.js";

interface PhaseViewProps {
  room: RoomState;
  matchId: string;
  lastVoteAck: VoteAck | null;
  onVote: (team: TeamId) => void;
}

/**
 * 観客はゲーム内部の細かいフェーズ(INITIAL_WRITING/TIE_WRITING等)を知る必要がないので、
 * 投票中と待機中を基本に、発表済み・勝敗確認中だけ区別する。投票中は投票UI自体が状態を示すので
 * 追加の文言は出さない。
 */
export function PhaseView({ room, matchId, lastVoteAck, onVote }: PhaseViewProps) {
  const { display, round } = room;
  if (display.stage === "finished") {
    return (
      <div className="phase-view">
        <p className="winner-banner">
          {display.winner ? `🏆 ${teamLabel(display, display.winner)} の勝ち！` : "🤝 引き分け"}
          {display.endReason === "time_limit" && "（時間切れ）"}
        </p>
      </div>
    );
  }

  if (display.stage === "waiting" && round?.status === "open") {
    return (
      <div className="phase-view">
        <VotingSection display={display} roundId={round.id} matchId={matchId} lastVoteAck={lastVoteAck} onVote={onVote} />
      </div>
    );
  }

  let label = "投票開始をお待ちください";
  if (display.stage === "lastAnswered") label = "ラスト1答・発表済み";
  if (display.stage === "decision") label = "勝敗確認中";
  return (
    <div className="phase-view">
      <p className="phase-label">{label}</p>
      <p className="match-context">
        🔴 {display.teams.red.name} vs 🔵 {display.teams.blue.name}
      </p>
    </div>
  );
}

/**
 * 「選択 → 決定」の2段階にすることで、一発で確定してしまう不便さを解消する。
 * 決定済みでも「投票を変更する」から再度選び直せる（サーバ側は同一ラウンド内の再選択を許容する）。
 */
function VotingSection({ display, roundId, matchId, lastVoteAck, onVote }:
  Omit<PhaseViewProps, "room"> & { display: AudienceDisplay; roundId: number }) {
  const [confirmedTeam, setConfirmedTeam] = useState<TeamId | null>(() =>
    getLastVotedTeam(matchId, roundId),
  );
  const [selectedTeam, setSelectedTeam] = useState<TeamId | null>(confirmedTeam);
  const [isChoosing, setIsChoosing] = useState(confirmedTeam === null);

  // 新しいラウンドが始まったら選択状態をリセットする
  useEffect(() => {
    const stored = getLastVotedTeam(matchId, roundId);
    setConfirmedTeam(stored);
    setSelectedTeam(stored);
    setIsChoosing(stored === null);
  }, [matchId, roundId]);

  function handleConfirm() {
    if (!selectedTeam) return;
    onVote(selectedTeam);
    setLastVotedTeam(matchId, roundId, selectedTeam);
    setConfirmedTeam(selectedTeam);
    setIsChoosing(false);
  }

  if (!isChoosing && confirmedTeam) {
    return (
      <div className="voting-section">
        <p className="voted-status">投票済み: {teamLabel(display, confirmedTeam)}</p>
        {lastVoteAck && !lastVoteAck.accepted && (
          <p className="error">投票が反映されていない可能性があります：{lastVoteAck.reason}</p>
        )}
        <button className="change-vote" onClick={() => setIsChoosing(true)}>
          投票を変更する
        </button>
      </div>
    );
  }

  return (
    <div className="voting-section">
      <div className="vote-buttons">
        <button
          className={`vote-buttons__red${selectedTeam === "red" ? " is-selected" : ""}`}
          onClick={() => setSelectedTeam("red")}
        >
          🔴
          <br />
          {display.teams.red.name}
        </button>
        <button
          className={`vote-buttons__blue${selectedTeam === "blue" ? " is-selected" : ""}`}
          onClick={() => setSelectedTeam("blue")}
        >
          🔵
          <br />
          {display.teams.blue.name}
        </button>
      </div>
      <button className="confirm-vote" disabled={!selectedTeam} onClick={handleConfirm}>
        {confirmedTeam ? "この内容に変更する" : "決定する"}
      </button>
    </div>
  );
}

function teamLabel(display: AudienceDisplay, team: TeamId): string {
  return `${team === "red" ? "🔴" : "🔵"} ${display.teams[team].name}`;
}

import { useEffect, useRef, useState } from "react";
import { allowedResults, laneLeader, currentWriters, type Result, type MatchEvent, type MatchState, type RoomState, type TeamId } from "@don-oogiri/engine";
import { OFFLINE_CLOSE_MESSAGE } from "./matchController.js";
import { describeStatus } from "./MarkerBar.js";

interface MatchControlsProps {
  state: MatchState;
  onSend: (event: MatchEvent) => void;
}

/**
 * 投影画面（MarkerBar.describeStatus）と同じ言葉遣いに揃えた、フェーズの短い説明。
 * MCと投影画面を見比べたときに表記が食い違わないようにする。
 */
function phaseLabel(state: MatchState) {
  if (state.phase === "challenge_writing" && state.progress?.kind === "regular") return "挑戦者が執筆中";
  return describeStatus(state);
}

export interface HotkeyAction {
  label: string;
  intent: { kind: "event"; event: MatchEvent } | { kind: "closeVoting" };
  keys: readonly string[];
  /** ボタン脇・凡例に表示する短いラベル。 */
  keyHint: string;
}

const ANY_ARROW_KEYS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"] as const;
const ANY_ARROW_HINT = "矢印キー";
const TEXT_INPUT_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

/**
 * 今この瞬間キーボードから叩ける操作の一覧（進行欄が表示するボタンと一対一）。
 * キー割り当てのボタン表示(KeyHint)とキー入力の実処理(useHotkeys)の両方がこの一箇所だけを
 * 参照するようにして、表示と実際の挙動がズレないようにする。
 * どちらのチームか指定する必要がある操作（先答側の指名）は赤=左キー・青=右キー、
 * 指定不要な操作（試合開始・回答完了・後攻指名・投票締め切り）はいずれかの矢印キー。
 */
export function getHotkeyActions(state: MatchState): HotkeyAction[] {
  const single = (label: string, event: MatchEvent): HotkeyAction[] => [
    { intent: { kind: "event", event }, label, keys: ANY_ARROW_KEYS, keyHint: ANY_ARROW_HINT },
  ];
  if (state.phase === "setup") return single("試合開始", { type: "START_MATCH" });
  if (state.phase === "voting") return [
    { intent: { kind: "closeVoting" }, label: "投票を締め切る", keys: ANY_ARROW_KEYS, keyHint: ANY_ARROW_HINT },
  ];
  switch (state.progress.kind) {
    case "thinking":
    case "lastChoose":
      return [
        { label: "🔴 赤チーム 指名", intent: { kind: "event", event: { type: "NOMINATE_FIRST", team: "red" } }, keys: ["ArrowLeft"], keyHint: "←" },
        { label: "🔵 青チーム 指名", intent: { kind: "event", event: { type: "NOMINATE_FIRST", team: "blue" } }, keys: ["ArrowRight"], keyHint: "→" },
      ];
    case "presenting":
      return single(state.progress.expired ? "回答完了" : "回答完了（前進開始）", { type: "COMPLETE_FIRST_ANSWER" });
    case "last":
    case "lastAnswered":
      return single("指名（ラスト1答→投票開始）", { type: "NOMINATE" });
    case "regular":
    case "overtime":
      return single("指名（前進ストップ→投票開始）", { type: "NOMINATE" });
    default:
      return [];
  }
}

/**
 * 回答者席を見ながら操作できるよう、getHotkeyActionsが今有効だとする操作を矢印キーで叩けるようにする。
 * 観客投票を使わない場合の票数手入力(VoteForm)や運用ツール(OpsPanel)など、進行の主線から外れる・
 * 数値入力を伴う操作にはキーを割り当てない。
 */
function useHotkeys(actions: HotkeyAction[], run: (action: HotkeyAction) => void) {
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.repeat || e.isComposing || document.querySelector("dialog[open]")) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || TEXT_INPUT_TAGS.has(target.tagName))) return;

      const action = actions.find((a) => a.keys.includes(e.key));
      if (!action) return;
      e.preventDefault();
      run(action);
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [actions, run]);
}

export function MatchControls({ state, room, onSend, onCloseVoting, closing, roomReady, enabled, error }: MatchControlsProps & {
  room: RoomState | null;
  onCloseVoting: () => void;
  closing: number | null;
  roomReady: boolean;
  enabled: boolean;
  error: string | null;
}) {
  const writers = currentWriters(state);
  const actions = enabled ? getHotkeyActions(state) : [];
  const results = enabled ? allowedResults(state) : [];
  const lastSent = useRef<MatchState | null>(null);
  function send(event: MatchEvent) {
    if (!enabled || lastSent.current === state) return;
    lastSent.current = state;
    onSend(event);
  }
  useEffect(() => { lastSent.current = null; }, [error]);
  const closeDisabled = closing !== null || !roomReady;
  function run({ intent }: HotkeyAction) {
    if (intent.kind === "event") send(intent.event);
    else if (!closeDisabled) onCloseVoting();
  }
  useHotkeys(actions, run);
  const tally = room?.round?.id === state.votingRoundId ? room.round.tally : null;

  return (
    <div className="match-controls">
      <h2>状態</h2>
      {actions.length > 0 && (
        <p className="hotkey-legend">
          ⌨️ {actions.map(action => action.keyHint + "： " + action.label).join(" ／ ")}
        </p>
      )}
      <WritingStatusBanner state={state} writers={writers} />
      <dl className="status-grid">
        <dt>お題</dt>
        <dd className="status-grid__topic">{state.topic}</dd>
        <dt>フェーズ</dt>
        <dd>{phaseLabel(state)}</dd>
        <dt>進んでる側</dt>
        <dd>{state.advancingTeam ? teamLabel(state, state.advancingTeam) : "-"}</dd>
        <dt>阻止する側</dt>
        <dd>{state.defendingTeam ? teamLabel(state, state.defendingTeam) : "-"}</dd>
        <dt>今の回答者（🔴/🔵）</dt>
        <dd>
          {state.currentAnswerer.red ?? "-"} / {state.currentAnswerer.blue ?? "-"}
        </dd>
        <dt>マーカー状態</dt>
        <dd>{state.movement.status}</dd>
      </dl>

      {enabled && state.progress.kind === "lastAnswered" && (
        <p>このままMCが裁定するか、もう一方を指名して投票を開始できます。</p>
      )}
      {enabled && state.progress.kind === "decision" && <DecisionReason state={state} />}
      <div className="actions">
        {state.phase === "voting" && enabled && (
          <>
            {tally && <p className="audience-tally">観客投票 現在の集計: 🔴 {tally.red} - 🔵 {tally.blue}</p>}
            {(!room || room.lastRoundId < state.votingRoundId) && (
              <p>観客投票の受付を開始できていません（{roomReady ? "確認中" : "再接続待ち"}）。票数の手入力は使えます</p>
            )}
            {!roomReady && <p>{OFFLINE_CLOSE_MESSAGE}</p>}
          </>
        )}
        {actions.map(action => (
          <button key={action.label} className={state.phase === "voting" ? "close-voting" : undefined}
            disabled={action.intent.kind === "closeVoting" && closeDisabled}
            onClick={e => { if (e.detail < 2) run(action); }}>
            {action.intent.kind === "closeVoting" && closing !== null
              ? "締め切り中…" : <>{action.label}<KeyHint action={action} /></>}
          </button>
        ))}
        {state.phase === "voting" && enabled && <VotingControls state={state} onSend={send} />}
        {results.length > 0 && (
          <ResultControl key={state.decisionId} state={state} results={results} onSend={send} error={error} />
        )}
      </div>

      {state.phase === "finished" && (
        <p className="winner-banner">
          {state.winner ? `🏆 勝者: ${teamLabel(state, state.winner)}` : "🤝 引き分け"}
          {state.matchEndReason === "time_limit" && "（時間切れ）"}
        </p>
      )}
    </div>
  );
}

/**
 * 「今どちらのチームが回答を書くべきか」を一目でわかるようにするための強調表示。
 * currentWriters()が返す0〜2件をそのままチーム色でバッジ化する。
 */
function WritingStatusBanner({
  state,
  writers,
}: {
  state: MatchState;
  writers: { team: TeamId; name: string }[];
}) {
  if (writers.length === 0) return null;

  return (
    <p className="writing-status">
      {writers.length === 2 ? (
        <span className="writing-status__label">両チームが回答を書いています：</span>
      ) : (
        <span className="writing-status__label">回答を書いているのは：</span>
      )}
      {writers.map((w) => (
        <span key={w.team} className={`writing-status__badge writing-status__badge--${w.team}`}>
          {teamLabel(state, w.team)} / {w.name}
        </span>
      ))}
    </p>
  );
}

function teamLabel(state: MatchState, team: TeamId): string {
  return `${team === "red" ? "🔴" : "🔵"} ${state.teams[team].name}`;
}

function KeyHint({ action }: { action: HotkeyAction }) {
  return <span className="key-hint">{action.keyHint}</span>;
}

function resultLabel(state: MatchState, result: Result) {
  if (result === "draw") return "引き分け";
  return (result === "red" ? "赤の勝ち" : "青の勝ち") + "（" + state.teams[result].name + "）";
}

function DecisionReason({ state }: { state: MatchState }) {
  if (state.progress.kind !== "decision") return null;
  const { tally, result, cause } = state.progress;
  const leader = laneLeader(state);
  const reason = { edge: "端到達", time: "時間切れ", both: "時間切れ・端到達", overtime: "延長" };
  return (
    <p>
      {reason[cause]} ／ {tally.source === "manual" ? "手入力" : "観客票"}　🔴 {tally.red} - 🔵 {tally.blue}
      <br />{leader ? teamLabel(state, leader) + " 優勢" : "中央・互角"}
      {tally.red === tally.blue ? "・同票" : "・票差あり"}<br />
      結果候補　<strong>{resultLabel(state, result)}</strong>
    </p>
  );
}

function ResultControl({ state, results, onSend, error }: MatchControlsProps & { results: Result[]; error: string | null }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [selected, setSelected] = useState<Result | null>(null);
  const [sending, setSending] = useState(false);
  const result = results.length === 1 ? results[0] : selected;

  function cancel() {
    dialog.current?.close();
    trigger.current?.focus();
    setSelected(null);
    setSending(false);
  }
  useEffect(() => {
    if (error && dialog.current?.open) cancel();
  }, [error]);

  return (
    <>
      <button ref={trigger} onClick={() => {
        dialog.current?.showModal();
        back.current?.focus();
      }}>勝敗を確定する</button>
      <dialog ref={dialog} className="result-dialog" aria-labelledby="result-title"
        onCancel={e => { e.preventDefault(); if (!sending) cancel(); }}>
        <h2 id="result-title">試合結果の確認</h2>
        <p>{teamLabel(state, "red")} vs {teamLabel(state, "blue")}</p>
        {results.length === 1 ? <DecisionReason state={state} /> : (
          <fieldset disabled={sending}>
            <legend>結果を選択</legend>
            {results.map(choice => (
              <label key={choice}>
                <input type="radio" name="result" checked={selected === choice}
                  onChange={() => setSelected(choice)} />
                {resultLabel(state, choice)}
              </label>
            ))}
          </fieldset>
        )}
        <p>確定すると試合が終了します。</p>
        <button ref={back} disabled={sending} onClick={cancel}>戻る</button>
        <button className="button-danger" disabled={sending || !result} onClick={() => {
          if (!result || sending) return;
          setSending(true);
          onSend({ type: "CONFIRM_MATCH_RESULT", decisionId: state.decisionId, result });
        }}>{sending ? "送信中…" : "この結果で確定"}</button>
      </dialog>
    </>
  );
}

function VotingControls({ state, onSend }: MatchControlsProps) {
  return (
    <div className="voting-controls">
      {state.progress.kind !== "regular" && <p>集計後、続行または勝敗確認に進みます。</p>}
      <fieldset className="manual-vote-fallback">
        <legend>票数を手入力</legend>
        <VoteForm onSend={onSend} />
      </fieldset>
    </div>
  );
}

function VoteForm({ onSend }: { onSend: (event: MatchEvent) => void }) {
  const [redVotes, setRedVotes] = useState(0);
  const [blueVotes, setBlueVotes] = useState(0);

  return (
    <div className="vote-form">
      <label>
        🔴 赤 票数
        <input
          type="number"
          min={0}
          value={redVotes}
          onChange={(e) => setRedVotes(Number(e.target.value))}
        />
      </label>
      <label>
        🔵 青 票数
        <input
          type="number"
          min={0}
          value={blueVotes}
          onChange={(e) => setBlueVotes(Number(e.target.value))}
        />
      </label>
      <button disabled={![redVotes, blueVotes].every(n => Number.isSafeInteger(n) && n >= 0)}
        onClick={() => onSend({ type: "VOTE_RESULT", redVotes, blueVotes })}>
        票数を確定
      </button>
    </div>
  );
}

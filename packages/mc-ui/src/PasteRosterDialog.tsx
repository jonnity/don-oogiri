import { useEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { swallowFollowUpClicks } from "./followUpGuard.js";
import { parsePaste, reviewPaste, type PasteAction, type PasteDraft, type PasteResult, type PasteRow } from "./rosterPaste.js";

interface PasteRosterDialogProps {
  roster: readonly string[];
  trigger: RefObject<HTMLButtonElement>;
  onAction: (action: PasteAction) => PasteResult;
}

function outside(e: MouseEvent<HTMLDialogElement>) {
  const rect = e.currentTarget.getBoundingClientRect();
  return e.clientX < rect.left || e.clientX >= rect.right || e.clientY < rect.top || e.clientY >= rect.bottom;
}

export function PasteRosterDialog({ roster, trigger, onAction }: PasteRosterDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const startedOutside = useRef(false);
  // 開いた直後と段の切替直後は、連打の2回目以降を打ち消す。最初の通常押下で下ろす。
  const afterStepChange = useRef(true);
  const submitted = useRef(false);
  const [draft, setDraft] = useState<PasteDraft>({ step: "input", text: "" });
  const [rejected, setRejected] = useState(false);

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (!node.open) node.showModal();
    node.scrollTop = 0;
    node.querySelector<HTMLElement>("textarea, input, button:enabled")?.focus();
  }, [draft.step]);

  function finish(action: PasteAction) {
    if (submitted.current) return;
    submitted.current = true;
    if (onAction(action) === "rejected") {
      submitted.current = false;
      setRejected(true);
      return;
    }
    swallowFollowUpClicks();
    dialog.current?.close();
    trigger.current?.focus();
  }

  return (
    <dialog
      ref={dialog}
      className="paste-roster"
      aria-labelledby="paste-roster-title"
      onCancel={e => {
        e.preventDefault();
        finish({ type: "cancel" });
      }}
      onMouseDownCapture={e => {
        // 通常のクリックの押下（detail 1）で段切替直後の抑止を解き、背景からの押下かを記録する。
        if (e.detail === 1) afterStepChange.current = false;
        startedOutside.current = e.detail === 1 && outside(e);
        // 連打の2回目の押下で textarea の単語が選択され、次の打鍵で置き換わるのを防ぐ。
        if (afterStepChange.current && e.detail > 1) e.preventDefault();
      }}
      onClickCapture={e => {
        // 段の切替直後の連打の2回目が、同じ位置の背景・取消・確定に当たらないようにする。
        if (afterStepChange.current && e.detail > 1) {
          startedOutside.current = false;
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onClick={e => {
        // キー操作の click（detail 0）では取消さない。
        if (e.detail > 0 && startedOutside.current && outside(e)) finish({ type: "cancel" });
        startedOutside.current = false;
      }}
    >
      <PasteRosterContent
        roster={roster}
        draft={draft}
        rejected={rejected}
        onChange={next => {
          setRejected(false);
          if (next.step !== draft.step) afterStepChange.current = true;
          setDraft(next);
        }}
        onAction={finish}
      />
    </dialog>
  );
}

interface PasteRosterContentProps {
  roster: readonly string[];
  draft: PasteDraft;
  rejected: boolean;
  onChange: (draft: PasteDraft) => void;
  onAction: (action: PasteAction) => void;
}

export function PasteRosterContent({ roster, draft, rejected, onChange, onAction }: PasteRosterContentProps) {
  const title = <h2 id="paste-roster-title">貼り付け登録</h2>;
  const cancel = <button type="button" onClick={() => onAction({ type: "cancel" })}>取消</button>;
  const { text } = draft;

  if (draft.step === "input") {
    function preview() {
      const rows = parsePaste(text).map(name => ({ name, included: true }));
      onChange({ step: "review", text, rows, approved: false });
    }
    return (
      <>
        {title}
        <label>
          貼り付ける名前（1行に1人）
          <textarea rows={8} value={text} onChange={e => onChange({ step: "input", text: e.target.value })} />
        </label>
        <div className="actions">
          <button type="button" onClick={preview}>内容を確認</button>
          {cancel}
        </div>
      </>
    );
  }

  const { rows, approved } = draft;
  const review = reviewPaste(roster, rows, approved);
  function changeRow(index: number, patch: Partial<PasteRow>) {
    const next = rows.map((row, i) => i === index ? { ...row, ...patch } : row);
    onChange({ step: "review", text, rows: next, approved: false });
  }

  return (
    <>
      {title}
      <ol className="paste-roster__rows">
        {rows.map((row, i) => {
          const empty = review.emptyRows.has(i + 1);
          const errorId = `paste-error-${i + 1}`;
          return (
            <li key={i}>
              <label>
                <input
                  type="checkbox"
                  aria-label={`${i + 1}行目を追加`}
                  checked={row.included}
                  onChange={e => changeRow(i, { included: e.target.checked })}
                />
                追加
              </label>
              <input
                aria-label={`${i + 1}行目の名前`}
                value={row.name}
                aria-invalid={empty}
                aria-describedby={empty ? errorId : undefined}
                onChange={e => changeRow(i, { name: e.target.value })}
              />
              {empty && (
                <span id={errorId} role="alert" className="error">名前が空です。修正または除外してください</span>
              )}
            </li>
          );
        })}
      </ol>
      <p aria-live="polite">追加対象: {review.names.length}人</p>
      {review.duplicates.length > 0 && (
        <>
          <p className="paste-roster__warning">同名: {review.duplicates.join("、")}</p>
          <label>
            <input
              type="checkbox"
              checked={approved}
              onChange={e => onChange({ ...draft, approved: e.target.checked })}
            />
            同名でも追加する
          </label>
        </>
      )}
      {rejected && <p role="alert" className="error">追加できませんでした。選択行の名前と同名の承認を確認してください。</p>}
      <div className="actions">
        <button
          type="button"
          disabled={!review.canAdd}
          onClick={() => onAction({ type: "confirm", rows, approved })}
        >
          この内容で追加
        </button>
        <button type="button" onClick={() => onChange({ step: "input", text })}>入力へ戻る</button>
        {cancel}
      </div>
    </>
  );
}

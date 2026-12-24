import { useEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { parsePaste, reviewPaste, type PasteAction, type PasteDraft, type PasteResult, type PasteRow } from "./rosterPaste.js";

interface PasteTopicDialogProps {
  topics: readonly string[];
  trigger: RefObject<HTMLButtonElement>;
  onAction: (action: PasteAction) => PasteResult;
}

function outside(e: MouseEvent<HTMLDialogElement>) {
  const rect = e.currentTarget.getBoundingClientRect();
  return e.clientX < rect.left || e.clientX >= rect.right || e.clientY < rect.top || e.clientY >= rect.bottom;
}

/** form の外（document.body）に置く native dialog。開いている間だけマウントする。 */
export function PasteTopicDialog({ topics, trigger, onAction }: PasteTopicDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const startedOutside = useRef(false);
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
    dialog.current?.close();
    trigger.current?.focus();
  }

  return createPortal(
    <dialog
      ref={dialog}
      className="paste-topic"
      aria-labelledby="paste-topic-title"
      onCancel={e => {
        e.preventDefault();
        finish({ type: "cancel" });
      }}
      onPointerDown={e => { startedOutside.current = outside(e); }}
      onClick={e => {
        if (startedOutside.current && outside(e)) finish({ type: "cancel" });
        startedOutside.current = false;
      }}
    >
      <PasteTopicContent
        topics={topics}
        draft={draft}
        rejected={rejected}
        onChange={next => {
          setRejected(false);
          setDraft(next);
        }}
        onAction={finish}
      />
    </dialog>,
    document.body,
  );
}

interface PasteTopicContentProps {
  topics: readonly string[];
  draft: PasteDraft;
  rejected: boolean;
  onChange: (draft: PasteDraft) => void;
  onAction: (action: PasteAction) => void;
}

/** 入力段・確認段の中身。portal・dialog 要素を含まない（静的描画で検査する）。 */
export function PasteTopicContent({ topics, draft, rejected, onChange, onAction }: PasteTopicContentProps) {
  const title = <h2 id="paste-topic-title">お題の貼り付け登録</h2>;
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
          貼り付けるお題（1行に1題）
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
  const review = reviewPaste(topics, rows, approved);
  function changeRow(index: number, patch: Partial<PasteRow>) {
    const next = rows.map((row, i) => i === index ? { ...row, ...patch } : row);
    onChange({ step: "review", text, rows: next, approved: false });
  }

  return (
    <>
      {title}
      <ol className="paste-topic__rows">
        {rows.map((row, i) => {
          const empty = review.emptyRows.has(i + 1);
          const errorId = `paste-topic-error-${i + 1}`;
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
                aria-label={`${i + 1}行目のお題`}
                value={row.name}
                aria-invalid={empty}
                aria-describedby={empty ? errorId : undefined}
                onChange={e => changeRow(i, { name: e.target.value })}
              />
              {empty && (
                <span id={errorId} role="alert" className="error">お題が空です。修正または除外してください</span>
              )}
            </li>
          );
        })}
      </ol>
      <p aria-live="polite">追加対象: {review.names.length}件</p>
      {review.duplicates.length > 0 && (
        <>
          <p className="paste-topic__warning">重複するお題: {review.duplicates.join("、")}</p>
          <label>
            <input
              type="checkbox"
              checked={approved}
              onChange={e => onChange({ ...draft, approved: e.target.checked })}
            />
            重複するお題も追加する
          </label>
        </>
      )}
      {rejected && <p role="alert" className="error">追加できませんでした。選択行のお題と重複の承認を確認してください。</p>}
      <div className="actions">
        <button
          type="button"
          disabled={!review.canAdd}
          onClick={e => {
            // 「内容を確認」の連打で同じ位置に現れた確定ボタンを押さない。
            if (e.detail < 2) onAction({ type: "confirm", rows, approved });
          }}
        >
          この内容で追加
        </button>
        <button type="button" onClick={() => onChange({ step: "input", text })}>入力へ戻る</button>
        {cancel}
      </div>
    </>
  );
}

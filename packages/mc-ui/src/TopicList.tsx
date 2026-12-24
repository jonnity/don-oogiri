import { useEffect, useRef, useState } from "react";
import { PasteTopicDialog } from "./PasteTopicDialog.js";
import type { PasteAction, PasteResult } from "./rosterPaste.js";
import { pickTopic, summarize, type TopicId, type TopicItem, type TopicLoadError, type TopicPick } from "./topicListModel.js";

export interface TopicListProps {
  items: readonly TopicItem[];
  selectedId: TopicId | null;
  onPick: (pick: TopicPick) => void;
  onAppend: (action: PasteAction) => PasteResult;
  onRestore: (id: TopicId) => void;
  isSubmitting: boolean;
  loadError: TopicLoadError;
}

/**
 * お題リストの警告。お題リストの折りたたみ（details）やSetupFormの外に常時表示するため、
 * Appから直接描画する。閉じた状態・フォーム非表示でも見える。
 */
export function TopicWarnings({ saveWarning, loadError }: { saveWarning: boolean; loadError: TopicLoadError }) {
  return (
    <>
      {loadError === "invalid" && (
        <p role="alert" className="error">保存されたお題リストを読み取れないため、リストは使えません。お題は手入力できます。</p>
      )}
      {loadError === "unavailable" && (
        <p role="alert" className="error">お題リストを読み込めないため、リストは使えません。お題は手入力できます。</p>
      )}
      {saveWarning && (
        <p role="alert" className="error">お題リストを保存できません。再起動すると今回の変更は失われます</p>
      )}
    </>
  );
}

export function TopicList({
  items, selectedId, onPick, onAppend, onRestore, isSubmitting, loadError,
}: TopicListProps) {
  const summary = summarize(items);
  const [pasting, setPasting] = useState(false);
  const [focusId, setFocusId] = useState<TopicId | null>(null);
  const topicPasteTrigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLOListElement>(null);

  // 復帰でボタンが入れ替わった行の、次の操作へフォーカスを移す。
  useEffect(() => {
    if (focusId === null) return;
    list.current?.querySelector<HTMLElement>(`[data-topic-id="${focusId}"] button`)?.focus();
    setFocusId(null);
  }, [focusId]);

  const locked = isSubmitting || loadError !== null;

  return (
    <div className="topic-list-wrap">
      <div className="topic-list__next">
        <button
          type="button"
          disabled={isSubmitting || !summary.next}
          onClick={() => summary.next && onPick(pickTopic(summary.next))}
        >
          次のお題
        </button>
        <span>
          {summary.next ? `残り ${summary.remaining} 件` : "未使用のお題はありません"}
        </span>
      </div>
      <details className="topic-list">
        <summary>お題リスト（{summary.total} 件・使用済み {summary.used}）</summary>
        <button
          ref={topicPasteTrigger}
          type="button"
          disabled={locked}
          onClick={() => setPasting(true)}
        >
          複数行を貼り付け（お題）
        </button>
        {pasting && (
          <PasteTopicDialog
            topics={items.map(item => item.text)}
            trigger={topicPasteTrigger}
            onAction={action => {
              const result = onAppend(action);
              if (result !== "rejected") setPasting(false);
              return result;
            }}
          />
        )}
        {items.length === 0 && loadError === null && <p>お題は登録されていません。</p>}
        <ol ref={list} className="topic-list__rows">
          {items.map((row, i) => {
            const n = i + 1;
            const textId = `topic-text-${row.id}`;
            const selected = row.id === selectedId;
            return (
              <li key={row.id} data-topic-id={row.id} className={row.used ? "topic-list__row topic-list__row--used" : "topic-list__row"}>
                <span className="topic-list__no">{n}.</span>
                <span id={textId} className="topic-list__text">{row.text}</span>
                {selected && <span className="topic-list__badge">選択中</span>}
                {row.used ? (
                  <>
                    <span className="topic-list__badge">使用済み</span>
                    <button
                      type="button"
                      aria-label={`${n}件目を未使用に戻す`}
                      aria-describedby={textId}
                      disabled={isSubmitting}
                      onClick={() => { onRestore(row.id); setFocusId(row.id); }}
                    >
                      戻す
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    aria-label={`${n}件目をこのお題にする`}
                    aria-describedby={textId}
                    disabled={isSubmitting}
                    onClick={() => onPick(pickTopic(row))}
                  >
                    このお題にする
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      </details>
    </div>
  );
}

/**
 * 試合中・試合後の読み取り専用お題リスト。操作ボタンは持たない（未使用に戻す操作は試合設定画面だけ）。
 * 先頭の未使用行に「次のお題」を付ける。読取不能のときは alert にせず、一覧の位置に説明を1行出す。
 */
export function TopicListView({ items, loadError }: { items: readonly TopicItem[]; loadError: TopicLoadError }) {
  if (loadError !== null) {
    return (
      <section className="topic-list-view" aria-label="お題リスト（閲覧のみ）">
        <p>お題リストを読み込めないため、一覧は表示できません。</p>
      </section>
    );
  }
  const summary = summarize(items);
  return (
    <section className="topic-list-view" aria-label="お題リスト（閲覧のみ）">
      <details className="topic-list">
        <summary>お題リスト（{summary.total} 件・使用済み {summary.used}）</summary>
        {items.length === 0 && <p>お題は登録されていません。</p>}
        <ol className="topic-list__rows">
          {items.map((row, i) => (
            <li key={row.id} className={row.used ? "topic-list__row topic-list__row--used" : "topic-list__row"}>
              <span className="topic-list__no">{i + 1}.</span>
              <span className="topic-list__text">{row.text}</span>
              {row.used && <span className="topic-list__badge">使用済み</span>}
              {row === summary.next && <span className="topic-list__badge">次のお題</span>}
            </li>
          ))}
        </ol>
      </details>
    </section>
  );
}

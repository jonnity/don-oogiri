import type { MatchState } from "@don-oogiri/engine";
import { reviewPaste, type PasteAction, type PasteResult } from "./rosterPaste.js";

export type TopicId = number;
export type TopicItem = Readonly<{ id: TopicId; text: string; used: boolean }>;
export type TopicListData = Readonly<{
  version: 1;
  nextId: number;
  items: readonly TopicItem[];
}>;
export type TopicPick = Readonly<{ id: TopicId; text: string }>;
export type TopicSummary = {
  total: number;
  used: number;
  remaining: number;
  next: TopicItem | null;
};
export type TopicRead =
  | { kind: "ok"; data: TopicListData }
  | { kind: "invalid" | "unavailable" };
export type TopicLoadError = "invalid" | "unavailable" | null;

export const EMPTY_TOPIC_LIST: TopicListData = { version: 1, nextId: 1, items: [] };

/**
 * 貼り付けの確定。判定は名簿（#23）と同じ reviewPaste に任せ、可のときだけ末尾へ未使用行として一括追記する。
 * 更新と保存は呼び出し側から注入され、同じ next を各1回だけ受け取る。
 */
export function appendTopics(
  current: TopicListData,
  action: PasteAction,
  update: (next: TopicListData) => void,
  save: (next: TopicListData) => void,
): PasteResult {
  if (action.type === "cancel") return "cancelled";
  const review = reviewPaste(current.items.map(item => item.text), action.rows, action.approved);
  if (!review.canAdd) return "rejected";

  const added: TopicItem[] = review.names.map((text, i) => ({ id: current.nextId + i, text, used: false }));
  const next: TopicListData = {
    version: 1,
    nextId: current.nextId + added.length,
    items: current.items.concat(added),
  };
  update(next);
  save(next);
  return "added";
}

export function summarize(items: readonly TopicItem[]): TopicSummary {
  const total = items.length;
  const used = items.filter(row => row.used).length;
  return { total, used, remaining: total - used, next: items.find(row => !row.used) ?? null };
}

export function pickTopic(row: TopicItem): TopicPick {
  return { id: row.id, text: row.text };
}

/** 同じ ID・同じ本文・未使用で、送信本文と作成された本文が一致する1件だけ使用済みにする。 */
export function markUsed(current: TopicListData, pick: TopicPick, createdTopic: string): TopicListData {
  if (pick.text !== createdTopic) return current;
  const target = current.items.find(row => row.id === pick.id);
  if (!target || target.used || target.text !== pick.text) return current;
  return { ...current, items: current.items.map(row => row.id === pick.id ? { ...row, used: true } : row) };
}

export function restore(current: TopicListData, id: TopicId): TopicListData {
  const target = current.items.find(row => row.id === id);
  if (!target || !target.used) return current;
  return { ...current, items: current.items.map(row => row.id === id ? { ...row, used: false } : row) };
}

/** 初回作成: adopt 後に、渡した状態がそのまま採用され、エラーがないこと。 */
export function isAdopted(pending: MatchState, state: MatchState | null, lastError: string | null): boolean {
  return state === pending && lastError === null;
}

/** 次試合・作り直し: 新しい setup 状態が、送った本文で作られ、エラーがないこと。 */
export function isCreated(
  prev: MatchState | null,
  state: MatchState | null,
  lastError: string | null,
  sentTopic: string,
): boolean {
  return state !== null && state !== prev && state.phase === "setup" && state.topic === sentTopic && lastError === null;
}

/** 送信ごとに1つ作る一度限りの成功通知。pick がなければ何もしない。 */
export function createTopicSuccess(
  pick: TopicPick | null,
  sentTopic: string,
  getCurrent: () => TopicListData,
  update: (next: TopicListData) => void,
  save: (next: TopicListData) => void,
): (createdTopic: string) => void {
  let notified = false;
  return createdTopic => {
    if (notified) return;
    notified = true;
    if (!pick || createdTopic !== sentTopic) return;
    const current = getCurrent();
    const next = markUsed(current, pick, createdTopic);
    if (next === current) return;
    update(next);
    save(next);
  };
}

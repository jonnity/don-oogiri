import { EMPTY_TOPIC_LIST, type TopicListData, type TopicRead } from "./topicListModel.js";

const TOPIC_LIST_KEY = "donOogiri.topicList";

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parse(value: unknown): TopicListData | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || !Array.isArray(v.items) || !isPositiveSafeInteger(v.nextId)) return null;
  const ids = new Set<number>();
  const items: { id: number; text: string; used: boolean }[] = [];
  for (const raw of v.items as unknown[]) {
    if (typeof raw !== "object" || raw === null) return null;
    const r = raw as Record<string, unknown>;
    if (!isPositiveSafeInteger(r.id) || ids.has(r.id) || r.id >= v.nextId) return null;
    if (typeof r.text !== "string" || r.text === "" || r.text !== r.text.trim() || /[\r\n]/.test(r.text)) return null;
    if (typeof r.used !== "boolean") return null;
    ids.add(r.id);
    items.push({ id: r.id, text: r.text, used: r.used });
  }
  return { version: 1, nextId: v.nextId, items };
}

/** キーなしは空のリスト。不正・未知版は invalid、読取例外は unavailable（どちらも元の値は書き換えない）。 */
export function readTopicList(): TopicRead {
  let stored: string | null;
  try {
    stored = window.localStorage.getItem(TOPIC_LIST_KEY);
  } catch {
    return { kind: "unavailable" };
  }
  if (stored === null) return { kind: "ok", data: EMPTY_TOPIC_LIST };
  try {
    const data = parse(JSON.parse(stored));
    return data ? { kind: "ok", data } : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

/** 成否を返す。例外は呼び出し側が警告として扱う。 */
export function writeTopicList(data: TopicListData): boolean {
  try {
    window.localStorage.setItem(TOPIC_LIST_KEY, JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

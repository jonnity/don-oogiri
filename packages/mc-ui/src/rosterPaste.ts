export type PasteRow = { name: string; included: boolean };

export type PasteDraft =
  | { step: "input"; text: string }
  | { step: "review"; text: string; rows: PasteRow[]; approved: boolean };

export type PasteAction =
  | { type: "confirm"; rows: readonly PasteRow[]; approved: boolean }
  | { type: "cancel" };

export type PasteResult = "added" | "rejected" | "cancelled";

export function parsePaste(text: string): string[] {
  return text.split(/\r\n|\r|\n/).map(line => line.trim()).filter(Boolean);
}

export function reviewPaste(roster: readonly string[], rows: readonly PasteRow[], approved: boolean) {
  const seen = new Set(roster.map(name => name.trim()));
  const duplicates = new Set<string>();
  const names: string[] = [];
  const emptyRows = new Set<number>();

  rows.forEach((row, i) => {
    if (!row.included) return;
    const name = row.name.trim();
    // 修正が必要な行も選択人数に含める。空欄同士は同名の警告に含めない。
    names.push(name);
    if (!name) {
      emptyRows.add(i + 1);
      return;
    }
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  });

  const canAdd = names.length > 0 && emptyRows.size === 0 && (duplicates.size === 0 || approved);
  return { names, duplicates: [...duplicates], emptyRows, canAdd };
}

export function applyPaste(
  roster: readonly string[],
  action: PasteAction,
  update: (names: string[]) => void,
  save: (names: string[]) => void,
): PasteResult {
  if (action.type === "cancel") return "cancelled";
  const review = reviewPaste(roster, action.rows, action.approved);
  if (!review.canAdd) return "rejected";

  const next = roster.concat(review.names);
  update(next);
  save(next);
  return "added";
}

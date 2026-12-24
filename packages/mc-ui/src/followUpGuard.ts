interface GuardTarget {
  addEventListener(type: string, listener: (e: Event) => void, capture: boolean): void;
  removeEventListener(type: string, listener: (e: Event) => void, capture: boolean): void;
}

const TYPES = ["mousedown", "mouseup", "click"];

/**
 * ダイアログが連打の1回目で閉じた直後、2回目以降（detail > 1）が背面へ届くのを防ぐ。
 * 最初の通常クリック（detail 1）の押下かクリックで外す（時間では外さない）。キー操作（detail 0）は止めない。
 * 戻り値は手動で外す関数。
 */
export function swallowFollowUpClicks(
  target: GuardTarget = document,
): () => void {
  function stop() {
    for (const type of TYPES) target.removeEventListener(type, onEvent, true);
  }
  function onEvent(e: Event) {
    const detail = (e as Event & { detail: number }).detail;
    if (detail > 1) {
      e.preventDefault();
      e.stopPropagation();
    } else if (detail === 1) {
      stop();
    }
  }
  for (const type of TYPES) target.addEventListener(type, onEvent, true);
  return stop;
}

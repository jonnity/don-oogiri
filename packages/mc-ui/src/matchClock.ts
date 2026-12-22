export type Clock = () => number;

/** OS の時刻補正で時計が戻った場合は直前の値で待つ。スリープ中も経過時間に含める。 */
export function createMatchClock(read: Clock = Date.now): Clock {
  let last = -Infinity;
  return () => {
    last = Math.max(last, read());
    return last;
  };
}

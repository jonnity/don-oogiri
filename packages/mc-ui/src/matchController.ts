import {
  checkTimers, createMatch, IllegalTransitionError, nextWakeTime, toAudienceDisplay, transition,
  type AudienceDisplay, type MatchEvent, type MatchSetup, type MatchState, type McCommand, type RoomState,
} from "@don-oogiri/engine";
import type { Clock } from "./matchClock.js";

export interface MatchControllerDeps {
  now: Clock;
  setTimer(cb: () => void, ms: number): unknown;
  clearTimer(id: unknown): void;
  sendCommand(command: McCommand): boolean;
  publish(state: MatchState | null, sentAt: number): void;
  onChange(): void;
}

export interface MatchController {
  readonly state: MatchState | null;
  readonly room: RoomState | null;
  readonly closing: number | null;
  readonly lastError: string | null;
  /** MC 内で受理されたか（状態なし・不正遷移は false）。送信先や観客への反映は含まない。 */
  dispatch(event: MatchEvent): boolean;
  adopt(state: MatchState): void;
  create(setup: MatchSetup): void;
  requestClose(): void;
  onRoom(room: RoomState): void;
  onConnectionChange(open: boolean): void;
  onHello(): void;
  dispose(): void;
}

const CLOSE_ACK_TIMEOUT_MS = 5000;
/** 受付開始の送信回数の上限（初回を含む）。応答が無ければ5秒ごとに再送する。 */
const MAX_OPEN_ATTEMPTS = 3;
/** setTimeout は 2^31-1 ms を超える遅延を即時発火として扱う。 */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
export const OPEN_FAILED_MESSAGE = "観客投票の受付を開始できませんでした。票数を手入力してください";
export const OFFLINE_CLOSE_MESSAGE = "サーバーに接続していないため締め切れません。票数を手入力してください";

function sameDisplay(a: AudienceDisplay, b: AudienceDisplay) {
  return a.stage === b.stage && a.winner === b.winner && a.endReason === b.endReason &&
    a.teams.red.name === b.teams.red.name && a.teams.blue.name === b.teams.blue.name;
}

export function createMatchController(deps: MatchControllerDeps): MatchController {
  const { now, setTimer, clearTimer, sendCommand, publish, onChange } = deps;
  let state: MatchState | null = null;
  let room: RoomState | null = null;
  let connected = false;
  let lastDisplay: AudienceDisplay | null = null;
  let lastError: string | null = null;
  let wake: unknown = null;

  function arm() {
    if (wake !== null) clearTimer(wake);
    const at = state && nextWakeTime(state);
    wake = at === null ? null : setTimer(() => {
      wake = null;
      if (!state) return;
      const next = checkTimers(state, now());
      // 早発火で同じ状態が返っても、次の期限は必ず予約し直す。
      if (next === state) arm();
      else update(next);
    }, Math.min(MAX_TIMER_DELAY_MS, Math.max(0, at - now())));
  }

  // 開始と締切の応答は独立に待つ。送信できた場合だけ再送を抑制する。
  function pending() {
    let roundId: number | null = null;
    let timer: unknown;
    function clear() {
      if (roundId !== null) clearTimer(timer);
      roundId = null;
    }
    function wait(id: number, timeout?: () => void) {
      clear();
      roundId = id;
      timer = setTimer(() => {
        roundId = null;
        timeout?.();
      }, CLOSE_ACK_TIMEOUT_MS);
    }
    return { get id() { return roundId; }, wait, clear };
  }
  const opening = pending();
  const staleClosing = pending();
  let closing: number | null = null;
  // 受付開始の再送回数。部屋で確認できるか再接続するまで、同じ番号の送信を数える。
  let openAttempts = { id: 0, count: 0 };

  function sendClose(id: number, requested = false) {
    // より新しい締切を送信済みなら、遅れて届いた古い受付に対しては再送しない。
    if (staleClosing.id !== null && staleClosing.id >= id) return;
    if (!connected || !sendCommand({ type: "CLOSE_VOTING", roundId: id })) {
      if (requested) lastError = OFFLINE_CLOSE_MESSAGE;
      return;
    }
    if (requested) closing = id;
    staleClosing.wait(id, () => {
      if (closing !== id) return;
      closing = null;
      lastError = "締切を確認できませんでした。もう一度締め切るか、票数を手入力してください";
      onChange();
    });
  }

  function syncDisplay(previous: AudienceDisplay | null) {
    if (!connected || !state) return;
    const display = toAudienceDisplay(state);
    if (!previous || !sameDisplay(previous, display)) {
      if (!sendCommand({ type: "SET_DISPLAY", display })) return;
    }
    lastDisplay = display;
  }

  function reconcile(previous: AudienceDisplay | null) {
    if (!state || !room) return;
    syncDisplay(previous);
    const { round, lastRoundId } = room;
    if (state.phase === "voting" && round?.id === state.votingRoundId && round.status === "closed") {
      dispatch({ type: "CLOSE_VOTING", votingRoundId: round.id, redVotes: round.tally.red, blueVotes: round.tally.blue });
    }
    // 未接続中に次の投票へ進んだ場合、古い番号を閉じてから新しい番号を開く。
    if (round?.status === "open" && (state.phase !== "voting" || state.votingRoundId !== round.id)) {
      sendClose(round.id);
    }
    const id = state.votingRoundId;
    if (openAttempts.id !== id) openAttempts = { id, count: 0 };
    if (connected && state.phase === "voting" && lastRoundId < id && opening.id !== id &&
        openAttempts.count < MAX_OPEN_ATTEMPTS && sendCommand({ type: "OPEN_VOTING", roundId: id })) {
      openAttempts.count++;
      // 拒否されると error だけが返り部屋は更新されないため、待ち切れたら自分で照合し直す。
      opening.wait(id, () => {
        // 待ちの間に投票を抜けた（手入力など）なら、もう受付は要らない。
        if (state?.phase !== "voting" || state.votingRoundId !== id) return;
        if (openAttempts.id === id && openAttempts.count >= MAX_OPEN_ATTEMPTS) lastError = OPEN_FAILED_MESSAGE;
        else reconcile(lastDisplay ?? room?.display ?? null);
        onChange();
      });
    }
  }

  function update(next: MatchState, event?: MatchEvent) {
    const previous = state;
    state = next;
    lastError = null;
    if (state.phase !== "voting") closing = null;
    arm();
    publish(state, now());
    if (event?.type === "VOTE_RESULT") sendClose(state.votingRoundId);
    if (!previous || event?.type === "NEW_MATCH" || event?.type === "RESET_MATCH" || event?.type === "NOMINATE") {
      // 直前に送った表示がまだ部屋に反映されていないことがある。
      reconcile(lastDisplay ?? room?.display ?? null);
    } else {
      syncDisplay(lastDisplay);
    }
    onChange();
  }

  function dispatch(event: MatchEvent): boolean {
    if (!state) return false;
    try {
      update(transition(state, event, now()), event);
      return true;
    } catch (err) {
      if (!(err instanceof IllegalTransitionError)) throw err;
      lastError = err.message;
      onChange();
      return false;
    }
  }

  function clearPending() {
    opening.clear();
    staleClosing.clear();
    closing = null;
  }

  return {
    get state() { return state; },
    get room() { return room; },
    get closing() { return closing; },
    get lastError() { return lastError; },
    dispatch,
    adopt(local) {
      if (!room || room.lastRoundId > local.votingRoundId) {
        lastError = "投票ラウンドの番号が一致しません。試合を作り直してください";
        onChange();
        return;
      }
      update(local);
    },
    create({ config, red, blue, topic }) {
      if (!room) throw new IllegalTransitionError("部屋の情報を受信していません");
      update(createMatch(config, red, blue, topic, room.lastRoundId));
    },
    requestClose() {
      if (state?.phase !== "voting" || closing !== null) return;
      lastError = null;
      sendClose(state.votingRoundId, true);
      onChange();
    },
    onRoom(next) {
      room = next;
      if (opening.id !== null && opening.id <= room.lastRoundId) opening.clear();
      if (staleClosing.id !== null && (room.lastRoundId > staleClosing.id ||
          (room.round?.id === staleClosing.id && room.round.status === "closed"))) staleClosing.clear();
      reconcile(room.display);
      onChange();
    },
    onConnectionChange(open) {
      connected = open;
      openAttempts = { id: 0, count: 0 };
      if (open) reconcile(null);
      else clearPending();
      onChange();
    },
    onHello() { publish(state, now()); },
    dispose() {
      clearPending();
      if (wake !== null) clearTimer(wake);
      wake = null;
    },
  };
}

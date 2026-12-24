/**
 * ドン大喜利（どんじゃんけん形式）の状態機械の型定義。
 * spec: don-oogiri-spec.md 「1. 確定事項」を正とする。
 */

export type TeamId = "red" | "blue";

/** 各チームは1〜3人（タイマン〜3人チーム）。members[nextRunnerIndex] が次に執筆すべき人。 */
export interface TeamRoster {
  name: string;
  members: readonly string[];
  nextRunnerIndex: number;
}

/** createMatch/NEW_MATCHでチームを登録する際の入力形式。 */
export interface CreateTeamInput {
  name: string;
  /** 1〜3人（タイマン〜3人チーム）。 */
  members: readonly string[];
}

export interface MatchConfig {
  /** レーン全長（0 = redの陣地端、laneLength = blueの陣地端、laneLength/2 = 中央） */
  laneLength: number;
  /** 中央から端まで到達するのにかかる時間（ms）。前進速度はこれで一意に決まる。 */
  centerToEdgeMs: number;
  /** 試合全体の制限時間（ms）。nullなら制限時間なし。デフォルト3分はUI側で設定する。 */
  matchTimeLimitMs: number | null;
}

/** マーカーの動き。MC ローカルの開始時刻・位置・速度・方向から補間する。 */
export type MarkerMovement =
  | { status: "idle" }
  | {
      status: "advancing";
      startPosition: number;
      startTime: number;
      direction: 1 | -1;
    }
  | { status: "frozen"; position: number };

export type Phase =
  | "setup"
  | "initial_writing"
  | "voting"
  | "challenge_writing"
  /** 観客投票が同数だった場合の「防衛成功」状態。同じ顔合わせが続かないよう両チームとも
   * 次走者に交代し、initial_writingと同じ「両チーム同時執筆」の形でゼロから書き直す。
   * 開始位置は同数になった時点のマーカー位置（中央ではない）。 */
  | "tie_writing"
  | "decision"
  | "finished";

export type Boundary = "time" | "edge" | "both";
export type Result = TeamId | "draw";
export type Tally = { red: number; blue: number; source: "audience" | "manual" };

export type Progress =
  | { kind: "inactive" }
  | { kind: "thinking"; thinkingSinceMs: number | null }
  | { kind: "presenting"; team: TeamId; expired: boolean }
  | { kind: "regular" }
  | { kind: "lastChoose" }
  | { kind: "lastAnswered"; team: TeamId }
  | { kind: "last"; cause: Boundary }
  | { kind: "overtime"; comebackTeam: TeamId }
  | { kind: "decision"; cause: Boundary | "overtime"; tally: Tally; result: Result };

export interface MatchState {
  schemaVersion: 3;
  phase: Phase;
  config: MatchConfig;
  teams: Record<TeamId, TeamRoster>;
  movement: MarkerMovement;
  /** 現在「進んでる側」（暫定含む）。setup中とinitial_writing/tie_writingで誰も書き終えていない間はnull。 */
  advancingTeam: TeamId | null;
  /** 現在執筆すべき（あるいは執筆中の）「阻止する側」。 */
  defendingTeam: TeamId | null;
  /** 初回・同票後の指名と発表、通常・最後・延長の進行を区別する。 */
  progress: Progress;
  /** MCの確定対象の世代。リセット・次試合でも巻き戻さない。 */
  decisionId: number;
  winner: TeamId | null;
  /** 試合がどう終了したか（到達 or 制限時間切れ）。finishedでなければnull。 */
  matchEndReason: "arrival" | "time_limit" | null;
  /** START_MATCHが呼ばれた時刻（開始記録）。setup中はnull。 */
  matchStartTime: number | null;
  /**
   * 試合全体の制限時間のうち、これまでに消費済みの時間（ms）。両者思考と通常前進の
   * 実時間のみを積算する（発表中/投票中の時間稼ぎは制限時間を圧迫しない）。
   * 計時を止めるたび、その区間の経過時間をここに畳み込む。
   * 現在進行中の区間の消費分はこれに含まれない
   * （matchTimeLimitRemainingMsが呼び出し時点のnowから動的に加算する）。
   */
  timeLimitElapsedMs: number;
  /**
   * 「今の回答者」＝各チームの現在アクティブな回答（進んでる側の現チャンピオン回答、または
   * 阻止する側の直近の挑戦回答）を書いたメンバー名。COMPLETE_FIRST_ANSWER/NOMINATEで更新される。
   * まだ誰も書き終えていなければnull。
   */
  currentAnswerer: Record<TeamId, string | null>;
  /** 投票ラウンドの識別子。votingフェーズに入るたびに+1。観客側の「このラウンドは投票済みか」判定に使う。 */
  votingRoundId: number;
  /** この試合のお題。1試合1お題固定（spec通り）だが、誤字修正のためSET_TOPICで訂正可能。 */
  topic: string;
  /** 投影画面のQRコード表示状態。常時表示ではなく、MCが必要なタイミングだけ表示する運用を想定。 */
  qrVisible: boolean;
  /** 前進速度の倍率（デフォルト1）。config.centerToEdgeMsは変えずに、ライブ調整・リハーサル早送りに使う。 */
  speedMultiplier: number;
  /**
   * 通常前進・延長の前進が端到達・優勢のままの時間切れ・中央越えで止まったときに、
   * 「ラスト1答なしで確定」を出せることの印。位置訂正・指名・終了・リセットで消える。
   * 勝者や位置は複製せず、停止位置から都度導く（getSkipCandidate）。
   */
  skipAvailable?: true;
}

/** ラスト1答なしで確定するときの候補。MatchStateには格納せず、都度導出する。 */
export interface SkipCandidate {
  decisionId: number;
  result: TeamId;
  cause: Boundary;
  reason: NonNullable<MatchState["matchEndReason"]>;
}

export type MatchEvent =
  | { type: "START_MATCH" }
  | { type: "NOMINATE_FIRST"; team: TeamId }
  | { type: "COMPLETE_FIRST_ANSWER" }
  | { type: "CONFIRM_MATCH_RESULT"; decisionId: number; result: Result }
  /**
   * 阻止する側の前進停止と投票開始を1アクションで行う。回答完了とnominateの間に
   * 挟むワンクッションは運用上不要と判断し、ANSWER_DONEと統合した（旧仕様は分離していた）。
   */
  | { type: "NOMINATE" }
  /** 端到達・優勢のままの時間切れ・延長の中央越えで止まったとき、ラスト1答なしで停止位置の優勢側の勝ちを確定する。 */
  | { type: "CONFIRM_WITHOUT_LAST_ANSWER"; decisionId: number; result: TeamId }
  | { type: "VOTE_RESULT"; redVotes: number; blueVotes: number }
  | { type: "CLOSE_VOTING"; votingRoundId: number; redVotes: number; blueVotes: number }
  | { type: "SET_TOPIC"; topic: string }
  | { type: "SET_QR_VISIBLE"; visible: boolean }
  | { type: "SET_SPEED_MULTIPLIER"; multiplier: number }
  | { type: "CORRECT_MARKER_POSITION"; position: number }
  | { type: "RESET_MATCH" }
  /**
   * 同一セッション(matchId/DOルーム/QRコード)を維持したまま、次の試合を新しいチーム・お題で始める。
   * createMatchと違いDOを作り直さないため、観客に配布済みのQRコードをそのまま使い続けられる
   * （spec: 1イベント内で複数試合をこなす運用では毎回QRを読ませ直すのは避けたい）。
   */
  | ({ type: "NEW_MATCH" } & MatchSetup);

export interface MatchSetup {
  config: MatchConfig;
  red: CreateTeamInput;
  blue: CreateTeamInput;
  topic: string;
}

export class IllegalTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IllegalTransitionError";
  }
}

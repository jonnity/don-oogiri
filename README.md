# ドン大喜利 (Phase 1: コアエンジン / Phase 2: 観客投票 / Phase 3: ネイティブアプリ化 / Phase 5: 運用機能 / Phase 6: 実戦投入)

`don-oogiri-spec.md` / `GOAL.md` / `GOAL_PHASE3.md` に基づく実装。pnpm workspaceのmonorepo構成。実際にCloudflare/Pages/Tauriへデプロイして会場で動かす手順は [`DEPLOY.md`](./DEPLOY.md)、MCとしてのインストール〜試合進行の使い方は [`USAGE.md`](./USAGE.md) を参照。

## パッケージ構成

- `packages/engine` — 状態機械の型定義・遷移純粋関数（DOやUIから独立）。Vitestでユニットテスト。
- `packages/server` — Hono + Cloudflare Workers + Durable Objects。1セッション = 1 DO。観客の投票受付・集計とMCから届いた観客向け表示の中継を担当する。`?voterId=`付きWebSocketで1端末1票。
- `packages/mc-ui` — Vite + React。MC操作卓が思考中の時間切れ、前進中の時間切れ・端到達、延長の中央越えを予約し、試合を進める。自動延長も通常の状態配信で投影画面に伝える。勝敗確認、観客投票URL、投影画面（`?view=projection`）とTauriラッパー（`src-tauri/`）を含む。
- `packages/audience-ui` — Vite + React。スマホ向けの観客投票ページ（ネイティブ化しない、Webのみ）。

## セットアップ・起動

```bash
pnpm install

# engineのユニットテスト
pnpm test

# サーバ + MC操作卓UI + 観客投票UIを同時起動
# (http://localhost:8787 / http://localhost:5173 / http://localhost:5174)
pnpm dev

# 個別に起動したい場合
pnpm dev:server
pnpm dev:mc-ui
pnpm dev:audience-ui
```

MC操作卓・観客投票ページはいずれも、アクセスしているホスト名から自動でサーバURLを算出する（`VITE_SERVER_URL` で上書き可）。そのためlocalhost以外（WSL2の実IPなど）からアクセスしても動く。ただしTauriアプリ版のMC操作卓では`location`からの自動推測ができないため、初回起動時に「接続設定」画面でサーバURL・観客投票ページURLを明示的に入力する（`localStorage`に保存され、以後は自動で使われる。MC操作卓画面の「接続設定を変更」からいつでも編集可）。

観客投票ページは `http://<host>:5174/?m=<matchId>` で試合に参加する。MC操作卓の投影画面にはこのURLのQRコードが表示される。

### PR用デモ動画

> 以下の録画手順はMCローカル進行に未対応です。詳細は [docs/demo.md](./docs/demo.md) を参照してください。

WSL2で `pnpm demo` を実行すると、専用ポートでローカルの3サービスを起動し、実アプリのMC操作卓・投影画面・観客スマホをheadless Chromiumで操作・録画します。終了時に3画面を1本のMP4へ合成してサービスを片付けます。

```bash
# 初回のみ（sudoが必要な場合あり）
pnpm exec playwright install --with-deps chromium
sudo apt-get update
sudo apt-get install -y ffmpeg fonts-noto-cjk fonts-dejavu-core

pnpm demo                         # 基準シナリオ basic
pnpm demo issue-1-vote-change      # 指定したシナリオだけ撮影
# 出力: .demo-artifacts/<run-id>/demo.mp4
pnpm demo:publish --pr 123 --run .demo-artifacts/<run-id>
```

UIに触るPRでは変更内容を見せる `e2e/demo/scenarios/pr-<N>-<内容>.spec.ts` を書き、`pnpm demo pr-<N>-<内容>` で選択して撮影します。動画はgitに入れず、PRにはRelease assetのリンクを共有します。Discordの承認依頼には `harness-phase <issue> awaiting-merge --pr <PR番号> --comment-file <本文ファイル> --file <MP4絶対パス>` で実ファイルを添付します。初回導入・共通操作・投稿条件・トラブル対応は [docs/demo.md](./docs/demo.md) を参照してください。

### Tauriネイティブアプリ（Phase 3）

```bash
# 初回のみ: Rustツールチェーンと、Linuxならビルド用のシステムライブラリが必要
# https://tauri.app/start/prerequisites/ を参照
# (Debian/Ubuntu系の例: libwebkit2gtk-4.1-dev libsoup-3.0-dev libjavascriptcoregtk-4.1-dev libgtk-3-dev build-essential)

pnpm tauri:dev    # ネイティブウィンドウでMC操作卓を起動（サーバは別途 pnpm dev:server で起動しておく）
pnpm tauri:build  # インストーラのビルド
```

MC操作卓のネイティブウィンドウから「投影画面を開く」ボタンで、プロジェクター/別モニタ用の投影画面を別ウィンドウとして開ける（Rust側の`open_projection_window`コマンドがウィンドウ生成を担当し、既に開いていればフォーカスするだけにする）。投影画面はチーム名・フェーズ・マーカー位置・観客投票URLのQRコードを表示する（装飾はPhase4）。

`src-tauri/`は`packages/mc-ui`配下に置いている（投影画面もMC操作卓も同じVite+Reactアプリのビューの一つとして扱っているため）。

## スコープ

- **Phase 1（コアエンジン）**: `GOAL.md` の Definition of Done を満たす。
- **Phase 2（観客投票）**　QRの`?m=`で参加し、投票中は「選択→決定」後も票を変更できる。通常の同票では両チームとも交代し、同じ位置で書き直す。押し返し中の時間切れでは投票を開かずに延長へ進む。最後の投票と延長投票では占有量と得票で続行・決着を決め、中央同票なら引き分けを確認する。
- **Phase 3（ネイティブアプリ化）**: `GOAL_PHASE3.md` の Definition of Done を満たす。MC操作卓のTauriラップ、投影画面の新設とQRコード表示、接続設定のTauri対応。開発環境はWSL2 LinuxだがWindows実機（`.msi`/`.exe`インストーラ）でのインストール〜投影画面の動作確認まで完了済み（2026-08-13）。Windows/WebView2固有の投影画面フリーズ不具合とその修正は下記「懸念点メモ」参照。Mac実機での検証は未実施。
- **Phase 5（運用機能）**: `don-oogiri-spec.md` 5章のPhase5項目を実装。
  - **お題の表示・訂正**: 試合作成時にお題を必須入力（その場で入力、または事前登録したお題リストから選択）し、`MatchState.topic`としてMC操作卓内で保持。投影画面に常時大きく表示する。誤字修正用に`SET_TOPIC`イベントをMC操作卓の運用ツールから送れる（ゲーム性に関わる「お題チェンジ」ではなく表記訂正のみを想定）。
  - **QRコード**　投影の表示状態は`MatchState.qrVisible`で管理する。
  - **前進速度のライブ調整・リハーサル早送り**: `config.centerToEdgeMs`は変更せず、`speedMultiplier`倍率を`SET_SPEED_MULTIPLIER`で切り替える単一の仕組みで両方をカバーする。advancing中に倍率を変更した場合は現在位置を基準にstartPosition/startTimeを引き継ぎ直し、位置の巻き戻り・急なジャンプを防ぐ。
  - **マーカー位置の手動補正**　初回・同票後・挑戦・投票の非idleで両端まで可能。通常前進で進行先の端に補正すると最後の指名を残す。通常投票で端に補正するとその投票が最後になる。
  - **試合リセット**　`RESET_MATCH`はチーム名・メンバー・お題・パラメータ・速度倍率・QR表示設定を保って準備に戻す。前の受付を閉じ、`votingRoundId`は引き継ぐ。サーバーは過去の番号で投票を開かず、観客端末の投票済み記録との衝突を防ぐ。
- **Phase 6（実戦投入 → DOC統合検討）**: `don-oogiri-spec.md` 5章のPhase6項目に着手。具体的なデプロイ手順（Cloudflare Workers/Pages、Tauriのmac/windowsビルド、GitHub Actionsでのクロスビルド）は[`DEPLOY.md`](./DEPLOY.md)にまとめた。server・観客投票ページはmainへのマージで自動デプロイされる（GitHub Actions、詳細は`DEPLOY.md`）。DOC統合の要否は本番投入後に評価する（未着手）。
- **リハ運用フィードバック反映**: 実戦リハーサルでの気づきを受けた改善。
  - 回答テキスト入力（任意機能）を廃止し、口頭発表が基本という運用方針を徹底。
  - 初回・同票後の思考中と通常前進中に計時する。先答側の指名（`NOMINATE_FIRST`）で発表に入り、時計を止める。相手は執筆を継続できる。回答完了（`COMPLETE_FIRST_ANSWER`）で前進と計時を開始。後攻・挑戦者は`NOMINATE`だけで停止・投票開始。
  - `progress`で発表、通常進行、ラスト1答、延長、勝敗確認を区別する。時間切れ時に劣勢側が前進中なら、指名を待たず同じ向き・速さのまま延長に入る。優勢側の前進中や中央ちょうどの満了、端到達ではラスト1答で止まり、同時なら時間切れを優先する。思考中の時間切れでは1人の発表後に裁定するか、相手も指名して投票する。
  - 集計後、続行なら自動再開。決着なら`decision`で採用票数と候補をMCに示す。MCだけが`CONFIRM_MATCH_RESULT`で確定する。端到達・優勢のままの時間切れ・延長の中央越えで止まったときは、指名の代わりに専用の`CONFIRM_WITHOUT_LAST_ANSWER`（世代と勝者を照合）でラスト1答なしに確定でき、MC確認後にだけ、投影・観客には終了後に結果を表示する。延長の中央越えでもラスト1答で止まり、操作なしの決着はない。リセット・次試合で`decisionId`と`votingRoundId`を維持する。
  - MC操作卓は進行・残り時間・マーカー補間に同じ時計を使う。投影にはTauriのイベントまたは同じブラウザのBroadcastChannelで状態と送信時刻を渡し、共通のタイマーと進行バッジを表示する。観客ページには残り時間を表示しない。
  - チーム人数を1〜3人（タイマン〜3人チーム）から選べるように変更。`TeamRoster.members`は固定3人のタプルではなく可変長配列になり、次走者の巡回もチームごとの人数で割るようにした。
  - MC操作卓の「参加者一覧」には1人ずつ、または改行区切りでまとめて事前登録できる。追加前に人数と同名を確認し、試合ごとにメンバーを選ぶ。手順は[試合の作成](./USAGE.md#3-試合の作成)を参照。
  - 端から端までの到達時間の初期値は120秒。
  - 作成時に一度返る`mcToken`を接続先とmatchIdの組で端末に保存し、投票の開閉と観客向け表示の更新に付ける。公開状態・投影URL・QRには含めない。保存不可なら再起動までメモリで保持する。権限を失ったら新セッションを作成する。
  - mainへのマージでserverと観客ページが自動配備される。旧MCは新サーバーで操作できない。マージ前に別配布のMCのタグ・Releaseを準備するか、試合の境目に合わせ、版を確認して試合を作り直す。操作権限が残っていれば同じQRを使える。
- 引き続きスコープ外: 投影画面の演出・アニメーション（**Phase4は一旦スキップ**。試作した演出が狙い通りでなかったため保留し、Phase5以降で機能が固まってから最終調整として作り直す）、実際のインストーラ署名・自動更新配信、認証/D1永続化。

## 懸念点メモ（`don-oogiri-spec.md` 6. リスク・要検討 対応）

- **前進速度のバランス**: `centerToEdgeMs` は試合作成時のパラメータとして持たせてあるため定数変更は不要だが、実際の数値（何秒が適正か）はリハーサルでの検証が必要。現状はMC操作卓のフォームで試合ごとに自由に設定できる。
- **会場回線**　観客は指数バックオフとタブ復帰時に再接続する。回線が切れてもMCは手入力で進行でき、投影も動く。観客票の締切には接続が必要。再接続時に表示と受付を照合し、未反映の締切や次の投票開始を処理する。
- **投票の不正対策**: spec方針通り「イベント用途なので不正対策はゆるくてよい」に従い、1端末1票はDOのメモリ上のMap（voterId → 最後に投票したラウンドとチーム）で担保するのみで、永続化はしていない。同一ラウンド内であれば票の変更（再選択）は許容し、旧選択を取り消して新選択に付け替える。DOがエビクトされるとこのMapはリセットされ、ごく稀なタイミングで同一端末が1回余分に投票できる可能性があるが、許容範囲と判断。
- **得票の表示**: 観客側には得票数を表示せず「投票を受け付けました」とだけ表示している（バンドワゴン効果を避けるための判断）。MC操作卓側にはリアルタイムの生集計を表示し、締め切りタイミングの判断に使えるようにした。spec §6の「得票数の生表示か割合表示かは演出判断」に対応する暫定案。
- **再接続と再起動**　DOの保存値から復元するのは投票ルームだけ。MCを再起動・再読込すると進行は消える。同じQRで試合を作り直し、投票番号はサーバーの最大番号から続ける。MC不在中は観客に最後の表示が残り、開いていた投票は作り直すまで受け付ける。その票は新しい試合に使わない。
- **Windows/WebView2固有: 投影画面が白画面のままフリーズする不具合（修正済み、2026-08-13）**: `open_projection_window`コマンド（`packages/mc-ui/src-tauri/src/lib.rs`）が同期(非async)fnだったことが原因。Windows上のTauriでは、WebView2からのIPCメッセージ受信コールバックがメインスレッド上でそのまま発火するため、同期コマンドはそのメインスレッドのコールスタック内で実行される。そこから`run_on_main_thread`でメインスレッドへ処理を積んでも、呼び出し元が既にメインスレッドにいるため再入(reentrant)呼び出しになり、`WebviewWindowBuilder::build()`が必要とするWebView2コントローラの非同期初期化（メッセージポンプの巻き戻し）が起こらずデッドロックしていた（ネイティブウィンドウの外枠だけできて中身が白いまま固まり、閉じるボタン/Alt+F4も効かなくなる。参考: [tauri-apps/tauri#4121](https://github.com/tauri-apps/tauri/issues/4121)）。コマンドを`async fn`にすることで解消（コミット`b1357c2`）。dev/本番ビルド両方・Windows実機で再現・修正確認済み。

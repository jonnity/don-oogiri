# デプロイ手順（Phase 6: 実戦投入）

`don-oogiri-spec.md` 5章 Phase 6（実戦投入 → DOC統合検討）に対応する、実際に会場でこのツールを動かすための手順。身内リハ・イベント本番のいずれもこの手順で立てたインフラ上で行う想定。

server と観客投票ページは main へのマージで自動デプロイされる（下記「自動デプロイ（GitHub Actions）」）。手動デプロイは緊急時の手順として残してある。

## 現在の本番URL

server・audience-uiは独自ドメイン（`jonnity.com`のサブドメイン、Cloudflareゾーン）配下にカスタムドメインを割り当て済み（2026-08-16）。

- サーバ: `https://don-api.jonnity.com`（Workersのカスタムドメイン。`workers.dev`側の`https://don-oogiri-server.jonny1996-ty.workers.dev`も引き続き有効）
- 観客投票ページ: `https://don-vote.jonnity.com`（Pagesのカスタムドメイン。`pages.dev`側の`https://don-oogiri-audience.pages.dev`も引き続き有効）

以降の`<SERVER_URL>` / `<AUDIENCE_URL>`はこの値。再デプロイ時に値が変わった場合はこの節を更新すること。

カスタムドメインの追加方法:
- server（Workers）: `wrangler.toml`に`[[routes]]`で`pattern = "<domain>"` / `custom_domain = true`を追加し`wrangler deploy`するとCloudflareが自動でDNS・証明書を用意する（ゾーンが同一Cloudflareアカウント内にある場合）。
- audience-ui（Pages）: このwranglerバージョン（3.114系）には`wrangler pages domain`系のCLIがないため、Cloudflareダッシュボード（Workers & Pages → 対象プロジェクト → Custom domains）から追加するか、Cloudflare API（`POST /accounts/:account_id/pages/projects/:project/domains`）を叩く。

## 全体構成

| コンポーネント | 配布先 | 理由 |
|---|---|---|
| `packages/server`（Hono + Durable Objects） | Cloudflare Workers | 投票ラウンドの管理・集計と観客向け表示の中継 |
| `packages/audience-ui`（観客投票ページ） | Cloudflare Pages | 静的サイト。観客のスマホがQRから直接アクセスする |
| `packages/mc-ui`（MC操作卓） | Tauriデスクトップアプリ（会場PCにインストール） | Phase 3のゴール通り、会場PC1台にインストールしたアプリで完結させる。動作確認だけならブラウザ版でも可（下記オプションA） |

自動デプロイは **server → audience-ui** の順。観客ページのビルド時に`VITE_SERVER_URL`を埋め込む。MCは`mc-ui-v*`タグによる別配布で、ドラフトReleaseを確認して手動公開する。

**マージ前に切替時刻を決める。** 新サーバーでは旧MCが使えず、新MCも旧サーバーでの作成・投票には対応しない。対応版MCのタグとRelease配布物を先に用意するか、試合のない時間にマージして配布・切替の時間を確保する。

## 自動デプロイ（GitHub Actions）

`.github/workflows/deploy.yml`（Deploy server and audience page）が、server → 観客投票ページの順にデプロイする。

- 起動条件: main への push のうち、server・観客ページ（audience-ui）・engine・依存定義（ルートの package.json・pnpm-lock.yaml・pnpm-workspace.yaml）・この workflow 自身に変更があるとき。mc-ui やドキュメントだけの変更では起動しない。手動実行（workflow_dispatch）も可（main ブランチのみ。GitHub の Actions タブ → Deploy server and audience page → Run workflow）。
- 流れ: 依存導入（`pnpm install --frozen-lockfile`）→ 型 → テスト → ビルド（`pnpm -r typecheck` → `pnpm test:run` → `pnpm build`）→ server deploy → 本番の版の確認 → 観客ページを本番サーバーURL入りでビルド → URL 焼き込み確認 → Pages deploy → 観客ページの疎通確認。途中で失敗するとそこで止まり、以降はデプロイしない。
- 失敗時はActionsで停止したステップと本番の版を確認する。サーバーだけ更新済みの場合もある。認証エラー・権限不足なら下記Secretsとトークン権限を確認する。復旧後に対象コミットの先頭7文字と本番版を照合し、観客ページの疎通確認まで成功するのを待つ。
- 再開前に会場PCを対応版MCに揃える。旧セッションの操作権限があれば同じQRコードで試合を作り直せる。進行は復元できない。旧観客ページが残り投票できない端末ではページを再読み込みする。

### Secrets の登録（ユーザー作業・マージ前に行う）

1. GitHub のリポジトリ → Settings → Secrets and variables → Actions → New repository secret。
2. `CLOUDFLARE_API_TOKEN`: 他プロジェクトで使っている既存の Cloudflare API トークンと同じ値を登録する（新規作成しない。値をチャットや Issue に貼らない）。
3. `CLOUDFLARE_ACCOUNT_ID`: Cloudflare ダッシュボード（Workers & Pages の概要画面右側など）に出るアカウント ID を登録する。
4. 流用するトークンに次の権限があることを、ダッシュボードの API Tokens 画面で確認する: Account → Workers Scripts → Edit、Account → Cloudflare Pages → Edit、Zone（jonnity.com）→ Workers Routes → Edit（`wrangler.toml` のカスタムドメイン設定を deploy 時に同期するため）。対象アカウントに don-oogiri のアカウントが含まれていること。

### 本番の版の確かめ方

サーバーは `GET /` の `version` に、デプロイしたコミットIDの先頭7文字を返す（MC 操作卓の接続設定画面の「接続先サーバーの版」にも出る）。正常なときの `version` は「server 等の対象を最後に変えた main のコミット」の先頭7文字と一致する:

```bash
git fetch origin
git log -1 --first-parent --format=%H origin/main -- 'packages/server/**' 'packages/audience-ui/**' 'packages/engine/**' 'package.json' 'pnpm-lock.yaml' 'pnpm-workspace.yaml' '.github/workflows/deploy.yml' | cut -c1-7
```

- 手動実行や緊急時の手動デプロイの後は、その時点の main 先頭（手動なら手元の HEAD）の7桁になり、上のコマンドより新しいコミットを指すことがある。その場合は Actions の最新の成功実行のコミットと照合する。
- 版を返さない旧サーバーや `wrangler dev` では `version` が無い／null になり、MC では「不明（版を返さないサーバー）」と出る。

## 緊急時の手動デプロイ

自動デプロイが使えないときだけ、以下の1・2の手順で手動デプロイする。

### 前提: Cloudflareへのログイン

```bash
pnpm --filter @don-oogiri/server exec wrangler login
```

ブラウザでのOAuth承認が必要なため、ユーザー自身が実行すること。ログイン後、以降の`wrangler`コマンドはこのマシンから叩ける（完了済み）。

### 1. サーバ（Cloudflare Workers + Durable Objects）

```bash
SERVER_VERSION=$(git rev-parse HEAD | cut -c1-7) pnpm --filter @don-oogiri/server run deploy
```

- 最新の main を取得した、未コミット変更の無い状態で実行する（版はコミットIDなので、手元の変更は版に表れない）。
- `SERVER_VERSION` を付けずに実行するとスクリプトがエラーで止まる（デプロイはされない）。
- サーバーは必ず上の `run deploy` でデプロイする。wrangler を直接呼ぶと版が消え、MC で「不明」になる。

- `wrangler.toml`の設定（`new_sqlite_classes = ["MatchRoom"]`）によりDurable ObjectsはSQLiteバックエンドで作成される。無料プランでも利用可能な形式。
- シークレットは不要。`SERVER_VERSION`は上のコマンドの環境変数で渡し、deployスクリプトが`--var`で注入する（`wrangler.toml`には書かない）。
- デプロイ完了時に表示される`https://don-oogiri-server.<your-subdomain>.workers.dev`を控える。以降これを`<SERVER_URL>`と呼ぶ（現在の値は上記「現在の本番URL」参照）。
- カスタムドメインを使う場合は`wrangler.toml`に`[[routes]]`を追加するか、Cloudflareダッシュボードの当該Workerの「Triggers」からドメインを割り当てる（本手順では省略、workers.devの既定URLで十分機能する）。

### 2. 観客投票ページ（Cloudflare Pages）

```bash
VITE_SERVER_URL=<SERVER_URL> pnpm --filter @don-oogiri/audience-ui run build
# wranglerは@don-oogiri/serverにのみ devDependency として入っているため、そちら経由で実行する
# 初回のみ: プロジェクト作成
pnpm --filter @don-oogiri/server exec wrangler pages project create don-oogiri-audience --production-branch=main
pnpm --filter @don-oogiri/server exec wrangler pages deploy ../audience-ui/dist --project-name=don-oogiri-audience --commit-dirty=true
```

- リポジトリがgitリポジトリでuncommittedな変更がある状態でデプロイすると警告が出るため`--commit-dirty=true`を付けている（デプロイ自体には影響しない、警告を黙らせるだけ）。

- デプロイ完了時に表示される`https://don-oogiri-audience.pages.dev`（または割り当てたカスタムドメイン）を控える。以降これを`<AUDIENCE_URL>`と呼ぶ（現在の値は上記「現在の本番URL」参照）。
- リハーサルとイベント本番で同じプロジェクトに`wrangler pages deploy`し続けて問題ない（Pagesは自動でデプロイ履歴を残す）。プロジェクト作成は初回のみでよい。
- 初回デプロイ直後は`don-oogiri-audience.pages.dev`が一時的に522（オリジン未伝播）を返すことがある。数十秒待って再アクセスすれば解消する。

## 3. MC操作卓

### オプションA: ブラウザ版でそのまま動作確認（追加ビルド不要・最速）

`packages/mc-ui`の接続設定画面（Tauri未検出時は`location.hostname`から自動推測、明示設定も可）から`<SERVER_URL>`・`<AUDIENCE_URL>`を入力すればブラウザでも進行できる。ネイティブアプリの動作確認前にサーバ/観客ページ疎通を確認する用途に向く。

```bash
pnpm --filter @don-oogiri/mc-ui run dev
# または本番ビルドをローカルでプレビュー
pnpm --filter @don-oogiri/mc-ui run build
pnpm --filter @don-oogiri/mc-ui run preview
```

### オプションB: Tauriネイティブアプリをビルド（会場PCと同じOS上で実行する場合）

開発機がWSL2 Linuxのため、Mac/Windows向けインストーラはそれぞれのOS上でのみビルドできる（クロスコンパイル不可）。会場で使うPCがWindowsなら、そのPC自体（またはWindows環境）で以下を実行するのが最短:

```bash
pnpm install
VITE_SERVER_URL=<SERVER_URL> VITE_AUDIENCE_URL=<AUDIENCE_URL> pnpm --filter @don-oogiri/mc-ui exec tauri build
```

生成物は`packages/mc-ui/src-tauri/target/release/bundle/`配下（Windowsなら`msi`/`nsis`、Macなら`dmg`/`macos`）。

Tauriのビルドには各OSのシステム依存関係が必要（[Tauri Prerequisites](https://tauri.app/start/prerequisites/)参照）。

このビルドコマンド自体はLinux向け（`.deb`）で実際に検証済み（本番URLが正しくフロントエンドに焼き込まれた状態でビルド成功を確認）。`tauri.conf.json`の`build.beforeBuildCommand`が`tauri build`実行前にVite側の本番ビルドを自動で走らせる設定になっているため、Mac/Windows上でも同じコマンドで同様に動くはず。

Windowsについては2026-08-13にWindows実機でこのビルドコマンドを実行し、生成された`.msi`/`.exe`インストーラを実際にインストールして「試合作成→投影画面が別ウィンドウで開き、本番サーバのWebSocketに接続して状態が表示される」ところまで動作確認済み（詳細は`README.md`の「懸念点メモ」内、投影画面フリーズ不具合の項を参照）。Mac実機での検証は未実施。

### オプションC: GitHub Actionsでmac/windows両方のインストーラをビルド（推奨・追加した）

`.github/workflows/tauri-build.yml`を追加した。手元にMac/Windows実機がなくても、GitHub Actionsのホストランナー上でネイティブビルドできる。

- 手動実行: GitHubリポジトリの Actions タブ → `Build Tauri MC App` → `Run workflow`
- または`mc-ui-v*`形式のタグをpushすると自動実行（例: `git tag mc-ui-v0.1.0 && git push origin mc-ui-v0.1.0`）
- `VITE_SERVER_URL` / `VITE_AUDIENCE_URL`はワークフロー実行時の入力（`workflow_dispatch`のinputs）から渡す設計。未入力の場合、および`mc-ui-v*`タグpushでの自動起動時（この場合`inputs`自体が空）は、本番既定値（`https://don-api.jonnity.com` / `https://don-vote.jonnity.com`）にフォールバックする（2026-08-16〜）。異なる環境向けにビルドしたい場合のみ`workflow_dispatch`実行時に明示的にURLを入力すること。
- 成果物はGitHub Releasesのドラフトとしてアップロードされる（`releaseDraft: true`）。ビルド確認後に手動でPublishすること。
- **一部未検証**: `beforeBuildCommand`によるフロントエンドビルド連動とTauriバンドル自体はLinux上での実ビルドで確認済み（オプションB参照）。ただしこのワークフロー自体（GitHub Actions環境固有のセットアップ）は実行確認できていない。初回実行時にRust/pnpmのバージョン起因で微調整が必要になる可能性がある。

## 4. イベント当日チェックリスト

1. サーバが応答するか確認: `curl <SERVER_URL>/`（`{"name":"don-oogiri-server","status":"ok",...}`が返ればOK）。`version`が「自動デプロイ」節の「本番の版の確かめ方」の結果と一致することも確かめる（手動実行・緊急時デプロイ後の例外もその節に記載）。MC操作卓の接続設定画面の「接続先サーバーの版」でも確かめられる
2. MC操作卓の接続設定で`<SERVER_URL>`・`<AUDIENCE_URL>`が正しく設定されているか確認
3. 試合を1件作成し、投影画面のQRコードをスマホで読み取って観客投票ページに到達できるか確認（会場のWi-Fi/回線でのテスト必須。`don-oogiri-spec.md` 6章の「会場回線」リスクに対応）
4. リハーサルでは`SET_SPEED_MULTIPLIER`（Phase 5で実装済み）で前進速度を早送りし、フロー全体を素早く通しで確認する
5. 本番前に`RESET_MATCH`でリハーサル分の状態をクリアする（チーム名・お題・パラメータは維持されるので再入力不要）

### ローカル計時と投票の確認

1. MC操作卓に表示される接続先を確認する。認証済みの環境で`pnpm --filter @don-oogiri/server exec wrangler whoami`、`pnpm --filter @don-oogiri/server exec wrangler deployments list --json`を実行し、対象Workerの版ID・配信比率・時刻を配備したソースと照合する。サーバの版は`GET /`の`version`で判別できる（版を返さない場合のみ、この`deployments list`で照合する）。
2. 既定の3分で検証用の試合を作成する。MC・投影ともに `3:00` と表示され、思考中に減り、指名で止まり、回答完了で前進と計時を再開することを確認する。観客ページには残り時間が出ない。
3. 後攻を指名して投票を開始する。投票を数分間開いたままにしても自動で締め切られず、時計も止まったままになることを確認する。`GET /api/matches/:id` で投票番号・受付状態・集計・観客向け表示を確認する。計時情報や操作用トークンは含まれない。記録にはお題・氏名・試合ID・操作用トークンを含めない。
4. 劣勢側が前進中に時間切れになると、操作なしで進み続け、MC・投影が「延長中」「中央まで○秒」に切り替わり、観客は待機のままになることを確認する。中央を越えたらラスト1答で止まるので、越えられた側を指名して最後の投票を行う。MCの確定後にだけ投影・観客に結果が出ることを確かめる。別の試合で、優勢側が前進中の時間切れと端到達でもラスト1答で止まることを確認する。さらに別の試合で、端到達・優勢のままの時間切れ・延長の中央越えで止まったときに指名の下へ「ラスト1答なしで確定」が出て、確認画面の確定前は投影・観客が待機のまま、確定後に勝者が出ることを確認する。押し返し中の満了では出ない。
5. MCを再起動し、同じQRコードで試合を作り直す。前の試合で投票した端末から再スキャンせずに次の投票に参加できることを確認する。

## 5. Phase 6後半: DOC統合検討

本番後に評価する項目（現時点では未着手）:
- DOCの認証基盤への統合要否
- 試合履歴の永続化（D1）要否
- 複数試合の同時進行・会場外からの閲覧など、単発イベントを超えた運用要件の有無

この節はイベント本番の結果を踏まえて追記する。

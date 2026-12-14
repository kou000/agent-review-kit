# agent-review-kit

Codex / Claude Code のメインセッションと人間レビュアーをつなぐ、ローカル差分レビューツール。

エージェントが修正後にレビュー用HTMLを生成し、ユーザーはブラウザで GitHub の PR レビューのように差分へインラインコメント（行範囲選択対応）を書く。エージェントは `wait-comments` でコメントを受け取り、**同じセッションのまま**回答・修正・resolve を繰り返す。

```
Codex / Claude Code セッション             ブラウザ (http://localhost:<実ポート>)
──────────────────────────                ─────────────────────────────
generate  ──► .agent-review/review.html ──►  side-by-side 差分表示
serve     ──► ローカルサーバー起動        ◄──  行/行範囲を選択してコメント
wait-comments ◄── comments.json ◄──────────  POST /api/comments
（コメントを読んで修正・回答）
resolve-comment ──► 状態更新 ─────────────►  画面に agent の返信が表示される
```

## 特徴

- **共通ツール**: 各プロジェクトには組み込まず、どの git リポジトリでも `agent-review-kit generate` するだけで使える。データはそのリポジトリの `.agent-review/` に置かれ、**ブランチ単位**（`branches/<ブランチ名>/`）で分離される — 別ブランチのレビューのコメントが混ざらない。
- **同一セッション処理**: コメントごとに別のメインエージェントを起動しない。Skill の手順として `wait-comments` をバックグラウンド実行し、受け取ったコメントを同じ Codex / Claude Code セッションが処理する。
- **GitHub ライクな UI**: side-by-side 差分、Shiki による SSR シンタックスハイライト、行番号クリックで単一行コメント、Shift+クリックまたはドラッグで行範囲コメント、インラインのコメントスレッド表示（折りたたみ対応。コメントフォームとスレッドは**コメントした側の半分**に出る — 変更後（右）の行なら右側、変更前（左）の行なら左側）、未解決数バッジ、レビュー対象コミット一覧（Commits タブ相当）と未コミット・未 push のファイル一覧（未 push は追跡ブランチがあれば `@{u}..HEAD`、無ければリモートのどのブランチにも無いコミットで変わったファイル。リモートの無いリポジトリでは出ない）、ファイルごとの **Viewed（確認済み）チェック**（サーバー側に永続化され、そのファイルの差分が変わると自動で未確認に戻る）。
- **ページの先頭へ戻る**: スクロールすると右下に出る「↑」ボタンか、トップバー左上の「agent-review-kit」を押すとページの先頭に戻る。HTMLレビューのページでは「agent-review-kit」で文書の先頭に戻る。
- **ファイル全体へのコメント**: 差分の帯（ファイル名の行）の「💬」から、行に紐づかないコメントをそのファイル**全体**に付けられる。「このファイルは分割したい」「そもそもなぜこのファイルを触っているのか」のように、どの1行にも属さない指摘・質問の置き場所。投稿したスレッドは帯の直下（差分表の上）に並び、サイドバーには `パス 全体` と出る。行コメント（`ファイル:L42`）とレビュー全体コメント（ファイルにも紐づかない）の中間の粒度。
- **未追跡ファイルも対象**: 新規作成した untracked ファイルは追加ファイルの差分として自動で含まれる（`git add -N` は不要）。
- **空白の変更を無視**: ヘッダの「空白の変更を無視」で、インデント等の空白だけの変更を隠した差分（`git diff -w` 相当。GitHub の Hide whitespace）に切り替えられる。既定は OFF（空白の変更も表示）で、選択はブラウザに記憶される。既存のコメントはどちらの表示でも同じファイル・左右・行番号に出る（空白だけを変えた行のコメントは、畳まれた範囲を自動で展開して表示する）。空白無視の表示で付けたコメントも保存形式は同じで、`startDiffLine` / `endDiffLine` は通常の差分上の位置になる。
- **コミットしない修正差分**: 修正1件ごとの patch を**スナップショット**として保存し、`/snapshot/<id>` で指摘単位の差分ページを表示。git 履歴を汚さず、コミットはユーザーが指示した時だけ（patch の時系列再生でコメント単位のコミット再構成も可能）差分ページの行を選んでコメントすると、その修正の元になったコメントのスレッドに返信として投稿される（本文の先頭に修正番号・ファイル・行範囲とコードの引用が入る）ので、通常の返信と同じく `wait-comments` でエージェントに届く。差分ページ上の位置は返信の `snapshotAnchor` にも保存され、差分ページはメインのレビューページと同じく 3 秒ごとにコメントを取り直して、そのページで書いたコメントとエージェントの回答を**コメントした行の直下**にスレッドと同じ見た目で表示する（返信・Resolve・修正依頼もその場でできる。メインページの該当スレッドにも従来どおり並ぶ）。
- **AI レビューモード**: エージェントが `add-comment` で指摘を AI 名義のコメントとして投稿。ユーザーが返信（または「🔧 修正を依頼」ボタン）した指摘だけが処理され、放置した指摘はレビュー終了時に自動で見送りになる。
- **ワンクリックの修正依頼**: 未解決のコメントカードにはどれでも「🔧 修正を依頼」ボタンが出る（AI の指摘だけでなく通常コメントにも、スレッドの先頭だけでなく返信カードにも）。押した場所がスレッドのどこであっても、返信はそのスレッドに付く。押すと「上記の通り修正してください」という `intent: "fix"` の返信が自分名義で投稿され、通常の返信と同じ経路でエージェントに届く。エージェントの回答を読んで「ではその通り直して」と頼むときに、返信を打ち込まずに済む。
- **手動修正**: 差分の行範囲やHTMLレビューの要素を選択して出るフォームの「✏️ 手動修正」ボタンで、AI を介さずその場で書き換えて直接適用できる。差分では working tree のファイルの該当行を書き換えて差分を自動再生成、HTMLレビューでは選択要素のHTMLを書き換えて保存済み文書を差し替え（revision が上がり自動リロード）。記録は `manualEdit: true` の通知専用コメントとして残り、エージェントには `wait-comments` で伝わるが**画面や未解決数には出ない**（差分は変更後の行のみ・読み取り専用モード中は不可）。
- **リポジトリファイルビューア**: サイドバー下部の「リポジトリのファイル」（デフォルト折りたたみ）からリポジトリのファイル（追跡ファイル＋未追跡ファイル。`.gitignore` 対象は除外）をツリーで辿り、差分に含まれないファイルも読み取り専用パネル（ピンスタック）として差分の横に並べて参照できる。差分の帯やツリーの「↗」（別タブで開く）は、このツリー付きの `/files` ページを**該当ファイルを開いた状態・左ツリーをそこまで展開した状態**で開くので、隣のファイルにそのまま辿れる（単独ページ `/file/<path>` も URL としては残っている）。配信はこの一覧に載っているファイルのみ（gitignore 済みの `.env` 等は出ない。差分生成と同じ境界）。ファイル内検索（`git grep`）だけは git の挙動どおり追跡ファイルのみが対象。
- **コメント当時のコードを保存**: 行・範囲コメントを投稿すると、その時点で画面に出ていた対象行と前後5行を `code` として保存する。修正が進んで差分が再生成され、コメントの行番号が本来の位置からずれていっても、コメントカードの「▶ コメント当時のコード」を開けば**指摘した当時のコードがそのまま**読める（既定は折りたたみ）。差分と同じ Shiki のハイライトが付く（コメント本文のコードフェンスと同じで、投稿時にサーバー側でトークン化して保存するため、ブラウザは Shiki を必要としない）。エージェントにも `wait-comments` で届くが、色情報は配達時に落とされ素のテキストだけが渡る。
- **コメントの Markdown 表示**: コメント本文もエージェントの返信も Markdown としてレンダリングされる（見出し・箇条書き・ネストしたリスト・番号付きリスト・チェックリスト・コードブロック・インラインコード・引用・水平線・リンク・強調・表）。`[文言](/?file=<パス>&line=10-12)` の形のリンクは差分の該当行へのジャンプになり、同じタブのまま、そのファイルの帯が画面の上端（トップバーの直下）に来るようにスクロールし、該当行が画面外になる場合は帯のすぐ下に該当行が来る位置までスクロールして行を強調する（`/?file=...&line=...` の URL を直接開いても同じ）。レンダラは依存ライブラリなしの自前実装（`src/client/markdown.ts`）で、本文を先にエスケープしてから記法を組み立てるため、別途サニタイザを挟まずとも本文中の生HTMLが実行されることはない。
- **コメントへの画像添付**: どのコメントフォーム（行・全体・返信・HTMLレビュー）でも、スクリーンショット等をテキスト欄に**ペーストするだけで添付**できる（png/jpeg/gif/webp、1枚3MBまで・アップロード時に長辺1568pxへ自動縮小）。ペースト位置には `[画像: id]` 形式のマーカーが本文へ自動挿入され、本文中のどこの話をしている画像かが分かるようになる。投稿後のコメントカードでは、このマーカーの位置にその画像がインライン表示される。画像はブランチの `images/` にファイル保存され、コメントには id 参照だけが残る。`wait-comments` はエージェントに base64 ではなく**絶対ファイルパス（`imagePaths`）**で届けるため、エージェントのコンテキストにはパス文字列しか入らず、必要なコメントの画像だけを Read ツールで参照できる（トークン消費を最小化）。
- **コメント単位の「修正依頼 / 質問」**: コメント投稿時（行・範囲・全体・返信・HTMLレビューのすべて）に種別を選べる。「質問（回答のみ・修正しない）」で送ると `intent: "question"` が付き、エージェントは調査して回答するだけでコードを変更しない（読み取り専用モードのコメント単位版）。読み取り専用モード中は選択肢が「質問」に固定される。
- **画面上の設定とレビュー終了**: 歯車メニューでスナップショット ON/OFF・読み取り専用モード（修正させない）・確認済み自動解除（OFFにすると差分変更後も確認済みを維持）を切替。コメント配信時に同梱する指示（note）とそのテキストも変えられ、「env にも保存」で `~/.agent-review/.env` に書き込めば全ブランチの初期値になる。「レビュー終了」ボタンでコメント待機とサーバーを停止できる。
- **push 依頼ボタン**: ヘッダ右側（「レビュー終了」の左隣）の「push を依頼」で、現在のブランチの push をエージェントに頼める。専用 API は無く、本文が `【push依頼】` で始まる全体コメント（`file: null`・`intent: "fix"`）として投稿されるだけなので、`wait-comments` で通常どおり届き、全体コメント欄に依頼の記録が残る。未コミットの変更があれば、エージェントはまずコミット案（未 push のブランチなら 1 コミットにまとめ、push 済みなら指摘単位）を返信して止まり、ユーザーの返信を受けてからコミットして push する。結果（ブランチ名・sha・作ったコミット）は返信で返す（スレッドを閉じるのはユーザー）。読み取り専用モード中は無効化される（このモード中の投稿は `intent: "question"` に強制されるため、依頼として成立しない）。文書レビュー（`publish-html`）のページには出ない。
- **PR/MR リンクとコメントの取込**: エージェントが `set-pr` で PR/MR を登録すると、ヘッダにそのリンクと「PRコメント取込」ボタンが出る。ボタンを押すと、エージェントが PR/MR のレビューコメントをこの画面のコメントとして取り込み、各スレッドに見解を返す（コードは変更しない）。直してほしい指摘は「🔧 修正を依頼」で修正に回す。
- **PR への下書き投稿依頼**: 設定 `prPendingCommentEnabled` が ON で PR/MR が登録されている間、コメントカード（AI 指摘・自分のコメント・返信）と行コメントのフォームに「PR に下書き投稿」ボタンが出る。押すと、その文面を PR/MR の Pending（未公開）レビューコメントとして投稿するよう、エージェントに依頼する（レビューの公開はしない）。他人の PR/MR をレビューするとき（my-interactive-review-peer スキル）用の機能なので、歯車メニューには出さない。
- **HTMLレビュー**: diffだけでなく、実装プラン・設計書・テスト結果などの任意HTMLをレンダリング済みのまま表示し、要素単位・テキスト範囲でコメントできる（後述）。
- **依存ゼロのランタイム**: サーバーは Node.js 標準ライブラリのみで動く。

## インストール

```bash
git clone <this-repo> agent-review-kit
cd agent-review-kit
npm install
npm run build
npm link        # グローバルに agent-review-kit コマンドを提供
```

`npm link` の代わりに、任意のプロジェクトから `node /path/to/agent-review-kit/dist/cli.js` で直接呼んでもよい。

同梱の Skill（`skills/my-interactive-review/SKILL.md`）は Codex / Claude Code 共通のレビューループを定義している。同じディレクトリを各クライアントのユーザースキルとしてリンクするため、手順が分岐・重複しない。

Claude Code から使う場合:

```bash
ln -s /path/to/agent-review-kit/skills/my-interactive-review ~/.claude/skills/my-interactive-review
```

Codex から使う場合は、Codex が探索するユーザースキルの標準ディレクトリへリンクする:

```bash
mkdir -p ~/.agents/skills
ln -s /path/to/agent-review-kit/skills/my-interactive-review ~/.agents/skills/my-interactive-review
```

review-hub（後述）を使う場合は `skills/my-review-hub` も同じ方法でリンクする。

## Skill で使う（推奨）

基本の使い方は CLI を直接叩くのではなく、Claude Code のセッションで `/my-interactive-review` スキルに任せる。スキルがレビューHTMLの生成・サーバー起動・コメント待機・修正・resolve のループをすべて回すので、ユーザーはブラウザでコメントを書くだけでよい。使い方は次の3パターン。

### 1. AI コーディングした内容をレビューする

Claude Code に修正させたあと、同じセッションで:

```
/my-interactive-review
```

（または「この修正をブラウザでレビューさせて」と依頼する。）

Codex では `$my-interactive-review` を明示指定して起動する。通常はスキル変更も自動検知される。候補に出ない場合は Codex を再起動する。Codex 版は `serve` と `wait-comments` を別々の追跡可能なターミナルセッションとしてバックグラウンド実行し、コメントを受信した `wait-comments` が終了したら保持中の session id を置き換えて次の待機を1本だけ開始する。レビュー終了まで元の Codex タスクを閉じず、終了シグナル後も受信済みコメントを処理し終えてから完了する。

エージェントがレビューHTMLを生成してサーバーを起動し、URL（`http://localhost:<実ポート>`）を案内してくる。ブラウザで差分にコメントを書くと、エージェントが同一セッションで回答（`answered`）または修正（`fixed` + 修正差分リンク）を返し、未解決 0 件または「レビュー終了」ボタンまでループする。修正は working tree に蓄積されるだけでコミットされず、コミットは指示した時だけ行われる（コメント単位のコミット分割も可能）。

先にエージェント自身にレビューさせたい場合は「まず自分でレビューして、指摘をブラウザに出して」と頼むと **AI レビューモード**になる。指摘が AI 名義のコメント（紫の「AI」バッジ）として画面に並び、返信（または「🔧 修正を依頼」ボタン）した指摘だけが修正され、放置した指摘はレビュー終了時に自動で見送りになる。

### 2. 実装プラン・テスト結果などの HTML レポートをレビューする

diff ではなく、エージェントが作った実装プラン・設計書・E2Eテスト結果などをレビューしたい場合:

```
この実装プランを my-interactive-review でブラウザレビューさせて
```

エージェントが対象を自己完結HTMLにして `publish-html` で登録し、`http://localhost:<実ポート>/doc/<id>` を案内してくる。ページはレンダリングされた状態のまま表示され、「要素を選択してコメント」ボタンで要素クリック、または文章のドラッグ選択でコメントできる。エージェントがプランを修正して再登録すると、ブラウザは自動リロードし、既存コメントは可能な範囲で元の位置に再配置される。

### 3. 他人の修正内容をレビューする（ブランチ指定）

同僚の MR / PR のブランチをローカルに checkout してレビューする使い方。コードを変更してはいけないので**読み取り専用モード**と組み合わせる:

```bash
git fetch origin
git checkout <対象ブランチ>
```

そのうえで Claude Code に:

```
このブランチの変更を main 基準で my-interactive-review でレビューしたい。読み取り専用で
```

エージェントが `main` との merge-base を base にレビューHTMLを生成する（ブランチ全体の変更が差分になる）。読み取り専用モードはブラウザの歯車メニューからも ON/OFF でき、ON の間エージェントはコードを一切変更せず、コメントへの調査結果・修正案の回答（`answered`）だけを返す。「まず AI に指摘を出させてから自分で見る」よう AI レビューモードと組み合わせるのも有効。

## CLI の使い方（詳細）

すべてのコマンドは、レビュー対象の git リポジトリのルートで実行する。

### 1. レビューHTMLの生成

```bash
agent-review-kit generate                          # 初回: working tree vs HEAD の差分
agent-review-kit generate --base main              # main と working tree の差分
agent-review-kit generate --base $(git merge-base main HEAD)   # ブランチ全体の変更
agent-review-kit generate --base HEAD              # working tree vs HEAD に戻す
agent-review-kit generate --preserve-finished      # レビュー中の更新（終了シグナルを保持）
```

- `--base` を省略すると**前回 generate の base を引き継ぐ**（初回は working tree vs HEAD）。
- 画面の「base:」には ref 名を出す。merge-base のようにコミットハッシュで渡した base は、`origin/HEAD` の指す既定ブランチ・`origin/main`・`origin/master`・`main`・`master` のうち、先端か HEAD との merge-base が一致するブランチ名で出す。どれにも一致しなければ、そのハッシュを先端に持つリモートのブランチ（無ければローカルのブランチ）の名前で出す。スタックした PR の base（親 PR のブランチの先端）は `origin/feature/...` のように親ブランチ名で出る。ハッシュはツールチップに出し、どのブランチにも対応しなければハッシュのまま出す。
- 未追跡（untracked）ファイルは追加ファイルの差分として自動で含まれる（ignore 済みファイルは除外。バイナリは `Binary files differ` 表示）。
- 画面の「空白の変更を無視」用に、同じ範囲を `git diff -w` で取った差分も `review.html` に入れる（未追跡ファイルの扱いは通常の差分と同じ）。
- `.agent-review/review.html`（+ `client/*.js` / `style.css`）を生成する。
- レビューデータは**現在の git ブランチのディレクトリ**に置かれる:

```
.agent-review/
  review.html, client/, style.css     # 今表示中のレビュー（リポジトリ共通）
  server.json                         # サーバー情報（リポジトリで1つ）
  .env                                # 設定のデフォルト（任意・手書き。後述「設定のデフォルト」）
  branches/<ブランチ名>/
    comments.json                     # コメント（既存があれば保持）
    state.json                        # base と生成時刻
    settings.json                     # 画面の設定（スナップショット/読み取り専用）
    viewed.json                       # ファイルごとの Viewed（確認済み）状態
    finished.json                     # レビュー終了マーカー（初回用 generate で消える）
    snapshots/                        # 修正スナップショット（patch + index.json）
    documents/                        # HTMLレビューのドキュメント（後述）
```

ブランチを切り替えると、そのブランチのコメント・スナップショットだけが見える（旧バージョンの平置きデータは初回実行時に現在ブランチへ自動移行される）。

再実行するとHTMLだけが更新され、コメントは保持される。進行中レビューの更新には `--preserve-finished` を付けると、同時にブラウザから届いた終了シグナルを消さない。ブラウザは生成時刻の変化を検知して自動リロードする。

### 2. サーバー起動

```bash
agent-review-kit serve                 # 5179 から空きポートを自動選択し .agent-review/server.json に記録
agent-review-kit serve --port 8080
agent-review-kit serve --pr-pending-comment   # 設定 prPendingCommentEnabled を ON にして起動
```

API:

| メソッド | パス | 説明 |
|---|---|---|
| GET | `/api/comments` | 全コメント取得 |
| POST | `/api/comments` | コメント作成・返信 |
| PATCH | `/api/comments/:id` | body / status の更新 |
| POST | `/api/comments/:id/resolve` | status を `resolved` にする |
| POST | `/api/comments/:id/delete` | 論理削除（トップレベルは返信も連鎖削除） |
| GET | `/api/status` | 集計（未解決数・状態別件数・ブランチ・設定・生成時刻） |
| GET | `/api/commits` | レビュー対象（base..HEAD）のコミット一覧 |
| GET | `/api/uncommitted` | 未コミットのファイル一覧（ステージ済み・未ステージ・未追跡。サイドバーの未コミット一覧用） |
| GET | `/api/unpushed` | 未 push のコミットとそれらで変わったファイル一覧（サイドバーの未 push 一覧用。git でない・リモートが無い・コミットが無いときは `unpushed: null`） |
| GET / PUT | `/api/settings` | 設定の取得 / 部分更新 |
| PUT | `/api/settings/env` | 指示（note）の ON/OFF とテキストを `~/.agent-review/.env` に書き込む（歯車メニューの「env にも保存」） |
| GET / PUT | `/api/viewed` | Viewed（確認済み）状態の取得 / 全置換 |
| POST | `/api/viewed/reconcile` | 現在の差分ハッシュと突合し、変わったファイルの Viewed を解除 |
| POST | `/api/edit` | 手動修正: 行範囲をファイルに直接適用し、差分を再生成 |
| POST | `/api/documents/:id/edit` | 手動修正（HTMLレビュー）: 保存済み文書の本文を差し替えて revision を上げる |
| POST | `/api/finish` | レビュー終了（AI指摘を一括見送り→サーバー停止） |
| GET | `/api/repo-files` | リポジトリファイルの一覧（追跡＋未追跡、ignore 対象は除外。サイドバーのリポジトリツリー用） |
| GET | `/api/file?path=...` | リポジトリファイル1件の内容（Shiki ハイライト付き、1MB上限・バイナリ判定あり） |
| GET | `/file/:path` | リポジトリファイル1件の読み取り専用ページ（画面の「↗」は代わりに `/files?file=<path>` を開く） |
| GET | `/files?file=...` | ファイルツリーのページ。`file` を付けるとそのファイルを開き、左ツリーをそこまで展開する |
| GET | `/commit/:sha` | コミット単体の差分ページ（読み取り専用） |
| GET | `/snapshot/:id` | 修正スナップショットの差分ページ（行を選ぶと、元コメントのスレッドへの返信としてコメントできる。そのページで書いたコメントと回答は該当行の下に表示） |
| GET | `/doc/:id` | HTMLレビューページ |
| GET | `/doc/:id/content` | 登録した本文そのまま（no-script CSP付き、iframe用） |
| GET | `/doc/:id/assets/:path` | `publish-html --assets` で取り込んだ素材（画像・動画など）。Content-Type は拡張子から、Range 指定には 206 で返す |
| GET | `/api/documents` | 登録ドキュメント一覧 |
| GET | `/api/documents/:id` | ドキュメントメタ（revision 監視用） |

データはブランチ単位のため、サーバー起動中にブランチを切り替えてもリクエストごとに現在ブランチのデータが返る。

`POST /api/comments` は通常 `file` / `side` / `startLine`〜`endLine` / `startDiffLine`〜`endDiffLine` / `body` を送るが、`file` を省略（または `null`）して `body` だけを送ると、特定の行に紐づかない**全体コメント**（レビュー全体への指摘・質問）として登録される。この場合 `file` / `side` / 各行番号は `null` になる。画面上部の「全体コメント」セクションから投稿・閲覧できる。

`file` を送り `side` と行番号をすべて省略（または `null`）すると、そのファイル**全体**へのコメントになる（`side` と各行番号は `null`）。画面では差分の帯の「💬」から投稿し、帯の直下にスレッドが並ぶ。`side` を送る場合は従来どおり行アンカー4つ（`startLine`〜`endDiffLine`）が必須で、欠けていれば 400。

`POST /api/comments` は任意で `intent`（`"fix"` = 修正依頼 / `"question"` = 質問）を受け取る。全体コメント・行コメント・返信・HTMLレビューコメントのすべてで指定でき、そのままコメントに保存されて `wait-comments` の配達に含まれる。`"fix"` / `"question"` 以外の値は 400。省略時はフィールドごと省かれる（未指定＝エージェントが本文で判断する、従来の挙動）。**読み取り専用モード中の投稿は、送られた値に関わらず `intent: "question"` に強制される**（画面側も選択肢を「質問」に固定するが、設定を切り替える前に開いていたフォームからの投稿もサーバー側で揃う）。

`POST /api/images` は**コメント添付画像のアップロードAPI**。リクエストボディに画像バイナリをそのまま送ると、マジックバイトで形式を判定（png/jpeg/gif/webp のみ、Content-Type ヘッダは信用しない）してブランチの `images/` に保存し、`{ "id": "img_xxx.png" }` を返す。3MB 超は `413`、画像でないデータは `400`、レビュー終了後は `409`。保存済み画像は `GET /api/images/:id` で配信される（id は immutable なのでキャッシュ可）。`POST /api/comments` は任意で `images`（アップロード済み id の配列、最大8枚）を受け取り、全コメント形（行・全体・返信・HTMLレビュー）でコメントに保存される。未アップロードの id や形状不正の id は `400`。

`POST /api/comments` は行・範囲コメントで任意の `code`（`{ "before": [...], "lines": [...], "after": [...] }` = コメント当時のコードのスナップショット）を受け取る。ブラウザが投稿時に画面の差分データから組み立てて送り、そのままコメントに保存される。全体コメント（`file` が null）では無視される。返信は親から `code` を継承する。壊れた形・上限超過（合計401行以上、または1行2001文字以上）のときは **400 にせず `code` フィールドだけを落として**コメント自体は保存する（スナップショットは補助情報で、これを理由にユーザーのコメントを失わせない）。

保存時にサーバーが `file` の拡張子から言語を判定して Shiki でトークン化し、`code.tokens` として書き込む（`before` + `lines` + `after` を1回でまとめてトークン化するので、テンプレートリテラルやブロックコメントが文脈行と対象行をまたいでも色が崩れない）。言語不明・ハイライト失敗時はフィールドごと省かれ、画面は素のテキスト表示にフォールバックする。

`POST /api/comments` は `documentId` + `htmlTarget` を送るとHTMLレビューのコメントとして登録される（後述）。返信は親から `documentId` / `htmlTarget` を継承する。`GET /api/status` の集計には `documents`（登録ドキュメント数）が追加される。

レビュー終了後の `POST /api/comments` と `PATCH /api/comments/:id` による `status: open` への再送は `409` になる。終了処理と配達対象の作成は同じロックで順序付けられ、終了より先に受理された最終コメントは `wait-comments` が `finished` を返す前に配達される。

`POST /api/edit` は**手動修正**の適用API。`file` / `startLine`〜`endLine` / `startDiffLine`〜`endDiffLine` / `expectedText`（画面が表示していた範囲のテキスト） / `newText`（置き換え後のテキスト、空文字なら行削除）を送ると、working tree のファイルの該当行を書き換えて差分を再生成する。ディスク上の内容が `expectedText` と一致しない場合（最後の generate 以降にファイルが変わった等）は `409`（`stale`）で何も変更しない。適用時は `【手動修正】` で始まる `manualEdit: true` の user コメント（`status: open`）が修正後の行範囲に自動登録される。これは**通知専用**で、画面（スレッド・コメント一覧）と集計（未解決数・total）には一切出ないが、`wait-comments` の配達には含まれ、エージェントに「ファイルが手で変わった」ことが伝わる（本文に対応不要の旨を含むため、エージェントは確認して `answered` にするだけでよい）。

`POST /api/documents/:id/edit` はHTMLレビュー側の手動修正API。ブラウザが保存済み本文（`/doc/<id>/content`）を取得して detached DOM 上で選択要素の `outerHTML` を書き換え（ライブの iframe DOM はコメントマーク等が注入されているため直列化しない）、再直列化した**文書全体**を `html` として送る。`expectedRevision`（編集の元にした revision）が現在の revision と一致しない場合は `409`（`stale`）で何も変更しない。成功すると本文を差し替えて revision を +1 し（開いているページは revision 監視で自動リロード）、diff 側と同じく `manualEdit: true` の通知コメント（`documentId` 付き）を記録する。本文には「再 publish すると手動編集が上書きされる」旨の注意が入り、エージェントは以後この文書を更新する際に保存済みの現在の内容を基にできる。読み取り専用モード中は `403`。対象はプロジェクト内の通常ファイルのみ（プロジェクト外・`.agent-review/` 配下・symlink は 400）。読み取り専用モード中は `403`。

既存コメントへの**返信**は `parentId`（返信元コメントの `id`）と `body` を送る。返信のアンカー（`file` / `side` / `startLine`〜`endLine` / `startDiffLine`〜`endDiffLine`）は**親コメントからコピー**され、リクエストの位置情報は無視される（返信が親からずれない）。存在しない `parentId` を指定すると 400 になる。返信への返信を送った場合、`parentId` はそのスレッドの**トップレベルの親**に正規化され、スレッドは常に1段ネストで保持される。画面上では返信が親コメントの直下にインデント表示される。

### 3. コメント待機（エージェント用）

```bash
agent-review-kit wait-comments --timeout 0     # 無期限に待つ（デフォルト）
agent-review-kit wait-comments --timeout 600   # 最大600秒待つ
agent-review-kit wait-comments --diff-only     # HTMLドキュメント宛を除き、diffレビューのコメントだけを待つ
agent-review-kit wait-comments --document-id auth-plan   # 特定ドキュメント宛だけを待つ
agent-review-kit wait-comments --resume        # セッション再開時: seen の取りこぼしも回収
```

**ユーザー名義**の `status: open` コメントが現れると、それらを `seen` に更新して stdout に返す（`add-comment` で投稿した AI 名義の指摘は配達されない — ユーザーの返信だけが届く）。受信時点の設定が毎回同乗するので、消費側は `readOnlyMode` 等を別途確認しなくてよい:

```json
{ "status": "received", "settings": { "snapshotsEnabled": true, "readOnlyMode": false }, "comments": [ { "id": "comment_xxx", "file": "src/example.ts", "side": "new", "startLine": 10, "endLine": 15, "body": "...", "intent": "fix" } ] }
```

コード スナップショット付きのコメントは、`code.tokens`（Shiki のハイライト）を**落として**届く。素のテキスト（`before` / `lines` / `after`）はそのまま入る。色情報はエージェントの役に立たず、コードそのものの数倍のコンテキストを食うためで、`images` と同じく **stdout 用のコピーを作るときに外しているだけ**（`comments.json` は書き換えない）。

画像付きコメントは、保存形式の `images`（id 配列）が**絶対ファイルパスの `imagePaths` に差し替えられて**届く。base64 を stdout に流さないため、エージェントのコンテキストにはパスしか入らない。画像付きのバッチには参照方法を説明する `imagesNote` が同乗するので、消費側に事前知識は不要:

```json
{ "status": "received", "imagesNote": "imagePaths はユーザーがコメントに添付した画像ファイルの絶対パス。…", "comments": [ { "id": "comment_xxx", "body": "この画面崩れを直して", "imagePaths": ["/path/to/repo/.agent-review/branches/main/images/img_xxx.png"] } ] }
```

タイムアウト時は `{ "status": "timeout", "comments": [] }`。ブラウザの「レビュー終了」ボタンが押されると `{ "status": "finished", "comments": [] }` を返して終了する（終了直前に投稿されたコメントの配達が優先される）。

`--resume` はエージェントセッション開始後の最初の1回だけ使う。通常の `open` に加え、前のセッションが受信して `seen` にしたまま対応を完了できなかったユーザーコメントも返す。受信後は `--resume` なしで待機し直す（繰り返し指定すると、対応中の `seen` コメントが再配達される）。

同じリポジトリでは `wait-comments` を同時に1プロセスだけ実行できる。二重起動すると、後から起動した方は `another wait-comments process is already running` で終了する。クラッシュでロックが残った場合は、生存していない所有プロセスのロックだけを次回起動時に回収する。

### 4. コメントへの対応を記録（エージェント用)

```bash
agent-review-kit resolve-comment comment_xxx --status fixed --message "nullチェックを追加しました"
agent-review-kit resolve-comment comment_xxx --status answered --message "この値はAPI側で検証済みです"
# 修正スナップショットの差分リンク（📄 修正差分）を返信に添える（--message 必須）
agent-review-kit resolve-comment comment_xxx --status fixed --message "対応しました" --snapshot snap_xxx
# コミットの差分リンクを添える（--message 必須）
agent-review-kit resolve-comment comment_xxx --status fixed --message "対応しました" --commit <sha>
# 変更後のキャプチャを返信に添付（複数可、--message 必須。1枚あたり最大3MB）
agent-review-kit resolve-comment comment_xxx --status fixed --message "修正後の画面です" \
  --image ./before.png --image ./after.png
```

status: `open` / `seen` / `working` / `fixed` / `answered` / `wontfix` / `resolved` / `dismissed`（AI指摘の見送り）。
`working` は「バックグラウンドで作業が続いていて、終わったら返信する」の意味でエージェントだけが付ける（`--message` で現状を書く）。
画面のバッジ・未解決の集計では `seen` と同じ「エージェント対応中」として扱い、`wait-comments` では配達しない（`--resume` でも）。
大元を `--status working` にすると、配下の返信のうち `seen`（配達済み）だけが `working` になる（`open` の返信は配達待ちのまま残す）。
review-hub は `seen` のまま 3 分・`working` のまま 5 分を超えたスレッドに【催促】コメントを返信する（hub/README.md 参照）。
解決済みとして扱われるのは `resolved` だけで、`wontfix` / `dismissed` は「対応しない判断の記録」なので**解決済みにはならず、画面では「要確認」として残る**（ただしエージェント側の作業待ちではないので `unresolved` には含まれない）。
`--message` は `agentResponse` としてコメントに保存され、画面にインライン表示される。
既に `agentResponse` があるコメントに再度 `--message` を送っても前の返信は上書きされず、同じスレッドに `author: agent` の返信（`body` は空、本文は `agentResponse`）が追加される（出力 JSON の `reply`）。
`--snapshot <id>` はスナップショット（後述）の差分ページ `/snapshot/<id>` へのリンク、
`--commit <sha>` は `/commit/<sha>` へのリンクを返信に添える。
`--image <path>`（png/jpg/jpeg/gif/webp、複数回指定可）は画像を base64 data URI に
変換して `agentResponse.images` に保存し、返信の下に `<img>` でインライン表示する。
外部通信は発生せず（data URI で自己完結）、画面側は `data:` 画像のみを受け付ける。

### 5. 修正スナップショット（エージェント用）

修正を**コミットせずに**「この指摘に対する修正だけ」の差分ページとして残す仕組み。

```bash
agent-review-kit snapshot begin                       # 修正を適用する【直前】に現状を記録
# …修正を working tree に適用する…
agent-review-kit snapshot create --comment comment_xxx --title "対応内容"
# → {"status":"created","snapshot":{"id":"snap_xxx","seq":1,...}}  patch を保存
agent-review-kit snapshot list                        # スナップショット一覧
agent-review-kit snapshot path                        # 現在ブランチの保存先
```

- patch は `git diff` 形式（`--binary --full-index`）で `snapshots/NNNN_snap_xxx.patch` に連番保存される。`git apply` でそのまま再適用できるので、**時系列順に apply + commit すればコメント単位のコミットを後から再構成できる**（最初の `begin` 時点の状態は `index.json` の `baselineTree` に記録される）。
- サブエージェントが worktree 内でコミット済みなら `snapshot create --comment <id> --commit <sha>` でそのコミットの差分を取り込める。`--patch-file <path>` で patch ファイルを直接渡すこともできる。
- 設定でスナップショットが OFF の場合、`snapshot create` は `{"status":"skipped"}` を返す（手順を分岐させなくてよい）。

### 6. AI レビューの指摘投稿（エージェント用）

```bash
agent-review-kit add-comment --file src/foo.ts --line 42 --body "[Warning] 指摘内容"
agent-review-kit add-comment --file src/foo.ts --start-line 10 --end-line 20 --body "..."
agent-review-kit add-comment --file src/foo.ts --body "..."  # 行なし = ファイル全体への指摘
agent-review-kit add-comment --body "レビュー全体への所感"   # --file なし = 全体コメント
```

AI（agent）名義のコメントとして投稿され、画面では紫の「AI」バッジ付きで表示される。
投稿した指摘は `wait-comments` に配達されない。ユーザーが返信（または指摘カードの
「🔧 修正を依頼」ボタン。このボタンは未解決のコメントカードすべて（通常コメント・返信を
含む）に出る）すると、その返信が通常のコメントとして届く。未返信の指摘は
「レビュー終了」時にサーバーが一括で `dismissed` にする（終了時の記録であり解決ではないので、画面では「要確認」として残る）。

### 6-2. PR/MR の登録とコメントの取込（エージェント用）

```bash
agent-review-kit set-pr --url https://github.com/<owner>/<repo>/pull/123   # GitLab は .../-/merge_requests/123
agent-review-kit set-pr --clear

# PR/MR のコメントを取り込む（1 スレッド = 1 コメント）
agent-review-kit add-comment --file src/foo.ts --line 42 --body "..." \
  --external-author alice --external-url "https://github.com/o/r/pull/123#discussion_r456" --external-id 456
```

`set-pr` は現在のブランチの PR/MR を `branches/<ブランチ>/pr.json` に記録する。差分ページのヘッダに「PR #123 ↗」（GitLab は「MR !123 ↗」）のリンクと「PRコメント取込」ボタンが出る。

ボタンを押すと、本文が `【PRコメント取込依頼】` で始まる全体コメントが `intent: "question"` で投稿され、`wait-comments` でエージェントに届く。エージェントは `gh` / `glab` でコメントを取得し、`--external-*` 付きの `add-comment` で取り込んで、各スレッドに見解を返す（コードは変更しない）。agent-review-kit 自身は GitHub / GitLab に接続しない。

#### PR への下書き投稿依頼

設定 `prPendingCommentEnabled` が `true` で、かつ `set-pr` で PR/MR が登録されている間だけ、コメントカード（AI 指摘・ユーザーのコメント・返信のすべて）と行・行範囲コメントのフォームに「PR に下書き投稿」ボタンが出る。設定は `set-settings --pr-pending-comment`、`serve --pr-pending-comment`、`PUT /api/settings`（`{"prPendingCommentEnabled": true}`）、`.env` の `ARK_PR_PENDING_COMMENT` のいずれかで ON にする。他人の PR/MR をレビューするとき（my-interactive-review-peer スキル）用なので、歯車メニューには出さない。

```bash
agent-review-kit set-settings --read-only --pr-pending-comment
```

`set-settings` は現在のブランチの `settings.json` を書き換えて、指定した設定を ON にする。serve はリクエストのたびにこのファイルを読み直すので、起動中の serve にもそのまま効く。出力は反映後の設定の JSON。OFF にする指定は無い。エージェントが CLI から読み取り専用モードを解除できないようにするためで、OFF はブラウザの歯車メニューから行う。

- コメントカードのボタン: そのコメントの本文を初期値にした入力欄が開く（AI 指摘は先頭の `[Critical] ` / `[Warning] ` / `[Info] ` を除く）。送信すると、本文が `【PR Pending コメント依頼】` の行で始まり次の行から文面が続く返信が、そのスレッドに `intent: "question"` で投稿される（位置は親コメントから引き継ぐ）。
- 行コメントフォームのボタン: 入力した本文の先頭に `【PR Pending コメント依頼】` の行を付けて、同じ位置にコメントを作る。

依頼は `wait-comments` でエージェントに届き、エージェントが `gh` / `glab` で PR/MR の Pending レビュー（GitLab は draft note）にコメントを足す。読み取り専用モード中でも使える（コードは変更しない依頼なので、投稿が `intent: "question"` に強制されても成立する）。

`--external-*` で取り込んだコメントは AI 指摘と同じ扱い（`author: "agent"`）で、画面では「AI」の代わりに「PR @<投稿者> ↗」のバッジが出て元コメントへリンクする。同じ `--external-id` が取り込み済みなら新しく作らず既存のコメントを返す（`status: "exists"`）ので、取り込みを何度実行しても増えるのは新しいコメントだけになる。

### 7. 状態確認

```bash
agent-review-kit status
```

```json
{
  "branch": "feature/xxx",
  "total": 3,
  "unresolved": 1,
  "counts": { "open": 0, "seen": 1, "working": 0, "fixed": 1, "answered": 0, "wontfix": 0, "resolved": 1, "dismissed": 0 },
  "base": "main",
  "generatedAt": "2026-07-08T05:00:00.000Z",
  "settings": { "snapshotsEnabled": true, "readOnlyMode": false },
  "finished": null,
  "snapshots": 2
}
```

`unresolved` は `open + seen + working` の件数（論理削除済みは全集計から除外）。エージェント側の作業待ちを表す。
`wontfix`（対応しない判断）と `dismissed`（AI指摘の見送り）は解決の記録ではないので**解決済みにはならず、画面では「要確認」として残る**が、
待っているのはユーザーの確認でありエージェントの作業ではないため `unresolved` には数えない（解決済みは `resolved` だけ）。
`wait-comments` の配達対象も `open`（`--resume` 時は `seen`）のみで、`working` / `wontfix` / `dismissed` は配達されない。
`finished` はレビュー終了ボタンが押された時刻（`generate` でリセット）。

### 8. 設定のデフォルト（.env）

画面の設定（歯車メニュー）の初期値は、ホームディレクトリの `~/.agent-review/.env` を置くと人ごとに変えられる。リポジトリを問わず全レビューに共通で効く。リポジトリ直下の [`.env.sample`](.env.sample) をコピーして必要な行だけ残すのが早い（`mkdir -p ~/.agent-review && cp .env.sample ~/.agent-review/.env`）。書式は `KEY=VALUE`（`#` 行コメント、値のクォート任意、`"..."` 内の `\n` は改行になる）:

```bash
# ~/.agent-review/.env
ARK_SNAPSHOTS_ENABLED=false        # 修正スナップショットを保存しない
ARK_READ_ONLY_MODE=false           # 読み取り専用モード
ARK_VIEWED_AUTO_RESET=true         # 差分変更時に Viewed を自動解除
ARK_DELIVERY_NOTE_ENABLED=true     # wait-comments 受信出力に処理指示の note を同乗（組み込み既定は false）
ARK_DELIVERY_NOTE_TEXT="修正時はテストも更新すること"  # note の本文（既定は委譲指示。空文字なら note なし）
ARK_EDITOR_URI_TEMPLATE="vscode://vscode-remote/wsl+Ubuntu{path}"  # 「VS Code で開く」ボタンのURI（組み込み既定は vscode://file{path}）
ARK_PR_PENDING_COMMENT=false       # 「PR に下書き投稿」ボタンを出す（PR/MR 登録中のみ表示。歯車メニューには無い）
ARK_INTERRUPT_INSTRUCTIONS_FILE=~/.agent-review/interrupt.md  # 中断時に wait-comments が instructions として渡す指示のファイル（既定は無し）
```

優先順位は **settings.json の明示値 > `.env` > 組み込みデフォルト**。`.env` はあくまで「初期値」で、ブラウザの歯車メニューで一度設定を変更すると全キーが `settings.json` に確定するため、以降そのブランチには `.env` の変更は反映されない（新しいブランチのレビューには反映される）。bool は `true/false/1/0` のみ有効で、それ以外の値は無視して組み込みデフォルトに落ちる。

`ARK_EDITOR_URI_TEMPLATE` は「リポジトリのファイル」見出しに並ぶ**「VS Code で開く」ボタン**（レビューページのサイドバーと `/files` ページ。ファイルごとではなくリポジトリ単位で1つ）が開く URI のテンプレートで、`{path}` がプロジェクトのルートディレクトリの絶対パスに置き換わる。既定は `vscode://file{path}`。WSL 上のリポジトリを Windows 側の VS Code で開くなら `vscode://vscode-remote/wsl+Ubuntu{path}`、Cursor なら `cursor://file{path}` のように差し替える。マシンごとのパス変換という位置づけなので、このキーだけは**ブラウザの設定パネル（歯車メニュー）からは変更できない**（`PUT /api/settings` は無視する）`.env` 専用の設定（`GET /api/status` / `GET /api/settings` のレスポンスには載る）。値がそのまま href に入るため、ブラウザ側で許可するのは `vscode:` / `vscode-insiders:` / `vscodium:` / `cursor:` / `windsurf:` のみで、それ以外のスキームならボタン自体を出さない。

`ARK_INTERRUPT_INSTRUCTIONS_FILE` は、中断（SIGTERM / SIGINT）で止められた `wait-comments` が返す `{"status":"interrupted"}` に、エージェントへの追加の指示を `instructions` として載せるための設定で、指示を書いたファイルのパスを指定する（`~/` はホームディレクトリ、相対パスは `.env` のあるディレクトリから解決する）。中断時に作業記録を残させるなど、利用者ごとの後始末をスキルを変えずに足せる。ファイル中の `${KEY}` は同じ `.env` の `KEY` の値に置き換わるので、共有の指示ファイルに端末ごとの値（URL など）を差し込める（`.env` に無い `KEY` は書いたまま残る）。ファイルは止められた時点で読むので、待機中に書き換えても次の中断から効く。キーが未設定・ファイルが無い・中身が空のときは `instructions` を付けない。設定の画面や `settings.json` とは関係しない `.env` 専用の設定。

`ARK_PR_PENDING_COMMENT`（設定キー `prPendingCommentEnabled`）は歯車メニューには出さない設定で、`.env` のほか `set-settings --pr-pending-comment`・`serve --pr-pending-comment`・`PUT /api/settings` でも ON にできる（「PR への下書き投稿依頼」参照）。

歯車メニューの「同梱する指示テキスト」の下にある**「env にも保存」ボタン**は、画面に今出ている「コメント配信時に指示（note）を同梱」の ON/OFF と指示テキストを、`ARK_DELIVERY_NOTE_ENABLED` / `ARK_DELIVERY_NOTE_TEXT` として `~/.agent-review/.env` に書き込む（`PUT /api/settings/env`。書き込み先のパスはボタンの横に出る）。歯車メニューでの変更はそのブランチの `settings.json` にしか残らないので、全ブランチの初期値にしたいときに使う。書き換えるのはこの 2 キーの行だけで、他の行・コメントはそのまま残す。同じキーが複数行あるときは有効な（後勝ちの）最後の行を書き換え、無ければ末尾に足す（ファイルが無ければ作る）。テキストは `"..."` で囲み、改行は `\n` にして書く。`.env` の書式では文字列としての `\n`（バックスラッシュ + n）を改行と区別できないため、それを含むテキストは保存せずエラーにする。書き込んだ値は、まだ歯車メニューで設定を変えていないブランチ（`settings.json` の無いブランチ）で効く。今のブランチの値はもともと画面で変えたとおりなので変わらない。`serve` の再起動は要らない（`.env` は設定を読むたびに読み直す）。

`~/.agent-review/.env` を別の仕組み（設定リポジトリのスクリプトなど）が生成している場合、このボタンで書いた値は次の生成で上書きされる。残したい値は生成元のファイルにも反映すること。

`.env` はホームディレクトリ配下の人ごとのファイルなので、リポジトリには置かない（コミットの心配も不要）。

## HTMLレビュー

diff だけでなく、エージェントが生成した実装プラン・設計書・調査結果などの任意HTMLを、ブラウザでレンダリングされた状態のまま表示してレビューできる。ユーザーは「要素単位」（要素選択モードで要素をクリック）と「テキスト範囲」（文章をドラッグ選択）でコメントでき、ドキュメント全体へのコメントも可能。コメントは既存の `comments.json` に保存され、`wait-comments` / `resolve-comment` / 返信 / 論理削除 / レビュー終了など既存フローがそのまま使える。

### CLI

```bash
# HTMLを登録（初回）・更新（同じ --document-id で再実行、revision が上がる）
agent-review-kit publish-html \
  --input ./plan.html \
  --document-id auth-plan \
  --title "認証機能の実装プラン"
# 出力: {"status":"published","documentId":"auth-plan","title":...,"revision":1,
#        "htmlFile":".../documents/auth-plan.html","url":"http://localhost:5179/doc/auth-plan"}
# url はサーバー起動中（server.json の projectDir が一致）のみ。未起動時は null

# HTML が相対パス（assets/x.png など）で参照する画像・動画も一緒に出す
agent-review-kit publish-html \
  --input ./verification-report/index.html \
  --assets ./verification-report/assets \
  --document-id e2e-report \
  --title "E2E結果"
# 出力に "assetsDir"・"assetFiles"・"assetBytes" が加わる

# 特定ドキュメントのコメントだけ待つ
agent-review-kit wait-comments --document-id auth-plan --timeout 0
# --document-id 省略時は従来どおり diff・全ドキュメントのコメントを配達
```

- `--document-id` は英数字で始まる64文字以内のスラッグ（`[A-Za-z0-9._-]`）
- `--title` 省略時: 前回のタイトル → HTML の `<title>` → ID の順で決まる
- `--assets <dir>`: ディレクトリの中身（サブディレクトリ含む）を `documents/<id>/assets/` に取り込み、`/doc/<id>/assets/<path>` で配信する。本文は `/doc/<id>/content` で配信されるので、HTML 内の相対パス `assets/x.png` がそのままこの素材を指す
  - 同じ `--document-id` で `--assets` 付きで再登録すると素材は丸ごと置き換わる。`--assets` なしで再登録したときは登録済みの素材をそのまま残す
  - 上限は HTML 本体（5MB）とは別に素材の合計 500MB。超えるとエラーになり、本文・素材とも変更しない
  - 読み込めるのは画像（`img`）と動画・音声（`video` / `audio`）。CSS・フォントは CSP で遮断される（「セキュリティ」参照）
- `publish-html` は `generate` と同様に finished マーカーをクリアする（レビュー再開）。レビュー中の再登録には `--preserve-finished` を付けると、同時にブラウザから届いた終了シグナルを消さない

### 表示・コメントUI（ブラウザ）

- レビューURL: `http://localhost:<port>/doc/<document-id>`（既存の `serve` がそのまま配信）
- 「要素を選択してコメント」ボタンで要素選択モード → 要素クリックでコメントフォーム
- 文章をドラッグ選択 → 「コメント」フローティングボタン → フォーム
- 「ドキュメント全体にコメント」も可能
- 要素選択・テキスト選択で開くフォームの「✏️ 手動修正」ボタンで、選択要素（テキスト選択の場合はそれを含む要素）のHTMLをその場で書き換えて保存済み文書に直接適用できる（`POST /api/documents/:id/edit`）。空にして保存すると要素を削除。ドキュメント全体へのコメントフォームには出ない
- 再 publish すると開いているブラウザは自動リロードし、既存コメントを CSSセレクタ → 選択テキスト+前後文脈 の順で再解決して元の位置に再表示する。再解決できないコメントは「位置を特定できないコメント」セクションに残る（消えない）
- 返信・Resolve・削除・修正依頼・レビュー終了・設定は diff レビューと共通

### コメントデータ（wait-comments が返す形）

HTMLレビューのコメントは `file` / `side` / 行番号 が全て `null` で、代わりに:

```json
{
  "documentId": "auth-plan",
  "htmlTarget": {
    "kind": "element" | "text",
    "selector": "main > section:nth-of-type(2) > h2",
    "tag": "h2",
    "label": "h2 「認証フロー」",
    "elementText": "（要素コメント時: 要素の先頭テキスト）",
    "selectedText": "（テキスト範囲コメント時: 選択された文字列）",
    "contextBefore": "（選択の直前の文脈）",
    "contextAfter": "（選択の直後の文脈）"
  }
}
```

`htmlTarget` が `null` のものはドキュメント全体へのコメント。

### セキュリティ

登録したHTMLは**加工せずそのまま保存**し、表示時の安全性はブラウザ側で担保する。登録元はユーザー自身のエージェントが生成した計画・テスト結果などのHTMLであることを前提とし、HTMLの中身（外部リンク等）にはツールは関与しない。エージェント生成HTML内のスクリプトが実行されないことは、次の2点で保証される:

1. 本文は `/doc/<id>/content` から `Content-Security-Policy: default-src 'none'; img-src data: 'self'; media-src data: 'self'; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'` 付きで配信され、**スクリプト実行・外部通信・フォーム送信が遮断される**（インラインCSS、`data:` URI 画像/動画、同じサーバーが配信する画像/動画（`--assets` の素材）だけが有効）
2. レビュー画面は本文を iframe 内にレンダリングし、コメントUIは親ページ側で動く（本文からコメント機構やレビューデータには触れられない）

このため、外部リソース（CDN画像・外部CSS・Webフォント等）に依存するHTMLはブラウザがそれらの読み込みを遮断する。埋め込んだ状態でそのまま表示させたい要素は、自己完結（インラインCSS、`data:` URI 画像）で生成するか、画像・動画は `--assets` で一緒に取り込んで相対パスで参照すること。

`--assets` の素材の配信（`/doc/<id>/assets/<path>`）は次のとおり:

- パスはセグメントごとにデコードし、`.`・`..`・区切り文字（`%2F`・`\`）を含むものを拒否したうえで、実パスが素材ディレクトリの中にあることを確かめる（パストラバーサルや symlink で外のファイルは読めない）
- Content-Type は拡張子から決め（`nosniff`）、未知の拡張子は `application/octet-stream`。SVG は `image/svg+xml`
- 素材のレスポンスにも `default-src 'none'; sandbox` の CSP を付けるため、SVG 等をタブで直接開いてもスクリプトは動かない

### データ配置

```
.agent-review/branches/<ブランチ>/documents/
  index.json          # {documents:[{id,title,revision,createdAt,updatedAt}]}
  <document-id>.html  # 登録した本文そのまま（表示時に no-script CSP で保護）
  <document-id>/assets/  # publish-html --assets で取り込んだ素材（再登録で置き換え）
```

## コメントのデータ形式

`.agent-review/branches/<ブランチ名>/comments.json`:

```json
{
  "comments": [
    {
      "id": "comment_xxx",
      "file": "src/example.ts",
      "side": "new",
      "startLine": 10,
      "endLine": 15,
      "startDiffLine": 120,
      "endDiffLine": 125,
      "body": "ここはnullチェックが必要では？",
      "code": {
        "before": ["function load(id) {", "  const row = find(id);"],
        "lines": ["  return row.name;"],
        "after": ["}", ""]
      },
      "status": "fixed",
      "createdAt": "2026-07-08T05:00:00.000Z",
      "updatedAt": "2026-07-08T05:10:00.000Z",
      "agentResponse": {
        "message": "nullチェックを追加しました",
        "updatedAt": "2026-07-08T05:10:00.000Z"
      }
    }
  ]
}
```

- `side`: `new` = 変更後の行、`old` = 変更前（削除側）の行
- `startLine` / `endLine`: 対象ファイル内の行番号（範囲コメント対応）
- `startDiffLine` / `endDiffLine`: `git diff` 出力上の行番号（差分内の位置の一意な参照）
- **全体コメント**（レビュー全体への指摘・質問）は `file` / `side` / `startLine` / `endLine` / `startDiffLine` / `endDiffLine` がすべて `null`。`body` のみを持ち、画面上部の「全体コメント」セクションに表示される。
- **ファイル全体コメント**は `file` だけを持ち、`side` と各行番号が `null`。行アンカーが無いので差分表の中には入らず、そのファイルの帯の直下に表示される（サイドバーの表示は `パス 全体`）。
- `parentId`: 返信元コメントの `id`（省略または `null` はトップレベルコメント）。返信のアンカーは親からコピーされ、`parentId` は常にトップレベルの親を指す（スレッドは1段ネスト）。返信は画面上で親コメントの直下にネスト表示される。
- `snapshotAnchor`: 修正差分ページ（`/snapshot/<id>`）で書かれた返信だけが持つ、そのページ上の位置 `{ "snapshotId": "snap_xxx", "file": "src/example.ts", "side": "new", "startLine": 10, "endLine": 12 }`。返信のアンカー（`file` / `side` / 各行番号）は従来どおり親からのコピーなので、修正差分ページ上の場所はこちらを見る。行番号はそのスナップショットの patch 上のもので、現在のファイルとはずれていることがある。差分ページはこの `snapshotId` が自分の id と一致するコメントを該当行の下に表示する。返信でない（`parentId` の無い）コメントには付けられない（400）。
- `intent`: コメント投稿時にユーザーが選んだ種別。`fix`（修正依頼）/ `question`（質問 = 回答のみで**コードを変更させない**）。省略時は未指定で、エージェントが本文から判断する（従来の挙動）。`question` は `readOnlyMode` のコメント単位版で、エージェントに修正させない強制自体はスキル側の運用ルールで行う。読み取り専用モード中の投稿は `question` に固定される。画面ではコメントカードに「質問」バッジが付く。
- `code`: コメントを書いた時点のコードのスナップショット。`lines` がコメント対象の行、`before` / `after` はその前後の連続する最大5行（画面に出ていた範囲まで）。行番号はコメントの `startLine` / `endLine` から辿れる（`before` は `startLine - 1` で終わり、`after` は `endLine + 1` から始まる）。**修正が進むと `startLine`〜`endLine` は現在のファイルの別の場所を指すようになるが、`code` は当時のまま変化しない** — 画面ではコメントカードの折りたたみ「コメント当時のコード」として表示される。行コメント以外（全体コメント・ドキュメントコメント）と、差分に描画されていない行へのコメントでは省略される。
- `code.tokens`: 上のスナップショットの Shiki ハイライト。`before` + `lines` + `after` を連結したものと平行に、1行1エントリのトークン配列（`fences` と同じ `{ "t": トークン文字列, "s": インラインスタイル }` の形）。ブラウザに Shiki を持ち込まないためにサーバー側で焼き込んでいる（`CommentFences` と同じ方式）。素のテキストが常に正で、**トークンを連結して元の行と一致しない行は素のテキスト表示に落ちる**ので、`comments.json` を手で書き換えても「保存内容と違うコードが色付きで表示される」ことはない。`wait-comments` の配達時にはこのフィールドだけが落とされる（色情報はエージェントの役に立たず、コードそのものの数倍のコンテキストを食うため。落とすのは stdout 用のコピーで、`comments.json` は書き換えない）。
- `images`: ユーザーがフォームにペーストした添付画像の id 配列（実体はブランチの `images/<id>` にファイル保存、画面は `/api/images/<id>` で表示）。`wait-comments` の配達時は絶対パスの `imagePaths` に差し替えられる（comments.json 上は `images` のまま）。
- `author`: `user`（省略時のデフォルト） / `agent`（`add-comment` で投稿された AI 指摘と、`resolve-comment` が追加した返信）。`agent` のコメントは `wait-comments` に配達されない。
- `deleted`: 論理削除フラグ。`true` のコメントは画面・集計・配達すべてから除外される（データは残る）。
- `manualEdit`: 手動修正（`POST /api/edit`）の自動記録フラグ。`true` のコメントは通知専用で、**画面・集計（未解決数など）には一切出ない**が、`wait-comments` の配達には含まれる（エージェントに「ファイルが手で変わった」ことを伝えるため）。
- `agentResponse.snapshot` / `agentResponse.commit`: 返信に添えられた差分ページ（`/snapshot/<id>` / `/commit/<sha>`）への参照。

## 例: 一連の流れ（CLI直接）

```bash
cd my-project
vim src/example.ts                          # 何か修正する

agent-review-kit generate
agent-review-kit serve &                    # 手動操作例。エージェントは追跡可能なbackground sessionを使う
agent-review-kit wait-comments --timeout 0 --resume  # 初回待機。コメントを書くと返る
# → {"status":"received","comments":[{"id":"comment_abc", ...}]}

# 修正して…
agent-review-kit resolve-comment comment_abc --status fixed --message "対応しました"
agent-review-kit generate --preserve-finished  # HTMLを更新（ブラウザは自動リロード）
agent-review-kit status
# ブラウザの「レビュー終了」を押す（または POST /api/finish）
```

## review-hub（統合レビューシェル）

`hub/` は、計画・差分レビュー・E2E 計画・E2E 結果などを 1 つのブラウザページにタブで並べる付属ツール。agent-review-kit のページを iframe で埋め込み、タブごとの承認ボタン（計画承認・E2E 実行承認・PR 作成承認など）を ark のコメント（`【承認】`）として `wait-comments` でエージェントに届ける。agent-review-kit 本体には手を入れず、`.agent-review/server.json` と `/api/status`・`/api/comments`（承認コメントの投稿を含む）だけを使う。

- Node.js 標準ライブラリのみで、ビルドは不要（`node hub/bin/review-hub.js serve`）
- 状態は `~/.review-hub/` に置き、対象リポジトリには書かない
- CLI と HTTP API は [`hub/README.md`](hub/README.md)、エージェント向けの手順は同梱の Skill（`skills/my-review-hub/SKILL.md`）にある。Skill は `my-interactive-review` と同じ方法でリンクする

## 開発

```bash
npm run dev -- generate        # tsx で src/cli.ts を直接実行
npm run typecheck              # 型チェック
npm run lint                   # ESLint
npm run build                  # dist/ にビルド（server + client。style.css のコピーを含む）
```

## 制約・注意

- サーバーは localhost 向けのローカル開発ツールであり、認証はない（127.0.0.1 に bind）。外部公開しないこと。
- 差分を再生成して行がずれたコメントは、画面下部の「現在の差分に位置づけできないコメント」に退避表示される。
- レビューデータはブランチ単位。ブランチを切り替えたら `generate` を再実行してレビューHTMLも切り替える。
- ツール本体を更新した後は、進行中レビューなら `generate --preserve-finished` を再実行する（`.agent-review/` の `client/*.js` / `style.css` は generate 時にコピーされるため）。

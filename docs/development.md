# 開発ガイド

Miruneをフォークして改変・開発するための情報を記載する。アーキテクチャの概要は[アーキテクチャ](architecture.md)、設計の詳細と判断の理由は[設計](design/)を参照する。

## 開発環境

- Node.js 22
- pnpm（`corepack enable`で有効化）
- Docker（結合テストとイメージのビルド）
- python3（venvを使える形）：webの`pnpm dev`と`pnpm build`が、字幕の字体を取得して変換するために使用する（初回のみ。ネットワークも必要）

## コマンド

```sh
corepack enable
pnpm install
pnpm lint              # ESLint と Prettier
pnpm typecheck         # tsc（strict）
pnpm test:unit         # 単体テスト
pnpm test:integration  # 結合テスト（Postgres と Redis を testcontainers で起動）
```

## ローカルでの起動（web）

1. PostgresとRedisを準備する
2. 環境変数を設定する：`DATABASE_URL`、`REDIS_URL`、`MIRAKC_A_URL`（ログインがないため、開発用のログイン名は不要である）
3. マイグレーションを適用する：`packages/shared`の`build:migrate`で生成した`dist/migrate/migrate.mjs`を実行する
4. `apps/web`で`pnpm dev`を実行する（初回は、字幕の字体を固定したURLから取得してwoff2に変換する。生成物は`apps/web/src/fonts/rounded-mplus-1m-arib.woff2`で、コミットしない。版を変えたときは削除して作り直す。lint・型チェック・試験には不要である）

## テストとCI

| 種類 | 道具 | 内容 |
| --- | --- | --- |
| 単体テスト | Vitest | 純粋関数（`packages/shared/src/domain`）、mirakcの設定の生成（スナップショット）、外部コマンドの引数の組み立て、TSの検査 |
| 結合テスト | Vitest＋testcontainers | Postgres・Redisを使用する処理。mirakcはHTTPのモック（records APIとSSEを再生） |
| CI | GitLab CI | lint、typecheck、単体テスト、結合テスト（Postgres・Redisはservicesで起動）、生成物の確認（ライセンス文、マイグレーション）、webとworkerのビルド。イメージのビルド（kaniko）は、Dockerfileや依存が変わったMRと、週1回のスケジュールのみ。文書のみの変更では、lintのみ。タグでは試験を流し直さず、リリースの確認と作成のみ |

本物のプロセスを起動する試験（`apps/worker`のfake-binを使用するもの、`deploy/*`のシェル）は、CIのランナーが混雑すると数十倍遅くなる。時間切れの上限（試験とbeforeAllなどの準備）は、`vitest.config.ts`で30秒に設定してある。個別の試験で上限を延長するときは、本物のプロセスを待つ理由をコメントに記載する。

検索の性能の試験（`apps/web/src/lib/search-perf.integration.test.ts`。約690万行を作成するため、9分ほどかかる）は、CIでは別のジョブ`search-perf`に分割し、毎回は実行しない。実行するのは次のときである。失敗した場合は、パイプラインも失敗する。

- MRで、検索・字幕・音声・DBのスキーマ・マイグレーションのいずれかが変更されたとき（対象は`.gitlab-ci.yml`の`search-perf`のrulesに記載してある）
- スケジュールのパイプライン

スケジュールは、GitLabの画面で作成する（CI/CD → スケジュール → 新しいスケジュール。ブランチは`main`、間隔は週1回の夜間など。例：`0 3 * * 0`）。手元では`pnpm test:search-perf`で実行できる（`pnpm test:integration`は従来どおりこれも含む）。

lintのCIは`pnpm lint:ci`で、eslintとprettierのキャッシュ（`.cache/`）をGitLabのcacheに保存して使用する。手元の`pnpm lint`に変更はない。

CIでは`MIRUNE_TEST_DATABASE_URL`と`MIRUNE_TEST_REDIS_URL`を設定し、testcontainersの代わりに共有のPostgres・Redisを使用する（`packages/shared/src/testing`）。手元で`pnpm test:integration`を実行するときは、vitestのglobalSetup（`packages/shared/src/testing/global-setup.ts`）がコンテナを1組のみ起動する。その接続先を同じ環境変数に設定し、すべての試験で共用する（ファイルごとに起動すると、testcontainersの30秒の待ちを超えて失敗することがある）。

## 拡張ポイント

| 対象 | 場所 | 備考 |
| --- | --- | --- |
| 変換の設定（画質、デインターレース、フレームレート） | `packages/shared/src/domain`、`apps/worker/src/adapters/encoders/nvencc.ts` | 変換の可否と画質は純粋関数で決定し、NVEncCの引数は`adapters`で組み立てる |
| エンコーダーの追加（QSV、AMD） | `apps/worker/src/adapters/encoders/` | `VideoEncoder`のインターフェースに合わせて追加する |
| チューナー・受信の設定 | `packages/shared/src/mirakc` | mirakcの設定ファイルはアプリが生成する。手書きの設定ファイルは配置しない |
| 画面 | `apps/web/src/components`、`apps/web/src/styles/tokens.css` | 色・文字・余白はデザイントークンで管理する。文言の決まりは[ui-wording.md](design/ui-wording.md) |
| 通知 | `apps/worker/src/roles/coordinator` | 現在はDiscordのWebhook。通知の種類と文言の決まりに合わせて追加する |
| DBのスキーマ | `packages/shared/src/db` | Drizzle。スキーマを変更したら`pnpm --filter @mirune/shared db:generate`でマイグレーションを生成する。**追加の変更を先に行い、削除と意味の変更は次のバージョンで行う**（更新の間、古いプログラムが新しい表で動作するため。[マイグレーションの決まり](#マイグレーションの決まり)、`docs/design/skeleton.md` §3.1） |

## mirakcのAPIの型

mirakcのWeb APIの型は、固定したmirakc（`deploy/mirakc/Dockerfile`の`FROM mirakc/mirakc`）のOpenAPIから生成する。呼び出しは`openapi-fetch`で、応答の形の検査は`schema.ts`のzodが行う。

- mirakcのイメージを更新したら、`pnpm --filter @mirune/shared mirakc:openapi`でOpenAPI（`packages/shared/src/mirakc/openapi.json`）を再取得し（dockerを使用する）、`pnpm --filter @mirune/shared mirakc:types`で型（`openapi-types.d.ts`）を再生成する
- mirakc 3.4.92のOpenAPIにはtimeshiftと録画予約のパスが記載されていないため、`api-paths.ts`に同じ形で記述してある。記載されるようになったら、そこから削除する

## マイグレーションの決まり

更新の手順（`deploy/update/update.sh`）は、マイグレーションを適用したあと、変換の完了を待つ間（最大60分）、古いweb・workerを動作させたままにする。そのため、マイグレーションは次の決まりで記述する。

- **追加が先、削除は次のバージョン**：表・列・索引は追加する。列の削除、`not null`への変更、一意の制約の変更、意味の変更は、古いプログラムが動作しなくなるため、次のバージョンのマイグレーションで行う
- **追加する列は、このバージョンではnull可にする**：古いworkerは新しい列を認識しないため、その列を空のまま行を挿入する。空の行は、新しいcoordinatorが起動時と突き合わせのたびに補完する（番組の番号と録画では`repairProgramIdentity`を使用した。何度呼び出しても同じ結果にする）。`not null`にするのは、補正の道具を削除するのと同じ次のバージョンである。古い列を削除するときは、さらにその前に、新しいコードがその列の使用を停止するバージョンを挟む（古い列は、ひとつ前のバージョンが更新の間に読み書きするため）。削除する列は、削除する1つ前のバージョンでschemaから定義を削除する（全列を読み込む書き方では、残った定義から列を読み込むため）
- **既存の行は移行する**：追加した列と表は、同じマイグレーションの中で既存の行から補完する。番号の振り直しなど、ほかの表が参照している値は変更しない
- **データを移行するマイグレーションでは、1つのトランザクションの中で、データを挿入したあとに制約と索引を追加する**。手動で記述するときは、`drizzle-kit generate`が出力した構造のSQLを基にして、データの手順を追加する（スナップショットとの差分を残さない）
- **試験**：ひとつ前まで適用したDBに現在の形の行を挿入してから適用する結合試験を作成する（`packages/shared/src/db/migration-0032.integration.test.ts`が例）。行の数、空の列がないこと、番号が変わらないことを確認する。後続のマイグレーションが増えても確認できるよう、適用する範囲は`runMigrationsThrough`（`migration-test-helpers.ts`）で、その試験のマイグレーションまでにする
- **時間を計測する**：行の多い表を対象にするときは、100万行で計測して記録する（番組100万行・録画15万行で約30秒だった例がある）
- **切り戻しは、更新の前のDBの控え**から復元する（更新の手順が`db-migrate`の直前に取得する）。追加のみの間は、イメージの切り戻しのみでもよい

## 開発の方針

- TypeScriptはstrict。lintと型チェックが通らない変更はコミットしない
- 外部コマンド（mirakc API、tsreplace、エンコーダー、ffmpeg）の呼び出しは`apps/worker/src/adapters`に集約し、パスやコマンドをOSに依存させない
- mirakcの設定ファイルはアプリが生成する。手書きの設定ファイルをリポジトリに配置しない
- 秘密情報（B-CAS関連、トークン）と個人情報をリポジトリに含めない
- 放送のTSをテストの素材に含めない（著作物のため）。テスト用のTSは生成する
- 画面の文言は利用者の言葉で記述し、内部用語（ring、TS、HEVC、mirakcなど）を表示しない（[ui-wording.md](design/ui-wording.md)）
- コメントはTSDocの形式で記述する（次の「コメントの書き方」）

## コメントの書き方

コメントは[TSDoc](https://tsdoc.org/)（`/** */`）で記述する。エディターのホバーに表示され、TypeDocでHTMLにもできる。

### 共通

- 日本語のである調で記述する。技術用語（ジョブ、キュー、ワーカー、セグメントなど）は和訳せず、英語・カタカナのまま使う。日本語と英数字の間に空白を入れない
- 記述するのは「何をするか」と「理由」のみ。日付、決定の経緯、以前の実装、案の名前は記述しない（コミットのメッセージと設計の文書に記述する）
- 1文目は要約にする。続けて説明を記述するときは空行を挟む
- 型は記述しない（`@param {string} path`とはせず、`@param path`とする）。型はTypeScriptのシグネチャで示す
- 設計の文書は`@see docs/design/○○.md §n`で参照する。「設計 §n」のように文書名を省略しない

### ファイルの先頭

テスト以外のすべてのソースファイルの先頭（importと`'use client'`より前）に、`@module`を付けたコメントを置く。

```ts
/**
 * このファイルの役割の要約。
 *
 * 呼び出す側と、触れるもの（DB、Redis、mirakc、ファイルシステム）。守る前提。
 *
 * @see docs/design/○○.md §n
 * @module
 */
```

要約には、種類に応じて次を記述する。

| 種類 | 要約に記述すること |
|---|---|
| API route | メソッドとパス（`POST /api/…`）、呼び出せる人（管理者のみか、標準ユーザーも呼び出せるか） |
| ジョブ・ロール | キューの名前、ペイロードのスキーマ、ジョブを積む側 |
| アダプタ | 呼び出す外部コマンド |
| CLI | コマンドの書き方（`@example`） |
| DBのスキーマ | テーブルのまとまり |
| 画面（page） | URLと画面の名前 |

### exportするもの

| 対象 | 記述すること |
|---|---|
| 関数・メソッド | 要約。**すべての引数に`@param`**、戻り値が`void`以外なら`@returns`、投げる例外に`@throws`。副作用（書き込むファイル、出すシグナル）は本文に記述する |
| クラス | 要約。何を表すか、いつ作るか |
| Reactの部品 | 要約（何を表示するか、どの画面で使うか）。propsは、propsの型のメンバーに`/** */`で記述する（`@param`は使わない） |
| API routeのハンドラー | 要約と、`@returns`に応答のステータスと本文の一覧 |
| 型・インターフェース | 要約。メンバーには、単位、`null`・`undefined`の意味、形式など、名前と型だけでは決まらないことを記述する |
| Zodのスキーマ | スキーマの定数に要約。`z.infer`の型エイリアスには不要 |
| DBのテーブル | 1行が何を表すか、誰が書き込み、いつ消すか。列には単位・`null`の意味・形式を記述する |
| 定数 | 何の値か。単位と、その値にした理由 |
| 画面の文言のファイル（`*-messages.ts`） | ファイルの先頭に、どの画面・どの場面の文言かをまとめて記述する。値が文言そのものである文字列の定数には、個々の`/** */`を求めない（文言を作る関数・型・オブジェクトの定数には記述する） |

- `@param`は、名前と型で意味が明らかに見える引数にも記述する。一部の引数だけに説明があると、記述のない引数の意味を取り違えやすいため
- 引数がオブジェクトのときは、`@param input`で全体を説明し、各項目はオブジェクトの型のメンバーに記述する
- exportしない関数でも、`/** */`を書くときは同じく`@param`と`@returns`を記述する。理由がコードから読み取れるものには書かなくてよい
- 行コメント（`//`）には、コードから読み取れない理由を記述する

### タグ

| タグ | 使う場面 |
|---|---|
| `@module` | ファイルの先頭 |
| `@param`・`@returns` | 関数・メソッド |
| `@throws` | 投げる例外。例外のクラスは`{@link CmJobFailed}`のように示す |
| `@see` | 設計の文書の節、関係する関数 |
| `@example` | 文字列の形式を作る・読む関数（キー、ファイル名、コマンドラインの組み立て） |
| `@deprecated` | 互換のためだけに残しているもの |
| `{@link 名前}` | 本文の中で、ほかの関数・型を示すとき |

`@author`、`@since`、`@version`は使わない（gitの履歴で分かるため）。

### lint

`eslint-plugin-jsdoc`で、ファイルの先頭の`@module`、exportの`/** */`、`@param`・`@returns`・`@throws`の不足、型の記述を検査する。対象はリポジトリのすべての`.ts`・`.tsx`で、テスト、テスト用の補助、ツールの設定ファイル（`*.config.ts`）は除く（ルートの`eslint.config.mjs`の`tsdocRules`）。画面の文言のファイルには、`apps/web/eslint.config.mjs`で`tsdocMessageRules`を重ねる。新しく作るファイルも、この決まりで記述する。

## リリースの手順

- バージョンの名前は`v<大>.<中>.<小>`。リリースのMR（`chore(release)`）で、`package.json`と`CHANGELOG.md`のバージョンを更新する。
- 手順書（`docs/runbook/install.md`、`docs/runbook/install-windows.md`）に記載したバージョンの名前（例`v0.9.0`）は、**リリースのMRで、タグを打つのと同時に**更新する。タグを打つより先に更新すると、手順書どおりに`git clone --branch`しても、存在しないタグで失敗する。

### タグからリリースの公開まで

公開の場所はGitHubのリリースである（`docs/design/release-update.md` §4）。GitLabで運用する場合は、GitLab CIが同じ成果物でGitLabのリリースを作成する。

1. リリースのMRで版を上げる。`package.json`の`version`と、`CHANGELOG.md`の`## v<版>（日付）`の節を更新する。更新の前に読む事項は、節の中の小見出し「更新時の注意事項」に記載する（目録の`beforeUpdate`になる）。画面からの更新を受け付ける最も古い版を変える場合は、`scripts/release.config.json`の`minUpdateFrom`も更新する。
2. MRをマージしたあと、`main`のCIが成功したコミットに`v<版>`のタグを打ってpushする。
3. GitHubでは、GitHub Actions（`.github/workflows/release.yml`）が確認と成果物の作成を行い、リリースを公開する。GitHub ActionsはCIの結果を待たないため、タグはCIが成功したコミットに打つ。
4. GitLabでは、GitLab CIが確認（`release-check`）を行い、成功すると、成果物を汎用パッケージレジストリにアップロードしてリリースを作成する。タグでは試験とイメージのビルドを流し直さない。代わりに`release-check`が、タグのコミットが`main`に入っていて、そのコミットの`main`のCIが通っていることを確かめる（`scripts/ci-tag-on-main.sh`。ジョブのトークンでパイプラインのAPIを読めないGitLabでは、`main`に入っていることのみ）。

成果物は`scripts/release-assets.sh`が作成する（ソースのtar.gzとZIP、目録`release.json`、`SHA256SUMS`）。手元で確認するときは、タグを打ったあとに次を実行する（置き場の名前は環境変数で渡す）。

```sh
GITHUB_REPOSITORY='<所有者>/<リポジトリ>' scripts/release-assets.sh --dry-run v<版>
```

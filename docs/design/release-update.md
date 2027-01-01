# リリースと更新（バージョン、新しいバージョンの通知、画面からの更新）の設計

バージョンを付けたリリース、新しいバージョンの通知、画面からの更新の設計。選択肢のある事項の決定と理由は§14にまとめる。

起点は`docs/design/installer.md`のI14・I16、§1.2（公開後の形）、§5（更新コマンドとのつながり）と、`docs/design/disk-wizard.md`のK2（rootの権限が要る作業は`guard`に追加する）。

## 0. 前提とする方針

| # | 方針 |
| --- | --- |
| R1 | 公開のリリースは**GitHub**で行う。GitLabのリリースからも更新できる |
| R2 | 新しいバージョンを確かめる先・取得する先は、差し替えられる形にする。GitHubのリポジトリ名とURL、GitLabのホスト名とプロジェクトのパスは、リポジトリに記載せず、設定（`.env`など）で渡す |
| R3 | 全録を、利用者の同意なく止めない。全録の再作成が必要な更新は、中断する長さの見込みを表示して確認を求める |

## 1. 決定事項（設計）

| # | 決定 | 理由 |
| --- | --- | --- |
| U1 | バージョンの名前は`vMAJOR.MINOR.PATCH`のタグ。木の中の正は、ルートの`package.json`の`version`。CIは、タグと`package.json`と`CHANGELOG.md`の見出しが一致しないタグを失敗にする | 正を2つにしない |
| U2 | **表示用のバージョンと、イメージのタグを別の変数にする**。表示用は`MIRUNE_APP_VERSION`（更新コマンドが`app_version`（§3.1）で決定し、buildの引数`MIRUNE_VERSION`として渡す）。`compose.yml`の`image:`の`${MIRUNE_VERSION:-dev}`は、イメージのタグのままにし、その場でbuildする配り方では**空のまま**にする | `image:`の文字列はComposeの`config-hash`に含まれる。バージョンごとにタグを変えると、`mirakc-a`の「定義が変更されています」が毎回出て、更新のたびに全録の再作成の確認になる（§3.2） |
| U3 | バージョンを焼き込むのは**webとworkerのイメージのみ**。mirakc・guard・asrには焼き込まない | mirakcに`ENV`を足すと、イメージの指紋（`image_fingerprint`）がバージョンごとに変わり、全録の再作成の判定に掛かる。mirakc・guard・asrの同一性は、従来どおり`mirune.build-hash`で見る |
| U4 | リリースの成果物は、**ソースのtar.gz、Windows用のZIP、`release.json`（目録）、`SHA256SUMS`**の4つ。イメージは成果物に含めない（§14のQ3） | その場でbuildする配り方のまま、バージョンを付けて配れる。ZIPから入れた環境の更新も同じ成果物で行える |
| U5 | 確かめる先は`ReleaseSource`（GitHub Releases・GitLab Releases）の差し替え。種類・リポジトリ・ホスト・トークンは`deploy/.env`（`MIRUNE_RELEASE_*`）。1つの環境が見る先は1つ | R2。バージョンの比較を、1つの系列の中で完結させる |
| U6 | 新しいバージョンの確認は**coordinator**の定期のジョブ（キュー`release`、`release-check`）。結果は`settings`の`release.latest`。表を増やさない | 外へ出る通信は、今もworker（coordinator）が受け持つ。webは配信のみ |
| U7 | ホームの知らせは、異常の赤い1行とは**別の扱い**にする（`role="status"`、赤を使用しない、ベルの赤い丸を付けない、管理者のみ）。「確認しました」の記録の置き場（`users.dismissed_status_alerts`）とAPIは共用する | 新しいバージョンは異常ではない。`home.md` §3は、赤い1行とベルの印を「見逃すと困る異常」に充てている |
| U8 | 画面からの更新の実行役は、**`guard`が起動する使い捨ての特権コンテナ**（`disk-wizard.md` K2と同じ形）。受け渡しは`setup_tasks`（種類`update-plan`・`update-apply`・`update-rollback`）。待ち受けのポートもホストのsystemdの部品も追加しない | `disk-wizard.md` K2と、`installer.md` §17.4.1（systemdからguardへ）の形に合わせる。WSL2でも同じ形で動作する |
| U9 | 特権コンテナは、ホストの名前空間に入り（`nsenter`）、**ホストの`deploy/update/`のスクリプトを、ホストのdockerで**実行する。手順は`update.sh`そのもの（バックアップ、変換の待機、全録は再作成しない、最後の確認） | 端末で実行する更新と、画面からの更新を、1つの実装にする。Composeの相対パス（buildのコンテキスト、`guard`の`.`のバインド）が、ホストのパスのまま解決される |
| U10 | ソースの取得と置き換えは、スクリプト`deploy/update/self-update.sh`が行い、そのあと**新しい木の`update.sh`**を実行する。端末からも同じコマンドで使用できる | 取得（git・tar）と、コンテナの置き換え（`update.sh`）を分ける。古いバージョンに残る部分を最小にする |
| U11 | 進み具合は、実行役が`setup_tasks.progress`に書く（postgresのコンテナの`psql`）。webが置き換わる間は、**開いたままの画面**が「再起動中」を表示して取り直しを続ける | webが停止している間も、postgresは動作している。新しい待ち受け（別のポートの状態のページ）は作らない |
| U12 | 復元（元のバージョンへ戻す）のために、更新の前の状態（ソースの位置、イメージのIDとタグの対応、バックアップの名前、マイグレーションの数）を`deploy/.update-state/previous-release`に記録する。マイグレーションを適用した更新の復元は、直前のバックアップからデータベースを戻す | マイグレーションは前進のみ（`skeleton.md` §3.1）。今の`previous-images`はIDのみで、タグを付け直せない |
| U13 | 更新の全体で`BUILDX_CONFIG`を`deploy/.update-state/buildx`に向ける。画面からの更新はrootで動作し、終わりに`deploy/.update-state`とソースの木の所有者を、`deploy/`の所有者に戻す。`update.sh`も、rootで実行したときは、今のリリースのソース（`.install-state/release-files`のパスと、そこまでのディレクトリ）の所有者を戻す（rootの持ち物で残ったソースは、次の画面からの更新で直る） | `~/.docker/buildx/.lock`の所有者に依存しない。端末から一般の利用者で実行する更新を壊さない |
| U14 | チューナーPC・追加の変換マシン・Windows側のファイルは、**録画サーバーの画面から置き換えない**。要否を画面に表示し、そのマシンで実行するコマンドを案内する。コマンドは同じ`self-update.sh` | 録画サーバーからほかのマシンを操作する経路（SSH、常駐の役）を増やさない。チューナーPCのmirakcの再作成は、その局の全録を中断させるため、そのマシンで確認して行う（R3） |

## 2. 範囲

作るもの：

1. バージョンの焼き込みと表示（`GET /api/version`、設定の画面、マシンの一覧）
2. タグからリリースを作成するCI（GitLab、GitHub）と、リリースの成果物
3. 新しいバージョンの定期の確認と、設定・ホームでの知らせ
4. ソースの取得から置き換えまでを1本で行う更新コマンド（`self-update.sh`。ZIPから入れた環境を含む）
5. 画面からの更新（管理者のみ）と、進み具合の表示、失敗時の復元
6. チューナーPC、Windows（WSL2）の更新の流れ

作らないもの：

- 録画サーバーの画面から、ほかのマシン（チューナーPC、追加の変換マシン）を更新する経路
- 成果物の署名の検証（`SHA256SUMS`の照合のみ。署名は§16）
- 既定での自動の更新（§14のQ4）
- DockerやOS、ドライバーの更新

## 3. バージョン

### 3.1 名前と正

- タグは`v0.12.0`の形。木の中の正はルートの`package.json`の`version`（`0.12.0`）。
- 表示用の文字列（`appVersion`）は、`deploy/update/lib.sh`の関数`app_version`が決める。
  - リリースの成果物から入れた木（`deploy/RELEASE`がある。§4.2）：`0.12.0`
  - gitの木で、`HEAD`がタグ`v<package.jsonのversion>`と一致する：`0.12.0`
  - それ以外（開発の木、タグのあとにコミットがある、変更がある）：`0.12.0-dev+<コミットの短い名前>`（変更があれば末尾に`.dirty`）
    - コミットは`HEAD`ではなく、webとworkerのイメージの入力（`lib.sh`の共通・web・workerの指紋のパスの和。指紋と同じく試験は除く）を最後に変更したもの。`.dirty`も、入力のパスに変更があるときだけ付ける。文書のみのコミットでバージョンが変わると、webとworkerが置き換わり、更新が変換の完了を待機するため。
  - gitの木でなく`deploy/RELEASE`もない（または`git`がない）：`0.12.0-dev`
- `.install-state/version`（I16の`git describe`）は、`app_version`の値に置き換える。`update.sh`も、更新の完了後に書き直す（`.install-state`があるとき）。

### 3.2 イメージへの焼き込み（`ARG MIRUNE_VERSION` → `ENV`）

- `deploy/web/Dockerfile`と`deploy/worker/Dockerfile`の**末尾**（`MIRUNE_BUILD_HASH`の`LABEL`の前）に、`ARG MIRUNE_VERSION=dev`と`ENV MIRUNE_VERSION=$MIRUNE_VERSION`を置く。末尾に置くので、ほかの層のキャッシュを壊さない。
- `compose.yml`のweb・workerの`build.args`に`MIRUNE_VERSION: ${MIRUNE_APP_VERSION:-dev}`を追加する。同じイメージを使用する`db-migrate`・`admin`・`reset`には`build`の定義がないので、追加しない（イメージの`ENV`を引き継ぐ）。`build`の定義は`config-hash`に含まれないので、どのサービスの定義のハッシュも変わらない。置き換わるのは、イメージが変わるため。
- `update.sh`と`install.sh`は、buildの前に`MIRUNE_APP_VERSION=$(app_version)`をexportする。`web_build_hash`・`worker_build_hash`の入力にもこの値を含める（入力の指紋が同じでもバージョンが変われば、最後の層のみを作成する。含めないと、作成をスキップして古いバージョンを表示し続ける）。
- **含意**：バージョンが変わる更新では、webとworkerは必ず置き換わる（workerは変換の完了を待機する）。同じバージョンのまま再実行した更新は、従来どおり何も置き換えない。
- **`.env`に`MIRUNE_VERSION`を書かない**（その場でbuildする配り方）。`compose.yml`の`image:`がこの名前をタグに使用しているため、書くとすべてのサービスのタグが変わり、`mirakc-a`の定義が変わったと判定される。インストーラーと`self-update.sh`は、`.env`に`MIRUNE_VERSION=`の行があり`MIRUNE_IMAGE_PREFIX`が空なら、警告して更新を中止する。

### 3.3 `GET /api/version`

`apps/web/src/app/api/version/route.ts`が返す。`build`は画面の自動の再読み込み用（`pwa.md` §4.1）。

- 応答：`{ build, version }`。`version`は`process.env.MIRUNE_VERSION ?? 'dev'`（`apps/web/src/lib/app-version.ts`の`APP_VERSION`）。
- 呼び出せるのは（LANとTailscaleから開けるすべての端末。ユーザーの選択は不要）。`build`は（buildのたびに変わる印。同じバージョンの作り直しでも変わる）。

### 3.4 表示

- **設定の「状態」の区画**に、画面「Miruneの更新」（`/settings/update`。管理者のみ）を置く。現在のバージョン、最後に確認した時刻、新しいバージョンの有無（§5）、更新の操作（§7）、更新の記録を表示する。
- **設定の概要**（`/settings`）の「確認が必要な項目」に、新しいバージョンがあるときの1行を追加する。
- **マシンの一覧**（`/settings/machines`）に、ワーカーごとのバージョンのカード「Miruneのバージョン」を表示する。マシンのカードはチューナーのあるマシンを表すので、別のカードにする。録画サーバー（web）と異なるバージョンのワーカーには、ラベル「バージョンが異なります」を付ける。
  - coordinatorを動かすワーカーが、起動時に自分の行の`workers.version`の列（text、null可）へ`MIRUNE_VERSION`を書く。値がなければnull（「不明」と表示する）。
  - `workers`に行を作るのはこのワーカーのみで、encoder・streamerのみのマシンのバージョンを送る経路はまだない（§16）。
- チューナーのあるマシンの「接続先のソフトとバージョン」は`tuner-pc.md`のとおり。Miruneのインストーラーで用意したチューナーPCの要否は§10。

## 4. リリース

### 4.1 流れ（GitHubとGitLab）

- タグ`vX.Y.Z`をpushすると、CI（GitHub Actionsか、GitLab CI）がリリースを作成する。利用者の環境は、設定した取得元（§5.2）のリリースを見る。
- リリースの成果物を作成するスクリプトは1つ（`scripts/release-assets.sh`）で、GitLab CIとGitHub Actionsの両方から呼び出す。置き場ごとの違い（リリースの作成のAPI、成果物のアップロード先）のみを、それぞれのCIの定義に書く。
- 1つの環境が見る先は1つ（U5）なので、取得元の異なるリリースの番号を比べることはない。

### 4.2 成果物

| ファイル | 中身 |
| --- | --- |
| `mirune-<バージョン>.tar.gz` | タグの木（`git archive`）に、`deploy/RELEASE`を追加したもの。最上位のディレクトリは`mirune-<バージョン>/` |
| `mirune-<バージョン>.zip` | 同じ中身のZIP（Windowsで取得する人のため。`docs/runbook/install-windows.md`） |
| `release.json` | 目録（下） |
| `SHA256SUMS` | 上の3つのSHA-256 |

- `deploy/RELEASE`（成果物にのみ入り、リポジトリにはコミットしない。`.gitignore`の対象）：`version=0.12.0`、`provider=github`、`repo=<所有者>/<リポジトリ>`、`base_url=`（GitLabのみ）。CIの定義済みの変数（`GITHUB_REPOSITORY`、`CI_SERVER_URL`、`CI_PROJECT_PATH`）から埋める。リポジトリには、どの置き場の名前も記載しない（R2、I14）。インストーラーと`self-update.sh`は、`.env`に`MIRUNE_RELEASE_*`がなければ、この値を`.env`に転記する（§5.2）。
- `release.json`：

  ```json
  {
    "version": "0.12.0",
    "tag": "v0.12.0",
    "minUpdateFrom": "0.11.0",
    "hashes": { "mirakc": "<mirakc_build_hash>", "tunerPc": "<hash>", "windowsHost": "<hash>" },
    "beforeUpdate": "更新の前に読む事項（CHANGELOGのその節の「更新の前に」か「更新時の注意事項」。なければ空）"
  }
  ```

  - `hashes.mirakc`は`deploy/update/lib.sh`の`mirakc_build_hash`（イメージの`mirune.build-hash`と同じ値）。**全録の再作成が必要かを、buildの前に見込む**のに使用する（§7.2）。`tunerPc`は`deploy/mirakc/`と`deploy/tuner-pc/`、`windowsHost`は`deploy/windows/`の指紋（§10、§11）。
  - `minUpdateFrom`は、画面から更新できる最も古いバージョン。これより古い環境には、画面から更新せず、手順書を案内する（v1.0.0までは、バージョンの間でデータの形が変わることがある。`CHANGELOG.md`の冒頭）。値は`scripts/release.config.json`（リポジトリに置く。バージョンの番号のみ）から読む。
- リリースの説明は、`CHANGELOG.md`のそのバージョンの節（`scripts/release-notes.mjs`が切り出す）。

### 4.3 GitLab CI（`.gitlab-ci.yml`）

タグでは、試験とイメージのbuildの確認（kaniko、`--no-push`）を流し直さない。タグは`main`のCIが通ったコミットに打つので、同じコミットの試験は済んでいる。イメージのbuildの確認と検索の性能の試験は、関係するファイルが変わったMRと週1回のスケジュールで行う。タグでは、次のみを行う。

- `release-check`（`check`段、タグのみ）：タグが`v`＋`package.json`の`version`であること、`CHANGELOG.md`に`## v<バージョン>`の見出しがあること、`scripts/release-assets.sh --dry-run`が通ること。あわせて、タグのコミットが`main`に入っていて、そのコミットの`main`のCIが通っていること（`scripts/ci-tag-on-main.sh`）。
- 段`release`（`perf`の後。タグのみ、`interruptible: false`）：
  - `release-assets`：`scripts/release-assets.sh`で4つの成果物を作成し、プロジェクトの汎用パッケージレジストリ（`${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/packages/generic/mirune/<バージョン>/`）へ`CI_JOB_TOKEN`でアップロードする。
  - `release`：GitLabのリリースを作成する（`release:`のキーワード。説明は`release-notes.mjs`の出力、資材のリンクは上のパッケージ）。
- `image`段のジョブ（kaniko）は、イメージをpushしない（§14のQ3）。
- 成果物の作成は`git archive`と`sha256sum`のみなので、特権なしのdockerのexecutorで動作する。

### 4.4 GitHub Actions（`.github/workflows/release.yml`）

- タグ`v*`のpushで動作する。`scripts/release-assets.sh`で成果物を作成し、`gh release create`でリリースを作成して成果物を添付する。権限は`contents: write`のみ（既定の`GITHUB_TOKEN`。外のトークンを置かない）。
- `release-check`と同じ確認を、最初の手順で行う。
- `.github/workflows/pages.yml`と同じ位置づけ（GitLabの定義と同じことを、GitHubの側でも行う）。

## 5. 新しいバージョンの確認

### 5.1 確かめる先の差し替え（`ReleaseSource`）

`packages/shared/src/release/`に置く。

| ファイル | 中身 |
| --- | --- |
| `source.ts` | `ReleaseSource`（`latest(): Promise<ReleaseInfo \| null>`）、`ReleaseInfo`（`version`・`tag`・`publishedAt`・`notes`・`pageUrl`・`assets`（名前とURL））、設定から実装を選ぶ`createReleaseSource(config)` |
| `github.ts` | `GET https://api.github.com/repos/<repo>/releases/latest`（下書きと先行版は返らない） |
| `gitlab.ts` | `GET <base_url>/api/v4/projects/<URLエンコードしたパス>/releases?per_page=10`から、タグが`vX.Y.Z`の形で最も新しいもの |
| `version.ts` | バージョンの比較（`compareVersions`。`-dev+…`は元のバージョンとして比べる）、`isUpdatable(current, manifest)`（`minUpdateFrom`） |
| `config.ts` | 環境変数の読み取りと検証（zod） |

### 5.2 設定（`deploy/.env`）

| 鍵 | 値 |
| --- | --- |
| `MIRUNE_RELEASE_PROVIDER` | `github`・`gitlab`・`none`（確認しない）。なければ`none` |
| `MIRUNE_RELEASE_REPO` | GitHubは`<所有者>/<リポジトリ>`、GitLabは`<グループ>/<プロジェクト>` |
| `MIRUNE_RELEASE_BASE_URL` | GitLabのみ。`https://<GitLabのホスト>` |
| `MIRUNE_RELEASE_TOKEN` | 任意。公開されていないプロジェクトのリリースを読むためのトークン（読み取りのみの権限のもの） |

- `.env.example`には、鍵と形の説明のみを記載する（値は空）。
- 値の入り方：(1) リリースの成果物から入れた環境は、`deploy/RELEASE`から転記する。(2) gitで取得した環境は、インストーラーが`origin`のURLから種類とパスを推定し、質問（鍵`RELEASE_SOURCE`。「新しいバージョンをこの取得元で確認しますか」）で確認してから書く。推定はそのマシンの中で完結し、リポジトリには残らない。(3) 取得元が未設定の環境は、次の`install.sh --reconfigure`か、`self-update.sh`の最初の実行で同じ質問を受ける。未設定の間、画面は「新しいバージョンの確認は設定されていません。」と手順書の案内を表示する。
- トークンは`.env`に置き（`POSTGRES_PASSWORD`と同じ扱い）、DBにも画面にもログにも出さない。`compose.yml`では、`MIRUNE_RELEASE_*`を**workerのみ**に渡す（共通の環境変数`*common-env`には入れない。`mirakc-a`の定義を変えないため）。
- 通信は`https`のみ。`http`の`MIRUNE_RELEASE_BASE_URL`は拒否する（LANの中の自前のGitLabが`http`の場合の扱いは§16）。

### 5.3 ジョブ

- キュー`release`（`packages/shared/src/queue/`に追加）。coordinatorが`upsertJobScheduler('release-check', { every: <間隔> })`で定期のジョブを登録する（`coordinator.ts`のほかの定期のジョブと同じ形）。間隔の既定は24時間（§14のQ4）。`MIRUNE_RELEASE_PROVIDER`が`none`なら登録しない。
- 処理（`apps/worker/src/roles/coordinator/release-check.ts`）：`ReleaseSource.latest()`を呼び、成果物の`release.json`を取得して、`settings`の`release.latest`に書く。

  ```json
  {
    "checkedAt": "…", "ok": true, "error": null,
    "version": "0.12.0", "tag": "v0.12.0", "publishedAt": "…", "pageUrl": "…",
    "notes": "（CHANGELOGの節。8,000文字で切る）",
    "manifest": { "minUpdateFrom": "0.11.0", "hashes": { … }, "beforeUpdate": "…" }
  }
  ```

  失敗（接続できない、認証、形が異なる）は`ok: false`と理由の種類を書き、前回の成功した内容（`version`以下）は残す。再試行はしない（次の回に確認する）。通信の時間の上限は20秒。
- 画面の「今すぐ確認」（`POST /api/settings/update/check`）は、同じキューに1件追加する（60秒以内の連打は、同じジョブの鍵で1件にまとめる）。
- 「新しいバージョンがあるか」は、読むときに判定する（`release.latest.version`が、coordinatorの`MIRUNE_VERSION`より新しい）。更新のあとは、次の確認を待たずに「最新です」になる。
- 送信する情報は、リリースのAPIへの要求のみ。この環境の情報（バージョン、識別子）は送信しない。
- webには取得元の設定を渡さないので、coordinatorが起動のときに`settings`の`release.source`（種類と、取得元の指紋。名前・URL・トークンは入れない）を書き、webはこれで「未設定」を判定する。指紋が変われば`release.latest`を消してすぐ確かめる。「新しいバージョンがあるか」は、webの`MIRUNE_VERSION`と比べる（webとworkerは同じ更新で置き換わる）。`dev`（焼き込みなし）とは比べない。GitHubの404（リリースが1件もないか、読めない）は、失敗（`not_found`）にする。

### 5.4 知らせ

`home.md` §3の赤い1行は異常のためのもので、新しいバージョンには使用しない（U7）。

| 場所 | 表示 |
| --- | --- |
| 設定「Miruneの更新」 | 新しいバージョンの名前、公開日、説明、「更新する」（§7） |
| 設定の概要の「確認が必要な項目」 | 「新しいバージョン（v0.12.0）があります。」とリンク |
| ホーム（管理者のみ。§14のQ5） | 大きなメニューの上に1行。背景は`bg-surface`（中立の色。赤は使用しない）、`role="status"`。文「新しいバージョン（v0.12.0）があります。」、リンク「詳細を確認」（`/settings/update`）、「確認しました」。異常の赤い1行があるときは、その下に表示する |
| ベルのポップオーバー（管理者のみ） | 項目の下に同じ文とリンク。ベルの赤い丸は付けない。`aria-label`も変更しない |
| イマーシブの上部のバー | 表示しない（映像を中心にした表示を妨げない。設定の画面で確認できる） |

- 実装：`summarizeHomeStatus`の結果（`HomeStatus`）に`notices`（鍵・文・リンク）を追加し、`alerts`とは別の配列にする。`tone`には影響させない。部品は`HomeNotice`。カードやセルの左の色の線は使用しない。
- 「確認しました」の鍵は`release:<バージョン>`。`users.dismissed_status_alerts`と`POST /api/me/dismiss-status-alerts`を共用する。もう起きていない鍵を取り除く処理（`loadViewerStatus`・`dismissStatusAlerts`）は、`notices`の鍵も「今ある鍵」に含める。さらに新しいバージョンが出れば、鍵が変わるので再び表示する。
- 標準ユーザーには表示しない（更新を実行できず、設定の画面も開けないため）。
- DiscordのWebhookへの通知は行わない（§16）。

## 6. 更新コマンド（端末）

### 6.1 `deploy/update/self-update.sh`（POSIX sh）

```
./update/self-update.sh [--to vX.Y.Z] [--plan] [--include-recording] [--no-wait-convert] [--rollback] [--yes]
```

1. **前提**：`deploy/`の中で実行されていること、ほかの更新が動作していないこと（`deploy/.update-state/lock`を`mkdir`で取得する。`update.sh`の`running`の印とは別に、取得から置き換えまでの全体を守る）。
2. **対象の決定**：`--to`がなければ、`.env`の`MIRUNE_RELEASE_*`から最新のリリースを取得する（`curl`。トークンは標準入力の設定で渡し、引数に出さない）。バージョンの形（`^v[0-9]+\.[0-9]+\.[0-9]+$`）を確認する。今より古いバージョンは拒否する（戻すのは`--rollback`のみ）。`release.json`の`minUpdateFrom`より今が古ければ、手順書を案内して停止する。
3. **取得と照合**：`mirune-<バージョン>.tar.gz`・`release.json`・`SHA256SUMS`を`deploy/.update-state/download/`に取得し、SHA-256を照合する。合わなければ何も変更せずに停止する。
4. **更新の前の状態の記録**（`deploy/.update-state/previous-release`）：今のバージョン、ソースの位置（gitのコミット、または控えのtar）、Composeのタグとイメージのidの対応、実行中のコンテナごとのイメージのid。
5. **ソースの置き換え**（同じディレクトリの中で。置き場所は変えない）：
   - **gitの木**（`.git`がある）：変更がないこと（`git status --porcelain`が空）を確認し、`git fetch --tags origin`と`git checkout --detach <タグ>`を、木の所有者として実行する。取得できない（認証が必要など）ときは、何も変更せずに停止し、「この環境では、ソースを手動で取得してから`update.sh`を実行してください」と表示する。gitの認証には関与しない（I15）。
   - **成果物から入れた木**（`.git`がない）：今の木を`deploy/.update-state/source-<今のバージョン>.tar.gz`に控える（`deploy/.env`・`compose.local.yml`・`.install-state`・`.update-state`を除く）。新しいtarを一時のディレクトリに展開し、同じ4つを除いて上書きする。前のリリースにあって新しいリリースにないファイルは、`deploy/.install-state/release-files`（前回に展開したファイルの一覧）と比べて削除する。
6. **新しい木の`update.sh`を実行する**（`exec`ではなく子として実行し、終了コードを受け取る）。引数（`--include-recording`など）はそのまま渡す。`--plan`のときは`update.sh --plan`（§6.2）。
7. **終わり**：成功したら、控え（1つ前のソースのtarと、取得したファイル）を1世代のみ残す。失敗したときの扱いは§8。最後に、`deploy/.update-state`とソースの木の所有者を`deploy/`の所有者に戻す（rootで実行したとき）。ソースの木は、展開したファイルと、そこまでのディレクトリ（展開で新しく作られたものを含む）が対象で、§8の復元で控えから戻したソースも同じく戻す。

gitの木でも成果物の木でもないとき（ZIPを手で展開しただけで`deploy/RELEASE`がない環境）は、最初の1回のみ、手順書の手順（`docs/runbook/install-windows.md`の上書き）で新しい成果物を展開してもらう。そのあとは`self-update.sh`が使用できる。

### 6.2 `update.sh`の変更

手順（バックアップ、変換の待機、全録は再作成しない、最後の確認、古いイメージの整理）に加えて、次を行う。

- **進み具合の出力**：環境変数`UPDATE_PROGRESS_FD`（ファイル記述子）があれば、`step`・`step_done`・`warn`・終了のたびに、1行のJSON（`{"step":"build","state":"running","label":"…"}`）を書く。`step`に、表示の文とは別の固定の鍵（`prereq`・`recording-state`・`build`・`recording-judge`・`stores`・`db-backup`・`db-migrate`・`convert-wait`・`recreate`・`config-b`・`convert-resume`・`recording-recreate`・`config-a`・`verify`・`cleanup`）を渡す。なければ通常の表示のみ。`self-update.sh`の段の鍵は`lock`・`fetch`・`checksum`（照合。`update.sh`の`verify`と分ける）・`source`・`update`・`source-restore`・`rollback`（復元の記録の確認と、自動の復元）。`update.sh --rollback`は`build`の代わりに`retag`（元のイメージへのタグの付け直し）、`db-backup`・`db-migrate`の代わりに`db-restore`（データベースの復元）を渡す。
- **`--plan`**：何もbuildせず、何も置き換えずに、見込みをJSONで出力する（§7.2の表）。`--check`はbuildして判定する。
- **対話なしの実行**：標準入力が端末でないとき、全録の再作成の確認は「再作成しない」になる（`read`の失敗でも同じ結果）。
- **`BUILDX_CONFIG`**：全体で`deploy/.update-state/buildx`を使用する（U13）。
- **`MIRUNE_APP_VERSION`のexport**と、指紋への反映（§3.2）。
- **`previous-release`の更新**：`record_previous_images`を広げ、成功した更新の終わりに「1つ前」を確定する。`previous-images`（idのみ）は、古いイメージの整理が読む。
- **`--rollback --record <記録> [--restore-database]`**（§8.2）。`self-update.sh --rollback`が呼ぶ。buildも全録の判定もマイグレーションもバックアップも行わない。
- **`settings`の`release.rollback`**：webは`.update-state`を読めないので、復元できるか（戻す先のバージョン、データベースも戻す必要があるか、バックアップの時刻、記録が失敗した更新のものか）を、成功した更新の終わりと、コンテナに触れたあとの失敗のときに書く。復元のあとはnullにする。

管理コマンド（`apps/worker/src/cli/`）：

- `admin update info`：`--plan`が読む情報をJSONで返す（変換中の番組の数と残りの目安、視聴中の再生の数、予約録画中か、適用していないマイグレーションの数、バックアップの保存先が使用できるか）。
- `admin backup restore <名前> --yes`：確認の入力なしで戻す（自動の復元から呼ぶ）。復元では、web・workerを停止したうえで`--force`（ほかの接続の確認を省く）も付ける。

## 7. 画面からの更新

### 7.1 構成

```
ブラウザ ──── web ──(INSERT)── Postgres（setup_tasks：update-plan / update-apply / update-rollback）
                                   ▲
            guard ──(docker exec postgres psql：取得)
              │
              └─(docker run -d --privileged --pid=host --network=host  名前 mirune-updater)
                   update-run.sh ── nsenter -t 1 -m -u -i -n ── ホストの deploy/update/self-update.sh
                                                                   │  進み具合を psql で setup_tasks.progress へ
                                                                   └─ ホストの docker compose（build、db-migrate、up -d）
```

- webは行を作成するのみ（キューに積まない。coordinatorは`update-*`を無視する。`disk-*`と同じ）。
- `guard`の作業のループ（3秒ごと）で、`guard.sh`が`disk-task.sh`と`update-task.sh`を順に呼ぶ。`update-task.sh`は、`queued`の`update-*`を1件取得して`running`にし、入力の形を確認して、実行役のコンテナを**切り離して**起動する（`-d`。`guard`は終了を待機しない）。
- 実行役のコンテナ：イメージは`guard`と同じ（`MIRUNE_GUARD_IMAGE`）。`--privileged --pid=host --network=host`、ラベル`mirune.update-task=<id>`、名前`mirune-updater`（同じ名前は2つ作れないので、二重の起動をDockerが拒否する）。`--rm`は付けず、終わったコンテナは次の作業の前に`guard`が削除する（ログを残すため）。
- 中（`update-run.sh`）：`nsenter`でホストのマウント・ネットワークなどの名前空間に入り、**ホストの**`<deploy>/update/self-update.sh`を実行する。`deploy/`のホストのパスは、`guard`が自分のコンテナのマウント（`/deploy`の元）から調べて渡す。`--pid=host`なので、`update.sh`が書く`running`の印のpidはホストのpidになり、見張り（`watch.sh`）の「更新の最中は起こさない」の判定がそのまま動作する。
- **`guard`自身が置き換わっても続く**：実行役は`guard`とは別のコンテナで、`update.sh`が`guard`を再作成しても止まらない。新しい`guard`は、`running`の行を取得し直さない。
- 進み具合：実行役が、`update.sh`の出力（§6.2）を読み、`setup_tasks.progress`（`{ phase, steps: [{ key, state }], message, fromVersion, toVersion, webDownSince }`）を`psql`で書く。30秒ごとに`updated_at`を進める。postgresが一時的に応答しない間は、書き込みをスキップして次に回す。終わったら`result`（結果、警告の一覧、ログの末尾200行）を書く。ログの全体は`deploy/.update-state/last-update.log`（見込みのログは`last-plan.log`に分け、最後の更新のログを上書きしない）。全録の更新が残ったか（「全録の更新が残っています。」）は、`update.sh`が`.update-state/last-result`に書く`recording_pending`から読む。
- **古い行**：`running`のまま20分更新のない`update-*`の行は、`guard`が`failed`（理由`update_interrupted`）にする。実行役のコンテナが残っていれば、その終了コードとログの末尾を結果に入れる。
- 同時に実行できる更新は1件（APIは、`update-apply`・`update-rollback`の`queued`・`running`があれば409。`self-update.sh`の`lock`が、端末からの実行との重なりも防ぐ）。

### 7.2 2つの段階：見込みと実行

**見込み（`update-plan`）**：「更新する」を選択すると、最初に見込みを作成する。何も置き換えない（取得と照合まで行い、ソースは置き換えない）。

| 項目 | 求め方 | 画面 |
| --- | --- | --- |
| 全録の再作成が必要か | `release.json`の`hashes.mirakc`と、動作している`mirakc-a`のイメージの`mirune.build-hash`の比較。新しい木の`compose`の定義の`config-hash`（`--project-directory`は今の`deploy/`）と、動作しているコンテナのラベルの比較。`deploy/mirakc/`の基準との比較 | 必要なら、確認の欄（下） |
| 全録が中断する長さ | 既定は「数十秒から約85秒」（`update.sh`の表示と同じ）。全録する局の数を添える | 同上 |
| 変換中の番組 | `admin update info`（数と残りの目安） | 「変換中の番組が2本あります。完了まで待機します（残り約25分）。」 |
| 視聴中の再生 | 同上 | 「視聴中の再生が1件あります。更新の間、再生が停止します。」 |
| 予約録画中 | 同上（`reserve-busy`） | 「予約録画中のため、予約録画の部分は次の更新で置き換えます。」 |
| データベースのバックアップ | バックアップの保存先が使用できるか | 使用できなければ、更新を開始できない |
| 作成するイメージと時間の目安 | 入力の指紋の比較（`need_build`と同じ判定）。作成は1つずつ行う（同時に作ると始まりのディスクの書き込みが重なり、全録の地デジにCCのエラーが出るため）。目安は、前回の作成に要した時間（`previous-release`に記録する。なければ「10〜30分」） | 「イメージの作成に約12分かかります。作成の間、Miruneはそのまま使用できます。」 |
| 空き容量 | Dockerの保存場所の空き（インストーラーの前提と同じ20 GB）。復元のために残すイメージ（§8.3）は、すでに保存場所にあるので空きの計算に含まれていて、更新の間に増えない。2つ前のバージョンのイメージは更新の最後の整理まで消えないので、空きに足さない。足りなくても、使用されていない作り置き（`docker system df`のBuild CacheのReclaimable）を足して20 GBになるなら、`cleanup: true`として開始できる（作る前に`update.sh`が整理する。`docs/design/installer.md` §5.1「作る前の空きの確認」）。足りないときは、イメージと作り置きの合計（`imagesKb`・`buildCacheKb`）を返す | 整理すれば足りるなら「イメージを作成する前に、使用していないビルドキャッシュ（約12 GB）を整理します。」。不足なら、更新を開始できず、何が場所を取っているかを添える |
| 更新の前に読む事項 | `release.json`の`beforeUpdate` | 「変更の内容」と同じ変換（`release-notes-markdown.ts`、`ReleaseNotes`。折りたたまない）で表示する |

**実行（`update-apply`）**：入力は`{ version, includeRecording, waitConvert }`。

- `guard`は入力を信用しない。`version`は形を確認し、実行役（`self-update.sh`）が、`.env`の取得元から**自分で**リリースを取得する（webが渡したURLは使用しない）。`includeRecording`は真偽値のみを受け付け、`true`のときのみ`--include-recording`を渡す。`waitConvert`が`false`のときのみ`--no-wait-convert`を渡す。
- **全録の同意**：見込みで再作成が必要と出たとき、確認の画面は次の2つから選択させる（既定は選択なし。選択するまで実行できない）。
  1. 「本体のみ更新する（全録は中断しません）」：`includeRecording: false`。全録は古いまま動作を続け、画面に「全録の更新が残っています。」と残る。あとから、同じ画面で全録のみを再作成できる（`update-apply`を`includeRecording: true`で、同じバージョンに対して実行する。本体に変更がないので、全録のみが再作成される）。
  2. 「全録も更新する（録画が中断します）」：中断する長さの見込みと局の数を表示し、チェックボックス「録画が中断することを確認しました」を選択すると実行できる。
- 見込みでは不要と出たのに、実行の途中（buildのあとの判定）で全録の変更が見つかったときは、`includeRecording`が`false`なので再作成しない。結果に「全録の更新が残っています。」を出す（同意のない再作成は起こらない）。
- 全録のチューナーごとの形への移行（`--migrate-timeshift`）は、画面からは行わない（端末のコマンドのみ）。

### 7.3 webが置き換わる間の表示

- `update.sh`の順は、build（長い。webは動作したまま）→ バックアップ → マイグレーション → 変換の待機（長いことがある。webは動作したまま）→ 本体の再作成。**webが停止するのは、最後の再作成の数十秒のみ**で、長い段階の進み具合は、動作しているwebを通して表示できる。
- 画面（`UpdateProgress`、client component）は、2秒ごとに作業の状態を取得する（`useSetupTask`）。
  - 取得に失敗し、直前の段階が`recreate`なら、「Miruneを再起動しています。この画面を開いたままお待ちください。」を表示し、取得を続ける（最後に受け取った段階の一覧は表示したまま）。
  - 取得が再び成功し、作業が`done`か`failed`なら、結果を表示する。`GET /api/version`の`build`が変わっていれば、結果を表示する前に画面を1回読み込み直す（`AppUpdateWatcher`の自動の読み込み直しは、この画面では行わない。`canReloadNow`の対象から`/settings/update`を外す）。
  - 取得の失敗が5分続いたら、「Miruneに接続できません。」と、端末で確認するコマンド（手順書7.1）を表示する。
- 画面を閉じても更新は続く。開き直すと、実行中の作業の状態から表示する（`loadActiveUpdateTask`）。
- 更新の間にほかの端末で新しく開いた画面は、webが停止している数十秒のあいだ接続できない（ブラウザのエラーになる）。待ち受けを増やさないため、この間の案内のページは作らない。
- ほかのユーザーへの知らせ：更新か元のバージョンへの復元が待ちか実行中の間は、全員（標準ユーザーを含む）のベルのポップオーバーと通常の表示のホームに、§7.6の「ほかの人への知らせ」の文を表示する（`role="status"`。赤い丸は付けず、「確認しました」は置かない。終われば消える）。`HomeStatus.updating`で、管理者のみの`notices`とは別に持つ。
- **終わった更新の結果の知らせ**（管理者のみ）：最後に終わった`update-apply`・`update-rollback`の結果を、管理者のベルのポップオーバー、通常の表示のホーム、設定の概要の「確認が必要な項目」に、§7.6の「結果の知らせ」の文とリンク「詳細を確認」（`/settings/update`）で表示する。鍵は`update:<作業の番号>`で、「確認しました」（`users.dismissed_status_alerts`。ベルのポップオーバーにも置く）で消える。表示するのは、実行中の作業がなく、終わってから3日以内のときのみ（`UPDATE_OUTCOME_NOTICE_MS`）。**赤（`tone: 'danger'`、ベルの赤い丸、`role="alert"`）は失敗のときのみ**（自動で元のバージョンに復元したときを含む）。完了と、確認が必要な項目のある完了は中立の色。標準ユーザーには表示しない（§14のQ5と同じ理由。更新の間の知らせは全員に出し、終われば消える）。`HomeStatus.notices`に`tone`を持たせ、新しいバージョンの知らせ（`info`）と同じ配列で持つ。DiscordのWebhookへの通知は追加しない（§16）。
- **待機せずに続行する**（変換の完了の待機の段の間のみ、管理者が実行中に選択する。見込みの画面の「変換中の番組の完了を待機せずに更新する」（開始の前の選択、`--no-wait-convert`）とは別の操作）：
  1. 画面（`UpdateProgress`）は、段`convert-wait`が実行中の間、「変換中の番組2本の完了を待機中です（残り約25分）。」とボタン「待機せずに続行する」を表示する。選択すると、確認（「変換中の番組は中断し、変換待ちになります。更新のあとに、最初から変換します。録画したデータは削除されません。」と「続行する」「キャンセル」）を表示する。
  2. `POST /api/settings/update/skip-convert-wait`（`{ taskId }`。管理者のみ）が、その作業の`params`に`skipConvertWait: true`を追加する（行を`FOR UPDATE`で読み、最後の段が`convert-wait`で実行中のときのみ。ほかは409の`not_waiting`）。実行役が入力として読む値（バージョン、真偽値）は変えない。
  3. 実行役（`update-run.sh`）は、段`convert-wait`の間、3秒ごとに`params->'skipConvertWait'`がJSONの`true`かを読み、`true`なら`<deploy>/.update-state/skip-convert-wait`を置く（1回のみ）。
  4. `update.sh`は、待機の管理コマンド（`convert drain --wait`）を名前`mirune-convert-wait`のコンテナでバックグラウンドに実行し、1秒ごとに印を見る。印があれば`docker rm -f mirune-convert-wait`で管理コマンドを停止し、印を消して先へ進む（停止の方法は管理コマンドのバージョンによらないので、古いイメージで待機する復元でも同じに動作する）。待機の始めにも、前の印を消す。中断（Ctrl-C）でも、`on_exit`が管理コマンドを停止する。
  5. 変換とCMの解析の受け付けを止める合図（`mirune:convert:drain`。期限20分）は置いたままにし、workerを置き換えたあとの「変換とCMの解析の受け付けの再開」で外す。**変換中の番組は、workerを置き換えると中断し、BullMQのジョブが変換待ちになって、新しいworkerが最初から変換する**（`--no-wait-convert`と同じ扱い）。録画したデータ（DR）は削除しない。
  - ボタンは、更新の間に動作しているweb（`UpdateProgress`）と、guardが起動した実行役（`update-run.sh`の`params->'skipConvertWait'`の読み取り）の両方が対応しているときにのみ使用できる。webとguardは本体の再作成まで更新の前のバージョンのまま動作するためである。
  - 待機の間の残りの目安：`update.sh`が30秒ごとに管理コマンド`update info --json`を実行し、進み具合に`{"step":"convert-wait","state":"waiting","active":N,"etaSec":S}`を書く。実行役は`progress.convertWait`（`{ active, etaSec }`。段`convert-wait`が終われば`null`）にする。`update info`がない古いイメージでは書かない（画面は残りの目安なしの文にする）。

### 7.4 権限と安全

- API（下）は**管理者のみ**（標準ユーザーは403）。別のサイトからの要求は拒否する（`plain-server.md`）。
- **守る範囲の変化**（`disk-wizard.md` §6との違い）：ディスクの作業では、webが乗っ取られた場合にできることは「空のディスクのフォーマット」に限られた。更新では、「設定された取得元の、今より新しいリリースへの更新」と「記録された1つ前への復元」ができる。取得元（`.env`）とトークンはwebから変更できず、取得するURLは実行役が決め、SHA-256を照合する。取得元そのものが乗っ取られた場合は防げない（署名は§16）。
- 実行役に渡すのは、検証した値のみ（バージョンの文字列と3つの真偽値）。`eval`は使用しない。
- 記録：`setup_tasks`の行（依頼したユーザー、バージョン、選択、結果）。`guard`のログにも1行。

### 7.5 APIとデータ

| API | 内容 |
| --- | --- |
| `GET /api/version` | `{ build, version }`（§3.3） |
| `GET /api/settings/update` | 現在のバージョン、`release.latest`、取得元の種類（トークンは返さない）、実行中の作業、最後の結果、復元できるか、残っている全録の更新 |
| `POST /api/settings/update/check` | 今すぐ確認（§5.3） |
| `POST /api/settings/update/plan` | `update-plan`の行を作成する |
| `POST /api/settings/update/apply` | `update-apply`の行を作成する。ほかの更新が待ちか実行中なら409 |
| `POST /api/settings/update/rollback` | `update-rollback`の行を作成する（§8） |
| `PUT /api/settings/update/settings` | 確認の間隔（`release.settings`） |
| `GET /api/status/summary` | `notices`を追加（§5.4） |

- マイグレーション（列と値の追加のみ）：`setup_tasks`の種類の制約に`update-plan`・`update-apply`・`update-rollback`、`workers.version`（text、null可）。
- `settings`の鍵：`release.latest`（§5.3）、`release.settings`（`{ checkIntervalHours }`）、`release.rollback`（復元できるか。§6.2。`update.sh`が書き、形が違えばnullとして読む）。
- `POST /api/settings/update/rollback`の本文は`{ restoreDatabase, databaseConfirmed? }`。`release.rollback`がない（復元できない）なら409（`no_rollback`）、ほかの更新か復元が待ちか実行中なら409（`busy`）。記録がデータベースを戻す必要があるときは、`restoreDatabase: true`と確認のチェック（`databaseConfirmed: true`）がなければ400（`database_not_confirmed`）。必要がないときは、データベースには触れない（行の`params.restoreDatabase`は`release.rollback`の値で書く）。guardは`params.restoreDatabase`がJSONの真偽値の`true`のときのみ`--restore-database`を渡し、`false`なら`--keep-database`、それ以外の形は`update_invalid`。本文の`waitConvert`（省略は`true`）は行の`params.waitConvert`に書き、guardはJSONの`false`のときのみ`--no-wait-convert`を足す（ない行は待機する）。`self-update.sh --rollback --no-wait-convert`は、復元の`update.sh --rollback`にも`--no-wait-convert`を渡す。戻す先のバージョンは受け取らない（実行役が記録から決める）。
- 更新の記録は、`setup_tasks`の`update-apply`・`update-rollback`の行を、新しい順に10件表示する（行の保持の期間は§16）。

### 7.6 画面と文言

設定の「状態」の区画、「Miruneの更新」（`/settings/update`）。ですます調、漢語の動詞、状態は名詞の形（`ui-wording.md`）。カードやセルの左の色の線は使用しない（状態は背景の色とラベルで区別する）。文は`apps/web/src/lib/release-messages.ts`にまとめる。

**画面の形**（一般的なソフトウェアの更新の画面にそろえる）。上から次の順に置く（`UpdatePanel.tsx`）。

1. **今の状態のカード**：アイコンと大きな文で、今の状態を1つだけ表示する（`apps/web/src/lib/update-screen.ts`の`updateHeadline`）。優先の順は、実行中の更新か復元（「Miruneを更新中」「元のバージョンに復元中」）、確認の未設定、新しいバージョンあり、未確認、確認の失敗、最新（「Miruneは最新です。」）。アイコンの背景の色は、最新が`--color-keep-bg`、新しいバージョンと実行中が`--home-icon-guide-bg`（線は`--home-icon-guide`）、確認の失敗が`--color-broadcast-bg`、ほかは`--color-bg`。文の下に「現在のバージョン」「最終確認」（新しいバージョンがあれば「公開日」）を1行に並べ、その下にボタンを置く（新しいバージョンがあれば主のボタン「更新する」、続けて「今すぐ確認」）。「更新する」で、同じカードの中に確認（`UpdateWizard`）を開く。実行中は、同じカードの中に進み具合（`UpdateProgress`）を表示する。全録の更新が残っていれば、「全録を更新する」もこのカードに置く。新しいバージョンがあれば、区切りの線の下に「変更の内容」（説明と「リリースのページを開く」）を折りたたまずに表示する。
2. **Windows側のファイルの更新の案内**（必要なときのみ。§11）。
3. **「v0.12.9の変更の内容」**：インストール済みのバージョンのCHANGELOGの節。長ければ最初の節まで表示し、「すべて表示」で全体を表示する（`ReleaseNotes`）。webのイメージがビルドしたときの`CHANGELOG.md`を`/usr/local/share/mirune/CHANGELOG.md`に置き、`apps/web/src/lib/installed-notes.ts`が`## v<バージョン>`の節を切り出す（`scripts/release-notes.mjs`と同じ決まり）。読めなければ区画を出さない。
4. **「前回の更新」**：1日以内に終わった更新か復元。ふだんは閉じて、見出しに「前回の更新」、結果の文（「v0.12.9に更新しました。」など）、終了の時刻のみを表示する（進み具合を常に表示する必要はない）。開くと、段と折りたたみの「更新の記録」を表示する。失敗したときのみ、開いた状態で表示する。実行中は表示しない。
5. **「元のバージョンへの復元」**：復元できる記録があるときのみ。「元のバージョンに復元する」で、同じカードの中に確認（`UpdateRollback`）を開く。

確認の中の細かい選択（「変換中の番組の完了を待機せずに更新する」「変換中の番組の完了を待機せずに復元する」）は、折りたたみ「詳細なオプション」の中に置く（選択していれば開いたまま表示する）。全録の扱いの選択と、確認のチェックは、開始に必要なので折りたたまない。

| 場面 | 文言 |
| --- | --- |
| 見出し | 「Miruneの更新」。説明「新しいバージョンを確認し、Miruneを更新します。更新のあとに問題があれば、元のバージョンに復元できます。」 |
| 現在 | 「現在のバージョン：v0.11.0」「最終確認：12月31日 9:00」、ボタン「今すぐ確認」 |
| 最新のとき | 「Miruneは最新です。」「新しいバージョンが公開されると、ここに表示します。」 |
| 新しいバージョン | 「新しいバージョン（v0.12.0）があります。」「公開日：12月30日」、ボタン「更新する」、見出し「変更の内容」と説明（見出し・箇条書き・太字・段落・インラインコード・code fence・httpsのリンクのみを整形し、HTMLは解釈しない。長い説明は最初の節まで表示し、「すべて表示」で全体を表示する） |
| 確認の失敗 | 大きな文「新しいバージョンを確認できませんでした。」と「接続を確認してください。」。新しいバージョンが見つかっていれば、そちらを大きく表示し、「新しいバージョンを確認できませんでした。接続を確認してください。」を添える（前回の結果は表示したまま） |
| 未設定 | 「新しいバージョンの確認は設定されていません。」と手順書の案内 |
| 画面から更新できない | 「このバージョンからは、画面で更新できません。手順書の手順で更新してください。」（`minUpdateFrom`） |
| 見込みの作成中 | 「更新の内容を確認中」 |
| 確認（全録に変更なし） | 「v0.12.0に更新します。全録は中断しません。」、見込みの各行（§7.2）、ボタン「更新を開始する」 |
| 確認（全録に変更あり） | 「この更新には、全録の更新が含まれます。全録を更新すると、8局の録画が数十秒から約85秒中断します。」、選択「本体のみ更新する（全録は中断しません）」「全録も更新する（録画が中断します）」、チェック「録画が中断することを確認しました」 |
| 実行中の段階 | 「取得中」「イメージの作成中」「データベースのバックアップ中」「データベースの更新中」「変換の完了を待機中」「置き換え中」「全録の再作成中」「確認中」 |
| 変換の待機 | 「変換中の番組2本の完了を待機中です（残り約25分）。」、ボタン「待機せずに続行する」（確認「変換中の番組は中断し、変換待ちになります。更新のあとに、最初から変換します。録画したデータは削除されません。」、ボタン「続行する」「キャンセル」）。依頼のあと「待機を終了して、更新を続行します。」（§7.3） |
| webの停止中 | 「Miruneを再起動しています。この画面を開いたままお待ちください。」 |
| 完了 | 「v0.12.0に更新しました。」（全録を再作成したとき「全録：8局すべてが録画中です。」） |
| 完了（確認が必要） | 「更新は完了しましたが、確認が必要な項目が2件あります。」と項目の一覧 |
| 全録が残っている | 「全録の更新が残っています。」、ボタン「全録を更新する」（確認は上と同じ） |
| 失敗（何も変更していない） | 「更新を開始できませんでした。Miruneは元のバージョンのまま動作しています。」と理由 |
| 前回の更新 | 閉じた見出しに「前回の更新」、結果の文、「終了の時刻：12月31日 9:20」。開くと段と、折りたたみ「更新の記録」 |
| インストール済みのバージョン | 見出し「v0.12.9の変更の内容」、CHANGELOGの節（長ければ「すべて表示」） |
| 失敗（途中） | 「前回の更新」に「更新を完了できませんでした。」と中止した段階。その下の「元のバージョンへの復元」に「更新の前のバージョン（v0.11.0）に復元できます。」、ボタン「元のバージョンに復元する」（復元できる記録があるときのみ） |
| 元のバージョンへの復元 | 見出し「元のバージョンへの復元」、「更新したバージョンで問題があるときに、1つ前のバージョンに復元します。」「更新の前のバージョン（v0.11.0）に復元できます。」、ボタン「元のバージョンに復元する」 |
| 自動で復元した | 「更新を完了できなかったため、元のバージョン（v0.11.0）に復元しました。」（データベースも戻したとき「データベースも、更新の直前の状態に復元しました。更新の間に行った変更は失われています。」） |
| 復元の確認 | 「v0.11.0に復元します。」。データベースも戻すとき「データベースを、更新の直前（12月31日 9:12）の状態に復元します。」「更新のあとに行った変更（予約、設定など）は失われます。」とチェック「変更が失われることを確認しました」（チェックがなければ開始できない）。「録画したデータは削除されません。全録は中断しません。」、折りたたみ「詳細なオプション」の中にチェック「変換中の番組の完了を待機せずに復元する」（常に表示する。選択すると「変換中の番組の変換は、最初から再実行します。」）、ボタン「復元を開始する」 |
| 復元の実行中と結果 | 「元のバージョンに復元中」と段階（「元のバージョンへの復元中」「データベースの復元中」「置き換え中」「確認中」）、完了「v0.11.0に復元しました。」、失敗「元のバージョンに復元できませんでした。」と端末の`./update/self-update.sh --rollback`の案内 |
| ほかの人への知らせ | 「Miruneを更新しています。更新の間は、再生や画面の操作が一時的に停止することがあります。」 |
| ホームの1行 | 「新しいバージョン（v0.12.0）があります。」「詳細を確認」「確認しました」 |
| 結果の知らせ（管理者のベル・ホーム・設定の概要。§7.3） | 完了「v0.12.0に更新しました。」、確認が必要「更新は完了しましたが、確認が必要な項目が2件あります。」、失敗（赤）「更新を完了できませんでした。」、自動で復元（赤）「更新を完了できなかったため、元のバージョン（v0.11.0）に復元しました。」、復元の完了「v0.11.0に復元しました。」、復元の失敗（赤）「元のバージョンに復元できませんでした。」。いずれも「詳細を確認」「確認しました」 |

## 8. 失敗したときと、元のバージョンへの復元

### 8.1 失敗の場所ごとの扱い

| 失敗した場所 | そのときの状態 | 扱い |
| --- | --- | --- |
| 取得、照合、空き容量、バックアップの保存先 | 何も変更していない | 停止する。復元は不要 |
| ソースの置き換えのあと、build | ソースのみ新しい。コンテナは古いまま動作している | **ソースを自動で元に戻す**（gitは元のコミット、成果物の木は控えのtar）。コンテナには触れない |
| バックアップ、マイグレーション | マイグレーションは1件ずつトランザクションで、途中まで適用されていることがある。コンテナは古いまま | 停止する。古いwebとworkerは動作を続ける（マイグレーションは追加のみが原則。`skeleton.md` §3.1）。画面に「前のバージョンに復元する」を表示する |
| 変換の待機の時間切れ | workerは置き換えていない | 停止する（`update.sh`の通常の扱い）。もう一度実行する |
| 本体の再作成（webかworkerが起動しない） | データベースは新しい形。コンテナは新旧が混ざる | webが応答するなら、画面に「元のバージョンに復元する」を表示する。**webが5分以内に応答しないときは、自動で復元する**（§14のQ6。§8.2の手順をデータベースの復元を含めて行う） |
| 全録の再作成 | 新しい`mirakc-a`が起動しない、録画が戻らない | 警告を出す。本体は新しいバージョンのまま。復元は全録に触れない（§8.2） |

自動の復元の条件：`update.sh`が失敗（終了コードが0・2以外）し、`last-result`の`changed=1`（コンテナに触れたあと）で、そのあと`UPDATE_WEB_WAIT`秒（既定300）の間、webのコンテナが動作していてヘルスチェックが`healthy`（ヘルスチェックがなければ動作しているだけ）にならないとき。表の上の行（バックアップ、マイグレーション、変換の待機の時間切れ）の失敗では古いwebが動作を続けるので、この条件で自動の復元から外れる。記録がデータベースを戻す必要があれば、データベースも戻す（バックアップがなければ自動の復元は行わない）。結果は`.update-state/last-rollback`（`auto`・`code`・`version`・`database_restored`）に書き、guardが作業の結果の`rolledBack`・`rolledBackTo`・`databaseRestored`に入れる。

### 8.2 復元の手順（`self-update.sh --rollback`、`update-rollback`）

`deploy/.update-state/previous-release.new`（失敗した更新の記録）があればそれを、なければ`previous-release`（成功した最後の更新の記録）を読んで、次の順に行う。記録がなければ実行できない（復元できるのは1つ前のみ。`installer.md` §5.1の「1つ前」と同じ範囲）。

1. 今の木の`update.sh`と`lib.sh`を一時の場所へ写す（前のバージョンの`update.sh`は`--rollback`を知らないことがあるため、復元は今の木のもので行う）。
2. **ソースに触れる前に**、記録の前のイメージ（mirakcを除く`image=`のid）がすべて残っていることを確かめる。1つでも欠けていれば、「元のバージョンのイメージ（mirune-guard:dev）が残っていないため、復元できません（何も変更していません）。」で、ソースにもコンテナにも触れずに中止する（lib.shの`record_missing_image`）。
3. 今のソースの位置を控える（復元がコンテナに触れる前に失敗したときに戻すため）。gitの木は今のコミットとブランチ、成果物の木は更新の控えと同じ方式のtar（`.update-state/rollback-undo-source.tar.gz`。更新の控え`source-<版>.tar.gz`と名前を分ける。自動の復元では、今の木は更新先のバージョン）と、今の`release-files`。控えられなければ何も変更せずに中止する。
4. ソースを前の位置に戻す。gitの木は記録のコミット（`checkout --detach`。記録のブランチが同じコミットならそのブランチ）。変更があれば何もせずに中止する。成果物の木は控えのtar（`.update-state/source-<版>.tar.gz`）を展開し、新しいバージョンで増えたファイルを`release-files`と比べて削除し、前の`release-files`（`.update-state/release-files-<版>`）を戻す。戻せなかったときは、3の控えから今の位置に戻す。
5. 写した`update.sh --rollback --record <記録>`を実行する。前のイメージのidに、Composeのタグを付け直す（`docker tag <id> mirune-web:dev`など。記録のすべてのタグ。付け直す前に、すべてのidが残っていることを確かめ、1つでも欠けていれば何も変更せずに中止する）。結果は`.update-state/last-rollback-result`（`code`・`step`・`changed`。更新の`last-result`を上書きしない）に書く。**失敗し、`changed=0`（タグの付け替えの前）なら、`self-update.sh`は3の控えからソースを今のバージョンに戻す**（「何も変更していません」の表示が本当になるように）。成果物の木は、戻した先の控えにあって今の控えにないファイルを削除してから展開し、`release-files`も戻す。戻したら控えのtarは削除する。`changed=1`のあとの失敗では、ソースは元のバージョンのまま（コンテナの一部が元のバージョンに戻っているため）。復元が完了したときも控えのtarは削除する（復元の復元は行わない）。**mirakcのイメージは戻さない。全録（`mirakc-a`）は再作成も停止もせず、全録の設定も生成しない**（更新で全録を再作成していた場合、全録は新しいイメージのまま動作を続ける。復元では`--include-recording`を受け付けない）。予約・視聴用（`mirakc-b`）は更新と同じ扱い（予約録画中なら次の更新に回す）。
6. 変換の受け付けを停止して、変換中の番組の完了を待機する（更新と同じ）。
7. マイグレーションを適用していた更新なら（適用の前後のマイグレーションの数を記録してある。適用のあとの数がない＝マイグレーションの途中で停止した、も含む）、確認のうえで（端末は確認の入力か`--restore-database`、画面は確認のチェック、自動の復元は確認なし）、web・workerを停止して、前のイメージの`admin backup restore <更新の直前のバックアップ> --yes --force`でデータベースを戻し、前の`db-migrate`を流す。端末で`--yes`のみ（データベースの指定なし）のときは、予約や設定を黙って失わないよう、`--restore-database`か`--keep-database`の指定を求めて何も変更せずに停止する。`--keep-database`なら戻さず、警告を出す。
   - redisは`FLUSHALL`しない。戻したデータベースでは行の番号が巻き戻って同じ番号が別の行に付くので、キュー（`mirune:bull:*`）と、行の番号を指すキー（`mirune:convert:cancel:*`・`keep-copy:cancel:*`・`export:cancel:*`・`cm-logo:lgd:*`・`cm-logo:cancel:*`・`cm-source:*`）のみを消す。ワーカーの設定（`mirune:worker:*`。リモートの変換ワーカーの分は起動で書き直されない）、見張りの状態、通知のクールダウンなどは残す。
   - 消したキューの中身は、次のとおり積み直される。定期のジョブ：coordinatorの起動（`apps/worker/src/roles/coordinator/coordinator.ts`の`upsertJobScheduler`と`scheduleMaintenance`、`backup.ts`の`scheduleCatchUp`、`release-check.ts`）。変換：突き合わせ（`reconcile.ts`の`reconcileAll`→`convert-jobs.ts`の`requeueOrphanedConversions`・`syncQueuedJobs`、全録の変換は`syncRingJob`）。CMの解析・字幕・文字起こし・テロップ：`reconcileAll`の`syncCmDetections`・`syncCaptionExtracts`・`syncTranscribes`・`syncTelops`。残すのコピーと書き出し：`syncKeepCopies`・`createExportSync`。設定の反映：healthの`requeueLostRevisions`。予約の間際・続きの突き合わせ：予約の同期（`reservations/sync.ts`）。CMのロゴのデータ：起動の`publishActiveCmLogos`。
   - 送っていない通知（`notify`のキュー）：coordinatorの起動で積み直す（`notify.ts`の`requeueUnsentNotifications`）。対象は`notifications`の`sent_at`がnullで、記録（`created_at`）から6時間以内の行（`NOTIFY_REQUEUE_MAX_AGE_SECONDS`）。6時間より前の通知は、状況が変わっている見込みが高い（解消した異常の知らせになる）ので送らない。6時間は、更新の前のバックアップから復元までの長さ（変換の待機が最大60分、イメージの作成とやり直しを含めて数時間）を覆う。1回に積み直すのは500件まで。
     - 二重に送らない：ジョブIDは行の番号から決まる（`notify-<番号>`）ので、キューに残っている通知（待ち・実行中・失敗の記録）は重ねて積まれない。送ったかどうかは、送ったときにRedisに置く印（`mirune:notify:sent:<created_atのミリ秒>:<dedupe_key>`、期限24時間）で照合し、印があれば送らずに`sent_at`を補う。データベースを戻すと、バックアップのあとに送った通知の`sent_at`が失われ、番号も別の行に付き直すため、行の番号でなく内容（`dedupe_key`と記録の時刻）で引く。復元はこの印を消さない（上の削除の対象外）。
     - Webhookが未設定の間に記録した通知（`sent_at`がnullのまま）も対象になるが、送るときに未設定なら記録だけのままである。設定したあとの起動では、6時間以内の分のみを送る。
     - 積み直すのは、戻した先のバージョンのcoordinatorである。この仕組みのないバージョンへ戻したときは送らない。
   - 積み直されないもの：初期設定などの画面の作業（`setup`のキュー。webが行を作るときに積む）は、実行役が待ち・実行中の行を失敗にする（もう一度実行してもらう）。適用していなければ、データベースには触れない。
8. buildなしで本体を再作成し、最後の確認を行う（全録のコンテナIDが変わっていないことも確かめる）。
9. 記録に`rolled_back_at`を書いて「復元済み」にする（復元の復元は行わない）。`previous-release.new`で戻したときは`previous-release`へ移す。`release.rollback`はnullにする。古いイメージの整理はしない（次の更新で整理する）。控えのタグ（§8.3）もそのままにする。

- 画面からの復元（`update-rollback`）は、guardの実行役が`self-update.sh --rollback --yes --restore-database|--keep-database`を実行する。データベースを戻すと、作業の行もバックアップの時点に戻る（行がない）ので、実行役は最初に読んだ行を、進み具合と結果を書く前に同じidで作り直す。戻したバックアップの中で実行中のままになったほかの更新の行は、中断（`update_interrupted`）にする。

- データベースを戻すと、バックアップ（マイグレーションの直前）から復元までの間の変更が失われる。自動の復元（webが応答しないとき）は、更新の開始から数分のうちに行われるので、失われるのはその間の変更である。番組の情報と録画の記録は、復元のあとの突き合わせが取り込み直す。利用者の操作（予約、残す、視聴の記録）は取り込み直せないので、手動の復元では、確認の画面にバックアップの時刻を表示する（§7.6）。
- 録画したデータ（全録、変換済み）は、復元で削除しない。新しいバージョンが作成したファイルで、古いバージョンが知らないものは、そのまま残る。
- 古いイメージの整理（`installer.md` §5.1）は、1つ前のイメージを残す。動作していないコンテナがあるときは整理しない、という決まりもある。復元の記録のイメージの扱いは§8.3。

### 8.3 復元のために残すイメージ（控えのタグ）

古いイメージの整理が「1つ前」を決める`previous-images`（動作しているイメージが変わった更新で書き換わる）と、復元の記録`previous-release`（バージョンが変わった更新でのみ書き換わる）は、書き換わる時期が異なる。バージョンの変わらない更新（全録のみの再作成、途中で停止した更新のやり直し）のあとは2つが食い違うので、整理は復元の記録のイメージも残す。

- **控えのタグ**：復元の記録の`image=<composeのタグ> <id>`のイメージ（mirakcを除く）に、`<リポジトリ>:prev-<タグ>`（例`mirune-web:prev-dev`、`mirune-worker:prev-nvidia`、前置き`MIRUNE_IMAGE_PREFIX`はそのまま）を付ける（lib.shの`prev_image_tag`・`tag_record_images`）。composeが参照するタグ（`mirune-web:dev`など）とは重ならない（`prev-`で始まるタグはcomposeの参照に使用しない）。複数のサービスが同じidのとき（webとdb-migrateなど）も、composeのタグごとに1つ付く。名前が残るので、buildでcomposeのタグが新しいイメージへ移っても、元のイメージは名前のない（`<none>`）イメージにならず、`docker image prune`（名前のないもののみ）で消えない。`docker image prune -a`では消える（手順書に記す）。
- **付ける時期**：更新の始め（`prev_release_begin`。buildの前）に、この更新の記録（`previous-release.new`）のイメージに付ける。前の控えのタグは、同じ名前なので、ここで新しい記録のイメージへ移る（前のイメージは名前を失うが、削除はしない）。更新の終わり（`prev_release_commit`のあと）に、復元に使用する記録（`previous-release.new`があればそれ、なければ`previous-release`）のイメージに付け直す。バージョンの変わらない更新は1つ前の記録を残すので、ここで控えのタグが1つ前の記録のイメージに戻る。コンテナに触れる前に失敗してソースを戻したとき（`self-update.sh`が`previous-release.new`を消す）も、`previous-release`のイメージに付け直す。
- **整理が残すもの・消すもの**（`installer.md` §5.1の表に加えて）：
  - 残す：動作しているコンテナのイメージ、composeのタグのイメージ、`previous-images`、**復元の記録（`previous-release`と`previous-release.new`）の`image=`のid**。復元の記録は次の更新の成功で置き換わるので、「復元できる間（次の更新まで）」残る。
  - 外す：控えのタグのうち、復元の記録にないもの（2つ前のバージョンの分）。ただし、残すイメージに付いた控えのタグは外さない（名前が1つのみのイメージから外すと、イメージごと削除されるため）。
  - 消す：上のどれにも当たらない、Miruneが作成したイメージ。`container=`の行のid（db-migrateが前回使用した古いwebのイメージなど）は、復元で使用しないので残す対象にしない。
- **途中で停止した更新のやり直し**：`self-update.sh`が残した`previous-release.new`にすでに`image=`の行があれば、`update.sh`は書き足さない。書き足すと同じタグの行が2つになり、復元が最初の実行で作ったイメージに付け直していた。
- **復元**：`update.sh --rollback`は記録のidでタグを付け直す。控えのタグは、idが整理で消えないための名前で、復元の判定には使用しない。
- **空き容量**：残すのは1世代のみ（復元の記録の分）。見込みの`disk`は変えない（§7.2）。

## 9. 自動の更新

既定では行わない（§14のQ4）。新しいバージョンは知らせるのみで、更新は管理者が画面か端末で開始する。理由：workerの置き換えで視聴中の再生が停止する、変換の待機が長いことがある、v1.0.0までは更新の前に読む事項があることがある。

（将来の案）設定「自動で更新する」を追加する場合は、全録の再作成が不要で、`beforeUpdate`が空の更新のみを、メンテナンス時刻に、視聴中の再生がないときに行う。coordinatorが`update-apply`の行を作成する形で、この設計の上にそのまま追加できる。

## 10. チューナーPC（`deploy/tuner-pc`）

チューナーPCは、Mirune本体のmirakcのイメージを、そのマシンでbuildして使用する（`tuner-pc-setup.md` P3）。DBも`guard`もない。更新が必要なのは、`deploy/mirakc/`か`deploy/tuner-pc/`が変わったときのみである。

- **要否の表示**：`install.sh --tuner-pc`（`tuner-pc.sh`）が、用意のたびに`<データの置き場>/mirakc/mirune/version.json`（`{ version, tunerPcHash }`）を書き、mirakcの設定（`config.sh`が生成する。イメージは変更しない）の`server.mounts`で`/mirune`のディレクトリを配る（URLは`/mirune/version.json`）。定義を初めて足す回はmirakcが再起動するので、`RECREATE`の確認を出す。coordinatorのマシンの確認（`host-health.ts`）がこれを読み、`settings`の`machines.tuner_pc`に要否を書く（`tuner_hosts`に検出の結果の列はないため）。比べる相手は、録画サーバーのworkerのイメージをbuildするときに書き込む指紋（`apps/worker/dist/tuner-pc-hash`。`release.json`の`hashes.tunerPc`と同じ求め方。指紋には、このマシンで生成する`compose.local.yml`を含めない）。指紋が違い、チューナーPCのバージョンが録画サーバーより新しくないときに、マシンのカードに「このマシンの更新が必要です。」と実行するコマンドを表示する。ファイルがない（Mirakurunなど、Miruneのインストーラーで用意していないマシン）は、何も表示しない。
- **更新の実行**：チューナーPCで、`./deploy/update/self-update.sh --tuner-pc`を実行する（ソースを取得して置き換え、`install.sh --tuner-pc`を実行する。イメージの入力が変わっていれば、確認（`RECREATE`）のあと再作成する）。再作成の間、そのマシンで受信している局の全録が中断するので、確認の文に見込みを表示する。録画サーバーの画面からは実行しない（U14）。
- 録画サーバーの更新は、チューナーPCの更新を待たない。チューナーPCが古いままでも、受信は動作する（互換を壊す変更は、`beforeUpdate`に記載する）。
- 録画サーバーの`release.json`の取得元の設定は、チューナーPCにも同じ鍵で置く（`<データの置き場>/release.env`。`tuner-pc.sh`が質問して書く）。トークン（`MIRUNE_RELEASE_TOKEN`）を追加することがあるので、権限は**600**、所有者は**これを読む利用者**にする。読むのは`self-update.sh --tuner-pc`で、実行するのはインストーラーを実行した利用者（sudoで実行したときはsudoした利用者（`SUDO_UID`）、Proxmoxのホストではroot）である。`tuner-pc.sh`の`secure_release_env`が、作成のたびと、記録があって質問しない再実行のたびに、所有者と権限を確かめて直す（所有者や権限が異なる記録は、次のインストールか更新で直る）。`self-update.sh --tuner-pc`も、実行した利用者が所有者なら、読む前に600にする。

## 11. Windows（WSL2）

- Miruneの本体は、WSL2のLinuxの環境（distro）の中の`~/mirune`で動作する。`guard`もその中で動作するので、**画面からの更新は同じ形で動作する見込み**（実行役が入るのはdistroのpid 1の名前空間。実機で確認する。§15）。ディスクの追加（`disk-wizard.md` K4）と異なり、Windows側でしかできない作業はない。
- **ZIPから入れた環境**：`self-update.sh`の「成果物から入れた木」の経路（§6.1の5）で、distroの中の`~/mirune`を置き換える。画面から、または`wsl -d mirune -- sh -c 'cd ~/mirune/deploy && ./update/self-update.sh'`。手順書（`docs/runbook/install-windows.md`）の「ZIPを展開して上書きする」手順は、最初の1回の移行の手順としてのみ残す。
- **Windows側のファイル**（`deploy/windows/`：起動のタスク`mirune-boot.ps1`、アンインストーラー、`.wslconfig`の設定）：Windows側の取得の場所（`$HOME\mirune`）にあり、distroの中の更新では置き換わらない。
  - インストールのときと`-Update`のときに、Windows側の`deploy/windows/`の指紋とバージョンを`state.json`と、distroの中の`deploy/windows-state/host-hash`に記録する（webは読み取り専用でマウントする）。webのイメージをbuildするときに書き込む指紋（`release.json`の`hashes.windowsHost`と同じ求め方）と異なり、Windows側のほうが新しくなければ、「Miruneの更新」に「Windows側のファイルの更新が必要です。」と手順を表示する。記録がなければ（Linuxのマシン、この仕組みより前のインストール）、何も表示しない。
  - 更新は`install-windows.cmd -Update`：distroの中の新しい木の`deploy/windows`を、distroの中からWindows側（`/mnt/…`）へ写し、起動のタスクを登録し直す（管理者のPowerShellから`\\wsl$`を読まない）。Windows側で新しいZIPを取得する必要はない（§14のQ9）。
- `self-update.sh`を呼ぶ`mirune-update.cmd`（`windows.md` §4）を、`deploy/windows/`に置く（ダブルクリックで実行する）。

## 12. 配置パターンでの確認

| パターン | 更新 |
| --- | --- |
| 一体（チューナーも同じマシン） | 画面から。全録の変更があれば確認（§7.2） |
| 分離（チューナーPCが別） | 録画サーバーは画面から。全録（`mirakc-a`）は録画サーバーにあるので、確認は同じ。チューナーPCは要否を表示し、そのマシンでコマンド（§10） |
| 複数のチューナーPC | マシンのカードごとに要否を表示する。1台ずつ更新すれば、中断するのはそのマシンの局のみ |
| 変換マシンの追加（パターン5。まだ作っていない。`skeleton.md` §2.4） | ワーカーのバージョンを送る経路を作り（§16）、録画サーバーと異なるワーカーにラベルを表示する（§3.4）。そのマシンの更新は、そのマシンで`self-update.sh`。変換の受け付けの停止の合図は、今も古いバージョンのワーカーを判別する（`update.sh`の終了コード5）。パターン5を作るときに、この節を見直す |
| Windows（WSL2） | §11 |
| `mirakc-b`を持たない構成、asrのある構成 | `update.sh`の今の分岐のまま（画面からの更新は、`update.sh`を呼ぶのみ） |

## 13. 実装の構成

実装の対象は、§3〜§11の各節に記載する。

## 14. 選択肢のある事項の決定

| # | 事項 | 決定と理由 |
| --- | --- | --- |
| Q1 | GitHubのリリースの作成 | GitHub Actionsがタグから作成する。リリースを作成する権限をGitHubの中に閉じられる（既定の`GITHUB_TOKEN`） |
| Q2 | 環境が確かめる先 | 設定で差し替える。公開の成果物の既定はGitHub。1つの環境が見る先は1つ。1つの系列を追うほうが取り違えない |
| Q3 | イメージを配る形 | その場でbuildする（成果物はソースのみ）。イメージを配るには、GPL・LGPLの対応するソースの提供と、NVIDIAの部品の再配布の条件を満たす仕組みが先に必要である。workerは4変種で最大5 GB超、asrはcudaを含み、タグごとに数十GBをpushすることにもなる。画面からの更新はこの形でも成立し、入力が変わらないイメージは作成しないので、多くの更新は短い |
| Q4 | 確認の間隔と、自動の更新 | 1日に1回確認する。自動の更新は行わない。リリースの頻度に対して1日で十分で、APIの回数の制限にも掛からない。自動の更新は、視聴中の再生の停止と、v1.0.0までの「更新の前に読む事項」があるため行わない（§9） |
| Q5 | ホームの知らせを表示する相手 | 管理者のみ。標準ユーザーは更新できず、設定も開けない |
| Q6 | 失敗したときの復元 | webが応答しないときのみ自動で復元し（データベースも直前のバックアップから）、ほかは画面のボタンで手動。webが応答しないと、画面から復元を指示できない。直後の自動の復元なら、失われる変更は数分の分に限られる。webが動作している場合は、データベースを戻すと利用者の操作が失われるため、確認を求める |
| Q7 | 全録の再作成が必要な更新を、画面からどこまで行うか | 見込みを表示し、「本体のみ」か「全録も（確認つき）」を選択させて、その場で実行する。中断することと長さの見込みを事前に知らせて確認を求める。時刻を予約して無人で再作成する形は、録画が戻らなかったときに気づけないので採らない |
| Q8 | チューナーPCの更新 | 要否を画面に表示し、そのマシンで実行するコマンドを案内する。録画サーバーから実行する形は、マシンの間の経路と権限が増える。チューナーPCの更新が必要になるのは、mirakcと受信コマンドが変わったときのみで、頻度が低い |
| Q9 | Windows側のファイルの更新 | `install-windows.cmd -Update`が、distroの中の新しい木からコピーする。取得が1回で済み、Windows側とdistroの中のバージョンが食い違わない |

注（イメージをレジストリから取得する配り方にするとき）：`compose.yml`の`image:`にバージョンのタグを入れると、`mirakc-a`の`config-hash`がバージョンごとに変わる（U2）。pullの配り方では、`update.sh`の全録の定義の比較を「`image:`の行を除いた定義」に変更し、イメージの変更は`image_fingerprint`で判定する必要がある。その場でbuildした環境からpullへ切り替える最初の1回は、層が変わるので全録の再作成の確認が必要である。

## 15. 試験と、実機での確かめ方

### 15.1 試験

- `deploy/update/lib.test.ts`：`app_version`（成果物の木、タグの上、タグのあと、変更あり）、指紋へのバージョンの反映、`.env`に`MIRUNE_VERSION`があるときの中止。
- `deploy/install/compose.test.ts`：`MIRUNE_APP_VERSION`を変えても`mirakc-a`の`config-hash`が変わらないこと（U2の回帰の試験）。`MIRUNE_RELEASE_*`がworkerにのみ渡ること。
- `scripts/`：`release-assets.sh`（中身、`deploy/RELEASE`、`SHA256SUMS`、`release.json`の形）、`release-notes.mjs`（節の切り出し、節がなければ失敗）。
- `packages/shared/src/release/`：GitHub・GitLabの応答の読み取り（作り物の応答）、先行版と下書きの除外、バージョンの比較、`minUpdateFrom`、`http`の拒否、トークンがログに出ないこと。
- coordinator（結合試験）：`release-check`が`settings`に書くこと、失敗で前回の内容を残すこと、`none`でジョブを登録しないこと。
- `deploy/update/self-update.test.ts`（`docker`・`curl`・`git`を作り物にする）：照合の不一致で何も変更しない、古いバージョンの拒否、gitの木の変更ありの拒否、成果物の木の上書きで4つの設定を残すことと消えたファイルの削除、buildの失敗でソースを元に戻す、`lock`の二重の実行、所有者を戻すこと。
- `deploy/update/update.test.ts`：進み具合のJSON、`--plan`が何も作成・再作成しないこと、対話なしで全録を再作成しないこと、`previous-release`の記録、`--rollback`（タグの付け直し、マイグレーションの有無でのデータベースの復元の分岐、mirakcを戻さないこと）。
- `deploy/storage/update-task.test.ts`：取得が1件ずつ、入力の検証（バージョンの形、真偽値以外）、`includeRecording`が`true`でなければ`--include-recording`を渡さないこと、実行役の二重の起動の拒否、古い`running`の片づけ、`disk-*`の作業と互いに妨げないこと。
- web：APIの権限（標準ユーザーは403）、同時実行の409、確認の画面（全録に変更があるとき、選択とチェックがそろうまで実行できない）、取得の失敗の間の「再起動中」、`notices`（管理者のみ、鍵、確認済みで非表示、新しいバージョンで再表示、赤い丸を付けない）、`ui-wording.test.ts`。
- マイグレーション：種類の制約と`workers.version`の追加の結合試験（`runMigrationsThrough`）。

### 15.2 実機での確かめ方

1. 試しのタグを付け、リリースと4つの成果物ができること。`SHA256SUMS`が合うこと。
2. 検証に使用する環境の`.env`に取得元を設定し、「今すぐ確認」で新しいバージョンが表示されること。管理者のホームに1行が出て、標準ユーザーには出ないこと。「確認しました」で消えること。
3. 全録に変更のない更新を画面から実行する。全録の`mirakc-a`のコンテナIDが変わらないこと、録りこぼしの確認（`report recording`）に切れ目がないこと、webが停止している間の画面が「再起動中」になり、戻ったあとに結果が表示されること、`GET /api/version`と設定・マシンの一覧のバージョンが新しくなること。
4. 変換中に更新を開始し、変換の完了を待機して置き換わること。「待機せずに続行する」で置き換わること。
5. 全録に変更のある更新（`deploy/mirakc/`を変えた試しのバージョン）で、見込みに全録の再作成が出ること。「本体のみ更新する」で全録が中断しないこと。そのあと「全録を更新する」で、表示した見込みの範囲で録画が戻ること。
6. 起動しないwebの試しのバージョン（マイグレーションなし・あり）で、自動で前のバージョンに復元され、全録が中断しないこと。マイグレーションありのとき、データベースが直前のバックアップに戻ること。
7. 画面のボタンからの復元。
8. 更新の途中で`guard`が再作成されても、更新が最後まで進むこと。更新の途中でホストを再起動したとき、行が`failed`になり、もう一度実行できること。
9. 画面からの更新（root）のあと、端末で一般の利用者として`update.sh`を実行できること（所有者、`BUILDX_CONFIG`）。
10. チューナーPC：`/mirune/version.json`が読めること、古いチューナーPCのカードに要否が表示されること、`self-update.sh --tuner-pc`で更新されること。
11. Windows（WSL2）：画面からの更新が最後まで進むこと（実行役の`nsenter`）。ZIPから入れた環境を、`self-update.sh`で更新できること。`install-windows.cmd -Update`で起動のタスクが新しくなること。
12. GitHubの側：タグのpushでリリースが作成されること、公開の成果物から入れた環境が、GitHubを確かめる先として更新できること。

## 16. 未確認事項

- [ ] WSL2のdistroで、`--pid=host`の特権コンテナから`nsenter -t 1`で入り、distroの中のdockerとファイルを使用できるか（systemdが有効な場合とそうでない場合）
- [ ] 実行役がrootで実行する`git fetch`を、木の所有者として実行したとき（`runuser`）、利用者のSSHの鍵やトークンの保存が使用できるか。使用できない環境の割合が高ければ、gitの木でも成果物のtarで上書きする案に切り替える（木に変更が入る）
- [ ] mirakcの`server.mounts`で、状態のディレクトリの中の1つのファイルを配れるか（§10）。配れなければ、チューナーPCの要否は表示しない（Q8の(c)になる）
- [ ] `admin backup restore`を、web・workerを停止した状態で、確認の入力なしで安全に実行できるか。復元に要する時間（データベースの大きさによる）
- [ ] 更新で全録を再作成していた場合に、本体のみを前のバージョンへ戻して、新しいmirakcのイメージと古い本体の組み合わせで動作するか（受信の方法が変わる更新。`EXIT_IMAGE_OUTDATED`の逆の向き）
- [ ] `setup_tasks`の行が削除される時期（更新の記録を10件表示するのに足りるか。足りなければ、`settings`の`release.history`に結果を転記する）
- [ ] 自前のGitLabがLANの中で`http`のみの環境の扱い（今は拒否。許可する鍵を追加するか）
- [ ] 成果物の署名（minisignやcosign）。今は`SHA256SUMS`の照合のみで、取得元が乗っ取られた場合を防げない
- [ ] GitHubのAPIの、認証なしの回数の制限（1時間に60回）が、同じ回線の複数の環境で問題にならないか（1日1回なら問題にならない見込み）
- [ ] encoder・streamerのみのマシンのバージョンの表示。これらはDBに接続せず（`skeleton.md` §4.1）、`workers`に行を作る経路もないため、未対応。変換マシンの追加（パターン5）を作るときに、Redisの心拍などの経路を決定する
- [ ] 新しいバージョンのDiscordへの通知（要望があれば、`notify`の種類を追加する）
- [ ] 見込みの「イメージの作成に要する時間」の精度（前回の時間は、変わったイメージが異なると当てにならない）
- [ ] 控えのタグ（§8.3）を付けたあとの、更新と整理と復元の通し（実機。`docker image ls`で`prev-`のタグと、整理のあとも記録のidが残ること、`--rollback`の成功）。containerdのイメージの保存場所（`docker info`の`driver-type io.containerd.snapshotter.v1`）でも、`docker inspect`の`.Image`と`docker image ls --no-trunc`の`.ID`の形が揃うか

## 17. ほかの文書との関係

更新に関する`installer.md`（I14・I16・§5）、`tuner-pc-setup.md` §9、`disk-wizard.md`、手順書の記載は、この設計に合わせる。

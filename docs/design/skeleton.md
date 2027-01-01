# リポジトリの骨格

Miruneのモノレポ（web / worker / shared）、Docker Compose、DBスキーマの骨格の設計である。この骨格の決定事項は§8にまとめる。

**この文書の位置づけ**：機能ごとの詳細は機能ごとの設計書に記載し、この文書の本文には含めていない箇所がある。本文と実装が異なる主な箇所は、次の「今の実装との違い」に集約し、本文の該当箇所にも注を付与する。食い違う場合は、実装と機能ごとの設計書を正とする。

### 今の実装との違い

| 箇所 | この文書の本文 | 今の実装 | 詳しい設計 |
| --- | --- | --- | --- |
| §1.1 `deploy/` | `compose.tuner-pc.yml`、`compose.remote-worker.yml`がある | どちらもない。GPUごとの`compose.nvidia.yml`・`compose.intel.yml`・`compose.amd.yml`と、インストーラーがマシンごとに作成する`compose.local.yml`を使用する。ほかに`install/`（インストーラー、アンインストーラー）、`update/`、`reset/`、`windows/`、`storage/`、`vendor/`などがある | `installer.md`、`windows.md`、`reset.md` |
| §2.1 `pcscd`（サイドカー） | 独立したサービス | 作成していない。pcscdは`mirakc-a`のコンテナ内で動作し、ソケットを名前付きボリューム`pcscd-run`で`mirakc-b`と共有する | §2.1.1 |
| §2.1 `mirakc-a` | 1つのmirakcが全局を録画する | 全録用のチューナーごとにmirakcのプロセスを分割し、同じコンテナ内で動作させる（チューナー別のmirakc。ポートは40780〜40799）。既存の環境は1プロセスの形（40772）のまま動作し、移行できる | `timeshift-hot-change.md` |
| §2.1・§6.1 `mirakc-b`の復号 | 付与しない | 付与している（予約録画で必要なため） | §2.1.1、`reservation.md` §3.1 |
| §2.1 そのほかのサービス | — | 管理コマンド用の`admin`と初期化用の`reset`（どちらもprofile `tools`。常駐しない） | `reset.md` |
| §2.1 置き場所 | ルートをそのままマウント | 置き場所の目印（`.mirune-storage`）を確認し、ない場合は全録も変換も書き込まない。録画用のディスクを検出できない場合は通知する | `installer.md` §17 |
| §2.4 追加の変換マシン（パターン5） | composeがある | **まだない**。composeも、別のマシンのworkerの登録もない。encoderがDBに接続しない構成（§4.1）は維持している | — |
| §3.2 テーブル | 下の表の一覧 | 機能の追加に伴うテーブルと列がある（§3.2の末尾の表）。正はスキーマ（`packages/shared/src/db/schema/`）とマイグレーション | 機能ごとの設計書 |
| §4.2.1 番組情報の取り込み先 | 全録の局はA、それ以外はB | 全録していない局は、ネットワーク越しのマシンが保持していればそのマシンから、保持していなければBから | `epg-sources.md` |
| §4.5 キュー | 下の表の一覧 | 初期設定、CMスキップなどのキューがある。正は`packages/shared/src/queue/names.ts` | `setup-wizard.md`、`cm-detection.md` §4.7 |
| §5 アダプター | 下の木の構成 | ファイルの構成が異なる。正は`apps/worker/src/adapters/` | `encoders.md`、`playback.md` |
| §4.1 ジョブのID | `convert:<mediaId>` | `convert-<mediaId>`（BullMQのIDは`:`を含められない） | — |
| ユーザー | Tailscaleのヘッダーで自動ログイン | ログインはない。ユーザーは管理者と標準ユーザーに分かれ、画面で選択する | `users.md`、`plain-server.md` |

番組の番号（`programs.id`）は放送の番号から切り離し、録画1回分の表（`recordings`）を持つ（`docs/design/program-identity.md`）。

## 0. 設計を縛る実測と前提

実測の結果のうち、骨格に直接影響するもの。

| # | 実測・確定事項 | 設計への反映 |
| --- | --- | --- |
| R1 | 番組の通常終了で`timeshift.record-ended`は出ない（1回の観測。ソースの読みと一致）。次の番組の`record-started`が開始の約1秒後に到着し、終了した番組はrecords APIで`recording: false`になる | 番組終了の検知は「`record-started`を合図にrecords APIを読み直す」1本の冪等な処理（突き合わせ）に集約する。同じ処理を定期（既定5分）にも実行し、SSEは処理を早める合図としてのみ扱う（§4） |
| R2 | `record-updated`のrecordIdは更新時刻の秒で、録画IDではない | `record-updated`は無視する。鍵に使用するのは`record-started`のrecordIdとrecords APIの`id`のみ |
| R3 | ts-fileは事前に通常ファイルとして存在し、大きさはchunk-size × num-chunksぴったりでなければならない。data-fileも必須で拡張子は`.json`。空のdata-fileは「記録なし」として読まれる。data-fileの中身（service-id、chunk-size、num-chunks − num-reserves）が設定と食い違うとmirakcは起動せずに終了する（公式資料） | mirakc Aの設定生成は「YAMLを書く」だけでなく「リングファイルの確保・大きさ合わせ・data-fileの作成（必要なら削除）」まで含む（§6）。放送画質の期間を変更すると未変換の番組が削除される、という要件書の警告はこのdata-file削除に対応する |
| R4 | mirakcのイメージに復号器はない。ホストのpcscdソケットはプロトコルのバージョンが合わず、コンテナ内でpcscdを動作させると成功した | mirakc用のイメージは自前（mirakc + pcscd + libaribb25）。pcscdはmirakcと同じDebian系イメージの中で動作させる（§2） |
| R5 | `/records/{id}/stream`は書き込み済みの分のみを返して終了する（録画中は206、未書き込みなら204）。records APIの`size`はチャンク（154MB、約75秒）が埋まるごとに更新される。ライブの`/stream?record=`は未書き込み領域（ゼロ）や古いデータまで送出する | 切り出しは`/records/{id}/stream`を`recording: false`になってから1回で読み取る。ライブAPIは使用しない。「始めから再生」と全録中の局のライブは要件書の想定どおりにならないため、代案を提示する（§4.6、決定D3） |
| R6 | 変換は`--avsync forcecfr`が必須（乱れの後のタイムスタンプ逆転で停止する）。標準は`qvbr 36`、インターレース解除はbwdif、Bフレームなし。一括（tsreplace `-e`）と2段階（`-r`）の出力はsha256まで一致 | 変換は一括方式を既定にし、`--avsync forcecfr`を除外できない引数として固定する（§5）。プロファイルの初期値は標準qvbr 36 / bwdif |
| R7 | 放送の乱れ（TEI 318パケット、CCエラー39）がある録画でも変換は通る。tsreplaceはTEIパケットを破棄し、音声のデコードエラーは元由来 | 検証の合否は「映像のデコードエラー0、再生時間差1秒以内、映像以外のPIDと種類が元と同じ」で判定し、音声のエラー件数は元のTEI数と突き合わせて記録のみ行う。TEI/CCは切り出し時に計数して`program_media`に記録する（§4.3） |
| R8 | データ放送は変換版に残す。映像以外は約1.24GB/時で変換では減少しない | 容量見積もりの定数に含める。データ放送PIDを除去するオプションはMVPでは作成しない |
| R9 | 設計は8chを前提にする。最初の通し実装は2局で動作させる。環境ごとの録画データは移行しない | データ移行の仕組みは作成しない。設定とDBのバックアップ・復元のみ準備する |
| R10 | 実測ビットレート 約7.46GB/時（地デジ1局）。46分番組の変換は約5.5分（約8.8倍速）、エンコーダー使用率50% | リングの大きさ（num-chunks）は7.5GB/時を既定の換算値にし、局ごとの実測で置き換える。同時実行数の初期値は1とし、2に増やす余地は実測で判断する |

公式資料で確認したこと（mirakc `docs/config.md`、`events.md`、`web-api.md`、mainブランチ）：

- `server.addrs`は配列で`http:`と`unix:`を混在できる。`tuners[].command`はMustache。`filters.decode-filter.command`の既定は空。`timeshift.recorders.<name>`は`service-id`、`ts-file`、`data-file`、`chunk-size`（既定154,009,600、8192の倍数、8192×188の倍数を推奨）、`num-chunks`（2より大）、`num-reserves`（既定1）、`priority`（既定128）、`uses`（`tuner`、`channel-type`、`channel`）を持つ
- イベントは`/events`。`epg.programs-updated`は`serviceId`を持つ。`timeshift.*`は`recorder`と`recordId`だけで`serviceId`を持たない
- `/api/services/{id}/programs`で局ごとの番組一覧を取得できる（mirakc拡張）。`/api/programs`などはクエリに対応しない
- 設定の再読み込み（SIGHUPなど）は資料に記述がない → 再起動で反映する前提にする
- `uses.tuner`を省略できるかは資料で確認できなかった（**未確認**。§6と決定D5）
- `jobs.<名前>.schedule`は秒つきの7項目のcron（秒 分 時 日 月 曜 年）。mirakc 3.4.92の既定は、scan-servicesが`0 1 8,20 * * * *`、sync-clocksが`0 11 8,20 * * * *`、update-schedulesが`0 21 8,20 * * * *`（いずれも1日2回）。各ジョブに`disabled`がある（mirakcの`docs/config.md`の3.4.92タグ）

## 1. リポジトリ構成

### 1.1 パッケージ

pnpm workspaceのモノレポ。Node 22 LTS、TypeScript 5 strict。

```
mirune/
├─ apps/
│  ├─ web/                 Next.js（App Router）。画面、API Route、HLS の配信口
│  └─ worker/              長く動く Node プロセス。役割（role）を環境変数で切り替える
├─ packages/
│  └─ shared/              web と worker が共有するもの（下記）
├─ deploy/
│  ├─ compose.yml          録画サーバー用（profiles で構成を切り替える）
│  ├─ compose.nvidia.yml / compose.intel.yml  GPU の渡し方（§2.2）。マシンごとの compose.local.yml はインストーラーが作る
│  ├─ install/ update/ reset/ windows/  インストーラーとアンインストーラー、更新、初期化、Windows の下ごしらえ
│  │                    （compose.tuner-pc.yml と compose.remote-worker.yml はない。§2.3、§2.4）
│  ├─ mirakc/              自前の mirakc イメージ（Dockerfile、entrypoint）
│  ├─ worker/              worker イメージ（Dockerfile。NVIDIA / Intel / CPU の 3 変種）
│  ├─ web/                 web イメージ
│  └─ .env.example
├─ docs/
├─ package.json / pnpm-workspace.yaml / tsconfig.base.json / eslint.config.mjs / vitest.workspace.ts
└─ .gitlab-ci.yml
```

`packages/shared`はひとつのパッケージにし、サブパスで分割する（`@mirune/shared/db`のようにimportする）。パッケージを増やすより設定ファイルの重複が少なく、1人開発では循環参照の心配もない。

| サブパス | 中身 | 使う側 |
| --- | --- | --- |
| `shared/db` | Drizzleのスキーマ、マイグレーション、接続（`createDb(env)`） | web、worker（coordinator） |
| `shared/domain` | 純粋関数：変換の可否と画質の決定（`decideConversion`）、優先度（`computePriority`）、リングの大きさ換算（`ringChunks`）、シリーズ判定、保持の削除順。DBもプロセスも操作しない | web、worker |
| `shared/mirakc` | mirakc APIの型付きクライアント（zodで検証）、SSEの購読、**設定ファイルの生成**（`buildMirakcConfig`）、リング計画（`buildRingPlan`） | web（設定保存）、worker（イベント、切り出し） |
| `shared/queue` | BullMQのキュー名、ジョブのペイロード型（zod）、Redisのキー名。キューを作成する関数 | web（投入）、worker（処理） |
| `shared/env` | 環境変数のzodスキーマ。`loadEnv('web' \| 'worker')` | 両方 |
| `shared/types` | 画面とAPIが共有するDTO。内部用語を使用しない名前（`BroadcastQualityCopy`、`ConvertedCopy`など） | 両方 |

`apps/worker`の中は役割ごとにディレクトリを分割する（§4、§5）。

```
apps/worker/src/
├─ main.ts               MIRUNE_ROLES を読んで役割を起動する
├─ roles/
│  ├─ coordinator/       SSE 購読、突き合わせ、EPG 取り込み、保持・削除、登録、通知、設定の適用（録画サーバーに 1 つだけ）
│  ├─ encoder/           変換ジョブ、保存のコピー、書き出し、サムネイル（どのマシンでも、複数可）
│  └─ streamer/          視聴のためのトランスコード（HLS、ライブ用 MPEG-TS）
├─ adapters/             外部コマンドと外部 API の薄い層（§5）
└─ jobs/                 ジョブ名ごとの処理本体。adapters と shared/domain だけに依存する
```

### 1.2 型チェック・lint・テスト

| 項目 | 道具 | 決まり |
| --- | --- | --- |
| 型 | `tsc --noEmit`をパッケージごとに。`strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes` | 通らない変更はコミットしない |
| lint | ESLint 9（flat config）、typescript-eslintの`strict-type-checked` + `stylistic-type-checked`、`eslint-plugin-import-x`。Prettier | webは`eslint-config-next`を重ねる |
| 単体テスト | Vitest。`shared/domain`、`shared/mirakc`（設定生成はパターン1・2・3・6のスナップショット）、`adapters`の引数組み立て、TS検査器 | 放送TSをfixtureに含めない（著作物）。TS検査器のテストはPAT/PMT/ヌルパケットを生成してCCエラーやTEIを人工的に挿入したものを使用する |
| 結合テスト | Vitest + testcontainers（Postgres、Redis）。突き合わせ、登録、削除順の確認。mirakcはモックHTTPサーバー（records APIとSSEを再生する） | Postgres・Redisは`@mirune/shared/testing`が準備する：手元はtestcontainersでコンテナを起動し、CI（特権なしのrunnerでdindを使用できない）はGitLabのservicesのPostgres・Redisを環境変数`MIRUNE_TEST_DATABASE_URL`・`MIRUNE_TEST_REDIS_URL`で渡す。共有の場合は試験ごとに別のデータベース（`CREATE DATABASE`、終了後に削除する）とRedisの別の番号（1番から。0番に借りている印）を使用するため、並列でも干渉しない。試験の中でRedisを空にするのは`FLUSHDB`（`FLUSHALL`はほかの試験の番号まで削除する）。バックアップの試験の`pg_dump`・`pg_restore`は、手元はpostgres:16のイメージの中のもの、CIは`MIRUNE_TEST_PG_BINDIR`のpostgresql-client-16。`pnpm test:integration`は並列数を4に制限する（`--maxWorkers=4`）。41ファイルがそれぞれPostgresとRedisのコンテナを起動するため、既定の並列数（コア数 − 1）では起動が間に合わず、「container ports to be bound」のタイムアウトや時間に依存するテストの失敗が発生した。10コアの環境で92〜135秒（既定は約124秒で、うち4ファイルが失敗）で全件成功した |
| E2E | Playwright（web） | |
| CI | GitLab CI：`pnpm install --frozen-lockfile` → lint・typecheck・単体テスト・結合テスト・マイグレーションの確認 → イメージのビルド（web、workerの3変種、mirakc）。共有のrunnerは特権なしのため、イメージはkanikoでpushせずにビルドのみ確認する（`RUN --mount`のcacheは使用されず、`ADD --checksum`は照合されない） | mainへのpush、タグ、MR。イメージのビルドはmainとタグ、MRではイメージに含まれるもの（deploy/、apps/、packages/、依存）が変更されたときのみ |

実行はrootの`package.json`から`pnpm -r run lint`などで行う。Turborepoはビルド時間が問題になってから追加する。

### 1.3 共有する型の決まり

- DBの行型はDrizzleの`InferSelectModel`から取得し、画面に表示するDTOは`shared/types`で別に定義する。DBの列名（`mirakc_record_id`など）を画面側に漏らさない
- APIの入出力はすべてzodスキーマを`shared/types`に配置し、webのRoute Handlerと画面のfetchが同じスキーマで検証する
- ジョブのペイロードもzod。workerは受け取ったペイロードを必ず`parse`してから処理する（別マシンの古いworkerが新しいペイロードを受けたときに早く失敗させる）

## 2. Docker Compose

### 2.1 録画サーバー（`deploy/compose.yml`）

| サービス | イメージ | 待ち受け | ボリューム・デバイス | 備考 |
| --- | --- | --- | --- | --- |
| `postgres` | `postgres:16` | 公開しない（composeの内部ネットワークのみ） | `/var/lib/mirune/postgres` | `pg_trgm`を有効にする（番組名検索）。管理は`docker compose exec`。記録の行の頭に接続の名前（`%a`）を付与し、切断を記録する（`command`の`-c`で渡す。設定ファイルは配置しない。接続の行は、動作確認の`pg_isready`の分だけで1日に数万行になるため記録しない。動作確認は起動の直後のみ2秒おき、そのあと30秒おき）。接続の名前は`mirune-web`・`mirune-worker`・`mirune-admin`（管理コマンド）・`mirune-migrate`（db-migrate）・`mirune-backup`（`pg_dump`）・`mirune-update`（更新）・`mirune-watch`（ディスクの監視） |
| `redis` | `redis:7` | 公開しない | `/var/lib/mirune/redis` | `appendonly yes`（BullMQのジョブを再起動で失わない） |
| `pcscd` | — | — | — | 独立したサービスは作成しない。pcscdは`mirakc-a`の中で動作し、B-CASカードを1つのデーモンで保持して、ソケットをボリューム`pcscd-run`で`mirakc-b`と共有する（§2.1.1） |
| `mirakc-a` | 自前`mirune-mirakc`（mirakc 3.4.92-debian + libpcsclite1 + libaribb25 + 独自entrypoint） | なし（ホストに出さない） | `/var/lib/mirune/mirakc-a`（config.yml、ring-plan.json、EPGキャッシュ）、`${MIRUNE_RING_ROOT}:/srv/mirune/ring`、`pcscd-run:/run/pcscd`、`/dev/dvb`（一体構成のみ）、`device_cgroup_rules: c 212:* rmw` | 全録。entrypointがリングファイルの確保と再起動を担う（§6.4）。profile `recording`（更新で巻き込まれて再作成されない。§2.5） |
| `mirakc-b` | 同じ | `127.0.0.1:40773`（EDCBを使用する場合は決定D6） | `/var/lib/mirune/mirakc-b`（config.yml、EPGのキャッシュ）、`/dev/dvb`（一体構成のみ） | 予約・視聴。profile `managed-b`（`deployment.manage_mirakc_b`がtrueの構成のみ起動する。`.env`に`COMPOSE_PROFILES=managed-b`と`MIRAKC_B_URL`）。パターン3・4では起動しない。**復号する**（予約録画で必要なため）：pcscdは起動せず（`PCSCD=0`）、mirakc-aのpcscdのソケット（`pcscd-run:/run/pcscd`）を借用する（§2.1.1）。予約で録画するDRの置き場として`${MIRUNE_ARCHIVE_ROOT}`もマウントする。役割は、全録していない局の番組情報を空いているチューナーで収集すること（§6.1）と、通常の予約録画（`reservation.md`） |
| `db-migrate` | `mirune-web`と同じイメージ | なし | | 1回のみ実行してマイグレーションを適用する。`web`と`worker`は`depends_on: condition: service_completed_successfully` |
| `web` | `mirune-web`（Next.js standalone） | `${MIRUNE_HTTP_ADDRESS:-0.0.0.0}:${MIRUNE_HTTP_PORT:-8730}`（コンテナの中は3000） | `hls:/var/lib/mirune/hls`（tmpfs、streamerと共有）、`${MIRUNE_ARCHIVE_ROOT}:/srv/mirune/archive:ro`（書き出しのダウンロード、サムネイル） | 普通のサーバーとして、LANの1つの口で待ち受ける。ログインはなく、ユーザーは画面で選択する（`docs/design/users.md`）。tailscale serveは、この口へ転送するのみ。開けるのはLANとTailscaleからのみ（`docs/design/plain-server.md`） |
| `worker` | `mirune-worker:{nvidia\|intel\|cpu}` | `9100`（compose内部のみ。web → streamer） | `${MIRUNE_RING_ROOT}:ro`（保存のコピーで直接読み取る場合のみ。既定はAPI経由のため不要）、`${MIRUNE_ARCHIVE_ROOT}`、`/var/lib/mirune/work`（切り出し・変換の作業領域。高速なローカルディスク）、`/var/lib/mirune/logs`、`hls` | 既定は`MIRUNE_ROLES=coordinator,encoder,streamer`の1コンテナ。GPUは下記 |

- webの待ち受けは`${MIRUNE_HTTP_ADDRESS:-0.0.0.0}:${MIRUNE_HTTP_PORT:-8730}:3000`（`docs/design/plain-server.md` §2）。LANに公開しない場合は`MIRUNE_HTTP_ADDRESS=127.0.0.1`。mirakc A/B、Postgres、Redisは、従来どおり`127.0.0.1`か公開しない。tailscale serveはcomposeの外、ホストで`tailscale serve --bg --https=443 http://127.0.0.1:8730`を実行する（HTTPSを付与する場合。任意）。
- `MIRUNE_RING_ROOT`（例`/srv/mirune/ring`）と`MIRUNE_ARCHIVE_ROOT`（例`/srv/mirune/archive`）の2つのルートのみをコンテナに渡す。保存先（storages）はこのルートの下のディレクトリかマウントポイントとして登録する。composeは動的にマウントを追加できないため、ディスクを増設する場合はOS側でルートの下にマウントする。ZFSやLVMで統合した領域も同じ扱い
- PostgresとRedisの置き場は`MIRUNE_DB_DIR`（未指定なら`MIRUNE_DATA_DIR`）。録画と同じHDDに配置せず、SSDに配置する
- 時刻：すべてのコンテナに`TZ=Asia/Tokyo`。DBは`timestamptz`

### 2.1.1 mirakc Bの復号

`mirakc-a`の`/run/pcscd`を名前付きボリューム`pcscd-run`にし、`mirakc-b`にも同じボリュームを渡す（`deploy/compose.yml`。Bは`PCSCD=0`）。Bの設定の生成（`packages/shared/src/mirakc/config.ts`の`buildMirakcConfig`）は、復号されていないチューナーが1本でもあれば、Aと同じ`filters.decode-filter`を出力する。接続先のマシンが復号する構成（パターン4、マシンごとの「復号する場所」がマシン側）のチューナーは`decoded: true`にして、フィルターを通さない。`mirakc-b`は`mirakc-a`に`depends_on`しない（§2.5の注意のとおり）。

（カードリーダーの確認：初期設定の「準備の確認」は、mirakc-aの状態ディレクトリの`check-card-reader`→`card-reader.result`でpcscdの見え方を確認する。`deploy/mirakc/card-reader.sh`、`docs/design/setup-wizard.md` R13。カードの値は読み取らない。）

カードリーダーは1台で、mirakc-aのコンテナの中のpcscdが保持する（R4）。Bの`filters.decode-filter`（`arib-b25-stream-test -v 0`）は、Aのpcscdに共有モードで接続する。同じイメージのpcscdとlibpcscliteを使用するため、R4のバージョンの食い違いは起きない。pcscdを独立したサイドカーにする形は採らない（全録の構成を組み替えると、全録が停止する時間が発生するため）。

### 2.2 GPUの渡し方

workerのイメージを3変種にし、`.env`の`MIRUNE_WORKER_FLAVOR`で選択する。

| 変種 | ベース | 入れるもの | compose |
| --- | --- | --- | --- |
| `nvidia` | `nvidia/cuda:12.2.2-runtime-ubuntu24.04`（ホストドライバ535系に合うバージョン） | Node 22、ffmpeg、tsreplace 0.22、NVEncC 9.40（deb） | `deploy.resources.reservations.devices: [{driver: nvidia, count: all, capabilities: [gpu]}]`、`NVIDIA_DRIVER_CAPABILITIES=compute,video,utility`（videoがないとNVENC/NVDECを使用できない） |
| `intel` | `ubuntu:24.04` | Node 22、ffmpeg、tsreplace、QSVEncC、intel-media-va-driver-non-free | `devices: [/dev/dri:/dev/dri]`、`group_add: [video, render]` |
| `cpu` | `ubuntu:24.04` | Node 22、ffmpeg、tsreplace | なし。ソフトウェア変換と開発用 |

AMD（VCE）は`compose.amd.yml`で`/dev/dri`と`/dev/kfd`を渡す（`docs/design/encoders.md`）。

### 2.2.1 GPUを見失う問題（daemon-reload）と、その対策

**現象**：Dockerのcgroup driverがsystemdの環境で`systemctl daemon-reload`を実行すると、動作中のworkerのコンテナからGPUを使用できなくなる。コンテナの中の`nvidia-smi`は「Failed to initialize NVML: Unknown Error」、変換は「cuInit error:0x64 (CUDA_ERROR_NO_DEVICE)」で失敗する。ホストのGPUは正常で、`docker compose restart worker`で復旧する。

**原因**：Dockerのcgroup driverがsystemdのとき、NVIDIA Container Toolkitが起動時に横から（OCIのhookで）追加したGPUのデバイスの許可を、systemdのcgroupの管理が`daemon-reload`で書き換えて削除する、既知の不具合。OSの自動更新やパッケージの導入でも`daemon-reload`が実行されるため、利用者が何も操作しなくても発生する。コンテナのみが影響を受け、ホストからは観測できない。

**対策は二重にする**：

- **A. 起きにくくする：GPUのデバイスをcomposeに明記する**（NVIDIAの推奨する回避策）。workerに`devices:`で`/dev/nvidia0`（台数分）、`/dev/nvidiactl`、`/dev/nvidia-uvm`、`/dev/nvidia-uvm-tools`、`/dev/nvidia-modeset`を記述すると、Docker自身が許可したデバイスとして記憶し、`daemon-reload`で削除されない。デバイスの数と有無はマシンによって異なり、存在しないデバイスを記述するとコンテナが起動できないため、静的な`compose.nvidia.yml`には記述せず、**インストーラーがマシンごとに`compose.local.yml`へ書く**（`deploy/install/lib.sh`の`detect_nvidia_nodes`と`render_nvidia_worker`）。
  - 現在存在するもののみを記述する。GPU=nvidiaを選択した場合のみ。Windows（WSL2）は`/dev/nvidia*`がなく（GPUは`/dev/dxg`）、記述しない。MIGの`/dev/nvidia-caps`は使用しない。
  - 記述する先は`worker`のみ（streamerも同じコンテナ）。`mirakc-a`・`mirakc-b`の定義は変わらず、config-hashも変わらない（全録の再作成にならない。`compose.test.ts`）。
  - `/dev/nvidia*`が1つもない、`/dev/nvidia-uvm`がない（GPUの計算を一度も使用していないと作成されないことがある）場合は、インストーラーが警告して修正方法（`nvidia-modprobe -u -c=0`のあとに`--regenerate-compose`）を案内する。
  - 検出の結果は`.install-state/devices.txt`に`nvidia-node <パス>`で記録し、再実行で変化していれば差分を提示する。既存のマシンは`./install/install.sh --regenerate-compose`のあと`./update/update.sh`で適用する（workerが再作成される。変換中の番組の終了を待つ）。
  - **残る危険**：ホストの起動の途中でDockerが先に起動し、GPUのデバイスがまだ存在しないと、workerのコンテナが起動に失敗する（`restart: unless-stopped`が再試行する）。USBチューナーのデバイスと同じ性質。ドライバを入れ替えてデバイスの名前が変わった場合は`--regenerate-compose`を再実行する。
- **B. 起きても自動で立て直す：見失いを検知して、workerを再起動する**（`apps/worker/src/gpu/`）。
  - **検知**（どれか1つ）：①変換（tsreplace／NVEncC）の標準エラーに、GPUのデバイスにアクセスできない旨の行（`CUDA_ERROR_NO_DEVICE`、`cuInit error`、`Failed to initialize NVML`、`no CUDA-capable device is detected`）がある（`packages/shared/src/domain/gpu-lost.ts`の`isGpuLostFailure`。元の映像の読み取りの失敗とは別に扱う）。②再生のffmpeg（開始前の失敗、途中の失敗、ウォームアップ）の標準エラーに同じ行がある。③定期の確認：60秒おきに`nvidia-smi -L`を実行し、連続して2回失敗したら見失ったとみなす（1回の失敗では動作しない）。NVEncCを含むイメージ（`nvidia`）のみで動作する。`nvidia-smi`がなければ定期の確認のみ行わない。
  - **変換の扱い**：見失った失敗は**失敗と数えない**。`runConvert`が`RetryLater`（3分後、`GPU_LOST_RETRY_MS`）で待ちに戻し、試行の回数を消費しない。取り出しが完了していれば作業領域（`src.ts`と印）を保持し、立て直した後の試行では取り出しを省略する。CPU（avsw）への切り替え（読み取りの失敗の対策）は行わない。再生は失敗のまま（利用者が再度開く）。
  - **立て直し**：`GpuGuard.reportLost`が履歴を参照し、窓の中の回数が上限未満ならRedisに履歴を書き込んでから、プロセスを終了する（`main.ts`の`shutdown`。終了コード1、役割の停止は最長90秒）。`restart: unless-stopped`がコンテナごと再起動し、その際にNVIDIA Container Toolkitがデバイスの許可を再付与する。変換中のジョブは、workerの停止と同じ扱い（試行を消費せず待ちに戻り、取り出し済みの作業領域を保持する）。
  - **回数の上限**（`decideGpuRecovery`）：**1時間に3回まで**（`DEFAULT_GPU_RECOVERY_POLICY`）。履歴はRedisの`mirune:worker:<名前>:gpu-recovery`（再起動で消失しない。期限は窓の2倍）。上限に達したら再起動せず、変換は待ちに戻したまま、**通知**（Discord、`gpu_lost`、エラー）を送信する。ドライバの本当の故障、GPUの脱落、ドライバの更新後の不整合（`Driver/library version mismatch`）はこの経路に該当する。窓が経過すれば（最後の再起動から1時間後）、もう一度のみ立て直しを試行する。その間に`nvidia-smi`が成功したら上限の状態を解除する。履歴を読み書きできない場合（Redisに接続できない）は、計数できないため再起動しない。
  - **通知の経路**：workerのguardはDBに接続しない（encoderのみのマシンもある）ため、Redisの一覧`mirune:gpu:alerts`に出来事（`GpuAlert`）を積み、coordinatorがhealthの確認（1分ごと）のたびに取り出して`raiseNotification`で通知する（`roles/coordinator/gpu-alerts.ts`）。同じマシンの通知は30分に1回まで、guardが積み直すのは上限のままなら6時間ごと。文面は`notify-messages.ts`の`gpuLostMessage`（ですます調、内部用語を表示しない）。
  - **healthcheck**：`compose.nvidia.yml`のworkerに`nvidia-smi -L`の確認（30秒おき、3回失敗でunhealthy）を追加した。見失った間は`docker compose ps`でunhealthyと表示される。composeはunhealthyでは再起動しないため、再起動はworker自身が行う。
- **C. Dockerのcgroup driverはcgroupfsに変えない**。変更の反映にDockerの再起動が必要で、全録が停止するため。

**対象外**：再生の変換が見失ったとき、そのセッションをCPU（libx264）に切り替えて継続することはしない（立て直しの後に利用者が再度開く）。追加の変換マシン（§2.4、パターン5）のcomposeはまだない。作成する際は、このworkerと同じ`devices:`の明記を適用する。

### 2.3 チューナーPC（composeは作らない）

チューナーPC用のcomposeと設定の生成は**作らない**。チューナーPC側の前提は「Mirakurun（またはmirakc）が動いていて、録画サーバーからURLで届く」のみで、Miruneは`tuner_hosts`にURLを登録し、`/api/tuners`・`/api/version`・`/api/config/tuners`（Mirakurun）・`/api/config`（mirakc）を読み取って、チューナー・ソフトとバージョン・復号の場所を取り込む（`packages/shared/src/mirakc/remote-host.ts`）。受信はmirakc A/Bのcurl（`tunerCommand`、停止した受信を20秒で切断する）。優先度、台数の検証が成り立つ条件、切断時の復旧、帯域は`docs/design/tuner-pc.md`。手順は`docs/runbook/tuner-pc-mirakurun.md`。

### 2.4 追加の変換マシン（パターン5。未実装）

`deploy/compose.remote-worker.yml`と、別のマシンのworkerを登録する手順はない。encoderがDBに接続せず、ジョブのペイロードとRedisのみで動作する構成（§4.1）までを持つ。作成する場合の構成は次のとおりとする。

`worker`のみを`MIRUNE_ROLES=encoder`で動作させる。必要なのはRedis、mirakc AのAPI、保存先（NFS）の3つで、DBには接続しない（§4.1の原則）。Redisとmirakc Aを別マシンから到達できる場所に公開する必要があり、要件「外から直接つながらない」と衝突するため、公開の方法は決定D7のとおりとする。

### 2.5 更新の考え方（本体の更新で全録を止めない）

全録が停止するのは`mirakc-a`を再作成したときのみ（1回で数十秒〜約85秒、§6.4）であるため、「`mirakc-a`を作り直す操作」を本体の更新と分離し、明示した操作のときのみ発生するようにする。三重に保護する。

1. **更新コマンド**（`deploy/update/update.sh`、POSIX sh）：本体（`postgres`、`redis`、`db-migrate`、`web`、`worker`、有効なら`mirakc-b`）のみを`--no-deps`で名前を指定して再作成する。順序はbuild → `postgres`・`redis` → `db-migrate` → 残り。`mirakc-a`は、変更の判定（イメージの中身の指紋——層のdiff IDと起動に影響する設定。IDはBuildKitのattestationでbuildのたびに変わるため使用せず、`mirakc-a`の作成時に記録した指紋と比較する——、`com.docker.compose.config-hash`と`docker compose config --hash`の差異、`deploy/mirakc/`の内容の指紋）に差異があり、かつ`--include-recording`か対話の`yes`があるときのみ再作成する。前後でコンテナIDを比較して意図しない再作成を警告し、`/api/timeshift`で録画が継続していることを表示する。判定は`lib.sh`の関数に分離してあり、差し替えの`docker`で単体・結合テストを作成した。
2. **composeの定義**：`mirakc-a`をprofile `recording`に入れる。引数なしの`up -d`・`build`・`stop`・`down`の対象にならず、名前で指定したときのみ有効になる。`web`・`worker`・`admin`は`mirakc-a`に`depends_on`しない（HTTPで読み取るのみ）ため、依存の連鎖で再作成されない。profileはComposeのconfig-hashに含まれないため、導入しても既存のコンテナは再作成されない（Compose v5の`config --hash`で、profileの有無で同じ値になることを確認した）。
3. **Dockerのlive-restore**：`daemon.json`に`"live-restore": true`を記述し、Docker自体の更新・再起動でもコンテナを停止しない。適用できるのはパッチバージョンまでの更新に限る。更新コマンドは無効なら警告する。`daemon.json`は更新コマンドが書き換えない。

注意：`mirakc-b`が`mirakc-a`に`depends_on`すると、`mirakc-a`がprofile `recording`に入っているため、Composeはエラーにするか、依存としてprofileを有効にして`mirakc-a`を巻き込む。巻き込まれると保護が機能しないため、`depends_on`は使用せず、更新コマンドで順に起動する。

別composeプロジェクトに分割する案は、コンテナ名の変更で再作成が必要になること、`web`・`worker`からの名前解決に外部ネットワークが必要になることから採用しなかった。

## 3. DBスキーマ

### 3.1 マイグレーションの道具

**Drizzle ORM + drizzle-kit**を使用する。

- 理由：スキーマをTypeScriptで記述し、`drizzle-kit generate`がSQLのマイグレーションファイルを出力する。生成されたSQLをそのままレビューでき、CHECK制約・部分索引・GIN索引・`timestamptz`などPostgresの機能をそのまま使用できる。実行時に別のエンジン（Prismaのクエリエンジン）を持ち込まない。worker側の生SQL（`sql`タグ）も同じ接続で記述できる
- 適用方法：`db-migrate`サービスが`migrate()`を呼ぶ。マイグレーションファイルは`packages/shared/src/db/migrations/`にコミットする。手動でSQLを追加する場合もdrizzle-kitの`custom`で同じ列に配置する
- **更新の前にバックアップを1回取る**：更新コマンド（`deploy/update/update.sh`）は、`db-migrate`の直前に、管理コマンドの`backup now`を1回呼ぶ。マイグレーションは進む方向にしか適用できないため、失敗した場合や、新しいバージョンに不具合があった場合に、この更新の直前の状態へ復元できるようにする（毎日のバックアップは最大1日前になる）。取得できなければ更新を中止する（`--no-db-backup`で省略できる）。バックアップの置き場の目印がなければ（ディスクが外れている）`backup now`が拒否するため、その場合も停止する。
- **マイグレーションの決まり：足すのが先、削除と意味の変更は次のバージョン**。更新では、`db-migrate`を適用してから`web`と`worker`を入れ替える。`worker`は変換の終了を待つため、入れ替えまで最大60分かかり、その間は**古いプログラムが新しい表で動く**。このため、1つのバージョンのマイグレーションは、古いプログラムが動作し続けられる変更に限る。
  - 同じバージョンでしてよい：表・列・索引・制約（古い行が満たすもの）の追加、NULLを許す列の追加、既定値つきの列の追加、値の追加（`CHECK`の許す値を拡大する）。
  - 次のバージョンまで待つ：列や表の削除、列の名前の変更、型の変更、意味の変更（同じ列に別の意味の値を入れる）、`NOT NULL`や`CHECK`を厳しくする変更。手順は、①このバージョンで新しい列を追加し、新旧どちらも書き込み・読み取りできるコードをリリースする、②次のバージョンで古い列を使用しない状態にしてから、③そのまた次のバージョンで削除する。
  - 例外とする場合は、そのマイグレーションの説明（コミットの文）に理由を記述し、リリースの「更新時の注意事項」に、更新の途中で古いプログラムが停止しうることと、更新の前にworkerの変換を完了させておくこと（`--no-wait-convert`を使用しない）を記載する。
- 列挙はPostgresの`enum`型ではなく`text` + CHECK制約にする。値を増やすときに`ALTER TYPE`を避けるため

### 3.2 テーブル

各テーブルを次に示す。主キーは断りがなければ`id bigint generated always as identity`。時刻は`timestamptz`。`created_at`/`updated_at`は全テーブルに持つ（表では省略する）。

**設定系**

| テーブル | 列 | 制約・索引 |
| --- | --- | --- |
| `users` | `login text`（鍵）、`display_name`（表示名）、`display_mode text`（normal/tv。**使わない**：画面の表示は端末ごとのcookie）、`last_seen_at`。ユーザーの種類とPINなどの列は`docs/design/users.md` | `unique(login)` |
| `settings` | `key text pk`、`value jsonb` | 全体設定：空き容量しきい値（既定5%）、メンテナンス時刻（既定04:00）、EPG取り込み間隔（既定10分）、EPG取り込みの範囲`epg.import_scope`（`all`＝全録の局はA、それ以外はBから。`timeshift`＝全録の局のみ。既定`all`）、突き合わせ間隔（既定5分）、DiscordのWebhook URL、配置パターン、mirakc Bを管理するか |
| `tuner_hosts` | `name`、`kind text`（local/mirakc/mirakurun）、`base_url text null`（localはnull）、`status text`（online/offline/unknown）、`last_seen_at` | 一体構成でも「このマシン」を1行登録する |
| `tuners` | `host_id → tuner_hosts`、`name`、`preset text`（検出した機種名、nullなら手入力。`docs/design/isdb-scanner.md`）、`band text`（gr/bs_cs/any）、`role text`（timeshift/reserve/unused）、`command text null`（localのみ。Mustache）、`remote_index int null`（remoteのみ。接続先の`/api/tuners`のindex）、`sort_order` | `unique(host_id, name)`。台数の厳密な検証は`band`×`role`を全ホスト合計で計数する |
| `storages` | `name`、`kind text`（ring/archive）、`path text`（コンテナ内の絶対パス。`MIRUNE_*_ROOT`の下）、`total_bytes`、`used_bytes`、`measured_at`、`enabled bool` | `unique(path)`。`used_bytes`はcoordinatorが`statfs`で更新 |
| `channels` | `network_id int`、`service_id int`、`mirakc_service_id bigint`（= nid×100000+sid）、`name`、`type text`（GR/BS/CS）、`channel text`（物理チャンネル）、`transport_group text`（= type+channel。同じ電波のまとまり）、`remote_control_key_id int null`（リモコンのキー。取り込みで埋める）、`logo_id smallint null`（放送の局ロゴのID。nullは不明、0はNHKの正しいID。取り込みで埋める）、`sort_order`、`timeshift_enabled bool`、`keep_hours_mask int`（24ビット。bit0 = 0時台）、`quality text`（high/standard/long）、`ring_days numeric(4,1)`既定2、`ring_storage_id → storages`、`retention_days int`既定14、`default_profile_id → encode_profiles`、`measured_gb_per_hour numeric null`（実測。nullなら7.5） | `unique(network_id, service_id)`、`unique(mirakc_service_id)`。`check(keep_hours_mask between 0 and 16777215)` |
| `station_logos` | `network_id int`、`logo_id smallint`、`logo_type smallint`（0〜5。ARIB STD-B21）、`logo_version smallint`、`png bytea`（パレット付きPNG、約1 KB）、`collected_at` | `unique(network_id, logo_id, logo_type)`、`check(logo_type between 0 and 5)`。局とは`(channels.network_id, channels.logo_id)`で結びつく（logo_idは放送網ごとの番号）。workerが放送から収集する（§4.5、`docs/design/guide.md` §8） |
| `encode_profiles` | `name`、`genre_lv1 int[]`（対象ジャンルの大分類）、`fps_mode text`（cfr60/film24/vfr）、`deinterlace text`（bwdif/bob/none）、`quality_params jsonb`（`{high:{qvbr:32}, standard:{qvbr:36}, long:{qvbr:40}}`。解像度などもここ）、`extra_args text[]`、`is_builtin bool`、`sort_order` | 初期値5件（アニメ／スポーツ／映画／ニュース・トーク／その他）をseedで登録する。qvbrの初期値は標準36のみが実測で決定しており、高画質32・長時間40は仮 |
| `quality_rules` | `priority int`、`match_kind text`（keyword/genre）、`pattern text`、`channel_id null`、`quality text null`、`profile_id null`、`retention_days int null`、`auto_keep bool`、`enabled bool` | `index(priority)`。nullの項目は「変えない」 |
| `workers` | `name`（ホスト名）、`roles text[]`、`flavor text`、`encode_backend text`（auto/nvenc/qsv/amf/software）、`stream_backend text`、`software_fallback bool`、`concurrency int`既定1、`encode_window_start int null`、`encode_window_end int null`（時。nullなら常時）、`capabilities jsonb`（検出したエンコーダー、道具のバージョン）、`measured_fps jsonb`（プロファイル別の実測速度）、`last_heartbeat_at`、`status` | `unique(name)`。別マシンのworkerはRedisに心拍を書き込み、coordinatorがこの表に転記する |
| `config_revisions` | `target text`（mirakc_a/mirakc_b）、`yaml text`、`ring_plan jsonb`（Aのみ）、`hash text`、`created_by → users`、`apply_mode text`（now/maintenance）、`scheduled_at`、`applied_at null`、`status text`（pending/applied/failed/superseded）、`error text null`、`warnings jsonb`（未変換が削除される局など） | `index(target, status)`。設定画面の「反映」はこの表に1行追加すること |

**番組と実体**

| テーブル | 列 | 制約・索引 |
| --- | --- | --- |
| `programs` | `id bigint pk`（= mirakcの番組ID。nid×10^10 + sid×10^5 + eid。実測327380104010752と一致）、`channel_id → channels`、`event_id int`、`start_at`、`end_at`、`duration_ms`、`name`、`description`、`extended jsonb`、`genres jsonb`（`[{lv1, lv2}]`）、`has_caption bool`、`audios jsonb`、`series_id → series null`、`series_basis text null`（eit_series/title_slot/none）、`eit_series jsonb null`（Mirakurun互換スキーマの`series`）、`missing_since null`（番組情報から消えた時刻。`retention.md` §9） | `index(channel_id, start_at)`、`index(start_at)`、`gin(name gin_trgm_ops)`、`gin(description gin_trgm_ops)`。EPGの更新で`end_at`が変わる（延長）ためupsert。EPGから消失した番組は削除しない（録画があるため） |
| `series` | `key text`（判定キー。EITなら`eit:<id>`、名前なら`slot:<channel>:<weekday>:<minute>:<正規化名>`）、`name`、`channel_id`、`basis text` | `unique(key)` |
| `program_media` | `program_id → programs`、`kind text`（broadcast/converted）、`status text`（下記）、`quality text null`、`profile_id → encode_profiles null`、`profile_snapshot jsonb null`（使用したプロファイルの値そのもの）、`storage_id → storages null`、`path text null`、`size_bytes`、`duration_ms`、`mirakc_recorder text null`、`mirakc_record_id bigint null`（= 録画開始のUNIX秒）、`recorded_from`、`recorded_to`、`is_partial bool`（録画開始が番組開始より後、または途中で中断した）、`source_tei int null`、`source_cc_errors int null`、`probe jsonb null`（ffprobeの要約）、`sha256 text null`、`estimated_overwrite_at null`（broadcastのみ。リングで上書きされる見込み時刻）、`expires_at null`（convertedのみ。保持期間）、`deleted_at null`、`thumbnail_path null` | `unique(mirakc_recorder, mirakc_record_id) where kind='broadcast'`、`index(program_id, kind)`、`index(status)`、`index(expires_at) where kind='converted' and deleted_at is null`、`index(estimated_overwrite_at) where kind='broadcast'` |
| `keeps` | `program_id pk → programs`、`keep_broadcast bool`（放送画質も残す。残した番組は既定でtrue）、`broadcast_copy text null`（pending/copied/missed/failed。`docs/design/retention.md` §6） | このMirune全体で1番組1行 |
| `reservations` | 通常の予約録画（`docs/design/reservation.md` §10）。`program_id → programs`、`channel_id`、`mode text`（tuner/timeshift）、`backend text`（mirakc/edcb/none）、`status text`、`conflict bool`、`priority smallint`、`keep_after bool`、`start_at`、`end_at`、`storage_id null`、`content_path null`、`external_id null`、`failed_reason null`、`recording_started_at null`、`media_id null`、`synced_at null`。`program_media`には`origin text`（timeshift/reservation/edcb）と`reservation_id null`を追加し、放送画質の状態に`recorded`（予約で録画したDR。archiveのファイル）・`expired`・`deleted`を追加した | `unique(program_id) where status not in ('cancelled','failed','expired')`、`index(start_at)`、`index(status)`。予約はこのMiruneでひとつ（`user_id`なし） |
| `series_rules` | `(series_id, user_id) pk`、`always_keep bool` | |
| `user_keywords` | `user_id`、`keyword text` | ユーザーごとのおすすめのキーワード |
| `watch_states` | `(user_id, program_id) pk`、`position_ms`、`finished bool` | |
| `jobs` | `id uuid pk`、`kind text`（convert/keep_copy/export/thumbnail/…）、`program_id null`、`media_id → program_media null`、`queue text`、`bullmq_job_id text`、`worker_id → workers null`、`state text`（queued/active/completed/failed/cancelled）、`attempt int`、`priority int`、`started_at`、`finished_at`、`error text`、`metrics jsonb`（fps、入出力サイズ、各段階の秒数） | `index(state)`、`index(media_id)`。キュー本体はBullMQ、この表は履歴と画面用 |
| `notifications` | `kind text`、`severity text`、`message`、`payload jsonb`、`dedupe_key text`、`sent_at null` | Discord送信の記録と画面の通知欄 |
| `channel_health` | `channel_id`、`at`、`drops int`、`tei int`、`cc_errors int`、`source text`（extract/probe） | 切り出し時の計測の記録。全録の状態画面の受信状態は、`program_media`の`source_tei`・`source_cc_errors`と通知と同じ基準で表示するため、この表は使用しない（録りこぼしの報告では使用する）。受信レベルは決定D8 |

**あとから足したテーブル**（この節の表にないもの。列は機能ごとの設計書とスキーマを参照する）

| テーブル | 役目 | スキーマ | 設計 |
| --- | --- | --- | --- |
| `setup_tasks` | 初期設定の作業（検出、確認）の依頼と結果 | `schema/config.ts` | `setup-wizard.md` |
| `recording_events` | 全録の停止・再開の記録（録りこぼしの報告の元） | `schema/media.ts` | `recording-report.md` |
| `cm_logos`、`cm_analyses` | 局の透かしロゴのデータ、録画ごとのCMの区間 | `schema/cm.ts` | `cm-detection.md` |
| `reservation_rules` | 毎回予約の規則（`reservations`は上の表） | `schema/reservations.ts` | `reservation.md` §10 |

**`program_media.status`の遷移**

```
broadcast:  recording ─→ available ─→ overwritten
                                 ├─→ copied（keep_broadcast でコピー済み。path が archive のファイル）
                                 └─→ detached（全録から外した局のリングに残っている。path が orphan/ の ts-file、
                                              data_path が data-file、detached_at・expires_at が入る。期間が過ぎるか今すぐ削除で overwritten）
                 （copied を削除すると overwritten + deleted_at。リングに記録が残っていれば available に戻る）
converted:  queued → extracting → encoding → verifying → ready → expired / deleted
            （extracting / encoding / verifying から failed。failed → queued は再試行）
            （queued / extracting / encoding / verifying から cancelled。利用者の取り消し。cancelled → queued は「変換を始める」）
```

- `broadcast`行は突き合わせ（§4.2）がrecords APIから作成する。`recording` → `available`は`recording: false`を確認したとき。一覧から消失したら`overwritten`
- `converted`行は突き合わせが変換を決定したときに`queued`で作成する。以降はcoordinatorの登録処理のみが書き込む。encoderは書き込まない

### 3.3 命名とルール

- 列名はsnake_case、テーブルは複数形。Drizzle側のプロパティはcamelCase
- 外部キーは`on delete restrict`を既定にし、`watch_states`・`keeps`・`series_rules`のみ`cascade`
- 削除は`deleted_at`の論理削除（`program_media`）。ファイルを削除してから行を更新する。逆順だと行が削除されてファイルが残る

## 4. 変換ジョブの流れ

### 4.1 役割と原則

- **DBに書くのは録画サーバーのプロセスだけ**（webとworkerのcoordinator役）。encoderとstreamerはRedis・mirakc・ファイルシステムのみにアクセスする。これにより、追加の変換マシン（パターン5）はDBの口を開けずに済み、ペイロードに必要な情報をすべて持たせる構成になる
- coordinatorは1つのみ動作させる（BullMQのrepeatable jobは同じIDでupsertするため、誤って2つ動作しても二重投入はしないが、SSE購読が二重になる）。Redisのlockキー`mirune:coordinator:lock`で1つに制限する
- すべての処理を冪等にする。ジョブIDは`convert-<mediaId>`のように対象から決定し（BullMQのIDは`:`を含められない。`packages/shared/src/queue/names.ts`の`jobIds`）、二重投入をBullMQ側で拒否する

### 4.2 検知と突き合わせ（coordinator）

```
mirakc A /events ──SSE──▶ coordinator
   timeshift.record-started {recorder}  ─→ reconcile(recorder) を即時投入（2 秒デバウンス）
   timeshift.started / stopped          ─→ 同上。stopped が続けば通知「全録が止まった」（tuner_fault）。mirakc 自体が落ちたときは /events が切れるだけなので、health が拾う（§4.5）
   timeshift.timeline                   ─→ recorder ごとの start/end を Redis に記録（上書き見込みの計算に使う）
   epg.programs-updated {serviceId}     ─→ epg-import(serviceId) を投入（30 秒デバウンス）
   record-updated                       ─→ 無視（R2）
定期（BullMQ Job Scheduler）
   reconcile(全 recorder)   5 分ごと      ← 取りこぼしの保険。SSE が切れていても止まらない
   epg-import(全局)         10 分ごと      ← 要件 6。全録の局は A、それ以外は B から（§4.2.1）
   retention                空き容量は reconcile と同じ間隔（5 分）、期限切れは維持の時刻（04:00）に 1 回
   storage-usage            retention の空き容量の確認が statfs で storages に書く（別のジョブにしない）
   health                   1 分ごと      ← 全録が止まっていないか（録画の停止、記録の立て直し、チューナーのあるマシンの停止の通知）。§4.5
```

`reconcile(recorder)`の中身（1関数、何度呼んでも同じ結果）：

1. `GET /api/timeshift/{recorder}/records`を読み取る。各recordについて`program_media(kind=broadcast)`をupsert：`recorded_from = startTime`、`duration_ms`、`size_bytes`、`status = recording ? 'recording' : 'available'`。`program_id`はrecordの`program.id`。`programs`に無ければrecordのprogramから最小の行を作成する（EPG取り込みが後で補完する）。`is_partial`は`startTime > programs.start_at + 60 秒`などで判定
2. 前回あって今回ないrecordは`overwritten`。ただし一覧が0件のときは、mirakcの起動の直後などの一時的なものでありうるので、recorderの`numRecords`が0で、0件が10分続いたときに限る（Redisの`mirune:recorder:<名前>:empty-since`に最初に0件を見た時刻を置き、1件以上で消す）
3. `estimated_overwrite_at`を更新する。リングの容量時間`T = chunk_size × (num_chunks − num_reserves) ÷ 実測ビットレート`を局ごとに計算し、`recorded_from + T`とする。timelineの`startTime`を取得できていればそちらを優先して「今リングの先頭にある時刻 + （先頭からそのrecordまでの距離 ÷ ビットレート）」で求める
4. `available`になったrecordに`converted`行がなければ、`decideConversion(program, channel, quality_rules, encode_profiles, keeps, series_rules)`で変換するかを決定する。残す時間帯の外なら変換しない（記録として`converted`行を作成せず、画面には「放送画質のみ」と表示する）。変換する場合は`converted`行を`queued`で作成し、`convert`ジョブを投入する
5. 既に`queued`のジョブは`computePriority`で優先度を再計算し、変更されていれば`job.changePriority()`。上書きまで6時間を切った番組と保存済みの番組は`convert-urgent`キューへ移動する（元のジョブを削除して同じIDで投入）

`recording: false`が立っているが`size`がまだ増加する可能性はないか：mirakcはrecordを閉じたあとに書き込まない（recorder.rsのhandle_event_end）。ただし1回の観測のため、切り出し前にrecordを再取得して`size`が一致することを確認する（§4.3の1）。

#### 4.2.1 番組情報の取り込み先（epg-import）

全録していない局は、ネットワーク越しのマシン（Mirakurun・mirakc）がその局を保持していれば、そのマシンの`/api/programs`から取り込む（チューナーを使用しない。`docs/design/epg-sources.md`）。保持していない、または応答しない場合は、mirakc Bから読み取る。全録の局はAから読み取る。mirakcからの読み取りは次のとおりである。

全録の局（`channels.timeshift_enabled`）はmirakc Aの`/api/services/{id}/programs`から、それ以外の局は（`epg.import_scope`が`all`のとき）予約・視聴用のmirakc Bから読み取る。Aは全録していない局を404で返すため、Bが必要になる。番組ID（nid×10^10 + sid×10^5 + eid）はAとBで同じため、全録のオン・オフを変更しても`programs`は重複せずに継続する。

- Bから読み取る局は、Bのチューナー（用途が`reserve`）で受信できる種類（地デジ、BS・CS）のもののみ。
- Bがない（`MIRAKC_B_URL`が未指定）、または`/api/version`に応答しない場合は、Aの分のみ取り込み、失敗として扱わない（警告のログを1回。Bは全録ではないため、停止しても録画は継続する）。局ごとの404（Bがまだ受信していない局）はdebugのログのみ。
- Bは更新が毎時1回のため、coordinatorの10分ごとの取り込みは、変更がなければ同じ内容をupsertするのみ。Bの`/events`は購読しない。
- あわせて、AとBの`/api/services`から`remoteControlKeyId`を`channels.remote_control_key_id`に、`logoId`を`channels.logo_id`に転記する（`channel import`でも設定される）。一覧に値がない局は、既存の値を削除しない。

### 4.3 変換ジョブ（encoder。どのマシンでも）

ペイロード（zod）：`mediaId`、`programId`、`recorder`、`recordId`、`mirakcABaseUrl`、`expectedSizeBytes`、`expectedDurationMs`、`profileSnapshot`、`quality`、`targetStorage {id, path}`、`targetRelPath`、`channelLabel`、`attempt`、`inputReadFailed`（省略可）、`source`（省略可。予約で録画したファイルを元にする場合は`{kind:'file'}`。`docs/design/reservation.md`）。DBは参照しない。

| 段階 | 処理 | 失敗の扱い |
| --- | --- | --- |
| 1準備 | `GET /records/{id}`を再取得し、`recording:false`かつ`size == expectedSizeBytes`を確認。作業領域`work/<mediaId>/`を作成し、空き容量が`size × 2.5`あるか確認する | 不一致なら`UnrecoverableError`ではなく「後で」（遅延付き再投入） |
| 2切り出し | `GET /records/{id}/stream`を`src.ts`に保存（実測85MB/s、46分番組で66秒）。保存後に大きさを照合 | サイズ不一致は再試行 |
| 3元の検査 | `ffprobe -show_streams -show_format`（zodで読む）と自前のTS検査器（§5）でPID一覧、stream_type、TEI数、CCエラー数、復号漏れを取得する | 映像PIDを検出できなければ失敗（放送の乱れでPATが壊れた録画） |
| 4変換 | tsreplace一括方式。`tsreplace -i src.ts -o out.ts -e <encoder> <encoder args>`。エンコーダー引数はアダプタが組み立てる（§5）。`--avsync forcecfr`は固定 | HWが失敗し`software_fallback`が真なら同じ段階をソフトウェアで再実行。ログは`logs/jobs/<jobId>.log`にstdout/stderrをそのまま記録する |
| 5検証 | `ffprobe out.ts`で：映像がHEVC、フレームレートがプロファイルの指定、`\|duration 差\| ≤ 1 秒`、映像以外のPIDとstream_typeの集合が元と一致、TEI = 0。全編デコードは46分で9分39秒かかる（実測）ため既定では行わず、ワーカー設定`full_decode_check`で選択できる | 不合格は失敗。再試行では同じ結果になる可能性が高いため、2回目は2段階方式（`-r`）に切り替えて試行する |
| 6サムネイル | ffmpegで、CMを避けた位置（変換のときはCM解析の結果がないので、10 %と1分の遅いほう。`thumbnails.md` §2）から、キーフレーム30枚の代表を1枚（`out.jpg`、横640、表示の比率）。CM解析がそろったら取り直す（`thumbnails.md` §3） | 失敗しても変換は合格扱い |
| 7配置 | `targetStorage.path/<channelLabel>/<yyyy>/<mm>/<programId>.ts`へ移動。同じファイルシステムなら`rename`、異なればcopy → `fsync` → 大きさ照合 → 元を削除する。`sha256`はコピーの場合のみ計算 | 空きがなければ「後で」 |
| 8登録依頼 | `registry`キューに`register-converted {mediaId, result}`を投入し、作業領域を削除する。ジョブの戻り値にも同じ結果を含める。ペイロードに`keepSourceForCm`があれば、その前に`src.ts`を作業領域の`cm-source/<recorder>-<recordId>/`へ移動して保持し、同じ番組のCMの位置を解析する処理が使用する（結果の`cmSource`。上限・期限・片づけは`cm-detection.md` §4.22） | 保持できなくても変換は成功 |

- **直接読み**（`docs/design/convert-direct.md`）：変換は原則、段階2（切り出し）・3（元の検査）を作業領域へ写さず、元をFIFO経由でtsreplaceへ流し、検査は流しながら行う（上の表の「2切り出し」「3元の検査」は、直接読みにしない試行の動き）。上書きまでの余裕・失敗の種類で写す形にし、次の試行の形（再試行で2段階にする条件を含む）は同書 §5の判定の表で決める。この表の「再試行では同じ結果になる可能性が高いため、2回目は2段階方式」は、写す形のとき（同書 §5）に限る。
- **元の映像の読み方はNVDEC（avhw）が既定。読み取りで止まった失敗は、次の試行からCPU（avsw）で読む**：乱れのない箇所ではavhwとavswの画質は同じで、フィールド順と時刻も正しく、avhwはCPU負荷が低い。一方、録画に受信エラー（TEI）の塊があると、NVEncCの`--avsw`（libavcodec）は`avsw: failed to send packet to video decoder`を返し、`INPUT: Error in reader`で停止する。決定的な挙動のため、同じ引数の再試行は同じ場所で必ず失敗する。avhwで読み取れない録画をlibavcodecで読み取れる場合に備え、avhwの読み取りで停止したあとの試行のみavswにする。判定は失敗の文字列（`shared/domain/convert-failure.ts`：`isInputReadFailure`は`failed to send packet to video decoder`か`Error in reader`。NVDEC側の停止も`Error in reader`で検出できる。`isGpuInputReadFailure`はそのうちavswの行（`avsw:`、`failed to send packet…`）を含まないもの）。avswで読み取って停止した失敗のあとはavswを繰り返さず、avhwに戻る。持ち越しはbatch → two-stageの切り替えと同じ場所（`jobs/convert.ts`）：同じジョブの再試行はBullMQが残す`failedReason`（encoderが`previousError`として渡す）、利用者が「変換をやり直す」で積み直したジョブは、積むときにcoordinatorが前の`jobs.error`を参照して`payload.inputReadFailed`を付与する（`enqueueConvert`）。どちらも`MIRUNE_NVENC_DECODER=auto`のときのみavswにし、固定の指定（avhw / avsw）は変更しない。インターレース解除がbobのプロファイルはNVDECの機能のため、avswに切り替えない。avswにした場合は、ジョブのログに`# 前の変換が元の映像の読み取りで止まったため、CPU（--avsw）で読む`を1行記録する。`jobs.metrics.decoder`には、切り替えたかどうかに関わらず毎回実際に使用した読み方（`avhw` / `avsw`）を記録する。avswのときのみ引数に`--avsw`を追加する（`--tff --vpp-bwdif mode=bob,order=tff`はそのまま）。持ち越しは次の1回の判定のみ
- **GPUを見失った失敗は、失敗と数えずに待ちに戻す**（§2.2.1）：段階4（変換）の外部コマンドの標準エラー（失敗の文の抜粋ではなく、末尾の全体）にGPUのデバイスにアクセスできない旨の行（`CUDA_ERROR_NO_DEVICE`など。`isGpuLostFailure`）があれば、`runConvert`は`RetryLater`（3分後）を投げる。再試行の回数を消費せず、`jobs.error`にも失敗として記録されない。作業領域は、取り出しが完了していれば保持する。同時に`onGpuLost`でworkerのguardに通知し、立て直し（再起動）を依頼する。元の映像の読み取りの失敗（上の項）とは別の失敗として先に判別するため、CPU（avsw）には切り替わらない。
- **失敗の記録**：`CommandError`の文は、標準エラーの停止した理由の行（`ERROR`、`failed to`、`Error in reader`、`Break in task`、`Invalid data`。新しい方から最大5行、1行300文字まで）を先に、続けて末尾の5行（統計の行）を含める（`adapters/process/run.ts`の`summarizeStderr`）。これが`jobs.error`と通知の`reason`になる。画面では「録画にエラーやドロップがあり、変換できませんでした。」に言い換える
- **変換の取り消し**（画面「処理の状況」から。誰でも実行できる）：
  - **状態**：`program_media.status = 'cancelled'`（convertedのみ。マイグレーション0012でCHECKを更新）。失敗（`failed`）とは別で、変換待ちにも失敗にも計数せず、変換の通知も送信しない。**積み直さない条件**は、①`syncQueuedJobs`は`queued`の行しか積まない、②`queueFinishedRecords`は同じ記録（`mirakc_recorder`・`mirakc_record_id`）に変換の行が1つでもあれば（状態を問わず）新規に作成しない（`program_media_converted_record_unique`も二重に保護する）、③retentionの上書き間近の通知は`cancelled`を計数しない、の3つ。
  - **web**（`cancelConvert`、`POST /api/convert/<mediaId>/cancel`）：行を`FOR UPDATE`でロックし、`queued / extracting / encoding / verifying`なら`cancelled`にし、`jobs`（convertのqueued/active）も`cancelled`にする。変換済み・失敗などは409。二度押しは200（何も変更しない）。そのあと`signalConvertCancel`：Redisの`mirune:convert:cancel:<mediaId>`（値1、期限1時間）を設定し、突き合わせの合図を送出する。
  - **合図の仕組み**：実行中の変換への合図はRedisのキー（keep-copyの「残すのをやめる」と同じ方式）。encoderはDBに接続しないうえ複数台・別マシンでありうるため、pub/subではなくキーにして、取りこぼし（そのとき別のマシンのencoderが停止中など）が発生しない形にした。coordinatorの`cancelStaleConverts`（`reconcileAll`の最初。5分ごとの突き合わせでも呼ばれる）が、`cancelled`の行のジョブをBullMQから検索し、待ち（waiting / prioritized / delayed）は`remove()`、実行中（active）はキーを（置き直して）出す。
  - **encoder**：ジョブごとの`AbortController`を持ち、取り消しのキーを2秒おき（開始前にも1回）に確認する。停止の合図はworker全体の`stopController`と合成して（`AbortSignal.any`）`runConvert`に渡す。取り消された場合、外部コマンド（tsreplaceとその子のエンコーダー）はプロセスのグループごとSIGTERM、10秒経過しても終了しなければSIGKILL（`adapters/process/run.ts`の`killGraceMs`）、切り出しの接続も切断され、`runConvert`の`finally`が作業領域`work/<mediaId>`を削除する。段階の切れ目（切り出しのあと、元の検査のあと、検証の前、配置の前）でも中断する。**配置のあとは止めない**（登録まで進める）。ジョブは`{ cancelled: true }`を返して正常に終了する（失敗にも再試行にもならず、`attemptsMade`を増加させない）。
  - **mirrorとregistry**：`jobs-mirror`は戻り値が`{ cancelled: true }`の`completed`を「完了」とせず、`jobs`を`cancelled`にして終了する（「最近完了した変換」に表示しない）。`failed`の転記は、行が`cancelled`なら何も書き込まず通知も送信しない。配置の直前に取り消されて結果が到着した場合は、`registerConverted`が`cancelled`の行を登録せず、配置されたファイルとサムネイルを`MIRUNE_ARCHIVE_ROOT`の下のものに限って削除する。
  - **始め直し**（`restartConvert`、`POST /api/convert/<mediaId>/restart`、ログインしていれば誰でも）：DR（放送画質）が残っていれば`cancelled` → `queued`（「変換をやり直す」と同じ処理）。停止の合図のキーはwebが削除し、`enqueueConvert`も積む前に削除する。取り消しで終了したBullMQのジョブは`completed`のまま24時間残り、同じIDの`add`を拒否するため、`syncQueuedJobs`は行が`queued`なのに`completed`のジョブを除去してから積む。
- **更新のための変換の止め方**（workerを入れ替えると変換中の番組が最初からやり直しになり、更新を重ねると変換が蓄積するため）：
  - **合図**：Redisのキー`mirune:convert:drain`（値は設定した時刻、`shared/queue`の`redisKeys.convertDrain`）。期限20分（`CONVERT_DRAIN_TTL_SECONDS`）。設定した側（管理コマンド`mirune admin convert drain`、更新コマンド）が待機している間は再設定し、設定した側が異常終了しても期限で消失する。encoderはDBに接続せず複数台・別マシンでありうるため、pub/subではなくキー（変換の取り消しの合図と同じ方式）。
  - **encoderの止め方**（`ConvertThrottle.setDraining`）：`TRANSCODES_POLL_MS`（5秒）おきに合図を読み取り、設定されていれば`convert`と`convert-urgent`の両方のWorkerを`pause(true)`（実行中のジョブは待たない）し、semaphoreの両priorityを`setBlocked`して空きを待っているジョブも`SemaphoreBlocked`で取り下げる（遅延30秒、試行回数を消費しない）。実行中の変換は停止しない。合図が解除されたら`resume`。変換する時間帯とは独立に合成する（`convert`が動作するのは「時間帯の中」かつ「合図なし」、`convert-urgent`は「合図なし」）。`convert-urgent`も`autorun: false`にし、起動時に合図が設定されていれば、許可されるまで動作させない（入れ替えの途中で新しいworkerが取得を開始しない）。読み取れなかった場合は前の状態のまま。keep-copyは停止しない。
  - **管理コマンド**：`convert drain [--wait] [--timeout 分]`（既定60）、`convert resume`、`convert status`（`cli/convert-commands.ts`）。変換中の数はBullMQの実行中のジョブ（`convert`と`convert-urgent`のactive。encoderの持つキューが正）、進み具合は`job.progress`（`stage`、`percent`、`etaSec`、`worker`）、番組名はDBの`programs`。`--wait`は30秒ごとに表示し、合図の期限を再設定する。「変換中が0」は、合図を設定してから`2 × TRANSCODES_POLL_MS + 2 秒`以上経過してから信頼する（encoderが合図を検知する前に取得した変換を見逃さない）。終了コード：3=時間切れ（合図は設定したまま）、4=待機中にresumeされた、5=変換中のマシンが合図に対応していない古いバージョン、1=その他の失敗。
  - **古いバージョンの見分け**：合図に対応したencoderは`mirune:worker:<名前>:convert-drain-aware`（期限60秒）を更新し、進み具合にマシンの名前を付与する。進み具合があるのに名前がない、または名前の印がない変換中は、合図に対応していないバージョンのため、待機しても停止しない（5で通知する）。
  - **更新コマンド**（`deploy/update/update.sh`）：`worker`が再作成される（動作中のコンテナのイメージID・`config-hash`が、ビルドしたものと異なる。Composeの基準。確認できなければ再作成するとみなす）ときのみ、`db-migrate`のあと・本体の再作成の前に`convert drain --wait --timeout 60`を呼び、入れ替えたあとで`convert resume`を呼ぶ。`web`のみが変わるときは`worker`を操作せず、待たない。`--no-wait-convert`で待たずに入れ替え、`--convert-timeout 分`で上限を変更する。時間切れは`worker`を入れ替えずに中止（終了コード1）。失敗・中断（INT、TERM、HUP）では`on_exit`がresumeを呼ぶ。合図を解除できなくても期限で消失する。
  - **CMの解析は待たない**（`cm-detection.md` §4.7、§10。2時間の番組の検出は60分を超えることがあり、待つと更新が時間切れになるため）：合図はCMの解析（`cm-logo`のロゴの解析・確認、`cm-detect`の番組ごとの検出）にも適用され、どちらも合図の間は新規に開始しない。`convert drain --wait`は変換中のみを待ち、実行中のCMの解析は「待たない」と添えて表示するのみとする。`worker`が停止するとき、encoderはCMの道具を停止し（SIGTERM、`CM_KILL_GRACE_MS`の2秒で終了しなければSIGKILL。Dockerの猶予10秒のうちに終了する）、ジョブを`moveToDelayed`で10秒あとへ戻す（試行の回数`attemptsMade`を消費せず、停止したジョブ（stalled）の数にも含まれない）。新しい`worker`は合図が解除されてから最初から再実行し、作業領域に残った録画データ（印つきの`src.ts`、`cm-detection.md` §4.22）があれば再取得しない。`convert status`はCMの解析中・解析待ちの数を表示する。
  - **取り出しを省く**：`runConvert`は取り出しの完了時に作業領域へ印（`extracted.json`：`recorder`、`recordId`、`size`）を書き込む。試行の開始時に、印がある・記録（recorder、recordId）が同じ・印の大きさと`src.ts`の大きさと現在の記録の大きさがすべて一致する、のときのみ作業領域を削除せずに取り出しを省略する（変換後のファイルは削除する。空きの見積りは取り出しの分を引く）。途中で中断した取り出しは印がないため使用しない。作業領域を保持するのは、workerの停止による中断で、取り出しが完了しているときのみ（`keepWorkOnAbort`）。利用者の取り消し・失敗・完了では片づける（印も一緒に削除される）。強制終了で残った作業領域も、印が揃っていれば使用する。
- 同時実行数：設定はRedisのhash `mirune:worker:<name>:settings`（`workerSettings`）にwebとcoordinatorが転記し、encoderが起動時と1分ごとに読み取って`PrioritySemaphore`の上限とBullMQの`Worker.concurrency`を実行中に変更する。streamerは、映像を変換している再生（ffmpegが動作している間。詰め替えのみの再生は計数しない）の本数を`mirune:worker:<name>:transcodes`（`workerTranscodes`、期限つきの整数）に10秒ごとと変化のたびに書き込み、encoderが5秒ごとに読み取って`max(1, 設定の同時数 − 本数)`に下げる（実行中の変換は停止しない。`settings.md` S20・S21）
- 変換する時間帯：日本時間の時間帯の外では、`convert`のWorkerを`pause`し（起動時から時間帯の外なら`autorun: false`のまま動作させない）、semaphoreで空きを待つ`convert`のジョブも取り下げて遅延に戻す。`convert-urgent`（残した番組と、上書きまで6時間未満）は停止しない。決定方法は`roles/encoder/throttle.ts`の`ConvertThrottle`（`settings.md` §5.1、S19）。時間帯の中で1日分を処理しきれるかの計算は`shared/domain`の純粋関数`estimateEncodeCapacity`（実測の倍速 × 同時数 × 時間帯の長さ ÷ 1日の番組時間。設定画面と初期設定ウィザードから呼ぶ）
- 優先度（`computePriority`、小さいほど先）：保存済み0、上書きまで6時間未満1、12時間未満2、以降は古い順に10 + 経過時間（時間）

### 4.4 登録（coordinator、`registry`キュー）

- `register-converted`：`program_media(converted)`を`ready`に更新（`path`、`size_bytes`、`duration_ms`、`probe`、`sha256`、`thumbnail_path`、`expires_at = recorded_to + channels.retention_days`）。`jobs`を`completed`。`storages.used_bytes`を加算。`channel_health`にTEI/CCを記録。`series_rules.always_keep`に該当すれば`keeps`を作成する
- BullMQの`QueueEvents`を購読し、`active` / `progress` / `failed` / `completed`を`jobs`に転記する。`failed`が最終試行なら`program_media`を`failed`にし、`notify`に「変換の失敗」を投入
- 試行回数は3（指数バックオフ1分→5分→25分）。「後で」系の失敗は試行回数を消費しない（`moveToDelayed`）

### 4.5 その他のキュー

| キュー | 役割 | 処理する役 |
| --- | --- | --- |
| `convert`、`convert-urgent` | 変換 | encoder |
| `convert-ring` | 全録から外した局の録画（放送画質が`detached`）の変換。リングを直接読み取るため、リングの置き場（`MIRUNE_RING_ROOT`）にアクセスできるencoder（録画サーバーのencoder）のみが受け持つ。急ぎ（`convert-urgent`と同じ扱い）。`docs/design/retention.md` §7.6 | 録画サーバーのencoder |
| `keep-copy` | 残した番組の放送画質を、録画が終了したら上書き前にリング（同じマシン）または`/records/{id}/stream`からarchiveへコピーする。優先度は上書きまでの残り時間（要件「保持の優先順位」2。`docs/design/retention.md` §6） | encoder |
| `export` | **使わない**。TSのダウンロードは、変換済みは保存先のファイルをそのまま、DR（放送画質）はstreamerが読み取りながら送出する。ファイルを作成しないため、キューもジョブも不要である（`docs/design/download-backup.md` §1.8） | — |
| `registry` | 結果の登録 | coordinator |
| `reconcile`、`epg`、`retention`、`health` | §4.2の定期処理 | coordinator |
| `mirakc-config` | 設定の反映（§6.4）。`scheduled_at`に合わせて遅延投入 | coordinator |
| `logos` | 放送で送られている局ロゴを収集する（`mirakc-arib collect-logos`）。電波ごとに1本ずつ、定期（5分ごとに収集する時期の電波があるか確認する）と管理コマンドの依頼。同時に1つのみ（`mirune:logos:lock`）。詳細は`docs/design/guide.md` §8 | coordinator |
| `backup` | 設定と番組情報（DB）の毎日のバックアップ（`pg_dump`）。毎日03:30と、起動時の追いつき。同時に1つのみ（`mirune:backup:lock`）。詳細は`docs/design/download-backup.md` §2 | coordinator |
| `notify` | Discord Webhook。`dedupe_key`と30分のクールダウンをRedisで保持する | coordinator |
| `setup` | 初期設定の作業（チューナーの検出、チャンネルの検出、保存先の確認、カードリーダーの確認）。`setup_tasks`の1行ごと。`docs/design/setup-wizard.md` | coordinator |
| `cm-logo`、`cm-logo-frame` | CMスキップのロゴの作成。重い処理（解析、確認）は`cm-logo`でこのMirune全体で1本ずつ、場面を1枚出力する処理は`cm-logo-frame`で別に実行する。`docs/design/cm-detection.md` §4.7 | encoder |
| `cm-detect`、`cm-origin` | CMスキップの番組ごとの検出（低い優先度で1本ずつ）と、変換済みのファイルの再生の原点を読み取る軽い処理。`docs/design/cm-detection.md` §4.6・§4.7 | encoder |
| `reservation` | 通常の予約録画。予約を予約録画のソフト（mirakc B、またはEDCB）に登録・取り消しし、録画の結果を取り込む。詳細は`docs/design/reservation.md` | coordinator |

`retention`の中身（実装と実行の安全策は`docs/design/retention.md`）：(1) `expires_at < now`で`keeps`にない`converted`を削除する、(2) archiveの空き合計がしきい値未満なら、`long → standard → high`の順に`recorded_from`の古いものから、保存済みを除いて削除する、(3) 上書きまで2時間を切った未変換の番組があれば通知「変換が間に合わない」。

`health`（実装は`apps/worker/src/roles/coordinator/health.ts`）：1分ごとに、全録が通知なく停止していないかを確認する。mirakcが`/events`の切断で通知しないもの（mirakcの終了、記録の破損による起動失敗の繰り返し）を検知するための仕組みで、`timeshift.stopped`を計数する`tuner_fault`とは別に動作する。

1. **録画の停止**。`/api/timeshift`を読み取り、読み取れない、または有効な局（`channels.timeshift_enabled`）のrecorderが`recording: false`の状態を「止まり」とする。止まりを最初に確認した時刻（`downSince`）から`health.recording_down_minutes`（既定3分）継続したら、`recording_down`（error）で通知する。本文に停止している局（読み取れないときは「確認できない」）と長さを含める。
   - 通知の鍵は止まりごとに`recording_down:<downSince>`。継続する間は30分のクールダウンで送信し続け、止まりが変われば（復旧して再び停止すれば）すぐ送信する。
   - 復旧したら`recording_recovered`（info）を1回のみ送信する（停止していた長さを含める）。しきい値に到達する前に復旧したときは、どちらも送信しない。
   - 状態（`downSince`、通知済みか、前回の確認の時刻、停止している局）はRedisのhash `mirune:health:recording`に保持する。workerが替わっても引き継ぐ。同時に実行されないよう、`mirune:health:lock`（`lock.ts`）を取得する。取得できなければ何もしない。
   - 誤報の抑制：しきい値（3分）は、反映や再起動による中断（約3〜5秒＋書きかけのチャンクの分で最大約85秒、§6.4）より長い。加えて、状態ディレクトリに`reload`がある間（反映の合図からentrypointが取り込むまで）は計数を開始せず（`next/`は参照しない。合図なしで配置したまま残ることがある）、`apply-result`の時刻からもしきい値の間は計数を開始しない。前回の確認から10分以上空いたとき（coordinatorが停止していた）は、通知前の止まりを再計数する。全録する局がなければ確認しない（設定前のmirakcはAPIに応答しない）。
   - 放送休止（その局の番組情報に番組がない時間帯）は、停止していても計数しない。休止が明けてまだ停止していれば、そこから再計数する。`tuner_fault`も同じ（`docs/design/broadcast-break.md`）。
2. **記録の立て直し**。mirakcのコンテナが破損した記録（data-file）を立て直したとき、状態ディレクトリに`repair-<epoch>-<局>.result`（`station`、`method=restored|reset`、`source`、`at`、`broken`）を書き込む（§6.4）。healthがそれを読み取り、`recording_repaired`（warning）で1度のみ通知してから片づける。通知を積めなかったときはファイルを保持して次の確認で再試行する。読み取れないファイルは破棄する。coordinatorは状態ディレクトリを`MIRUNE_MIRAKC_A_DIR`で受け取る（composeでworkerにmirakc-aの状態ディレクトリをマウントする。ファイルを片づけるため書き込みを許可する。未指定なら、反映中の判定と立て直しの通知をしない）。

3. **チューナーのあるマシンの停止**（実装は`host-health.ts`。`runHealth`の最初に、同じロックの中で実行する）。マシンごとに応答を確認し、`tuner_hosts.status`（online／offline）と`last_seen_at`を書き込み、停止したら`host_down`（error）、復旧したら`host_recovered`（info）を通知する。
   - 確認方法：ネットワーク越しのマシンは`GET <接続先>/api/version`（応答の待ちは8秒）。このマシン（local）は、使用している仕組みのAPI：全録用のチューナーがあればmirakc A、予約・視聴用のチューナーがあってMiruneがBを準備する構成ならmirakc B（`clientB`）。全録する局がなければAは確認しない（設定前は応答しない）。
   - しきい値：応答しない状態が`health.host_down_minutes`（既定**5分**。1分ごとの確認で、最初の失敗から5分、つまり連続して6回前後の失敗）継続したとき「停止」とし、statusをofflineにして通知する。応答が1回でもあれば再計数する。再起動（数分）と一時の遅れ（待ちの8秒以内なら成功）では通知しない。全録の停止（3分）より長いのは、マシンの再起動を停止と見なさないため。このマシンのmirakcは、設定の反映（Aの`reload`／`apply-result`、Bの同じもの）による再起動の間は計数を開始しない（`applyAnchor`。全録の停止と同じ）。前回の確認から10分以上空いたら、通知前の止まりを再計数する。
   - 通知するのは、そのマシンのチューナーを**実際に使っているとき**：全録する局に割り当てたチューナー（`assignTuners`の結果）か、Miruneが準備する予約・視聴用のチューナー。全部「使わない」にして電源を切ったマシンや、全録を開始する前の初期設定中のマシンでは、statusを書き込むのみで通知しない。本文に、停止する局の名前（要件「配置パターン」6）と、予備のチューナーがあれば「チャンネル・チューナー」で割り当てを変更して反映する案内を含める。このマシンの全録のmirakc Aのみが応答しないときは、`recording_down`が通知するため`host_down`は送信しない（statusはofflineにする）。Bが応答しないとき（Aが応答していても）は`host_down`「予約・視聴用のチューナーが応答しなくなってから…予約録画とライブ視聴ができないおそれがあります」を送信する。
   - 状態はRedisのhash `mirune:health:host:<マシンの ID>`（`downSince`、`notified`、`checkedAt`）。通知の鍵は止まりごとに`host_down:<マシン>:<downSince>`（継続する間は30分に1回）、回復は`host_recovered:<マシン>:<downSince>`（通知した止まりに対してのみ）。通知を積めなかったときは状態を進めない。
   - **全録の停止との重なり**：ネットワーク越しのマシンが停止すると、その局の全録も停止する。マシンの応答が途絶している記録がある間、その局のみが停止している`recording_down`は送信せず（`failingRecorders`）、原因を伝える`host_down`に委ねる。マシンが復旧しても録画が復旧しなければ、その時点で`recording_down`を送信する。`tuner_fault`（10分に3回停止する）は`events.ts`が計数するため、重複して送信されることがある（30分に1回）。

**変換の遅れの通知**は`overwrite_risk`（retentionの (3)）が満たす：番組が終了して変換が間に合わず、DR（放送画質）の上書きまで2時間を切っても変換済みの番組が作成されていない（変換待ち・変換中・失敗）ときに、番組ごとに1回通知する。上書きまで6時間を切ると変換の優先度を上げる（`convert-urgent`）ため、その手前の「遅れ」は通知せず、優先度の引き上げで吸収する。変換の失敗は`convert_failed`。

通知の本文は「全録」「録画」「記録」で記述し、内部用語（ring、mirakc、JSONなど）を含めない。

### 4.6 再生とライブの経路（骨格に効く範囲だけ）

再生とライブの経路は次のとおりとする（実測R5による）。詳細な配信の設計は`docs/design/playback.md`にある。ここではstreamerが持つ入口のみを示す。

| 用途 | 入力 | 出力 | 備考 |
| --- | --- | --- | --- |
| 変換版の再生 | archiveのファイル | HEVCのままfMP4のHLS（ffmpeg `-c copy -f hls -hls_segment_type fmp4`、セッションごとに`hls/<session>/`） | 字幕とデータ放送はfMP4に含まれないため、別の経路で配信する（決定D9） |
| 放送画質の再生（終了した番組） | `GET /records/{id}/stream`にRangeの開始バイトのみを指定して読み取り（終端は無視される）、feederがffmpegの標準入力に送る。同じマシンにあればリングを直接読み取る（調査で確認） | H.264に変換してfMP4のHLS（選択した解像度のみ） | 実装は`docs/design/playback.md` §9 |
| 始めから再生（録画中の番組） | リングを直接読み取る（TOTの時刻で書き込みの境を判定。遅れ5秒程度）。直接読み取れない構成ではrecords APIの`size`（チャンク単位）を参照し、増加した分をRangeで追加で読み取る（遅れ0〜80秒） | 同上 | 遅れを画面に表示する |
| 全録中の局のライブ | 決定D3 | MPEG-TS（mpegts.js） | |
| 全録していない局のライブ | mirakc B `/api/services/{id}/stream` | 同上 | |

## 5. workerの外部コマンドのアダプタ

`apps/worker/src/adapters/`に配置し、`jobs/`からはここのみを呼ぶ。OSに依存するもの（パス、改行、`which`）はここで吸収する。

下の木は基本の構成である。現在のファイルは`apps/worker/src/adapters/`を正とする（冒頭の「今の実装との違い」の§5の行）。

```
adapters/
├─ process/run.ts        spawn の薄い包み（execa）。引数は配列のみ（シェル文字列を組まない）、cwd、env、timeout、
│                        プロセスツリーの kill、stdout/stderr のファイルへの流し込み、終了コードと所要時間を返す
├─ toolchain.ts          道具の場所の解決：MIRUNE_BIN_TSREPLACE などの環境変数 → PATH の順。起動時に --version を
│                        取って workers.capabilities に載せる。無ければその役を起動しない
├─ mirakc/               shared/mirakc のクライアントを使う。records の読み直し、stream のファイル保存（進捗つき）、
│                        X-Mirakurun-Priority の付与
├─ encoders/
│  ├─ types.ts           interface VideoEncoder { id; detect(): Promise<Capabilities>; args(ctx): string[] }
│  ├─ nvencc.ts          --input-format mpegts --tff --vpp-bwdif --avsync forcecfr -c hevc --qvbr N --gop-len 90
│  │                     --bframes 0 --output-format mpegts。detect は `nvencc --check-features`
│  ├─ qsvencc.ts         同等の引数。detect は `qsvencc --check-features`
│  ├─ vceencc.ts         同等
│  ├─ software.ts        ffmpeg libx265（tsreplace の -e に渡す）
│  └─ select.ts          auto の決定：detect の結果と workers.encode_backend から 1 つ選ぶ
├─ tsreplace.ts          一括（-e）と 2 段階（-r）の 2 つのコマンドを組む。encoders の args を連結する
├─ ffmpeg/
│  ├─ ffprobe.ts         JSON を zod で読む。streams（pid、codec、stream_type、fps、field_order）、format.duration
│  ├─ thumbnail.ts
│  ├─ hls.ts             fMP4 の HLS（copy。途中からは -ss）
│  ├─ transcode.ts       再生用のトランスコード（H.264。NVENC／libx264、解像度、HLS の出力）。ライブの出力（MPEG-TS）の部品も持つ
│  └─ live.ts            MPEG-TS の出力（mpegts.js 向け）
├─ playback/             放送画質の再生：ts-time.ts（PTS・TOT）、ring.ts（リングの直接読み）、record-reader.ts（リング／API の読み手）、
│                        locate.ts（時刻→バイト位置）、feeder.ts（ffmpeg の標準入力へ流す）
├─ collect-logos.ts      `mirakc-arib collect-logos` に TS を流し、局ロゴの JSONL を読む。入力が終わる・onLogo が止める・時間切れ・中断で止める。
│                        mirakc-arib は mirakc の公式イメージから worker のイメージへ持ち込む（`MIRUNE_BIN_MIRAKC_ARIB` か PATH。なければ局ロゴを集めない）
├─ tsinspect.ts          自前の TS 検査器（純 TypeScript）。188 バイト境界、PAT→PMT、PID ごとのパケット数、TEI、
│                        CC エラー、scrambled、PUSI 先頭の 00 00 01 Ex。
│                        ストリーミングで読み、5.6GB を数十秒で処理できる速さを目標にする
│                        TSDuck と TSReader に置き換えず自前とする理由は（playback.md §9.15）
├─ storage.ts            statfs、同一 FS 判定、rename か copy+fsync、作業領域の確保、リングファイルの truncate
└─ discord.ts            Webhook
```

- エンコーダーの引数は`profileSnapshot`と`quality`から組み立てる。`--avsync forcecfr`と`--output-format mpegts`はプロファイルで除外できない固定部分にする（R6）
- `vfr`（アニメの可変フレームレート）は未検証のため、`fps_mode = vfr`のときは当面`cfr60`の引数を出力し、`jobs.metrics`に「vfrは未対応でcfr60で変換」と記録する
- 解像度（1440×1080 → 1920×1080の扱い）はプロファイルの`quality_params`に`scale`を持たせるのみとし、既定は変更しない
- `run.ts`のログはpinoの構造化ログで`jobId`、`mediaId`、`programId`を必ず持たせる（要件「運用」）

## 6. mirakcの設定の生成

### 6.1 入力と出力

`shared/mirakc/config.ts`の`buildMirakcConfig(target, snapshot)`と`buildRingPlan(snapshot)`。入力はDBから取得した`channels`、`tuners`、`tuner_hosts`、`storages`、`settings`のスナップショット（純粋関数にして、パターン1・2・3・6ごとにスナップショットテストを作成する）。出力はYAMLの文字列と、A用のリング計画JSON。

| 項目 | mirakc A（全録） | mirakc B（予約・視聴） |
| --- | --- | --- |
| `server.addrs` | `http: '0.0.0.0:40772'`（コンテナ内。ホスト側で127.0.0.1に束ねる） | `http: '0.0.0.0:40773'`（同じく127.0.0.1に束ねる）。EDCBを使用するなら決定D6 |
| `epg.cache-dir` | `/var/lib/mirakc/epg` | 同じ |
| `channels` | `timeshift_enabled`の局のみ。`transport_group`ごとに1エントリに集約し、`services`にsidを列挙する | Bのチューナーで受信できる種類（地デジなど）の局をすべて（全録の局も、視聴のために含める）。同じ構成。mirakcはこの全電波を順にscan・EIT収集する |
| `tuners` | `role = timeshift`のチューナー。localは`tuners.command`をMustacheのまま。remoteは`curl -fsS -H 'X-Mirakurun-Priority: <p>' http://<host>/api/channels/{{{channel_type}}}/{{{channel}}}/stream?decode=0`。`types`は`band`から（gr → `[GR]`、bs_cs → `[BS, CS]`、any → `[GR, BS, CS]`） | `role = reserve` |
| `filters.decode-filter.command` | `arib-b25-stream-test -v 0`。パターン4で上流が復号するときは`decoded: true`と`decode=1`にして空にする | Aと同じ（予約録画で必要なため）。復号されていないチューナーが1本でもあれば付与し、接続先のマシンが復号するチューナーは`decoded: true`にして通さない。pcscdはAのコンテナのものを`pcscd-run`で借用する（§2.1.1） |
| `timeshift.recorders` | 局ごとに`ch_<mirakc_service_id>`：`service-id`、`ts-file /srv/mirune/ring/<storage>/<sid>.ts`、`data-file …/<sid>.json`、`chunk-size 154009600`、`num-chunks`（§6.2）、`priority 128`、`uses`（§6.3） | なし |
| `jobs` | scan-services / update-schedulesは既定のまま。チューナーがすべて録画に使用されているとき、これらのジョブは録画中の局のチューナーを共有し、録画していない局は「チューナーがない」でスキップする（失敗しても録画には影響しない） | scan-services・sync-clocksは既定（1日2回、08:01・20:01と08:11・20:11）。**update-schedulesは毎時41分**（`0 41 * * * * *`。既定は1日2回で、全録していない局の番組表には粗い。scan-services・sync-clocksと時刻を重複させない：チューナーは1本のため、重複すると片方がスキップされる）。Bのチューナーが空いている間に、局を順に受信して番組情報を収集する（起動直後にもscan → sync-clocks → update-schedulesが1回ずつ実行される。チューナーなしのmirakc 3.4.92でも設定を読み込める）。ジョブは優先度 -1で、ライブ視聴などが先にチューナーを確保する |

Mustacheの変数名は`channel_type`、`channel`、`duration`を使用する。`channel`と`duration`は実機で確認した。`channel_type`はmirakcの資料の記載を前提にする。

### 6.2 リングの大きさ

`num_chunks = ceil(ring_days × 24 × gb_per_hour × 10^9 ÷ chunk_size) + num_reserves`。`gb_per_hour`は`channels.measured_gb_per_hour`、なければ7.5。`measured_gb_per_hour`は、突き合わせが録り終えた記録の`size`の合計 ÷ `duration`の合計（3時間以上）で求め、3%以上変わったときだけ書く（`measureGbPerHour`）。すでにあるリングは、`ring_days`が前の版の計画と同じならチャンクの数も引き継ぐ（大きさが変わるとdata-fileが作り直しになり、DRの過去分が消えるため）。実測は、新しく作るリングと、`ring_days`を変えたリングから効く。容量の見積もりには常に実測を使う。地デジ2日なら約2,340チャンク ≒ 360GB。画面には「約2日」と表示し、換算の前後があることを添える。

新規に作成するリングのchunk_sizeは38,502,400（mirakcの既定の4分の1。地デジで約19秒）、num_reservesは4（`docs/design/timeshift-hot-change.md` §3.6）。地デジ2日なら約9,350チャンク。既存のリングは、作成したときの値（154,009,600、1）のまま。

### 6.3 チューナーの割り当て

mirakcの`uses`は`tuner`・`channel-type`・`channel`を持つ。`uses.tuner`は省略できないため、局をどのチューナーで録るかはMiruneが決定する（決定D5）。`assignTuners(channels, tuners)`を`shared/domain`に配置する（`transport_group`ごとに1チューナー、`band`が合うものを順に割り当て、不足すればエラー。これが台数の厳密な検証そのもの）。

### 6.4 反映の手順とentrypoint

Miruneのコンテナからはdockerを操作しない（ソケットを渡さない）。代わりにmirakcイメージのentrypointを小さな監督プロセスにする。

1. 設定画面で保存 → webが`config_revisions`に`pending`で1行（YAML、ring-plan、警告）→ `mirakc-config`キューに`apply {revisionId}`を`scheduled_at`まで遅延して投入（今すぐなら遅延0）
2. coordinatorの`apply`：`/var/lib/mirune/mirakc-a/next/`に`config.yml`と`ring-plan.json`を書き込み、`reload`ファイルをtouch
3. entrypoint（`deploy/mirakc/entrypoint.sh`）：`reload`を検出したらmirakcにSIGTERM → ring-planに従ってファイルを揃える → `next/`を`current/`に入れ替える → mirakcを起動する。ring-planの各局について：
   - ts-fileが無ければ`truncate -s <size>`で作成する（スパース。検証で成功した）
   - ts-fileの大きさが異なれば：data-fileを削除してから`truncate -s`（未変換の番組が削除される。保存前の警告はここに対応）
   - data-fileが無ければ空の`.json`を作成する（「記録なし」として読まれる）
   - 計画から除外された局のファイルは削除せず、`orphan/`に`<ID>.ts.<UNIX 秒>`などの名前で移動する（`0777`）。放送画質の期間が経過したらcoordinatorが削除し、設定画面・管理コマンドから今すぐ削除できる（`docs/design/retention.md` §7）
4. coordinatorはmirakcの`/api/version`が応答し`timeshift.started`が全recorder分到着したら`applied`。一定時間内に到着しなければ`failed`と通知

全録用のチューナーごとにmirakcのプロセスを分割し（チューナー別のmirakc。`docs/design/timeshift-hot-change.md`）、反映で再起動するのは設定の中身が変更されたチューナーのもののみにする。中断するのはそのチューナーで録画している局のみで、ほかの局の全録は継続する。状態ディレクトリの形、entrypointの流れ、反映の確認は、その設計書の§4にある。この節の手順は、1プロセスの形のものである。

1プロセスの形では、再起動すると全局の録画が中断する（要件「設定」3）。中断する長さは、mirakcの停止から新しい記録の開始までの約3〜5秒に、**停止時点で書きかけだったチャンクが捨てられる分**（mirakcは完了したチャンクの次から録画を再開する。1チャンクは約75〜80秒分。新規に作成するリングは約19秒分）が加わり、**数秒〜最大約85秒**になる。チャンクのどこで停止するかで決まる。実測は約38〜51秒である。中断した番組はR1の仕組みで次の`record-started`から新しいrecordとして出現し、`is_partial`が付与される。1番組に複数の`broadcast`行が作成される場合、変換版はrecordごとに作成し、再生画面では1本のシークバーに結合する（`docs/design/split-recordings.md`）。

変更したチューナーの局のみを再起動して、ほかの局を中断させない構成（チューナーごとにmirakc Aのプロセスを分割する）は`docs/design/timeshift-hot-change.md`（新規に導入した環境は初めからこの形で動作する）。

### 6.4.1 記録（data-file）の検査・バックアップ・立て直し

mirakcはdata-fileを`<path>.new`に書き込み、fsyncしてrenameするため、書きかけでは破損しない。ただしディスクの不良などで中身が破損すると、起動時に`Failed to load records`で終了し、**局ごとの読み込みなのに全局の録画が止まる**。設定との食い違いは`Timeshift config inconsistent`（実行中は`INCONSISTENT: data-file may be broken`）で終了する。`restart: unless-stopped`で再起動を繰り返すため、通知なく停止し続ける。entrypoint（`lib.sh`、`jq`を使用する）で次のように処理する。

- **形**：mirakc 3.4.92はdata-fileに`service`、`chunk_size`、`max_chunks`（= num-chunks − num-reserves）、`records`（オブジェクト）、`points`（配列）を必須とする（欠落を1つずつ作成して確認した）。`chunk_size`と`max_chunks`が設定と異なると起動しない。空のファイルは「記録なし」で正常。
- **起動のたびの検査**：`prepare_ring`のあと、各局のdata-fileを検査する（JSONが1つのみで読み取れるか、上の項目があるか、`chunk_size`と`max_chunks`がring-planと合うか）。読み取れなければ、`.bak.1`、`.bak.2`の順に（同じ検査に通るものを）復元する。どちらも使用できなければ、破損したファイルを`<data>.broken-<日時>`に退避し（5つまで保持する）、空のdata-fileで起動して録画を再開する。放送画質の過去分は視聴できなくなるが、録画が停止し続けるよりも優先する。
- **定期バックアップ**：mirakcが起動して60秒以上動作したあと、10分ごとに、検査に通ったdata-fileを`<data>.bak.1`（新）と`.bak.2`（古）へローテーションする。一時ファイルへコピーして検査し、renameで配置する。空、検査に通らない、`.bak.1`と同じ、の場合はローテーションしない（良いバックアップを押し出さない）。ringの大きさが変わってdata-fileを削除するとき（§6.4の3）は、古い大きさのバックアップも削除する。計画から除外された局のバックアップは`orphan/`に移動する。ring-plan.tsvの後ろ2列（`chunk_size`、`max_chunks`）が、バックアップが現在の設定のものかを確認する値。後ろ2列のない古い計画では、ts-fileの大きさ = chunk_size × (max_chunks + 1) で代用する。
- **続けて落ちたとき**：mirakcが起動から60秒未満で3回連続して終了したら（`CRASH_WINDOW`、`CRASH_LIMIT`）、mirakcのログを確認し、記録の異常（`Failed to load records`、`INCONSISTENT`、`config inconsistent`、`Not matched`）が出ていれば立て直す。ログの`recorder.name`で局を特定する（判別できなければ全局）。段を1 → 2 → 3と進める：まず読み取れない記録を修正し、なければ検査に通る記録を段1で`.bak.1`、段2で`.bak.2`から復元し（復元できるバックアップがなければ何もしない）、段3で再作成する。3回実行しても異常終了するなら、それ以上は復元しない（原因が記録ではないとみなし、5秒ごとの再起動のみを継続する）。安定して60秒動作すれば再計数する。記録の異常がログになければ（チューナーの異常など）、記録は操作しない。設定の反映の直後に異常終了したときの1つ前の設定への復元（§6.4の3）が先で、復元したら再計数する。
- **結果の記録**：立て直すたびに、ログと、状態ディレクトリの`repair-<epoch>-<局>.result`に記録する（healthが通知して片づける、§4.5）。

## 7. 最初に作る順番（縦に1本）

骨格は「録る → 検知 → 変換 → 登録 → 一覧 → 再生」を1本通す順に作る。各部分の内容は§2〜§6と機能ごとの設計書に記載する。


## 8. 決定事項

全録していない局はmirakc Aでは404になるため、mirakc Bに振り分ける。

| # | 論点 | 決定 |
| --- | --- | --- |
| D1 | 視聴のトランスコード（ffmpeg、GPU）をどこで動作させるか | workerの`streamer`役で動作させ、webはHLSの断片を配信するのみとする（GPUとffmpegをwebイメージに含めない。視聴中に変換の同時数を減らす連携がRedisのみで済む） |
| D2 | 残す時間帯の判定。番組が時間帯をまたぐとき | 設定した時間帯に1分でも重なれば変換する（取りこぼしが少ない。容量の見積もりは少し多めに出る） |
| D3 | 全録中の局のライブ視聴。始めから再生と同じ経路ではチャンク単位の遅れ（75〜150秒）が出る | mirakc Aの`/api/services/{id}/stream`を低い優先度（X-Mirakurun-Priority 0）で読み取る。失敗する場合はmirakc B（予約・視聴用チューナー）に切り替える。record経路は「始めから再生」に使用する |
| D4 | 変換版の保存先の選択方法 | ジョブ投入時に空き最大のarchiveを選択し、ペイロードに固定する |
| D5 | 局とチューナーの対応（`uses.tuner`は省略できない） | Miruneが`assignTuners`で決定し、画面に表示する。マシンが停止したら通知し、利用者が設定を再保存する |
| D6 | mirakc Bの待ち受け | EDCBを接続しない間は127.0.0.1のみとする。接続する場合はBのみTailscaleのアドレスに束ね、`server.allowed-hosts`で制限する |
| D7 | パターン5（追加の変換マシン）のためのRedisとmirakc Aの公開 | パターン5を作成する時に決定する |
| D8 | 全録の状態画面の「受信レベル」。mirakcのAPIに受信レベルはなく、recpt1/recdvbの出力にもない | 表示せず、ドロップとエラー（切り出し時のTEI/CC）のみにする |
| D9 | 変換版のHLS（fMP4）での字幕・データ放送。fMP4に格納するとARIBの字幕PESとデータ放送が欠落する | 配信は再生の設計（`playback.md`）で決め、骨格と分離する |
| D10 | 1つの番組に複数のrecord（mirakc再起動で分割された）があるとき | recordごとに変換し、再生画面で1本のシークバーに結合する（`split-recordings.md`） |


## 9. 未確認事項（この文書の前提のうち、実機で確かめていないもの）

- 2つのコンテナの`arib-b25-stream-test`が1枚のカードを同時に使用する場合の振る舞いと、Aのコンテナの再作成でpcscdが替わったあとにBが自動で復帰すること（§2.1.1）
- GPUのデバイスをcomposeに明記する対策（§2.2.1のA）が、実機で`daemon-reload`のあとにGPUを維持すること（実機で`systemctl daemon-reload`を実行して確認する）。維持できなければ、B（立て直し）のみが頼りになる
- GPUを見失ったとき、workerのプロセスを終了するのみで`restart: unless-stopped`が再起動し、GPUが復旧すること。実機では、コンテナの中から`nvidia-smi`が失敗する状態を作成して確認する
- BSの同じ電波の複数局を1チューナーで録画するときのrecorderの書き方
- mirakc Aのチューナーがすべて録画中のとき、scan-services / update-schedulesのジョブがどう振る舞うか
- `/records/{id}/stream`のRange要求（206を返したがRange指定は検証していない）
- mirakc Aの`/api/services/{id}/stream`が録画中のチューナーを共有するか（D3）
- `record-ended`が出ないことは1回の観測。突き合わせで吸収するが、3本以上の境目の確認は未了

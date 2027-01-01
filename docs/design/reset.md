# 全録の環境の初期化の設計

全録の環境を、初期設定ウィザードが始まる状態に初期化する仕組みの設計。録画した番組はすべて削除する。手順は文書（`docs/runbook/reset.md`）にし、取り消せない操作であることをコマンドで確かめる。インストーラー（`docs/design/installer.md` §6.4）との境目は、初期化は**コンテナと`.env`を残し、録画と記録を消す**、アンインストールはその逆、である。インストーラーは`rm -rf`を持たず、削除はこのツールのみが担う。

関係する設計：`docs/design/setup-wizard.md`（ウィザードが出る条件W1）、`docs/design/skeleton.md`（DB、キュー、workerの役割、管理コマンド）、`docs/design/retention.md`（自動削除の安全策。削除の方法を統一する）、`docs/design/download-backup.md`（DBのバックアップ）、`docs/design/recording-report.md`（`recording_events`）、`docs/design/tuner-pc.md`（`tuner_hosts`）、`deploy/update/update.sh`（全録を停止する確認の流れ）、`deploy/mirakc/entrypoint.sh`（設定とリングの置き場、設定がないときは待機する）。

## 0. 決定事項

| #   | 決定                                                                                                                                                                                                                                                                                                                                           | 理由                                                                                                                                                                                                                                                                                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| X1  | **到達する状態は「インストール直後 ＋ 利用者の表」**。録画・番組・記録だけでなく、ウィザードが書き込むもの（マシン、チューナー、局、保存先、変換ワーカー、配置、通知、`setup.wizard`）も削除し、設定とプロファイルはseedの既定値に復元する。残すのは`users`（このMiruneの行。鍵と表示名）と`user_keywords`、`.env`・compose・コンテナ・イメージ・tailscale serve | 何も設定していない状態から、初期設定ウィザードだけで全録を始められることを、同じ環境で確認できるようにするため。利用者の表は全録の環境の設定ではないので残す。残す範囲は§9の1〜3                                                     |
| X2  | **実行の形は、ホストのシェルで動かす1本のスクリプト`deploy/reset/reset.sh`（POSIX sh。更新コマンドと同じ作り）が、管理コマンド`mirune admin reset …`の段を順に呼ぶ**。画面（web）には初期化の入口を作成しない                                                                                                                                      | コンテナの停止・起動はdockerを持つホストにしかできない（Miruneのコンテナにdockerのソケットは渡さない。skeleton §6.4）。削除の本体はTypeScript（置き場の確認、テスト）に配置し、シェルは順番と確認のみを担う。webはrootでもdocker持ちでもなく、画面からの初期化は防御策を増やすだけでMVPには不要である                       |
| X3  | **取り消せないことの確かめ方は、消すものの一覧（件数・容量・残した番組の名前）を先に見せ、このマシンのホスト名をそのまま入力させる**。非対話では`--yes-delete-all-recordings --host <ホスト名>`の2つを必須とし、残した番組があれば`--delete-kept-programs`も必要とする。`--dry-run`は一覧のみを表示し、何も変更しない                                          | 画面に表示した値を入力させることで、読まずに`yes`と入力する事故と、別のマシンで保存したコマンドをそのまま実行する事故の両方を防ぐ。残した番組は利用者が「消さない」と決定したものなので、別の明示を必要とする                                                                                                                               |
| X4  | **順番は、止める → 控える → 消す → 初期の状態へ → 起こす**：web・workerを停止する → 全録（mirakc-a）と予約・視聴（mirakc-b）を停止する → DBのバックアップを1本 → ファイルを削除する → DBを初期化（TRUNCATEとseed）→ Redisを空にする → web・worker・mirakc-a・mirakc-bを**起こす**（再作成しない。`start`）                                             | 書き手（coordinatorの突き合わせ、mirakcの記録の書き込み）を先に停止しないと、削除した行が再作成される。mirakc-aは`stop`／`start`のみなので、コンテナも更新コマンドの基準（`.update-state`）もそのまま維持される。設定のないmirakcはentrypointで待機する（§4）                                                                           |
| X5  | **全録を止めるときは、更新コマンドと同じ言い方で「録画が止まり、初期設定ウィザードで全録を始めるまで再開しない」ことを確認の文に入れる**                                                                                                                                                                                                       | 全録が止まる操作は、事前に知らせて確認を求める。初期化では中断ではなく停止なので、その旨を明記する                                                                                                                                                                                                   |
| X6  | **ファイルの削除は、rootで動かす専用のサービス`reset`（`compose.yml`、profile `tools`、workerと同じイメージ、`user: '0:0'`、置き場をすべて読み書きで持つ）で行う**。削除するのはMiruneの名前の形に合うファイルのみ（§1.2）。形に合わないものは削除せずに一覧に表示する。置き場の外・シンボリックリンクは拒否する（`removeFileInside`と同じ確認方法）         | リングのts-file・data-fileとEPGのキャッシュはmirakc（root）が作成するので、workerのユーザーでは削除できないことがある。rootにするのはこの1つのサービスの1回の実行のみで、マウントはMiruneの置き場のみである。mirakc-aのentrypointに「初期化」の合図を追加してrootで削除させる方法は、イメージの変更＝全録の再作成を伴うため採用しない |
| X7  | **DBは、利用者の表以外を`TRUNCATE … RESTART IDENTITY CASCADE`し、`seed()`（`packages/shared/src/db/seed.ts`）で既定値を入れ直す**。マイグレーションは再適用しない                                                                                                                                                                              | 表ごとにDELETEを記述するより漏れがない。seedは「無いキーだけ入れる」実装なので、空にしてから呼び出せばインストール直後と同じ状態になる                                                                                                                                                                                            |
| X8  | **管理コマンドの各段（`reset files`、`reset db`、`reset redis`）は、単独で打たれても、web・worker・mirakc Aが動いていれば拒む**（`http://web:3000/api/health`、Redisの`mirune:coordinator:lock`、`MIRAKC_A_URL/api/version`のどれかが応答したら中止する）                                                                                            | スクリプトを通さずに段のみを実行する事故を防ぐ。停止していることの確認はコンテナの中からでも可能である                                                                                                                                                                                                                          |
| X9  | **どの段も冪等**。途中で停止しても、同じコマンドをもう一度実行してよい（確認は再度求める）。削除済みのもの・停止済みのものはスキップする                                                                                                                                                                                                         | 更新コマンドと同じ約束。初期化は途中で中止しても元に復元できないため、再実行して最後まで進めるしかない                                                                                                                                                                                                                      |
| X10 | **バックアップは初期化の直前に1本取り（`mirune-before-reset-<日時>.dump`）、既存のバックアップも残す**。`--purge-backups`を指定したときのみ置き場のすべてを削除する                                                                                                                                                                                  | DBの控えがあっても録画は復元できないが、何があったか（局、残した番組、設定）をあとから参照できる。既存の分は世代の整理（日ごと7・週ごと4）で自然に削除される。§9の4                                                                                                                                                               |

## 1. 削除の対象と残す対象

### 1.1 DB（Postgres。41表）

削除するのは、`users`と`user_keywords`を除く39表（`RESET_TRUNCATE_TABLES`。`packages/shared/src/domain/reset.ts`）である。

利用者の表以外はTRUNCATEする。「ウィザードが始まる状態」に**必要**なのは、`settings`の`setup.wizard`がないことと、`channels.timeshift_enabled = true`の行がないこと（`decideSetupGate`、W1）の2つだけである。それ以外はX1の方針（インストール直後に戻す）で削除する。

| 表                 | 扱い                | 中身・理由                                                                                                          |
| ------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `program_media`    | 削除する                | 録画の記録（DR・変換済み・コピー・外した局）。                                            |
| `recordings` | 削除する | 録画の単位（全録の記録1つ、予約1件、実体ごと）。`program_media`の親 |
| `programs`         | 削除する                | 番組情報。録画のない番組も含めて削除する（EPGはウィザードのあとに再取得する）                                             |
| `series`           | 削除する                | 番組から導出したもの                                                                                                  |
| `keeps`            | 削除する                | 残した番組。**件数と番組名を確認の一覧に出す**（X3）                                                                |
| `keep_owners` | 削除する | 残した番組の持ち主（番組×ユーザー。共通はNULL。`users.md` §6） |
| `series_rules`     | 削除する                | 毎回残す。シリーズに付く                                                                                            |
| `watch_states`     | 削除する                | 続きから再生の位置。番組に付く                                                                                      |
| `watch_events`     | 削除する                | 再生の記録（追記。終わり方・開いた入口）。1年で古いものから削除する（recommendations.md §3.3）                           |
| `recommendation_logs` | 削除する             | その日に出したおすすめの上位。同上                                                                                  |
| `recommendation_snapshots` | 削除する | おすすめの計算結果（ユーザーごとに1行。`recommendations.md` §5.8） |
| `recommendation_hidden` | 削除する | 「おすすめに出さない」にした番組（ユーザーごと。`recommendations.md` §9.2） |
| `program_likes` | 削除する | 「スキ」を付けた番組（ユーザーごと。`recommendations.md` §13） |
| `jobs`             | 削除する                | 変換の履歴                                                                                                          |
| `notifications`    | 削除する                | 通知の記録（番組名を含む）                                                                                          |
| `channel_health`   | 削除する                | 録画ごとの乱れ                                                                                                      |
| `recording_events` | 削除する                | 全録に関わる出来事。確認は「全録を始めた日時」から数えるので、前の記録は不要である（`recording-report.md`）           |
| `cm_logos` | 削除する | CMスキップの局の透かしロゴのデータ（局に付く）。画像は保存先の`cm-logos/`の下にあり、JPEGはサムネイルと同じく削除し、PNGは名前の形に合わないので残る |
| `cm_analyses` | 削除する | 記録ごとのCMの区間（ロゴと記録に付く） |
| `captures` | 削除する | キャプチャ（`capture.md` §5）。ファイルは`archive/captures/`の`*.jpg`で、登録された保存先の下なら`*.jpg`として削除される（§1.2） |
| `recording_captions` | 削除する | 録画ごとの字幕の抽出の状態（`caption-search.md` §3） |
| `recording_transcripts` | 削除する | 録画ごとの音声の文字起こしの状態（`transcript-search.md` §7.4） |
| `recording_telops` | 削除する | 録画ごとのテロップの読み取りの状態（`transcript-search.md` §8.5） |
| `caption_lines` | 削除する | 字幕・音声・テロップの1行ずつ（場面の検索の対象。`caption-search.md` §3） |
| `reservations` | 削除する | 通常の予約録画（`reservation.md` §10）。取り消し・失敗の履歴も含む |
| `reservation_rules` | 削除する | 毎回予約の規則（シリーズ・キーワード） |
| `setup_tasks`      | 削除する                | ウィザードの検出の作業                                                                                              |
| `config_revisions` | 削除する                | mirakc A／Bの設定の版。ウィザードの「全録を始める」が新しい版を作成する                                                 |
| `channels`         | 削除する                | 局。`timeshift_enabled`の行が残るとウィザードが表示されない（W1の`assumedFromExisting`）。ウィザードの手順3が再度取り込む |
| `station_logos`    | 削除する                | 放送から収集した局ロゴ。ウィザードのあとに自動で再収集する（電波ごとに最長12分）                                        |
| `caption_fonts` | 削除する | 管理者が追加した字幕の字体（データはDBの中。`playback.md` §11.7）。使用するには、初期化のあとにファイルを追加し直す |
| `tuners`           | 削除する（§9の1）       | ウィザードの手順2が登録する                                                                                         |
| `tuner_hosts`      | 削除する（§9の1）       | 同上。ネットワーク越しのマシン（Mirakurun）そのものには触れない                                                     |
| `storages`         | 削除する（§9の1）       | ウィザードの手順5が確認して登録する。ディレクトリは残る（§1.2）                                                     |
| `workers`          | 削除する（§9の7）       | ウィザードの手順6が設定する。coordinatorが起動時に再登録する。実測の速さ（`measured_fps`）は失われる                |
| `quality_rules`    | 削除する                | 番組ごとのルール。「何も設定しなくても動く」状態に復元する                                                              |
| `encode_profiles`  | 削除してseed          | 組み込み5件を既定値で再登録する。追加・編集したものは削除される                                                           |
| `settings`         | 削除してseed（§9の2） | `setup.wizard`、`deployment.*`、`tuners.min_reserve_*`、`notify.discord_webhook_url`を含め、すべて既定値に復元される      |
| `user_saved_searches` | 削除する | よく検索する条件（ユーザーごと）。局・シリーズの番号を含みうるので、局を取り込み直す初期化では、毎回予約と同じく消す |
| `users`            | **残す**（§9の3）   | ユーザーの名前・色・PIN、再生の設定（既定の解像度、互換性を優先する、CMを自動でスキップする、字幕を表示する など）、番組表の局の範囲と列の幅                                                            |
| `user_keywords`    | **残す**            | 人ごとの登録キーワード（表のみ。利用者に付く）                                                                      |

`drizzle`のマイグレーションの表（`__drizzle_migrations`）には触れない。

### 1.2 ファイル（コンテナの中のパスで書く。ホスト側は`.env`の`MIRUNE_*`の置き場）

| 置き場（環境変数）                                                 | 消すもの（名前の形に合うものだけ）                                                                                                                                                                                                     | 残すもの                                                                                                                  |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| リング`/srv/mirune/ring`（`MIRUNE_RING_ROOT`）                     | 全録の保存先（`storages.kind = ring`のパス。行がなければルート全体）の下の`<サービス ID>.ts`、`<ID>.json`、`.json.bak.1`／`.bak.2`／`.bak.tmp`／`.restore.tmp`／`.new`、`.json.broken-*`、`orphan/`の`<ID>.ts.<秒>`・`<ID>.json*.<秒>` | 形に合わないファイル（一覧に表示する）。`orphan/`は空なら削除し、中身が残っていれば残す。保存先そのもののディレクトリは残す（§10の3） |
| 変換済み・残した番組`/srv/mirune/archive`（`MIRUNE_ARCHIVE_ROOT`） | まずDBの`program_media.path`・`thumbnail_path`・`data_path`が指すファイル。次に **登録された保存先（`storages.kind = archive`のパス）の下だけ**を走査し、`*.ts`、`*.ts.partial`、`*.jpg`を削除する。空になった`<局>/<年>/<月>/`を削除する        | 保存先の外（ルートの直下にある別のディレクトリ）には触れない。形に合わないファイルは一覧に表示する                            |
| 作業領域`/var/lib/mirune/work`（`MIRUNE_WORK_ROOT`）               | 変換の作業ディレクトリ`<実体の番号>/`（`src.ts`、`out.ts`、`video.ts`、`out.jpg`、印のファイル）                                                                                                                                       | `cuda-cache/`（再生の起動を高速化するキャッシュ。録画ではない）                                                             |
| 再生の断片`/var/lib/mirune/hls`（`MIRUNE_HLS_ROOT`）               | セッションのディレクトリすべて（web・workerを停止したあと）                                                                                                                                                                              | —                                                                                                                         |
| ログ`/var/lib/mirune/logs`                                         | `jobs/<ジョブ ID>.log`（番組名と変換の内容を含む）                                                                                                                                                                                     | ほかのログ（あれば）                                                                                                      |
| mirakc Aの状態`/var/lib/mirune/mirakc-a`（`MIRUNE_MIRAKC_A_DIR`）  | `current/`、`previous/`、`next/`、`rejected/`、`apply-result`、`reload`、`repair-*.result`、`restart-*.result`、`.data-errors`、`.mirakc-log.fifo`、`epg/`（番組情報のキャッシュ）                                                     | ディレクトリそのもの（composeのマウント先。削除するとroot所有で再作成される）                                                 |
| mirakc Bの状態`/var/lib/mirune/mirakc-b`（`MIRUNE_MIRAKC_B_DIR`）  | 同上（Bを起動する構成のとき）                                                                                                                                                                                                            | 同上                                                                                                                      |
| バックアップ`/srv/mirune/backup`（`MIRUNE_BACKUP_DIR`）            | 既定では削除しない。`--purge-backups`のときのみ`mirune-*.dump`（`before-restore`・`before-reset`を含む）と`.partial`                                                                                                                     | 直前に取得した`mirune-before-reset-<日時>.dump`（`--purge-backups`でも、取得したあとは残す）                                  |

ホスト側の`deploy/.env`、`deploy/compose.local.yml`、`deploy/.install-state/`、`deploy/.update-state/`、コンテナ、イメージ、tailscale serveの設定は**すべて残す**（installer §6.4）。置き場のディレクトリ（`MIRUNE_RING_ROOT`など）も残す。

### 1.3 RedisとBullMQ

workerを停止したあとに`FLUSHALL`を実行する。RedisはMirune専用（composeの内側）なので、キーを選択せず全部を対象にしてよい。削除されるもの：BullMQの全キュー（`mirune:bull:*`。`convert`、`convert-urgent`、`keep-copy`、`registry`、`reconcile`、`epg`、`retention`、`health`、`logos`、`backup`、`mirakc-config`、`notify`、`setup`）と定期のジョブ、ロック（`mirune:coordinator:lock`など）、healthの状態、通知のクールダウン、変換の合図（drain・cancel）、ワーカーの設定のコピー（`mirune:worker:<名前>:settings`）、recorderの停止の記録。定期のジョブはworkerの起動時に再登録される（`download-backup.md` §2.7の4と同じ扱い）。

### 1.4 mirakc A／B

- 設定（`current/`ほか）とEPGのキャッシュを削除し、コンテナは`stop` → `start`。設定のないentrypointは「設定を待っている」と出力して`reload`を待つ（`entrypoint.sh`の最初の分岐）。ウィザードの手順3（局の検出）が`next/`に一時の設定を配置して`reload`し、「全録を始める」が本来の設定に入れ替える（W6）。
- 復号（pcscd）はentrypointが起動時に開始するため、待機中もカードは保持したままである。
- `.update-state`の基準（イメージの指紋、`deploy/mirakc/`の内容）はコンテナを再作成しないため変わらない。

### 1.5 配置パターンでの確認

| パターン                      | 違い                                                                                                                                                                                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1一体                         | 上のとおり                                                                                                                                                                                          |
| 2・3・6チューナーPC（複数台） | `tuner_hosts`・`tuners`の行は削除するが、接続先のMirakurun／mirakcには何も送信しない。接続先の録画はそのまま。パターン3ではBの設定はもともとなく、Bの段はスキップする                                                 |
| 4既存のMirakurunを共用        | 同上                                                                                                                                                                                                |
| 5変換マシンの追加  | 別マシンのencoderはRedisからジョブを取得するので、**先に止める**ことを手順書に記載する。その作業領域は接続先のマシンにあり、このツールでは削除しない（停止したときに利用者が手動で片づける）。`workers`の行は心拍で再作成される |

どのパターンでも、録画サーバー（mirakc A・DB・Redis・置き場）は1台なので、スクリプトはその1台で実行する。

## 2. 実行の形

### 2.1 置くファイル

| 置き場                                                                          | 中身                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deploy/reset/reset.sh`                                                         | 本体（POSIX sh）。`deploy/update/lib.sh`（`say`／`warn`／`step`、`timeshift_summary`）と`deploy/reset/lib.sh`を読み込む                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `deploy/reset/lib.sh`                                                           | 一覧の整形（JSON → 利用者向けの文）、確認の入力、ホスト名の照合、`.no-reset`の確認（§3）。試験から読み込む                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `deploy/reset/reset.test.ts`、`lib.test.ts`、`package.json`、`vitest.config.ts` | 試験（§5）。`deploy/update/`と同じ構成                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `deploy/compose.yml`の`reset`サービス                                           | profile `tools`、`image: mirune-worker:${MIRUNE_WORKER_FLAVOR}`、`user: '0:0'`、`entrypoint: ['node', 'mirune.mjs']`、環境は`admin`と同じ（`DATABASE_URL`、`REDIS_URL`、`MIRUNE_MIRAKC_A_DIR`／`B_DIR`、`MIRUNE_BACKUP_DIR`）に、workerと同じ置き場の変数`MIRUNE_RING_ROOT`、`MIRUNE_ARCHIVE_ROOT`、`MIRUNE_WORK_DIR`、`MIRUNE_HLS_DIR`、`MIRUNE_LOG_DIR`、`MIRUNE_CUDA_CACHE_DIR`と、動作していないことを確認する先`MIRAKC_A_URL`、`MIRUNE_WEB_URL=http://web:3000`（新しい変数。`loadEnv('admin')`に任意で追加する）を追加する。マウントはmirakc-a／bの状態、ring、archive、work、hls、logs、backupをすべて読み書き。`depends_on`なし（停止した環境で実行する） |
| `apps/worker/src/cli/reset-commands.ts`                                         | `reset plan`、`reset files`、`reset db`、`reset redis`、`reset verify`。`args.ts`の`usage`に追加する                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `apps/worker/src/adapters/reset-files.ts`                                       | 名前の形の判定（純粋関数）、置き場の中の確認（`removeFileInside`を共用）、一覧と削除                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `packages/shared/src/domain/reset.ts`                                           | 削除する表の一覧（`RESET_TRUNCATE_TABLES`。`users`・`user_keywords`を除く39表を列挙し、スキーマの表の集合と一致することを単体テストで保証する）、一覧の型（zod）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `docs/runbook/reset.md`                                                         | 手順書（§6）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

`admin`サービスは変更しない（読み取りの`retention-plan`などにrootを与えない）。

### 2.2 管理コマンド

```
mirune admin reset plan [--json]        消すものの一覧（件数、容量、残した番組の名前、設定の有無、置き場ごとの形に合わないファイル）。何も変えない
mirune admin reset files --yes-delete-all-recordings [--purge-backups]
                                        §1.2 のファイルを消す。root の reset サービスで動かす。web・worker・mirakc A が動いていれば拒む（X8）
mirune admin reset db --yes-delete-all-recordings
                                        §1.1 の表を TRUNCATE し、seed を入れ直す。1 つのトランザクション
mirune admin reset redis --yes-delete-all-recordings
                                        FLUSHALL
mirune admin reset verify [--json]      §4 の確かめ（DB が初期の状態か、ファイルが残っていないか、ウィザードが出る判定か）
```

`--yes-delete-all-recordings`のない`files`／`db`／`redis`は何もせずに終了コード2で終了する。各段は単独でも実行できるが、順番と確認は`reset.sh`が担う。

### 2.3 `reset.sh`の流れ

```
0 前提 → 1 一覧（plan） → 2 確認（ホスト名の入力） → 3 web・worker を止める → 4 全録・予約・視聴を止める
→ 5 バックアップ → 6 ファイルを消す → 7 DB を初期化 → 8 Redis を空にする → 9 起こす → 10 確かめる（verify）→ 11 案内
```

| 段  | すること                                                                                                                                                                                                                                              | 冪等性                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 0   | `docker`、`compose.yml`、`.env`、`deploy/.no-reset`がないこと（§3）、`mirune-worker`のイメージがあること。更新コマンドと同じくstdinをdockerに渡さない                                                                                                 | —                                                                         |
| 1   | `compose run --rm --no-deps reset admin reset plan --json` → ですます調の一覧にして表示する（§2.4）。置き場の空き（`df`）も記録する                                                                                                                         | 読み取りのみ。`--dry-run`はここで終了する（終了コード0）                        |
| 2   | §2.4の確認。一致しなければ何もせず終了コード1で終了する                                                                                                                                                                                                           | —                                                                         |
| 3   | `compose stop web worker`（`down`は使用しない）。「画面と変換を停止しました」                                                                                                                                                                           | 停止していれば何も起きない                                                |
| 4   | `compose --profile '*' stop mirakc-a mirakc-b`（存在するものだけ）。「全録を停止しました。初期設定ウィザードで全録を始めるまで、録画は行われません」                                                                                                  | 同上。`restart: unless-stopped`なので、Dockerが再起動しても勝手に起動しない |
| 5   | `compose run --rm --no-deps -T admin admin backup now --label before-reset`（`admin`＝workerのユーザーで書き込む。`backup now`に名前の印`--label`を追加する。世代は`before-restore`と同じ別枠で新しい方から3本）。失敗したら停止する（`--no-backup`でスキップできる） | 何度取得してもよい                                                          |
| 6   | `compose run --rm --no-deps reset admin reset files --yes-delete-all-recordings [--purge-backups]`。削除した数と容量、残したファイルの一覧を表示する                                                                                                        | 削除済みのものはスキップする。DBの行がなくても名前の形で走査する                    |
| 7   | `compose run --rm --no-deps reset admin reset db --yes-delete-all-recordings`                                                                                                                                                                         | 空の表をTRUNCATEしても同じ。seedは無いもののみ追加する                      |
| 8   | `compose run --rm --no-deps reset admin reset redis --yes-delete-all-recordings`                                                                                                                                                                      | 同上                                                                      |
| 9   | `compose start web worker`、`compose --profile '*' start mirakc-a mirakc-b`（コンテナがないときだけ`up -d --no-deps <名前>`）。引数なしの`up -d`は使用しない                                                                                            | 動作していれば何も起きない                                                  |
| 10  | `compose run --rm --no-deps reset admin reset verify`と、§4のホスト側の確認                                                                                                                                                                         | 読み取りのみ                                                                  |
| 11  | ブラウザで開くアドレス（tailscaleの`Self.DNSName`が取得できれば）、「初期設定ウィザードが表示されます」「全録を始めた日時を控え、確認の集計は`report recording --from <その日時>`」                                                   | —                                                                         |

- 失敗・中断（Ctrl-C）のとき：更新コマンドと同じく、完了した段と中止した段を表示する。**段4より後は元に戻せない**ので、「同じコマンドをもう一度実行して最後まで進めてください」と表示する。段3〜4で停止したとき（まだ削除していない）のみ、「やめるなら`docker compose start web worker`と`docker compose --profile '*' start mirakc-a mirakc-b`で元に戻せます」と添える。
- 所要の見込み：停止と起動に1分ほど、バックアップに数十秒、ファイルの削除は数秒〜数分（NFSの保存先に数千本あるとき）。一覧に表示する。
- 終了コード：0＝完了、1＝停止した、2＝完了したが確認してほしい点がある（形に合わず残したファイルがある、など）。

### 2.4 確認の文（ですます調。`reset.sh`が出す）

```
== 初期化で削除されるもの（このマシン：<ホスト名>）
  番組の記録            12,345 件（録画のある番組 3,210 件）
  DR（放送画質）        2 局のリング 720 GB（録画中の番組 2 件を含む）
  変換済みの番組        1,480 本 4.2 TB
  残した番組            7 件（DR のコピー 6 本 52 GB）
    ・2026-11-08 NHK総合　ニュース7
    ・…（最大 10 件。超える分は「ほか N 件」）
  全録する局            2 局（NHK総合、BS11）／登録した局 28 局
  マシンとチューナー    2 台 6 本、保存先 3 か所、変換ワーカー 1 台、番組ごとのルール 3 件
  通知の設定            Discord の Webhook あり（削除されます）
  利用者                1 人（このMiruneでひとつ。残ります）
  バックアップ          11 本（残ります。直前に 1 本取ります）
  置き場                リング /srv/… 空き 1.2 TB、変換済み /srv/… 空き 3.1 TB

この操作は取り消せません。全録を停止し、初期設定ウィザードで全録を始めるまで録画は行われません。
続けるには、このマシンの名前をそのまま入力してください：<ホスト名>
>
```

入力が`hostname`と一致したときのみ進む。非対話（stdinが端末でない）では、`--yes-delete-all-recordings --host <ホスト名>`がそろい、`--host`が`hostname`と一致したときのみ進む。残した番組が1件以上あれば、`--delete-kept-programs`もないと停止する（終了コード1、何も変更しない）。

## 3. 誤実行の防止

| 守り                 | 仕組み                                                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 実行できる人         | 録画サーバーのホストのシェルにログインできる人（dockerグループ）。webにもAPIにも入口を作成しない（X2）                                                                                                          |
| 読まずに進めない     | 一覧のあとに、画面に表示したホスト名を入力させる（X3）。`yes`では進まない                                                                                                                                         |
| 別のマシンで打たない | 非対話は`--host`と`hostname`の一致が必須。対話でも同じ値を入力させる                                                                                                                                              |
| 本番を守る印         | `deploy/.no-reset`があれば、一覧も表示せずに停止する（「このマシンは初期化を禁止しています。許すときは`deploy/.no-reset`を外してください」）。インストーラーは配置せず、本番にするマシンで利用者が手動で配置する（§9の6） |
| 残した番組           | 一覧に名前を表示し、非対話では`--delete-kept-programs`を別途必要とする                                                                                                                                                |
| 段だけ打つ事故       | `reset files`／`db`／`redis`は`--yes-delete-all-recordings`がなければ何もしない。web・worker・mirakc Aが動作していれば拒否する（X8）                                                                                |
| 置き場の外を消さない | 削除するのは、環境変数の置き場の下かつ保存先（`storages`）の下にある、名前の形に合う通常ファイルのみ。シンボリックリンクは拒否する。1つでも外にあれば、その置き場は削除せずに一覧に表示する（`retention.md` §2の確認と同じ関数）    |
| `rm -rf`を持たない   | シェルは`rm`を呼び出さない。削除はTypeScriptの`unlink`／`rmdir`のみ（ディレクトリは空のときのみ削除する）                                                                                                             |
| 録画を巻き込まない   | `down`、`-v`、引数なしの`up -d`／`stop`は使用しない（試験で`calls.log`に出ないことを確認する）                                                                                                                  |
| 控え                 | 直前にDBのバックアップを1本取得する（X10）。録画は復元できないことを文に明記する                                                                                                                                              |

## 4. 消したあとの状態の確かめ方

`reset verify`（コンテナの中）と`reset.sh`の段10（ホスト側）で確認し、1つでも外れたら終了コード2を返して警告する。

| 確かめること         | 方法                                                                                                                                                                                   | 期待                                                                             |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| ウィザードが出る判定 | `decideSetupGate({ state: parseSetupState(settings['setup.wizard']), hasTimeshiftChannels })`（webと同じ関数）                                                                         | `kind = 'setup'`、`step = 1`                                                     |
| DBが初期の状態       | 39表の件数が0、`settings`の件数が`defaultSettings()`と同じで値も同じ、`encode_profiles`が組み込み5件、`users`の件数が前と同じ                                                          | すべて一致                                                                       |
| ファイル             | 各置き場を走査し、名前の形に合うファイルが0、合わないファイルは一覧                                                                                                                      | 0本。合わないものがあれば警告                                                    |
| 容量                 | ホスト側で`df -P`を前後で取得し、置き場ごとに「空きN → M」                                                                                                                               | リングと変換済みの置き場の空きが増えている（スパースのリングは見かけより小さい） |
| Redis                | `DBSIZE`（workerを起動する前は0。起動したあとは定期のジョブの分のみ）                                                                                                                      | 起動する前に0                                                                      |
| mirakc Aが待機       | `docker compose ps mirakc-a`がrunning、`docker compose logs --tail 20 mirakc-a`に「設定を待っている」。`curl http://127.0.0.1:40772/api/version`は応答しない（mirakcは起動していない） | 待機。healthcheckはunhealthyになる（設定がない間の正常な状態。§8）               |
| web                  | `curl -fsS http://127.0.0.1:8730/api/health`（画面のポート）                                                                                                        | 応答                                                                             |
| worker               | `docker compose logs --tail 20 worker`にcoordinatorの登録（`workers`に1行）。`reset verify`をworkerの起動後に実行すると`workers`は1件（既定値）                                            | 全録する局がないのでhealthは何も通知しない（設定前は確認しない）                   |
| ブラウザ             | 利用者が`http://<マシンのアドレス>:8730/`（またはtailscale serveの`https://<名前>/`）を開く                                                                                                                                     | ウィザードの手順1（誰でも進められる）                |

## 5. テストの仕方

### 5.1 単体（vitest）

- `domain/reset.test.ts`：削除する表の一覧がスキーマの全表から`users`・`user_keywords`を除いたものと一致する（表を追加したときに漏れを検出）。一覧（plan）の形。
- `adapters/reset-files.test.ts`：名前の形の判定（リング：`123.ts`、`123.json.bak.1`、`orphan/123.ts.1731000000`は合う。`notes.txt`、`123.ts.bak`は合わない。変換済み：`*.ts`、`*.ts.partial`、`*.jpg`は合う）。置き場の外・シンボリックリンク・保存先の外は拒否する。空のディレクトリのみ削除する。`cuda-cache/`を残す。
- `deploy/reset/lib.test.ts`：JSON → 文、ホスト名の照合、`.no-reset`、非対話の条件（`--host`の不一致、残した番組があるのに`--delete-kept-programs`がない）。

### 5.2 結合（testcontainersのPostgres・Redis、一時ディレクトリを置き場にする）

`apps/worker/src/cli/reset-commands.integration.test.ts`：

1. seedのあとに、局（全録オン）、マシン、保存先、番組、DR・変換済み・コピー・外した局の行、残した番組、ルール、設定（`setup.wizard`完了、Webhook）、`recording_events`、利用者2人を追加し、置き場にリング（スパース）・変換済み・サムネイル・コピー・`.partial`・作業ディレクトリ・`cuda-cache`・HLS・ログ・mirakc A／Bの`current/`・`epg/`、形に合わない`memo.txt`を作成する。Redisにキューとロックを追加する。
2. `reset plan`の件数と容量が追加したものと一致する。
3. `reset files` → 形に合うファイルがすべて削除され、`memo.txt`と`cuda-cache/`と置き場のディレクトリが残る。DBはまだ変わらない。
4. `reset db` → 39表が0件、`settings`と`encode_profiles`がseedと同じ、`users`が2人のまま。`decideSetupGate`が`setup`。
5. `reset redis` → `DBSIZE = 0`。
6. **もう一度**`files` → `db` → `redis`を実行しても失敗せず、同じ状態（冪等）。
7. `--yes-delete-all-recordings`なしでは何も変更しない。webの代わりのHTTPサーバーが応答している間は`files`が拒否する。
8. `backup now --label before-reset`の名前と世代の別枠（`pg-backup`の結合テストの場面）。

`deploy/reset/reset.test.ts`（差し替えの`docker`・`hostname`・`df`をPATHの先頭に配置して`reset.sh`を実行する。`update.test.ts`と同じ構成）：

| 場面                                      | 確かめること                                                                                                                                                                                                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 対話で正しいホスト名                      | `calls.log`の順：`run … reset plan` → `stop web worker` → `--profile * stop mirakc-a mirakc-b` → `run … admin backup now` → `run … reset files` → `reset db` → `reset redis` → `start web worker` → `start mirakc-a mirakc-b` → `reset verify`。`down`、`-v`、`rm`がない。引数なしの`up`／`stop`がない |
| 間違ったホスト名／空の入力                | `plan`のあと何も呼ばれない。終了コード1                                                                                                                                                                                                                                                                |
| 非対話で`--yes-delete-all-recordings`のみ | 停止する（`--host`がない）。`--host`が異なる → 停止する。残した番組ありで`--delete-kept-programs`なし → 停止する。そろえば進む                                                                                                                                                                                 |
| `--dry-run`                               | `plan`のみ。終了コード0                                                                                                                                                                                                                                                                                |
| `.no-reset`がある                         | `plan`も呼ばれない                                                                                                                                                                                                                                                                                     |
| `files`が失敗                             | 中止の文に「元に戻せません。同じコマンドをもう一度」。`start`は呼ばれない（停止したままにして、利用者に判断させる）                                                                                                                                                                                      |
| 段3で失敗                                 | 「`start`で元に戻せます」の文                                                                                                                                                                                                                                                                          |
| mirakc-bがない構成                        | `stop`／`start`の対象にmirakc-bがない                                                                                                                                                                                                                                                                  |
| コンテナがない（導入直後に初期化）        | `start`の代わりに`up -d --no-deps <名前>`                                                                                                                                                                                                                                                              |
| 形に合わないファイルが残った              | 終了コード2と警告                                                                                                                                                                                                                                                                                      |

`deploy/mirakc/entrypoint.test.ts`に1場面：`current/`と`epg/`を削除して起動すると「設定を待っている」になり、`next/`と`reload`で起動する（既存の「設定を待ち、reloadで起動し」とほぼ同じなので、削除したあとの起動として確認する）。

### 5.3 手元のDocker

`deploy/compose.yml`に`reset`サービスを追加したあと、`docker compose config reset`が通ること。モックのmirakcを使用するwebの結合テスト（`setup.integration.test.ts`）の「空のDBからウィザードのAPIだけで完了になる」場面を、**初期化のあとのDB**（結合テスト5.2の4の状態）から開始する場面として追加する（初期化から全録の開始までのつながり）。

### 5.4 VMでの段取り

1. **練習（空のVM）**：インストーラーの通し（installer §7.2）で作成したVMで、ウィザードを最後まで進めて（チューナーのあるマシンは手元のモックかネットワーク越しのMirakurun）短い全録と変換を1本作成し、`./deploy/reset/reset.sh --dry-run` → `./deploy/reset/reset.sh`を実行する。§4のすべてを確認し、もう一度ウィザードが表示されて全録を開始できることを確認する。途中でCtrl-Cして、再実行が最後まで進むことも試す。
2. **録画のある環境**：録画が停止し、録画と残した番組が削除されることを確認する。`backup now`で手動で1本取得し、`--dry-run`の一覧を確認してから、ホスト名を入力して実行する。ウィザードで全録を開始した日時を控える（`report recording --from`の起点）。

## 6. 手順書の目次（`docs/runbook/reset.md`。利用者向け、ですます調）

1. **はじめに** — 初期化とは何か（初期設定からやり直す。録画した番組と番組の記録をすべて削除する。取り消せない）。アンインストール（手順書install.md 9）との違い
2. **削除されるもの・残るもの** — §1を利用者の言葉で（DR（放送画質）、変換済みの番組、残した番組、番組表、局・マシン・保存先・変換・通知の設定／残るもの：利用者、設定ファイル、コンテナ、バックアップ）
3. **実行する前に** — 録画が停止すること、所要の目安、バックアップは自動で取得するが録画は復元できないこと、残した番組を確認する（ダウンロードしておく）、別のマシンの変換の仕組みがあれば停止する
4. **実行する** — `cd deploy && ./reset/reset.sh --dry-run`（一覧のみ）→ `./reset/reset.sh`。一覧の読み方、ホスト名の入力、各段の表示
5. **終わったあとに確認する** — ブラウザで開いて初期設定が表示される、空き容量、`docker compose ps`。全録を開始した日時を記録する（`report recording --from`の起点）
6. **途中で止まったとき** — もう一度実行する。元に戻せる段と戻せない段
7. **初期化を禁止する（本番のマシン）** — `deploy/.no-reset`の置き方と外し方
8. **付録** — オプションの一覧（`--dry-run`、`--yes-delete-all-recordings`、`--host`、`--delete-kept-programs`、`--no-backup`、`--purge-backups`）、終了コード、管理コマンドの段（`reset plan`／`files`／`db`／`redis`／`verify`）

## 7. ほかの文書との関係

- `docs/design/installer.md` §6.4：初期化とアンインストールの境目。
- `docs/design/download-backup.md` §2.6：`backup now --label before-reset`と世代の別枠。

## 8. 未確認

- 設定を待つmirakc-aのhealthcheckがunhealthyのままになること（`/api/version`が応答しない）と、それが`restart: unless-stopped`や`docker compose ps`の表示に与える影響。インストーラーの`up -d --wait mirakc-a`（installer §2.7）も同じ状態を経由するので、そちらと合わせて実機で確認する。
- NFSの保存先（NAS）で数千本を`unlink`する所要と、`rmdir`の順。
- rootの`reset`サービスから、`orphan/`（0777）と`epg/`（root）の両方を削除できること。ホストの`MIRUNE_RING_ROOT`がroot所有で作成されている環境でも、rootなら削除できる。
- `TRUNCATE … CASCADE`が`users`を巻き込まないこと（`users`を参照する表は削除する側にあり、`users`が参照する表はないので巻き込まれないはずだが、結合テストで確認する）。
- PWAのキャッシュ：初期化のあとに古い画面が一瞬表示されないか（webを再起動するのでAPIは新しい。画面側のキャッシュは`pwa.md`の方針に従う）。

## 9. 決定事項

| #   | 決定                                                                                                                                                                  | 反映先                                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 1   | **マシン・チューナー・保存先・配置の設定も消す**（`tuner_hosts`、`tuners`、`storages`、`deployment.*`、`tuners.min_reserve_*`）。ウィザードの手順2・5を通ることになる | §1.1。`--keep-machines`は作成しない                                 |
| 2   | **`settings`をすべて既定に戻す**。インストール直後と同じ1つの状態に収束する                                                                                           | §1.1、X1、X7                                                      |
| 3   | **利用者の表（`users`、`user_keywords`）は残す**。このMiruneの行と表示名が維持される                                                                                            | §1.1、X1                                                          |
| 4   | **バックアップは直前に1本取り、既存の分も残す**。`--purge-backups`を指定したときのみ置き場のすべてを削除し、直前の1本は残す。`--no-backup`で直前の1本をスキップできる           | X10。`backup now --label before-reset`、`download-backup.md` §2.6 |
| 5   | **画面には初期化の口を作らない**（コマンドのみ）                                                                                                                      | X2                                                                |
| 6   | **`deploy/.no-reset`があれば止まる**。インストーラーは置かず、本番にするマシンで利用者が手で置く                                                                      | §3                                                                |
| 7   | **`workers`の行ごと消す**（実測の速さも消える）                                                                                                                       | §1.1                                                              |

## 10. 実装の要点

実装は`deploy/reset/`、`apps/worker/src/cli/reset-commands.ts`、`apps/worker/src/adapters/reset-files.ts`、`packages/shared/src/domain/reset.ts`、`packages/shared/src/db/reset.ts`。

1. **確認の一覧の整形はTypeScriptで行う。** `formatResetPlanLines`（`domain/reset.ts`）が作成した、ですます調の`lines`を`reset plan --json`に含める。`lib.sh`はJSONから`lines`と数値（`keptPrograms`、`users`）を抽出して表示するのみ（jqは不要）。JSONは字下げ2桁・1項目1行・`lines`は1要素1行の形で、この形を結合テストがシェルの関数と照合して保証する。シェルで桁そろえ・単位換算・全角の幅を扱わないためである。
2. **終了コード4。** `reset files`（形に合わず削除せずに残したファイルがある）と`reset verify`（初期の状態になっていない点がある）が、完了したが確認してほしい点があるときに返す。`reset.sh`はこれを警告（スクリプトの終了コード2）にして先へ進める。ほかの非0は失敗で、その段で停止する。使い方の間違い（`--yes-delete-all-recordings`の指定漏れを含む）は、管理コマンドの共通の終了コード2。
3. **保存先そのもののディレクトリは消さない。** `orphan/`、`<局>/<年>/<月>/`、変換の作業ディレクトリ、再生のセッション、mirakcの`current/`などの中のディレクトリは、空のときのみ`rmdir`で削除する。保存先（`<リングの置き場>/lab/`など）は残す。削除するとmirakcがroot所有で再作成し、ウィザードが保存先を確認する前に権限がずれるため。
4. **変換済みの置き場の掃き方。** 登録された保存先（`kind = archive`）の下を走査し、DBの行（`path`、`thumbnail_path`、`data_path`）が指すファイルも、置き場の下で名前の形に合えば削除する。名前の形は拡張子（`.ts`、`.ts.partial`、`.jpg`。`-broadcast.ts`はDRのコピーとして数える）。DBを初期化したあとは保存先の行がないので、`reset verify`は変換済みの置き場の全体を検査し、残っていれば通知する（削除はしない）。そのため`files`は`db`の前に実行する（`reset.sh`の順）。
5. **リングの保存先。** 登録された保存先（`kind = ring`）が、リングの置き場の外（実パスで確認する）なら走査せずに一覧に表示する。行が1つもなければ、リングの置き場そのものと、その1つ下のディレクトリ（`orphan/`を除く）を検査する。
6. **浅い置き場は掃かない。** 置き場のパスが`/`や`/srv`のように浅い（2階層未満）と、何も走査せずに失敗する。
7. **一覧に挙げるもの。** 形に合わない通常ファイルと、リング・作業領域などの名前の形のシンボリックリンク、通常のファイルでないもの（名前つきパイプなど）。無関係なディレクトリや、名前がMiruneのものでないシンボリックリンクは挙げない（リングの置き場の直下の別のディレクトリなど、ノイズになるため）。
8. **世代の別枠。** `before-reset`は`before-restore`と世代の数え方を区別し、それぞれ新しい方から3本。`--purge-backups`でも、最も新しい`before-reset`の1本（直前に取得したもの）は残す。
9. **確認の読み方。** `reset.sh`は標準入力が端末かどうかを確認しない。`--yes-delete-all-recordings`がなければ、標準入力から読み込んだ1行がホスト名と一致したときのみ進む（入力が閉じていれば空として停止する）。端末から実行しないときは`--yes-delete-all-recordings --host`を指定する。
10. **`reset`サービス。** `compose.nvidia.yml`にも、`admin`と同じイメージの上書きを持つ（ないと、workerと別のイメージを要求する）。`postgres`と`redis`が動作していなければ、`reset.sh`は起動せずに停止する（定義が変更されていると再作成になるため、`up -d --wait --no-deps postgres redis`を案内する）。
11. **確かめ（verify）のうち、コンテナの中でできないもの**（画面の応答、全録のログに「設定を待っている」、workerの起動、置き場の空きの前後）は`reset.sh`が行う。Redisは`reset redis`が`FLUSHALL`のあとに`DBSIZE = 0`を確認する（workerを起動したあとは定期のジョブが登録されるため、`verify`では確認しない）。
12. **webの結合テスト。** `setup.integration.test.ts`に、完了した環境を`resetDatabase`で初期化し、利用者が残ったまま同じ流れでもう一度全録を開始できることを確認する場面がある（流れそのものは関数にして、空のDBの場面と共用する）。
13. **workerが動いていないことの確かめ。** coordinatorのロック（`mirune:coordinator:lock`）は、workerを強制終了すると期限（30秒）まで残る。`reset files`／`db`／`redis`は、ロックがあれば最長35秒、削除されるのを待ってから判断する（更新され続けていれば動作中なので、中止する）。webと全録（mirakc A）は、HTTPの応答の有無で判断する（待たない）。

# TSのダウンロードと、設定・DBの毎日のバックアップ

番組をTSファイルとして書き出す機能（画面では「ダウンロード」と呼ぶ）と、設定とDBの毎日のバックアップ（録画データ本体は対象外）の設計。画面の言葉は`docs/design/ui-wording.md`、DR（放送画質）の読み方は`docs/design/playback.md` §9、自動削除は`docs/design/retention.md`に従う。

## 0. 決定事項

| 項目 | 決定 |
| --- | --- |
| ダウンロードの経路 | webが確認と記録を行い、DR（放送画質）の本体はworkerのstreamerが読み取って送出する。**作業領域に書かず、読みながら流す**。`skeleton.md` §4.5の`export`キュー（ファイルを作成してダウンロードURLを返す）は使用しない（§1.8） |
| 変換済み | 保存先のファイルをそのまま返す。Range・ETagに対応 |
| DR | リングの直接読み、records API、`copied`、`detached`のどれからでも、番組の範囲（記録の先頭から大きさまで）を切り出す。16MBごとに記録が残っていることを確認する。Range・ETagに対応 |
| 同時数 | DRは既定1（`MIRUNE_DOWNLOAD_MAX_CONCURRENT`、1〜4）。待たせずに拒否する（503）。変換済みは数えない |
| 録画中 | DRは録画が完了するまでダウンロードできない（409）。変換済みは対象外（録画中は変換前） |
| ファイル名 | `放送日_局_番組名.ts`（放送日は日本時間のYYYYMMDD）。使用できない文字は全角に置き換える |
| 記録 | 利用者ID・実体の番号・種類・範囲をJSONの1行でwebに、DRはworkerにも開始と終了（送信した大きさ）を残す |
| バックアップの時刻 | 毎日03:30（日本時間）。自動削除（04:00）の30分前。`settings`の`backup.time` |
| 置き場 | `MIRUNE_BACKUP_DIR`（コンテナ内`/srv/mirune/backup`）。composeの`MIRUNE_BACKUP_ROOT`（**必須**。DBとは別のディスク）を渡す |
| 世代 | 日ごと7（その日の最後の1本）、週ごと4（今週より前の週の最後の1本）。`backup.keep_daily`・`backup.keep_weekly` |
| 対象 | Postgresのみ（`pg_dump` custom形式）。`deploy/.env`とmirakcの生成した設定は対象外（§2.1） |
| 失敗 | Discordに「設定と番組情報のバックアップに失敗しました」（`backup_failed`） |
| 管理コマンド | `backup now`、`backup list`、`backup restore <名前>`（確認つき） |

## 1. TSのダウンロード

### 1.1 流れ

```mermaid
flowchart LR
  B[ブラウザ] -- "HEAD（事前の確認）→ GET" --> W["web<br/>/api/downloads/:mediaId"]
  W -- 変換済み --> A[(archive<br/>変換済みのファイル)]
  W -- "POST /downloads（DR）" --> S[streamer<br/>worker]
  S -- 直接読み --> R[(リング<br/>ts-file)]
  S -- records API --> M[mirakc A]
  S --> C[(archive<br/>copied)]
  S --> O[(orphan/<br/>detached)]
```

- 入口は`GET /api/downloads/<実体の番号>`（`apps/web/src/app/api/downloads/[mediaId]/route.ts`）。実体の番号は、再生と同じ`program_media`のidで、変換済みかDR（放送画質）のどちらか。**場所はDBの値で決め、利用者から受け取るのは番号のみ**（再生の`getPlaybackSource`を使用する）。
- 別のサイトからの要求の拒否（`Sec-Fetch-Site`。`lib/api.ts`の`isCrossSite`）、実体の判定、ファイル名の組み立て（`getDownloadTarget`）をwebが行う。ログインはなく、誰でもダウンロードできる（`docs/design/plain-server.md`）。記録（§1.10）に残す利用者は、このMiruneでひとつの行（`getCurrentUser`）。
- 変換済みはwebが`fileResponse`で配る。DRはwebがstreamerに`POST /downloads`（`@mirune/shared/download`の`downloadRequestSchema`）で依頼し、応答の本体を`node:http`で受信して、そのまま利用者に送出する（大きな本体はfetchではなく`node:http`を使用する）。ブラウザが切断すれば、streamerへの接続も閉じる。

### 1.2 変換済み

保存先のファイル（`.ts`、MPEG-TS）をそのまま返す。置き場（`MIRUNE_ARCHIVE_ROOT`）の外やシンボリックリンクで外へ出るパスは404。Range（1つ）に対応し、強いETag（`"f-<大きさ>-<更新時刻>"`）とLast-Modifiedを付ける。`If-Range`が一致しなければ、Rangeを無視して全体を返す（変更されたファイルの続きを渡さない）。

### 1.3 DR（放送画質）の切り出し

streamerの`roles/streamer/download.ts`。

1. 依頼の種類で記録の読み手を作成する（`broadcast-input.ts`。再生と共通）。
   - `broadcast`（全録中）：リングが同じマシンにあれば`ts-file`を直接（折り返しをまたぐ記録は2区間に分割して読む）、なければ`/records/{id}/stream`（Rangeの開始のみ）。
   - `broadcast_copy`：archiveにコピーしたファイル全体（`copied`）。
   - `broadcast_detached`：全録を解除した局のリング（`orphan/`のts-fileとdata-file）。
2. 記録が見つからなければ`source_unavailable`（404）、録画中なら`still_recording`（409）。大きさは読み手の`head.sizeBytes`（records APIの`size`、コピーのファイルの大きさ、DBの値）。**番組の範囲は、記録の先頭（0）から大きさまで**（mirakcの記録は番組ごとに区切られている）。
3. RangeとETagから返す範囲を決定する（`decideRange`。単体テストあり）。200（全体）、206（範囲）、416（範囲外）。
4. 範囲を**16MBの区間**に分割して読み、区間ごとに「記録がまだあり、録画が終わっていて、読める範囲が足りる」ことを確認してから読む（`streamRecordRange`）。上書きで記録が削除されていれば、**応答を途中で切る**（失敗として扱われ、再開の要求は404になる）。確認してから読み終えるまでの16MBは1秒未満なので、上書きされた分を渡す窓は小さい。区間が短く終わったときも失敗にする（黙って短いファイルにしない）。
5. 応答は`pipeline(読み手, res)`で、バックプレッシャーのまま送出する。作業領域には何も書かない。

### 1.4 再開（Range）

- DRの大きさは、録画が終わった記録では固定なので、Rangeに対応できる。`ETag`（`"mirune-<実体の番号>-<大きさ>"`、強い検証子）と`Accept-Ranges: bytes`を付け、ブラウザのダウンロードの再開（`Range`と`If-Range`）が有効になる。大きさが変化した（別の記録になった）ときは、`If-Range`が一致せず、全体を返す。
- 途中で中断したDRは、記録が残っていれば続きから再開できる。上書きで削除されていれば、再開の要求が404になり、画面は表示できない。
- **Content-Lengthは付かない（Next.jsの制約）**：Next.jsのroute handlerは、ストリームの応答の`Content-Length`を除去し、`Transfer-Encoding: chunked`で送る（`next/dist/server/send-response.js`の`FORBIDDEN_HEADERS`。16.4.5以降。`next dev`で確認。変換済みも同じ）。**`lib/file-response.ts`で返すもの（変換済み・コピーしたDRのダウンロード、再生の断片）は、本番のイメージの前処理`deploy/web/server-content-length.cjs`が`Content-Length`を付け直す（`playback.md` §12）。streamerから送出するDRのダウンロードは付かない。**ブラウザのダウンロードに全体の大きさが表示されない（進み具合の割合が表示されないことがある）。代わりに、事前の確認（HEAD）の`x-mirune-size`で大きさを画面に表示する（「ダウンロードを始めました（約7.52 GB）。」）。再開した要求（206）は`Content-Range`に全体の大きさが入る。streamerとwebの間は`Content-Length`を送っているので、streamerのtsは完全な長さで、途中で中断したかどうかは、接続を切ること（チャンクの終端を送信しない）で伝わる。**実機のブラウザ（Chrome、Safari）で再開できることは未確認**（§1.11）。

### 1.5 同時数の上限

`DownloadGate`（workerの1プロセスの中の席）。既定1（`MIRUNE_DOWNLOAD_MAX_CONCURRENT`、1〜4）。全録の書き込みとHDDが競合するので、DRのみ数える。

- GETは席を取る。取れなければ待たせずに拒否する（503 `too_many_downloads`、`Retry-After: 60`）。席は、応答の終了・ブラウザの切断・失敗の、どれでも解放される。
- HEAD（事前の確認）は席を取らず、空きのみ確認する。満席なら503。
- 席の確保は`await`をはさまずに行う（同時に到着した要求でも超えない）。
- 変換済みは数えない（保存先のディスクで、全録のリングとは別。上限が必要なら後で追加する）。

### 1.6 録画中

録画中の番組のDRは、`recording`（DB）またはrecords APIの`recording: true`のとき409 `still_recording`。画面は「録画中の番組のDR（放送画質）は、録画が完了してからダウンロードできます。」と表示し、選択肢を選択できなくする。

### 1.7 ファイル名

`downloadFileName`（`packages/shared/src/download`）：`<YYYYMMDD>_<局>_<番組名>.ts`。

- 放送日は日本時間（番組の開始時刻）。
- ファイル名に使用できない文字（`/ \ : * ? " < > |`）は全角（`／ ＼ ： ＊ ？ ” ＜ ＞ ｜`）に置き換える。制御文字と双方向制御・ゼロ幅は除く。連続する空白は1つにし、先頭の`.`、末尾の`.`と空白を除く（`..`やディレクトリを指せない）。
- 全体を200バイト（UTF-8）に収める。番組名を文字の途中で切らずに短縮する。局名は40バイトまで。空は「局不明」「無題」。
- `Content-Disposition: attachment; filename="<ASCII の代わり>"; filename*=UTF-8''<パーセントエンコード>`（`contentDisposition`）。
- 同じ日・同じ局・同じ番組名の別の録画（録画が分割されたとき）は、同じ名前になる（ブラウザが`(1)`を付ける）。選択肢の見出しは、録画が2つ以上のとき録画ごとに「21:00から（14分）」と区別する（`split-recordings.md` §6.5）。

### 1.8 `export`キューを使わない理由

`export`キューでTSファイルを作成してダウンロードURLを返す方式（`skeleton.md` §4.5）は取らない：

- 数GB（DRは1時間で7.5GB前後）のファイルを作業領域に書くと、HDDの読み書きが2倍になり、全録の書き込みと競合する。作業領域の空きも必要になる。
- 変換済みは保存先にすでにあり、DRは読みながら送出すれば十分である。ジョブ・状態・後片付けは不要である。
- `queueNames.export`と`jobs.kind = export`の列挙は使用しない。定義は残す（互換のため。削除すると`jobs.kind`の履歴の解釈が変わる可能性がある）。

### 1.9 画面

- 番組の詳細（番組表のカード、`GuideDetail`）と再生画面のカード（`WatchCard`の先頭、残すボタンの横）に「ダウンロード」を配置する（`DownloadButton`）。選択すると、選択肢の枠が開く：「選んだ映像をTSファイルでダウンロードします。」「変換済み」「DR（放送画質）」。ある方のみ表示する。
- 選択すると、先に`HEAD /api/downloads/<番号>`で確認する。失敗の理由は、HEADには本体がないので、`x-mirune-error`ヘッダーで返す。通れば、`<a download>`でブラウザのダウンロードを開始する。ダウンロード中の進み具合と再開は、ブラウザのダウンロードの一覧に任せる。
- 番組表の詳細では、スマホの下の枠が1行（再生する・残す・毎回残す）なので、折り返さない行ではなく、スクロールする中身（`.main`）の末尾に配置した。
- 文言（`lib/download-messages.ts`、単体テストで文末と内部用語を確認する）：

| 場面 | 文言 |
| --- | --- |
| ボタン | ダウンロード |
| 選択肢の説明 | 選んだ映像をTSファイルでダウンロードします。 |
| DRの注意 | DR（放送画質）は大きいファイルです。ダウンロードを同時に行える数には上限があります。 |
| 録画中 | 録画中の番組のDR（放送画質）は、録画が完了してからダウンロードできます。 |
| 同時数の上限 | ほかのダウンロードが進行中です。完了してから、もう一度お試しください。 |
| 上書き済み | DR（放送画質）はすでに上書きされたため、ダウンロードできません。変換済みの映像は、ダウンロードできる場合があります。 |
| 外した局（別マシン） | 全録から外した局のDR（放送画質）は、録画サーバーとは別のマシンではダウンロードできません。 |
| 始めた | ダウンロードを始めました（約7.52 GB）。 |
| 再開（DR） | ダウンロードが途中で止まったときは、ブラウザのダウンロードの一覧から再開できます。再開できない場合は、もう一度「ダウンロード」を押して、最初からやり直してください。 |

### 1.10 記録（誰がいつ何を）

- web：`{"event":"download","at":"<ISO>","userId":7,"mediaId":42,"source":"broadcast","outcome":"started","range":null}`を標準出力へ1行（`lib/download-log.ts`）。`outcome`は`started`（応答を開始した）と`refused`（拒否した。`reason`）。**個人を特定する値は利用者IDのみ**（名前・ログイン名・表示名は書かない）。HEADの確認は書かない。
- worker（DR）：「ダウンロードを始めた」（`userId`、`mediaId`、読み手、範囲、大きさ、同時数）と、終了（`completed`／`aborted`（ブラウザが切断した）／`failed`、送信した大きさ、所要時間）をpinoで。
- 突き合わせは`docker compose logs web worker | grep -i download`（JSONの`event`と`userId`）。

### 1.11 未確認

- 実機のブラウザ（Chrome、Safari、スマホ）で、DRの7.5GB前後のダウンロードが最後まで通ること、途中で中止して再開できること（Content-Lengthが付かないので、Chromeが再開を提案するか）。
- ダウンロード中の全録の書き込みへの影響（HDDの競合。1本の読みでリングの書き込みが遅れないか）。
- Tailscale serve（HTTPS）を通した長い転送のタイムアウト。
- 記録が上書きされ始めたときに、読み始めの確認から読み終わりまでの16MBの窓で古い周回のデータを渡さないか（合成のテストでは区間ごとの確認が有効であることを確認した。実機では書き込みの速さと読みの速さの関係によるため未確認）。

## 2. 設定とDBの毎日のバックアップ

### 2.1 対象

| 対象 | 扱い | 理由 |
| --- | --- | --- |
| Postgres（番組情報、実体の記録、残した番組、利用者、設定、プロファイル、通知、シリーズなど） | **対象**（`pg_dump --format=custom`） | 設定はすべて`settings`などの表にある |
| mirakcの生成した設定（`config.yml`、`ring-plan.tsv`など） | **対象外** | アプリがDBから再作成する（mirakcの設定ファイルはアプリが生成する）。復元したあとに`mirune admin mirakc generate`で再作成する |
| `deploy/.env` | **対象外** | 秘密（DBのパスワード）を含む。バックアップの置き場に複製しない。手元の控えは利用者が管理する |
| 録画データ（リング、archiveの変換済み・コピー） | **対象外** | 大きい。リングは2日で上書きされ、変換済みは再作成できる（元があれば） |
| Redis（キュー） | **対象外** | 突き合わせで再作成できる。復元したあとは空にする（§2.7） |
| mirakcの記録のdata-file | **対象外** | mirakcのentrypointが10分ごとに自前のバックアップを持つ（`skeleton.md` §6.4.1） |

### 2.2 時刻・置き場・設定

- 時刻：`backup.time`（既定`03:30`、日本時間）。自動削除の維持の時刻（`maintenance.time`、既定04:00）の30分前。**自動削除の前に取る**ことで、削除で何かがおかしくなったときに、削除の前の状態へ復元できる。バックアップ1本は数十秒（DBは数十MB）で、04:00の削除とは重ならない。
- 置き場：`MIRUNE_BACKUP_DIR`（workerとadminに同じ値）。コンテナ内の`/srv/mirune/backup`。composeは`${MIRUNE_BACKUP_ROOT:?…}:/srv/mirune/backup`を渡す。**未指定ならcomposeが起動を拒む**（DBと同じディスクにバックアップが溜まる事故を防ぐ）。workerを実行するユーザー（`MIRUNE_UID`）が書けるようにする。置き場の親（マウントの口）がなければ作成せず失敗にする（マウントし忘れで、コンテナ内の空の領域に書かない）。
- 設定（`settings`）：`backup.enabled`（既定true）、`backup.time`、`backup.keep_daily`（7）、`backup.keep_weekly`（4）。coordinatorの起動時に読む（`maintenance.time`と同じ。変更したらworkerを再作成する）。
- 実行：coordinatorの`backup`キュー（BullMQの定期の仕事`backup-daily`、タイムゾーン`Asia/Tokyo`）。同時に1つだけ（Redisの鍵`mirune:backup:lock`）。

### 2.3 取り方（`adapters/pg-backup.ts`）

1. 置き場を確認する（書ける）。
2. `pg_dump --format=custom --no-owner --no-acl --file=<名前>.partial`を、`PGHOST`・`PGPORT`・`PGUSER`・`PGPASSWORD`・`PGDATABASE`の環境変数で接続して実行（パスワードを引数・ログ・ファイル名に出さない。`DATABASE_URL`から作成する）。
3. `pg_restore --list <名前>.partial`で目次を読めることを確認する。
4. fsyncして、`<名前>.dump`にrenameする（途中で異常終了しても、正式な名前のファイルは完全なもののみ）。
5. 世代を整理する（§2.4）。整理の失敗は、バックアップの失敗にしない（取れたものは残る）。

名前は`mirune-YYYYMMDD-HHMMSS.dump`（日本時間）。日時以外を含めない（個人情報・局名・ホスト名を書かない）。

### 2.4 世代（`planBackupRotation`、単体テストあり）

- 日ごと：バックアップのある日を新しい方から`keep_daily`日。その日の最後の1本。
- 週ごと：今週（月曜始まり、日本時間）**より前**の週を新しい方から`keep_weekly`週。その週の最後の1本。
- 一番新しい1本は設定がどうでも必ず残す。
- 復元する直前に控えたもの（`mirune-before-restore-…`）は別枠で、新しい方から3本。
- 初期化の直前に取ったもの（`mirune-before-reset-…`。`backup now --label before-reset`）も別枠で、新しい方から3本（`before-restore`とは数えを区別する）。
- 例（毎日1本、日曜に整理）：直近7日 + 前の4週の日曜 = 11本。
- 削除する場所の確認方法は自動削除と同じ考え方：名前が上の形に合うファイルのみ。置き場の下の通常ファイルで、シンボリックリンクでないもの（`removeFileInside`）。一覧にもシンボリックリンクは表示しない。形に合わないファイルには触れない。6時間より古い`.partial`は、途中で異常終了したものとして片づける。

### 2.5 失敗の通知と追いつき

- 失敗（ツールがない、置き場に書けない、空きがない、`pg_dump`の失敗、できたファイルが読めない）は、`backup_failed`（題名「設定と番組情報のバックアップに失敗しました」）をDiscordに送信する。本文は「何が起きたか → 影響（故障のときに戻せる状態が古くなります）→ 確認してほしいこと」の順で、理由ごとに変更する（`backupFailureMessage`）。詳しい原因はログ。通知の記録（`notifications`）にも残る。同じ理由の通知は30分のクールダウン。
- **追いつき**：coordinatorの起動の約1分後に、最新のバックアップが26時間より古い（または1本もない）なら、1本取る（workerが停止していて取れなかった日、置き場を設定し忘れた状態の早期発見）。無効（`backup.enabled` = false）なら予定も追いつきも登録しない。

### 2.6 管理コマンド（`apps/worker/src/cli/backup-commands.ts`）

```sh
mirune() { docker compose run --rm --no-deps -T admin admin "$@"; }
mirune backup now                 # いま 1 本取り、世代を整理する
mirune backup now --label before-reset   # 初期化の直前の控え（初期化のスクリプトが使う）。名前は mirune-before-reset-…
mirune backup list                # 名前、種類（通常／戻す直前／初期化の直前）、取った日時（日本時間）、大きさ
docker compose run --rm --no-deps admin admin backup restore mirune-20261108-033000.dump   # 戻す（確認つき。-T を付けない）
```

- `backup now --label before-reset`：初期化（`docs/design/reset.md` X10）の直前に取る1本。名前は`mirune-before-reset-YYYYMMDD-HHMMSS.dump`（日時以外を含めない）。世代の整理では`before-restore`と同じく別枠で、新しい方から3本を残す（`before-restore`とは数えを区別する）。通常の整理（日ごと・週ごと）の対象にならない。`label`に指定できる値は`before-reset`のみ。
- `backup restore <名前>`：名前は置き場の外を指せない形のみ。ほかの接続（web・worker）がDBを使用していれば復元しない（`--force`で省略できる）。確認（`yes`の入力。`--yes`で省く。端末がなければ`--yes`を求める）のあと、**戻す直前の状態を`mirune-before-restore-…`として控え**、`pg_restore --clean --if-exists --single-transaction --exit-on-error`で復元する（失敗すれば何も変わらない）。

### 2.7 戻す手順と、録画との関係

録画（mirakc A）はPostgresを使用しないので、**戻している間も全録は止まらない**。停止するのはDBを使用するwebとworkerのみ。

| 順 | 操作 | 録画への影響 |
| --- | --- | --- |
| 1 | `docker compose stop web worker`（`mirakc-a`、`postgres`、`redis`は停止しない） | なし。この間、画面・ダウンロード・再生・変換・突き合わせが停止する。リングは書き続けられ、上書きまでの期間（約2日）に余裕があれば、復元したあとの突き合わせで追いつく |
| 2 | `backup list`で名前を確認し、`backup restore <名前>` | なし。復元する直前の状態を控える |
| 3 | `docker compose run --rm --no-deps db-migrate` | なし。バックアップより新しいバージョンの表（マイグレーション）を揃える |
| 4 | `docker compose exec redis redis-cli FLUSHALL` | なし。復元する前のジョブ（古い番号を指す）を破棄する。再び積まれる |
| 5 | `docker compose up -d`（`mirakc-a`はprofileなので巻き込まれない） | なし |
| 6 | 突き合わせを待つ（既定5分以内）。必要なら`mirune mirakc generate`で設定を再作成する（DBが変わったとき） | 設定を反映するなら録画が中断する（5xの確認に従う） |

- 復元した時点より後に変換が完了した番組は、DBに行がないため、archiveに**行のないファイル**として残る。録画データがまだリングにあれば、突き合わせで未変換として検出され、変換し直される。**リングからも消えていれば、ファイルは残るが画面には出ない**（容量を使用する）。この扱いは未確認（§2.8）。
- 復元した時点より前に削除した番組の行は復元される（ファイルはない）。画面では再生できず、次の自動削除・突き合わせで整う。

### 2.8 未確認

- 実機（workerのイメージの`pg_dump` 16）で、取得・世代の整理・復元。postgres:16のコンテナ内の本物の`pg_dump`・`pg_restore`で、取得 → 変更 → 復元すると元の内容に戻ることを確認した（`pg-backup.integration.test.ts`）。
- 毎日03:30の定期の仕事が実行されること（予定の登録と追いつきの登録は確認した。実際に時刻に実行されるのは未確認）。
- 置き場のディスクへの書き込み権限（`MIRUNE_UID`）。
- 復元したあとに、行のないファイルや古い番号のジョブがどう振る舞うか（§2.7）。

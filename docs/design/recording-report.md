# 録りこぼしと「消えた番組」の数え方

次の2つの条件を、何で数えて判定するかを定める。条件1は「全録する局を7日間連続で全録し、アプリ側の原因による録りこぼしが0件」、条件2は「残す時間帯の番組がすべて放送終了から24時間以内に変換され、変換が間に合わずに消えた番組が0件」である。決定事項は §9にまとめる。

## 0. 要約

- **録りこぼし**は「全録する局の、記録と記録のあいだの切れ目」を単位に数える。切れ目は`program_media`（放送画質の行）の`recorded_from`／`recorded_to`から機械的に算出できる。上書きされた記録の行も残るので、7日間ぶんを後から数えられる。
- 切れ目の**原因**は、同じ時刻の出来事（設定の反映、更新、チューナーのあるマシンの停止、チューナーの異常、mirakcの終了と再起動、記録の立て直し）と突き合わせて決定する。出来事のうち**SSEのイベント、mirakcの再起動の理由、更新のコマンドの実行は、`recording_events`表と、entrypointの`restart-*.result`でDBに残す**。
- **消えた番組**は「残す時間帯の対象だった番組で、放送画質（DR）がすべて上書きされ、変換済みの番組が1本もできなかったもの」。「対象だったか」を後から判定するために、変換しないと決定した理由（`outside_hours`など）を放送画質の行の列に残す。24時間の判定は`programs.end_at`（放送終了）から変換の完了（`jobs.finished_at`）まで。
- 出し方は**管理コマンド`report recording --from --to`のみ**。全録の状態の画面にカードは作成しない。

## 1. 数える対象

### 1.1 録りこぼしの単位：局 × 記録の切れ目

mirakcのタイムシフトは番組ごとに1つの記録（record）を作成し、普通の番組の切れ目では前の記録の終わり＝次の記録の始まりになる（差は0〜1秒）。そこで、全録する局ごとに放送画質の行を`recorded_from`の順に整列し、

> 切れ目 = 次の記録の`recorded_from` − 前の記録の`recorded_to`

が**2秒以上**のものを「切れ目」として数える（§9）。期間の先頭（期間の始まりから最初の記録まで）と末尾（最後の記録が`recording`でないまま期間の終わりまで）も切れ目に含める。

同じ時刻（10秒以内）に複数の局で始まる切れ目は、1つの**出来事**に集約する（mirakc Aの再起動は全局が同時に中断する）。報告では「出来事の数」と「局 × 切れ目の数」の両方を出力する。

切れ目でないもの：

- 番組が複数の記録に分割されていること自体。切れ目がなければ録りこぼしではない。
- 1チャンク（約70〜80秒）が蓄積する前に再起動が発生し、mirakcが破棄した記録（size 0で`overwritten`になる）。この分は前後の記録の差として切れ目に含まれる。
- 映像の乱れ（TEI・CCエラー）。記録は続いているので切れ目ではなく、§5.1の「受信の乱れ」に別に数える（放送・受信側の原因であり、アプリ側の原因ではない）。
- 5秒未満の記録を変換しないこと（`MIN_CONVERT_DURATION_MS`）。録画の話ではなく、§1.3の対象外。

### 1.2 原因の分け方

切れ目1つごとに、その時刻の前後にあった出来事から原因を1つ決定する。先に該当したものを採用する。

| 順 | 原因 | 分類 | 根拠にするデータ |
| --- | --- | --- | --- |
| 1 | 設定の反映（mirakc Aの再作成） | アプリ以外（利用者の操作） | `config_revisions`（対象`mirakc_a`、`applied_at`）が切れ目の前後2分以内（`applied_at`は録画が復帰するのを待ってから書くので、切れ目の終わりの少し後になる）。または`recording_events`の`mirakc_restarted`（理由`reload`） |
| 2 | 更新のコマンド（`update.sh --include-recording`）による再作成 | アプリ以外（利用者の操作） | `recording_events`の`mirakc_restarted`（理由`update`） |
| 2b | 放送休止（その局の番組情報に番組がない時間帯。深夜のメンテナンスなど） | アプリ以外（放送そのものがない。`docs/design/broadcast-break.md`） | `programs`の隙間（前の番組の終わりと次の番組の始まりが60秒以上離れる）に、切れ目が収まる（前後2分の幅を含める。休止が明けてから録画が復帰するまでの間も休止に含める）。番組情報のない局、前後の番組が判明しない時間は休止にしない（原因不明のまま） |
| 3 | チューナーのあるマシンの停止 | アプリ以外（機器・回線） | `recording_events`の`host_unreachable`〜`host_reachable`（応答しない状態の始まりと終わり。通知のしきい値に達しない短いものも含む）が、その局を録画しているマシンで、切れ目と重なる |
| 4 | チューナーの異常・受信の途切れ（受信コマンドの終了、再録画の失敗） | アプリ以外（機器・受信） | `recording_events`の`recorder_stopped`／`recorder_started`（SSEの`timeshift.stopped`／`started`）が、その局で切れ目と重なる |
| 5 | mirakcのINCONSISTENTによる終了と再起動（受信の途切れの直後の再録画で全局が数秒中断する） | **アプリ以外**（受信の途切れが引き金のmirakcの挙動で、Miruneは記録のみ行う）。**別の行に分けて件数を常に出す** | `recording_events`の`mirakc_restarted`（理由`crash`、本文にINCONSISTENT） |
| 6 | 記録（data-file）の立て直し（復元した・再作成した） | **アプリ側**（リングとentrypointはMiruneの持ち物。ディスクの故障が原因なら、報告の注記で除く） | 通知`recording_repaired`（payloadに`station`、`method`、`at`） |
| 7 | mirakc Aが応答しない・coordinatorが監視していない | アプリ側 | `recording_down`（理由`unreadable`）、`recording_events`の`events_disconnected`〜`events_connected`（SSEの切断と再接続） |
| 8 | 上のどれにも該当しない | **原因不明 → アプリ側に数える**（保守的。§9の2） | なし |

「アプリ側の原因」で数えるのは6・7・8。「アプリ以外」は1〜5と2b。報告では1〜8と2bをすべて出力し、条件1の判定は「アプリ側」の合計で行う。

判定の細則：

- 出来事と切れ目が「同じ時刻」とは、出来事の時刻が切れ目の前2分から後2分のあいだにあること（再起動の`start`の記録は切れ目の終わりに、`update`の印は始まりの前に来る）。
- 4は、その局の`recorder_stopped`に限る。`recorder_started`のみでは該当させない（mirakcが復帰したときにも発生するため）。
- 6は、同じ局に修復があるとき5より先に判定する（INCONSISTENTで異常終了を繰り返して修復に進んだ場合、原因はアプリ側の記録の壊れ。アプリ以外に隠さない）。
- `mirakc_restarted`の理由`crash`でINCONSISTENTを含まないものは、7（録画の仕組みが異常終了した）に分類する。`start`（コンテナの起動）だけで、更新の印がないものは、8（原因不明）に数え、根拠に起動の記録を添える。
- 2bの放送休止は、利用者の操作（1・2）の次に判定する（休止中の設定の反映は、反映として数える）。休止の中に収まる切れ目は、休止のあいだ録画するものがないので、ほかの原因（受信の途切れ、録画データの修復など）より先に休止とする。切れ目が休止の外にまで長く続くとき（休止が明けて2分を過ぎても復帰しない）は、休止では説明できないので、ほかの原因の判定に回す。
- 休止明けの番組の頭が、再受信の間隔の分（最長1分ほど）録画できないことがある。この切れ目も、休止が明けて2分以内なら休止に含まれる（`broadcast-break.md` §5）。
- 3のマシンの停止は、ネットワーク越しのマシン（`local`以外）のみを判定する。このマシンの録画の仕組みの停止は7（`recording_unreadable`）で判定する。

### 1.3 「消えた番組」の定義

番組P（`programs`）が次のすべてに当てはまるとき「変換が間に合わずに消えた番組」とする。

1. Pの局は全録していて、Pの放送終了（`programs.end_at`）が期間の中にある。
2. Pは**変換の対象だった**：残す時間帯に重なる（`overlapsKeepHours`）か、残した番組（`keeps`）。「重なるか」はPの時刻と、**そのとき**の`keep_hours_mask`で決定する。期間の途中で残す時間帯を変更すると後から再計算できないので、変換しないと決定した理由を放送画質の行に残す（§3の`convert_skip_reason`）。`outside_hours`が記録されている記録しかない番組は対象外。
3. Pの放送画質の行（記録）がすべて`overwritten`（または`deleted_at`あり）で、`copied`（残した番組のコピー）も`detached`もない。
4. Pに`ready`の変換済みの行が1本もない（期限切れ・空き容量で削除された`expired`／`deleted`は「変換はできた」とみなす）。
5. **除く**：利用者が変換を取り消した番組（`cancelled`のみで`ready`がない）。利用者の操作なので別に数える。
6. **除く**：記録が5秒未満（`too_short`）のものしかない番組。これは §1.1の切れ目（録りこぼし）の側で数える。

消えた番組は、消失した時点の変換の状態で3つに分類する。

| 分け方 | 変換済みの行の状態 | 分類 |
| --- | --- | --- |
| 変換が間に合わなかった | `queued`／`extracting`／`encoding`／`verifying`のまま上書きされた、または行がない（積む前に上書き） | アプリ側（変換の処理量が不足する、または積み遅れ） |
| 変換に失敗した | `failed` | **アプリ側に数える**（原因が受信の乱れでも、DRがあるうちに再実行できなかったのはアプリ側）。別の行で出力する |
| 変換を積めなかった | `convert_skip_reason`が`no_profile`／`no_archive` | アプリ側（設定の不備） |

### 1.4 24時間以内の判定

- 起点は **放送終了`programs.end_at`**（記録の終わり`recorded_to`ではない。延長で記録が番組より長いときも放送終了で数える）。
- 終点は **変換の完了`jobs.finished_at`**（`convert`の`completed`の行。`registerConverted`が`ready`にするときに書く。`program_media.updated_at`は期限切れなどで後から変化するので使用しない）。
- 番組が複数の記録に分かれているときは、**すべての記録の変換が終わった時刻**（最大）を採る。
- 判定するのは、`end_at + 24 時間`が報告の時点を過ぎている番組のみ。過ぎていない番組は「まだ猶予がある」として数えない。
- 24時間を超えて変換できた番組は「遅れた番組」として件数と最大の遅れを出力する。消えてはいないが条件2の「すべて24時間以内」を満たさない。
- 放送画質がまだ残っているのに、放送終了から24時間を過ぎても変換できていない番組は「24時間を過ぎても変換できていない番組」として別に出力し、同じく条件2を満たさないとする（変換できた時刻が決まっていないだけで、「すべて24時間以内」を破っているため）。猶予のうちの番組は件数のみ出力する。
- 残した番組は、残す時間帯の外でも変換する（`decideConversion`）。対象に含める。
- 「変換を行う時間帯」を縮小していて24時間を超えるのは、設定の結果であって不具合ではない。報告の注記にワーカーの時間帯の設定を添える。

## 2. 判定に使うデータ

| 出来事・値 | どこにあるか | 限界 |
| --- | --- | --- |
| 記録の始まりと終わり | `program_media`（`kind = 'broadcast'`、`recorded_from`、`recorded_to`、`mirakc_recorder`、`mirakc_record_id`）。上書き後も行が残る | `recording`の行の`recorded_to`は突き合わせの時刻まで（最長5分の遅れ）。期間の末尾の切れ目はhealthの記録で補う。上書き前に録画が中断した記録の`recorded_to`は最後に確認した長さで、実際より短く見えることがある（切れ目が大きめに出る） |
| 上書きされた時刻 | `program_media.updated_at`（上書き後は書き換わらないので、ほぼその時刻） | 列としては持っていない。正確さは突き合わせの間隔（最長5分） |
| 設定の反映 | `config_revisions`（`target`、`applied_at`、`status`）と`recording_events`の`mirakc_restarted`（理由`reload`） | — |
| 全録の停止・再開、マシンの停止・復帰、チューナーの異常、記録の立て直し | `notifications`（`kind`、`payload`、`created_at`）と`recording_events` | 通知はしきい値（3分・5分・10分に3回）に達しないものを残さず、クールダウン30分の間の分は集約する。1回ずつの記録は`recording_events`（§3.1） |
| SSEのイベント（`timeshift.started`／`stopped`／`record-started`）と接続・切断 | `recording_events` | — |
| mirakcの再起動の理由（reload・update・異常終了・INCONSISTENT） | `recording_events`（entrypointの結果。§3.2） | — |
| 更新のコマンドの実行 | `recording_events`（理由`update`） | — |
| 変換しないと決定した理由 | `program_media.convert_skip_reason`（§3.3） | — |
| 変換の完了時刻 | `jobs.finished_at`（`completed`） | — |
| 受信の乱れ | `channel_health`（変換した記録ごとのTEI・CC） | 変換しなかった記録の乱れは判別できない（切り出し時にのみ計測する）。参考値として出力する |

## 3. 記録する項目

### 3.1 `recording_events`表

全録に関わる出来事を1行ずつ残す。書くのはcoordinatorのみ（webは読み取りのみ）。

| 列 | 中身 |
| --- | --- |
| `id` | identity |
| `at` | 出来事の時刻（timestamptz） |
| `kind` | `recorder_started`、`recorder_stopped`、`record_started`（SSE）、`events_connected`、`events_disconnected`（SSEの接続）、`mirakc_restarted`（entrypointの結果。§3.2）、`host_unreachable`、`host_reachable`（host-healthの観測の変わり目。しきい値に関係なく）、`recording_unreadable`、`recording_readable`（healthのmirakc AのAPIが読めない・読めるの変わり目） |
| `recorder` | `ch_<サービス ID>`。局に関わらないものはnull |
| `host_id` | `tuner_hosts.id`。マシンに関わるもののみ |
| `payload` | jsonb。`mirakc_restarted`は`{ reason: 'reload' \| 'update' \| 'crash' \| 'start', exitCode, uptimeSec, message }`など |
| `created_at` | — |

索引は`(at)`と`(recorder, at)`。**保持は60日**で、自動削除の維持の時刻（`retention`の`maintenance`）に古い行を削除する。書き込みの量は、8chで1日に`record_started`が約400行、ほかは出来事のときだけなので小さい。

書き込みの場所：

- `roles/coordinator/coordinator.ts`の`onEvent`（infoでログに書く3つのイベントを、`recording-events.ts`の`recordEvent`にも渡す）と`onOpen`／切断（`runEventLoop`の`onOpen`と、閉じた・切断されたときのログの場所）。
- `host-health.ts`の`checkOne`：応答の成否が前回から変化したときのみ1行（状態はRedisのhashにあるので、`downSince`の有無で変わり目を判別できる）。
- `health.ts`の`checkRecording`：`observe`の結果が`unreadable`に変化した・復帰したときのみ1行。

### 3.2 entrypointの`restart-<epoch>.result`

`deploy/mirakc/entrypoint.sh`がmirakcを再起動するたびに、状態ディレクトリに`restart-<epoch>.result`（`reason=reload|crash|start`、`exit=<終了コード>`、`uptime=<秒>`、`at=<epoch>`、`message=<.data-errors の先頭 1 行>`）を配置する。`repair-*.result`と同じ流儀で、healthが読み取って`recording_events`（`mirakc_restarted`）に転記し、片づける。`reload`は設定の反映、`crash`は異常終了（本文にINCONSISTENTが含まれれば §1.2の5）、`start`はコンテナの起動（更新・Dockerの再起動）。

更新のコマンド（`deploy/update/update.sh`）がmirakc-aを再作成するときは、再作成の前に同じ形式で`reason=update`のファイル（`restart-<epoch>-update.result`）を状態ディレクトリに配置する。置き場は、実行中のコンテナのマウントから確認したホスト側のパス（`UPDATE_MIRAKC_STATE_DIR`で上書きできる）。ホストから書けないときは`docker exec`でコンテナの中から配置し、どちらも失敗すれば警告して更新は続ける（その切れ目は原因不明に数えられる）。

ファイルの決まり：ファイルは`reason`、`exit`、`uptime`、`at`、`inconsistent`（`crash`で`.data-errors`にINCONSISTENTがあれば1）、`message`の行を持つ。リングを持たないmirakc（B。`ring-plan`が空）では書かない（読む側がないため）。100個を超えたら古いものから削除する。`reload`は停止した直後に、`crash`は終了を検出した直後に、`start`はコンテナを起動して最初のmirakcの起動の直後に書く。

### 3.3 `program_media.convert_skip_reason`（放送画質の行）

`queueFinishedRecords`が`decideConversion`で`convert: false`と決定したとき、その記録の放送画質の行に理由（`too_short`／`outside_hours`／`no_profile`）を書く。変換版の保存先がなくて積めなかったときは`no_archive`。あとで変換の行ができたら（残した番組になった、ルールが変更された）nullに再設定する。1列で十分であり、表は増やさない。

### 3.4 記録しない項目

- `program_media`に「上書きされた時刻」の列：`updated_at`で代える（§2）。
- 毎分のhealthの観測をすべて残すこと：変わり目のみで十分である。

## 4. 集計の手順（`packages/shared/src/domain/recording-report.ts`。副作用なし、単体テストあり）

入力は期間（from、to）と、DBから読んだ次のもの：全録する局、放送画質の行（期間に重なるもの）、`recording_events`、`notifications`（`recording_*`、`host_*`、`tuner_fault`）、`config_revisions`（`mirakc_a`、`applied`）、番組と変換済みの行と`jobs`、`channel_health`。

1. 局ごとに放送画質の行を整列し、§1.1の切れ目を算出する。全局の切れ目を開始時刻で集約し、出来事にする。
2. 切れ目ごとに §1.2の順で原因を決定し、根拠（出来事の`id`と時刻）を添える。
3. §1.3の消えた番組と、§1.4の遅れた番組を算出する。取り消した番組は別に数える。
4. 受信の乱れは`channel_health`から局ごとの合計（TEI + CCエラー、乱れのあった記録の数）。
5. 要約：出来事の数、局 × 切れ目の数、分類ごとの数と合計の長さ、アプリ側の合計（条件1の判定値）、消えた番組の数（条件2の判定値）、遅れた番組の数と最大の遅れ、取り消した番組の数。

DBを読むのは`apps/worker/src/cli/report-commands.ts`（管理コマンド）。判定はsharedの関数1つに配置する。

## 5. 出し方

### 5.1 管理コマンド

```
mirune admin report recording --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--gap-seconds 2] [--json]
```

- `--from`／`--to`は日本時間の日付（`--to`は含まない）。`YYYY-MM-DDTHH:mm`のように時刻も書ける（全録を開始した時刻より前を切れ目に数えないため、確認では全録を開始した日時を`--from`に書く）。省くと直近7日（`--to`は今）。
- 既定の出力はMarkdown（文書にそのまま貼れる）。順に：期間と対象の局、**要約**（条件1・2の判定値を太字で）、切れ目の表（時刻、局、長さ、原因、分類、根拠）、消えた番組の表（放送日時、局、番組名、変換の状態、分類）、遅れた番組（遅れの長さ順に上位10本と総数）、取り消した番組、受信の乱れ（局ごと）、注記（記録の限界：`recorded_to`の遅れ、しきい値、設定の変更、ワーカーの変換を行う時間帯）。
- `--json`は同じ内容をJSONで出力する（別のツールで比較するため）。
- 読み取りのみで、全録にも変換にも影響しない。どの配置でも録画サーバーのworkerのコンテナで実行する。

### 5.2 全録の状態の画面（作らない）

全録の状態の画面には記録のカードを作らない。条件の判定には §5.1のコマンドを使う。

### 5.3 7日間の記録の確かめ方

1. 8chの環境を構成し、初期設定ウィザードで全録を開始した時刻を記録する。
2. 7日後（それ以上でもよい）に §5.1を実行し、判定（アプリ側0件か、消えた番組0本か）と、アプリ以外の原因の件数、分類に迷ったものの扱いを記録する。
3. 0件でなければ、原因ごとに修正し、期間をやり直す（やり直しの開始は、修正したバージョンを配備した時刻）。

## 6. 配置パターンでの確認

| パターン | 確認 |
| --- | --- |
| 1一体 | 切れ目はmirakc Aの記録から。マシンの停止は「このマシン」のAの応答（`recording_unreadable`）で判別できる |
| 2・6分離・複数のチューナーPC | `recording_events`の`host_*`は`tuner_hosts.id`ごと。切れ目の局がどのマシンのチューナーかは`assignTuners`（host-healthと同じ）で対応付ける。マシンが1台停止したときに別のマシンの局の切れ目（INCONSISTENTの巻き添え）を同じ出来事に集約し、分類5にする |
| 3・4予約はチューナーPC側・Mirakurun共用 | 全録の記録は同じ。パターン4の競合による中断は`recorder_stopped`の繰り返しで「受信の途切れ」になる（非推奨の構成なので注記に記載する） |
| 5変換マシンを追加 | 録画の記録には関わらない。変換の完了時刻はcoordinatorが書く`jobs.finished_at`なので、どのマシンで変換しても同じ |

## 7. 置き場所

| 種類 | 場所 |
| --- | --- |
| 判定 | `packages/shared/src/domain/recording-report.ts`（切れ目、原因、消えた番組、遅れ。純粋関数）と`recording-report.test.ts` |
| 表 | `recording_events`（`packages/shared/src/db/schema/media.ts`）、`program_media.convert_skip_reason`。マイグレーション`0013_recording_events_and_skip_reason.sql` |
| 書き込み | `apps/worker/src/roles/coordinator/recording-events.ts`（`recordEvent`、古い行の削除）。呼び出すのは`coordinator.ts`（SSE）、`health.ts`、`host-health.ts`、`reconcile.ts`（`convert_skip_reason`） |
| entrypoint | `deploy/mirakc/entrypoint.sh`・`lib.sh`の`write_restart_result`、`deploy/update/update.sh`の印 |
| 管理コマンド | `apps/worker/src/cli/report-commands.ts`、`args.ts`に`report recording`、`commands.ts`に振り分け |
| ジョブ | 新しいキューは増やさない。古い行の削除は`retention`の`maintenance`に1行追加する |

## 8. 関連する設計との関係

- `tuner-pc.md`のT6「ほかの局のrecorderは影響を受けない」は、1チャンク以上録画できてから中断した場合のみ成り立つ。INCONSISTENTの巻き添えの切れ目は「アプリ以外」に分類し、その理由（mirakcの挙動で、Miruneは記録のみ行う）を報告の注記に書く。
- `skeleton.md` §4.5はhealthの観測をRedisに持つ。変わり目は §3.1の`recording_events`にも記録する。

## 9. 決定事項

1. mirakcのINCONSISTENTによる再起動の切れ目（全局で数秒）は、**アプリ以外の原因**（受信の途切れが引き金。Miruneは記録のみ行う）。別の行で件数を常に出力する。
2. 原因不明の切れ目は、**アプリ側に数える**（保守的）。
3. 切れ目のしきい値は**2秒以上**。数秒のものは出来事として数え、長さの分布も出す。
4. 変換に失敗してDRが上書きされた番組は、**消えた番組に含める**（アプリ側。別の行）。
5. 取り消した変換は**除く**（件数は別に出す）。
6. 出し方は**管理コマンドのみ**。全録の状態の画面のカードは作成しない。
7. `recording_events`の保持は**60日**。
8. 更新のコマンドによる再作成は**「利用者の操作」に分ける**。update.shが状態ディレクトリに印を配置する。
9. 24時間を超えて変換できた番組が1本でもあれば、**条件2を満たさない**。ただし「変換を行う時間帯」を絞った設定の結果なら、注記のうえで利用者が判断する（報告の注記に、ワーカーの時間帯の設定を添える）。

## 10. 放送休止

原因の「放送休止」（§1.2の2b。アプリ以外）の判定は`programs`の隙間（`packages/shared/src/domain/broadcast-break.ts`）、入力は`RecordingReportInput.breaks`（`report recording`がDBから作成する）。出力の原因の表と注記に、「放送休止」の行と説明が出る。映像の乱れ（§5.1の「受信の乱れ」）は、番組の放送時間の中の乱れのみを数える（`broadcast-break.md` §4）。

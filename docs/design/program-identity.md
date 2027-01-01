# 番組の番号と、録画1回分の表

番組の行の番号を放送の番号から切り離し、あわせて「録画1回分」を表す表を置く設計。

決定事項：

- 番組には自前の番号を振り、放送の番号は列として持つ。
- 「録画1回分の表」を置き、`program_media`と`cm_analyses`はその番号を指す。
- 予約で録画した番組のCM解析も、これで使用する。
- 番組のアドレスは変更されてもよい（この設計では、既存の番組のアドレスは変更されない。§6.4）。

## 1. この形にする理由

- mirakcの番組IDは、ネットワークID×10^10＋サービスID×10^5＋イベントIDである。
- イベントIDは16ビットで、局は再利用する。ARIBの運用規定（TR-B14・TR-B15の8.2.1）が規定しているのは「番組の終了から24時間は、同じイベントIDを別の番組に付けない」ことのみである。`programs`は削除しないため、番組IDを番組の番号にすると、同じ番号が再び出現したときに古い行の番組名・時刻・ジャンルが新しい番組の値で上書きされる。残した番組が別の番組の名前と日時で表示される、新しい放送が最初から「残す」になる、録画済みの予約が残っていて同じ番号の番組を予約できない、といった事象が発生しうる。
- EPGStationとEDCBは、録画済みには自前の番号を振り、放送の番号は「今と先の番組」の判別にのみ使用する。同じ形式にする。
- 録画の1回分を表の行にすることで、「同じ録画」を1つの番号の一致で表し、CM解析を予約で録画した番組にも使用できる。

## 2. 言葉

| 言葉 | 意味 |
| --- | --- |
| 番組の番号 | `programs.id`。Miruneが振る番号。番組を指す表とアドレスはこれを使用する |
| 放送の番号 | mirakcの番組ID。列`programs.mirakc_program_id`。ネットワークIDとサービスIDは局の行（`channels`）、イベントIDは`programs.event_id`にある |
| 録画 | 録画の1回分。表`recordings`の1行。DR（放送画質）と変換済みの片方または両方を持つ（`split-recordings.md`の「録画」と同じ） |
| 同じ放送 | 放送の番号が同じで、開始の差が24時間未満の番組（§3.2） |

## 3. 番組の表

### 3.1 列と制約

| 列 | 形 | 説明 |
| --- | --- | --- |
| `id` | `bigint`の主キー。自動の連番（1から） | 番組の番号。既存の行は現在の値のまま（§6.1） |
| `mirakc_program_id` | `bigint` | 放送の番号。行の作成後は変更しない |
| `event_id` | 放送のイベントID | |
| `shared_with_program_id` | イベント共有の列（`epg-sources.md` §2.5） | 中身は放送の番号のまま。番組の番号にはしない（§3.5） |

- 一意の決まり：`unique(mirakc_program_id, start_at)`。同じ放送を2行にしないための最後の防御である。
- ネットワークIDとサービスIDは`programs`に追加しない（局の行と二重に保持しない）。
- 自動の連番と既存の値は衝突しない。既存の値は10^10以上（ネットワークIDが1以上）で、連番は年に100万行でも10^10に到達しない。

### 3.2 同じ放送かどうかの決まり

放送の番号が同じ行を候補にして、次の順に決定する。副作用のない関数`matchBroadcast`にする（`packages/shared/src/domain/program-match.ts`、単体試験あり）。

1. 開始の差が24時間未満の行があれば、最も近い行が同じ放送である。時刻の変更（延長で後ろへずれる、開始が未定から確定する）はここで追跡する。
2. なければ、番組情報の取り込みに限り、まだ終了していない行（終了が現在より後）があれば、その行が同じ放送である。終了していない番組の番号は再利用できないため、24時間以上の移動とみなす。
3. どちらでもなければ、別の番組である。新しい行を作成する。

- 1の根拠：使い回しは早くても「前の番組の終了＋24時間」なので、開始の差が24時間未満なら使い回しではない。
- 終了した番組に印を付けて照合から除外することはしない。全録の記録は放送の数日後まで突き合わせに出現するため、終了した行にも照合する必要がある。時刻の差で決定すれば、取り込みと突き合わせで同じ決まりを使用できる。
- 放送の番号のみから1行を取得する箇所（mirakc Bのスケジュールの一覧から予約を取得する、など）は、まず関係する表（有効な予約）から取得する。それができない箇所は、開始が最も新しい行を使用する（`findProgramByBroadcast`）。

### 3.3 取り込みと突き合わせ

- 書き込みは`upsertBroadcastPrograms`に集約する（`packages/shared/src/db/programs.ts`）。`epg-import.ts`の`upsertPrograms`と、`reconcile.ts`の`upsertBroadcast`の番組の行を作成する部分が、これを呼び出す。`id`を指定した挿入はしない。
- 手順：局ごとのロック（`pg_advisory_xact_lock`）を取得する → 受信した番組の放送の番号で現在の行を読み込む → `matchBroadcast`で区別する → 同じ放送の行は従来と同じ項目を更新、別の番組は行を追加する。取り込みと突き合わせが同時に実行されても、同じ放送が2行にならない。
- 取り込みの元（mirakc A、ネットワーク越しのマシン、mirakc B）が異なっても、決まりは同じである。番組IDの式は同じである。
- 突き合わせ（全録の記録）：その記録の`recordings`の行がすでにあれば、その番組を使用する。なければ、記録に残る番組（放送の番号と開始）を決まりの1で照合し、一致しなければ行を追加する。決まりの2は使用しない（古い記録を、同じ番号の先の番組に照合しないため）。
- シリーズの判定（`resolveSeries`）は、受信した番組の一覧の中で放送の番号を目印にしているのみのため、変更しない。

### 3.4 編成の変更

| 起きること | 扱い |
| --- | --- |
| 時刻の変更（24時間未満） | 決まりの1。同じ行の時刻を更新する |
| 24時間以上の移動（まだ終わっていない番組） | 決まりの2。同じ行の時刻を更新する |
| イベントIDの使い回し | 決まりの3。新しい行が作成される。古い行と、それを指す録画・残す・続きの位置・予約は変更されない |
| イベントIDの振り直し（同じ番組が別のイベントIDで出直す） | 新しい番号の行が作成され、古い行は残る。古い行の整理はこの設計に含めない。番組を指す表は、番組を指す表が番組の番号を使用するため、何も関連付いていない行は安全に削除できる |

### 3.5 イベント共有

- `shared_with_program_id`は放送の番号のまま保持する。指している番組は、「放送の番号が一致し、開始の差が24時間未満の行」で取得する（`fillSharedPrograms`は、`main.mirakc_program_id`と時刻の条件で結合する）。イベント共有の番組は本チャンネルと同じ時刻のため、1行に確定する。
- 検索と毎回予約は、印のある番組を出さない。

## 4. 録画1回分の表

### 4.1 `recordings`

| 列 | 形 | 説明 |
| --- | --- | --- |
| `id` | 自動の連番 | 録画の番号 |
| `program_id` | `→ programs`（restrict） | |
| `origin` | `timeshift`／`reservation`／`edcb` | どの仕組みで録画したか。録画の仕組みはこの表が持つ |
| `mirakc_recorder`、`mirakc_record_id` | null可 | 全録の記録の番号。全録の録画のみ |
| `reservation_id` | `→ reservations`（restrict）、null可 | 予約による録画のみ |
| `recorded_from` | null可 | 録画の頭。最初に確認した値のまま変更しない（リングが削れても変更しない） |

- 制約：`unique(mirakc_recorder, mirakc_record_id)`（記録の番号があるとき）、`unique(reservation_id)`（あるとき）、`index(program_id, recorded_from)`。
- 何を1行とするか：

| 録画 | 1行 |
| --- | --- |
| 全録 | mirakc Aの記録1つ。全録を解除した局の録画、残してコピーしたDRも、元の記録の行のまま |
| 予約（チューナーで録画する） | 予約1件の録画（ファイル1つ）。取り込みのときに作成する |
| 全録の局の予約（全録の録画を残す） | 行を追加しない。全録の記録の行をそのまま使用する |
| 分かれた録画 | 分割された1つずつが1行。同じ番組に複数の行が関連付く |
| 記録の番号も予約もない実体（`media/<id>`） | 実体ごとに1行 |

### 4.2 ほかの表との関係

- `program_media.recording_id → recordings`（restrict）を追加する。`unique(recording_id, kind)`で、録画1つにDRと変換済みが1つずつ。`program_media.program_id`は残す（番組からの読み出しが多い。値は`recordings.program_id`と同じにする）。
- 記録の番号、予約の番号、録画の仕組みは`recordings`が持つ（§6.2）。全録の記録を読み込む箇所（streamer、変換、コピー）は、`recordings`の記録の番号を使用する。
- `keeps`と`watch_states`は番組の単位（`program_id`）にする。番組は1件のレコードで、画面からは同じ番組に見える（`split-recordings.md` §6.3・§6.6）。
- `reservations.media_id`は実体を指す。予約から録画は`recordings.reservation_id`で取得できる。
- `jobs.program_id`・`jobs.media_id`、通知の中の番組の番号は番組の番号である。
- 分かれた録画の線（`watch-timeline.ts`）：`TimelinePart.key`を録画の番号（文字列）にする。同じ録画かどうかは`recording_id`の一致で判定する。
- 初期化（`packages/shared/src/db/reset.ts`）の対象に`recordings`を追加する。

### 4.3 CM解析の鍵

- `cm_analyses.recording_id → recordings`（cascade）を追加し、一意の決まりを`unique(recording_id, logo_id)`にする。記録の番号と番組の番号は持たない（§6.2）。
- ジョブの中身（cm-detect、cm-origin、ロゴの確認の記録）は、鍵を`recordingId`にする。記録の番号は「どこから読むか」としてのみ渡す。読み込む元は、全録の記録（mirakc A）、ファイル（残したDRのコピー、全録を解除した局のリング、予約で録画したDR）のいずれかである。ファイルから読み込む経路は、残したDRのコピーの解析にすでに存在する。
- 変換が残す録画データ（`cm-detection.md` §4.22）の共用の鍵も録画の番号にする。予約で録画したDRはファイルがそのまま残るため、録画データは残さず、ファイルを読み込む。
- 予約で録画した番組：対象の選択方法（`enqueueCmDetections`）には、DRのファイルがある録画を含める。期限はDRが削除されるまで。DRが削除されて変換済みのみの番組は解析しない。
- CMのロゴ（`cm_logos`。`cm-detection.md` §4.28）：ロゴを作成した録画を`source_recording_id → recordings`（`on delete set null`）で保持する。確認の結果（`checks`）の各項目と、`params`の入れ替えの控え（`checkRun.target`、`checkExcluded`）は、録画の番号で指す（記録の番号のみの項目も読み込める）。これで、予約で録画したDRからもロゴを作成できる。使用中・使い終わったロゴはロゴのデータがあるため削除せずに残す。

## 5. 予約との関係

- 予約の行は番組の番号を指す。mirakc Bとのやり取り（登録、取り消し、一覧との突き合わせ、録画中のrecorder）には、その番組の`mirakc_program_id`を使用する。`reservations.external_id`は放送の番号（Bの鍵）である。
- Bのスケジュールの一覧から予約を取得するときは、有効な予約とその番組の放送の番号で取得する。有効な予約が同じ放送の番号で2つになることはない（§3.2の2）。
- 切り替え：録画が終了するまでは放送の番号でBと通信する。取り込み（`reservations/import.ts`）で`recordings`の行（`origin = 'reservation'`、`reservation_id`）と`program_media`の行を作成し、以降は録画の番号と番組の番号のみを使用する。
- 時刻の追従（Bの値で`reservations.start_at`・`end_at`を更新。番組の行は取り込みが更新する）。
- 一意の決まり「同じ番組の有効な予約は1つ」がある。使い回しでは新しい行が作成されるため、録画済みの予約が残っていても予約できる。
- 毎回予約の展開、全録の局の予約（放送のあとに残す）は、番組の番号で動作する。
- EDCBに送信する方式（未実装）は、局の行とイベントIDから放送の番号を作成する。

## 6. 移行

### 6.1 マイグレーション（列と表の追加のみ）

`drizzle-kit`の`custom`のマイグレーションで行う。

1. `programs`：`id`を自動の連番にする。`mirakc_program_id`を追加し、既存の行に`id`の値を設定する。`unique(mirakc_program_id, start_at)`を追加する。
2. `recordings`を作成し、`program_media`から行を作成する。記録の番号がある実体は記録ごとに1行、なければ予約ごとに1行、どちらもなければ実体ごとに1行。同じ予約に同じ種類の実体が2つ以上あるときは、2つ目からを別の行にする。
3. `program_media.recording_id`を追加して埋める。`unique(recording_id, kind)`を追加する。
4. `cm_analyses.recording_id`を追加して埋める。対応する録画のない行は削除する。
5. 上書きされた番組を分割する。録画の頭が、番組の開始の24時間前から終了の24時間後までの外にある録画は、別の放送の録画である。こうした録画を（24時間以内に続くものは1つに集約して）新しい番組の行へ移動する。新しい行は、局と放送の番号は元の行と同じ、時刻は録画の頭と終わり、番組名は「番組名なし」（元の名前は上書きされて残っていない）。`keeps`と`watch_states`は、行の時刻が現在の番組の開始より前なら新しい行へ移動する。`reservations`は、予約の時刻のコピーが録画の時間に該当するものを移動する。`jobs.program_id`は実体に合わせる。

更新の手順は、マイグレーションのあと、変換の終了を待つ間（最大60分）ひとつ前のwebとworkerを動作させたままにする（`deploy/update/update.sh`）。そのため、追加するマイグレーションは、ひとつ前のバージョンが動作できる形にする。

### 6.2 古い列の削除

マイグレーションは「追加が先、削除は次のバージョン」に従う（`docs/development.md`）。使わなくなった列は、次の順に3つのバージョンに分けて削除する。

1. コードが古い列を読み込まず、書き込まないようにする。
2. schemaから古い列・索引・check・一意の決まりの定義を除外する。DBの列は残す（空のマイグレーションで、スナップショットをschemaに合わせる）。
3. 列を削除し、`programs.id`を`SET GENERATED ALWAYS`にする。

間にschemaの定義を除外するバージョンを挟む理由：引数なしの`select()`、`.returning()`、`getTableColumns`といった全列を読み込む書き方は、schemaに定義がある列を`SELECT`や`RETURNING`に含める。定義を残したまま列を削除すると、更新の間に動作するひとつ前のコードが失敗する。

- 削除する列は、`program_media`の`mirakc_recorder`・`mirakc_record_id`・`reservation_id`・`origin`、`cm_analyses`の`mirakc_recorder`・`mirakc_record_id`・`program_id`、`cm_logos`の`source_recorder`・`source_record_id`。
- `cm_logos.source_recording_id`はnull可にする。外部キーが`on delete set null`で、元の録画が削除されても、使用中・使い終わったロゴはロゴのデータ（`lgd`）があるため残す（`cm-detection.md` §4.28）。
- `programs.id`が`always`なので、`id`を明示した挿入には`OVERRIDING SYSTEM VALUE`が必要になる。本番のコードは`id`を指定して`programs`に挿入しない（更新は`excluded`の表で行う）。試験の種は`.overridingSystemValue()`で挿入する。

### 6.3 更新のときに止めるもの、元に戻す方法

- 移行のために停止するものはない。更新の手順（変換の終了を待ってworkerを入れ替える）のままでよい。
- 元に戻す方法は、更新前のDBのバックアップから復元することである（`docs/design/release-update.md` §8）。古いコードは放送の番号を`id`にして行を作成するため、イメージのみを戻すと同じ番組が2行になる。

### 6.4 番組のアドレス

- `/watch/[mediaId]`は実体の番号である。
- 番組表・検索・録画一覧の`program=`と、`/api/programs/[programId]`は番組の番号である。既存の行は番号が変更されないため、古いアドレスはそのまま開ける。移動先の仕組みは不要である。新しく作成される番組は小さい番号になる。
- イベントIDの使い回しが発生した後も、古いアドレスは古い番組を指し続ける。
- §6.1の5で分割した番組のみ、番組の番号が変更される。その番組も`/watch/[mediaId]`では開ける。

### 6.5 移行の試験

- `packages/shared/src/db/migration-00NN.integration.test.ts`：ひとつ前まで適用したDBに、全録の録画（DRのみ、DRと変換済み、分かれた録画）、予約による録画、全録の局の予約、残す、続きの位置、CM解析、上書きされた番組（録画が番組の時刻から離れている）を追加してから適用する。確認するのは、行の数、`recording_id`の空がないこと、DRと変換済みが同じ録画になること、分割した番組に録画・残す・続きの位置が移動すること、番組の番号が変更されないこと。

## 7. 置き場所のまとめ

| 置き場所 | 中身 |
| --- | --- |
| `packages/shared/src/db/schema/media.ts`、`cm.ts` | `programs`の列、`recordings`、`program_media.recording_id`、`cm_analyses.recording_id` |
| `packages/shared/src/db/migrations/` | §6のマイグレーション |
| `packages/shared/src/domain/program-match.ts` | `matchBroadcast`（副作用なし） |
| `packages/shared/src/db/programs.ts` | `upsertBroadcastPrograms`、`findProgramByBroadcast` |
| `packages/shared/src/db/recordings.ts` | `ensureTimeshiftRecording`、`ensureReservationRecording` |
| `apps/worker/src/roles/coordinator/` | `epg-import.ts`、`reconcile.ts`、`reservations/sync.ts`・`import.ts`、`cm-detect.ts`、`cm-logos.ts`、`convert-jobs.ts`、`keep-copy.ts`、`detached.ts` |
| `apps/web/src/lib/` | `programs.ts`、`watch-timeline.ts`、`cm-marks.ts`、`cm-playback.ts`、`cm-status.ts`、`cm-skip.ts`、`convert-failures.ts`、`detached-unconverted.ts` |

- 表は`recordings`。この設計のためのジョブ、キュー、APIはない（cm-detect・cm-originの中身の鍵は録画の番号）。

## 8. 配置パターンでの確認

| パターン | 確認 |
| --- | --- |
| 一体（1） | DBとcoordinatorの中で完結する |
| チューナーPCと録画サーバーを分ける（2）、複数のチューナーPC（6） | 記録の番号はrecorderの名前（局ごと）と記録の番号の組で、チューナー別のmirakcに分割しても重複しない（前提）。ネットワーク越しのマシンの番組情報も同じ式の放送の番号で到着する |
| 予約・視聴用の仕組みを持たない構成（3・4） | 予約の節（§5）が動作しないのみ。番組の番号と全録の録画は同じ |
| 変換マシンの追加（5） | encoderはDBに触れず、ジョブの中身で録画の番号を受け取る |

## 9. 実装の単位

実装の対象は§7のとおり。マイグレーションの順序の決まりは§6.2。

## 10. 決定した事項

1. 既存の番組の番号は変えない（§6.1）。全部を振り直すと、番組を指す表・通知・アドレスをすべて書き換えることになり、利点がない。
2. 上書きされた番組は、録画を別の番組の行に分割し、番組名を「番組名なし」にする（§6.1の5）。元の名前は残っていない。
3. 番組情報から消えた番組の片づけは、この設計に含めない（§3.4）。
4. 古い列は、使うのをやめた次以降のバージョンで削除する（§6.2）。同じバージョンで削除すると、更新の間に動作しているひとつ前のバージョンが失敗する。

## 11. 未確認事項

- 実際の局がイベントIDを使い回す周期。設計は周期によらない。
- 運用規定に反して24時間以内に再利用する局があるか。あれば、上書きになる。見つかった場合は、「録画が済んだ行は時刻の付け替えを受けない」の防御を追加する。
- 番組100万行でのマイグレーションの時間。

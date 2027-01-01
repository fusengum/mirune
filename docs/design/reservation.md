# 通常の予約録画の設計

予約のあいだは放送の番号、録画済みは録画の番号と番組の番号を使用する切り替えは`docs/design/program-identity.md` §5にある（未実装）。

通常の予約録画（全録とは別に、番組を指定して録画する機能）の設計である。決定事項は §14に集約する。

## 0.1 実装の要点（予約と取り込み）

1回の予約（mirakc方式）、取り込み、変換、再生、予約の一覧の要点は次のとおり。

- **予約はこのMiruneでひとつ**（`docs/design/plain-server.md`）。`reservations`に`user_id`はなく、API・画面に「予約した人」は表示しない。`keep_after`で残す人はこのMiruneの行（`ensureHouseholdUser`）
- **録画の仕組みへの登録・結果の取り込みは`syncReservations`の1本**（`apps/worker/src/roles/coordinator/reservations/sync.ts`）。Bの`/events`（`recording.*`）はこの関数を早める合図にすぎず、イベントごとの処理は持たない（結果はAPIの予約の状態から取得する。§13.1の5・6・10に合致する）。全録の局の予約（mode = `timeshift`）の後処理（`timeshift.ts`）は、同期と全録の突き合わせ（`reconcileRecorder`）の両方から呼び出す
- **全録の局の予約は、放送が終わって全録の記録があれば、その時点で「残す」**（`insertKeep`）。残すことで既存の仕組み（残す時間帯の外でも変換、優先度0、DRのコピー）を利用する。記録がないまま15分経過したら`timeshift-down`で失敗
- **取り込むDRの記録の始まりと終わり**（§13.1の9）：始まりは録画の開始時刻と番組の開始の遅いほう、終わりは番組の終わりと取り込みの時刻の早いほう（`decideRecordedRange`、`packages/shared/src/domain/reservation-state.ts`）。`finished`でも60秒以上短ければ`is_partial`、90%未満なら`reservation_partial`の通知
- **録画先のディレクトリ**（§13.1の8）：`reserve/<局>/<yyyy>/<mm>/`を、登録の前にcoordinatorが`mkdir -p`で作成する（coordinator自身が作成したディレクトリなので、Bがrootで書き込んだファイルも自動削除で削除できる）。`contentPath`は`<保存先の相対パス>/reserve/<局>/<yyyy>/<mm>/<番組ID>.ts`（局名は変換済みと同じ`channelDirLabel`。全角を含む）
- **変換の元がファイル**：`convertPayloadSchema`の`recorder`・`recordId`は省略可で、`source: { kind: 'file', storageId, storagePath, relPath, expectedSizeBytes }`を渡す。encoderは保存先がMIRUNE_ARCHIVE_ROOTの下であることを確認してから作業領域にコピーする。変換版の置き場は`<局>/<yyyy>/<mm>/<番組ID>-r<予約の番号>.ts`。CMの位置を解析するための録画データは保持しない（検出は全録の記録の鍵で関連付ける）
- **`program_media`**：`origin`（`timeshift`／`reservation`／`edcb`）と`reservation_id`があり、放送画質の状態に`recorded`・`expired`・`deleted`がある（マイグレーション`0023_reservations`）。変換版の行にも`origin`・`reservation_id`をコピーする。`program_media.reservation_id`には外部キーを設定しない（予約の表との循環を避ける。予約の行は削除しない）
  - **同じ録画の見分け方**：DRとその変換済みを「同じ録画」と見なすのは、記録の番号（`mirakc_recorder`と`mirakc_record_id`）があればそれ、なければ`reservation_id`、どちらもなければその行だけ（共有の`recordingKey`、SQLでは`sameRecording`）。予約の録画は記録の番号を持たないので`reservation_id`で関連付ける。CM解析は記録の番号を鍵にするので、予約の録画は対象にならない。
- **自動削除**：`recorded`も候補にする。期限（`recorded_to + ring_days`）は、同じ予約の変換済みが作成されるまで適用しない（`loadCandidates`で`expiresAt`をnullにする）。空き容量のための削除は、変換済みがなくても候補になる。削除したあとは`expired`／`deleted`（`deleted_at`つき）
- **「残す」の判定**（`decideKeepCopyState`）：`recorded`は`copied`と同じ「archiveに実体がある」として扱う（コピーは積まない）。再生は`copied`と同じ`broadcast_copy`の経路
- **画面**：メニューに「予約」（スマホは下のタブの右端のユーザーのメニューから開く。`users.md` §21）。番組表・検索・録画一覧の詳細のカードに「予約する」「予約を取り消す」（`ReserveButton`）。予約の一覧`/reservations`は「これからの予約」（日付ごと）と「録画できなかった予約」（7日。失敗と一部だけ録画できたもののみ。正常に録画できたものは録画一覧に表示する。`isMissedReservation`）。予約で録画した番組の印「予約」（操作の青の枠。`--color-reserve`）を録画一覧・検索・詳細・再生画面に表示し、録画一覧は`reserved=1`で絞り込みできる
- **mirakc Bの設定**：`recording.basedir = /srv/mirune/archive`と`decode-filter`を設定する（`buildMirakcConfig('mirakc_b')`）。composeの`mirakc-b`にはarchiveの読み書きのマウントと`pcscd-run`がある。Bの設定の反映（再起動）は予約録画中を避ける（§6.3）

## 0.2 実装の要点（毎回予約・重なり・録り直し）

毎回予約、検索からの予約、重なりの計算と「チューナー不足」、開始に失敗した予約の録り直し、置き場の走査の要点は次のとおり。

- **登録の決め方はsharedに置く**（`packages/shared/src/db/reservations.ts`の`createReservation`）。webの「予約する」とcoordinatorの規則の展開が同じ関数を使用する。重なりの確認（`checkCandidate`）もここで行い、不足する見込みなら`conflict`（重なる予約の名前つき）を返す。`force`で印つきで登録する
- **重なりの計算**（`packages/shared/src/domain/reservation-plan.ts`、単体テストつき）：開始の早い順にチューナーを確保する模擬。同じ電波は1本、`any`は両方に使用できるが1本は1本、厳密に高い優先度だけが奪う（奪われた側が`conflict`）。coordinatorは同期のたびに全予約を再計算し（`conflicts.ts`）、新たに不足する予約に印と`reservation_conflict`の通知（予約ごとに1回）、不足が解消した予約は印を解除する。予約・視聴用チューナーが1本もないときは計算しない
- **毎回予約の規則**（`reservation_rules`。マイグレーション`0024_reservation_rules`。`reservations.rule_id`）：シリーズは番組の詳細・帯の「毎回予約」（全録していない局のみ。全録の局は「毎回残す」）、キーワードは検索の結果の上の「この条件で毎回予約」（語・局・ジャンル。同じ条件なら「この条件の毎回予約をやめる」）。規則はこのMiruneでひとつ。展開（`reservations/rules.ts`）は全局の番組情報の取り込みのあとと、規則の保存の合図（`reservation`キューの`expand-rules`）で、開始が15分より先で規則を作成した時刻より後の番組に、`force`で予約を作成する（重なりは印と通知で知らせる）。キーワードの規則は地デジのサブチャンネルの再送（主チャンネルに同じ時刻・同じ名前の番組がある）をスキップする（決定8）。規則を削除すると、まだ開始していない予約を取り消す（録画中・録画済みは保持する）。一覧は`/reservations/rules`（該当する番組の数は、規則から作成した有効な予約の数）
- **開始に失敗した予約の録り直し**（§14の決定5）：`start-recording-failed`で番組が放送中なら、Bの失敗した予約を削除して`POST /api/recording/recorders`（今すぐ録る）を要求する。受理されなければ予約を`rescheduling`（理由に`start-recording-failed`を記録する）にし、同期のたびに再試行する。放送終了まで受理されなければ`failed`と通知する。実機でのBの「今すぐ録る」の応答（予約を`recording`で再作成すること、空きがないときの応答）は未確認（試験のモックは設計の読みに基づく）
- **置き場の走査**（§7.3）：維持の時刻に`reserve/`を走査し、予約の行（`content_path`）があって実体のないファイルを取り込む（終了した予約のみ。有効な予約は同期に任せる）。予約の行がないファイルは取り込まず、警告のログ
- **未実装**：「優先」の指定（列はある。既定1）、設定「予約録画」、`report reservations`、`reservation_backend_down`の通知、ホームのタイル、EDCB

mirakcの予約録画の構造は、mirakc 3.4.92のソース（`docs/web-api.md`、`docs/events.md`、`docs/config.md`、`mirakc-core/src/recording.rs`、`web/api/recording/`、`web/api/models.rs`、`tuner.rs`、`models.rs`）で確認した。EDCBの外部からの操作手段は公開資料で確認し、確認できなかった点はその旨を記載した。

## 0. 要約

- **録り方は2つ**。既定は**Miruneが予約・視聴用のmirakc Bの予約録画のAPIで録る**（EDCB不要）。EDCBの環境を維持する人（配置パターン3）は、**予約をEDCBに送る**方式を選択できる（§9）。どちらもMirune側の予約の表（`reservations`）が正で、mirakc B／EDCBは「録る道具」として扱う。
- **全録している局の番組を予約したときは、チューナーを使わず、全録の録画を「残す」**（放送後に自動で残し、残す時間帯の外でも変換する）。チューナーで録画するのは、全録していない局（BS・CS、全録を解除した地デジ）の番組のみとする（§3.5）。
- **予約の種類**は、番組ごとの1回の予約と、シリーズまたはキーワードで毎回予約する規則（`reservation_rules`）。規則は番組情報の取り込みのたびに展開して、番組ごとの予約を作成する。
- **チューナーの数の検証**はMiruneが行う。mirakcは予約の登録時に重なりを確認せず（ソースで確認）、録画の開始時に空きがなければ失敗にするのみである。そのため、Miruneが予約・視聴用チューナーの数と帯（地デジ／BS・CS／共用）で重なりを計算し、**登録の時点で「チューナーが足りない」と知らせる**（§5）。
- **録ったものは全録と同じ仕組みに載せる**：放送画質（DR）の実体を`program_media`（`kind = 'broadcast'`、新しい状態`recorded`）に、変換を`convert`キューに（ペイロードに「ファイルから読む」入力を追加する）、再生は残した番組のコピーと同じ経路、「残す」はDRのコピーなしで完了にする。録画一覧・番組表・検索にそのまま表示する（§3.3、§3.4）。
- **ワーカーの役割**：予約の同期・Bのイベントの購読・結果の取り込みは**coordinator**（録画サーバーに1つ）。変換はencoder（別マシンでもよい）。新しいキューは`reservation`（合図）1つ。
- **Bに要る変更**：`recording.basedir`、復号（decode-filter。予約録画は復号が前提）、変換済みの保存先（archive）のマウント、`/events`の購読。Bの設定の反映（再起動）は予約録画中を避ける。

## 1. 前提：調査の結果

### 1.1 mirakcの予約録画（ソースで確かめた）

| 項目 | 確かめた内容 | 設計への反映 |
| --- | --- | --- |
| 有効化 | `recording.basedir`（絶対パス、**起動時に存在するディレクトリ**）を設定すると有効。予約は`<basedir>/schedules.json`に保存され、再起動後も再読み込みする（`load_schedules`） | Bの設定生成に`recording.basedir`を追加する。ディレクトリはBのコンテナにarchiveをマウントして準備する（§6） |
| API | `GET/POST /api/recording/schedules`、`GET/DELETE /api/recording/schedules/{programId}`、`DELETE /api/recording/schedules?tag=`（タグで一括削除）、`GET /api/recording/recorders`（録画中）、`POST /api/recording/recorders`（今すぐ録る）、`DELETE /api/recording/recorders/{programId}`（予約を保持したまま録画を停止する） | 登録・取り消し・状態の取得はこれで十分である |
| 登録の入力 | `programId`（mirakcの番組ID。**BのEPGにある番組でなければ404**）、`options.contentPath`（**basedirからの相対パス**。絶対パスとbasedirの外は400。親ディレクトリは録画開始時に作成する）、`options.priority`（i32、既定0。チューナーの競合時の優先度）、`options.preFilters`／`postFilters`（設定で名前を付けたフィルター）、`tags`（文字列の集合） | `contentPath`はMiruneが決定する（§6）。`tags`に`mirune`と予約の番号を追加し、ほかの道具がBに登録した予約と区別する |
| 重複 | 同じ番組IDの予約は`AlreadyExists` → 400 | 登録の前に`GET .../{programId}`で確認し、あれば自分の予約として取り込む |
| 登録時の検証 | **重なりやチューナーの数は見ない**（コメント「We don't check the start and end times…」）。`options`の検証はパスのみ | 重なりの判定はMiruneが行う（§5） |
| 開始 | 番組の開始の**15秒前**（`PREP_SECS`）にチューナーを確保し、パイプライン`pre-filters \| decode-filter（チューナーが復号済みでなければ）\| program-filter \| post-filters`を起動してファイルに書き込む。program-filter（`mirakc-arib filter-program`、`--end-margin=2000`）が番組の開始を待って出力を開始し、終了で停止する | 15秒前にチューナーが空いていることを、重なりの計算に含める（開始前後に15秒＋2秒の幅） |
| チューナーの取り合い | 同じ物理チャンネル（電波）を受信中のチューナーがあれば共有する（`is_reuseable`：`channel_type`と`channel`が同じ）。空きがなければ、**使っている全員より厳密に高い優先度**のときだけ奪う（`can_grab`：`all(priority > user.priority)`）。奪えなければ`No tuner available`で開始に失敗 | 同じ電波の複数の予約は1本で数える。優先度の値は §5.3 |
| 優先度の範囲 | `TunerUserPriority`は −128〜128に丸める。**Web APIの`X-Mirakurun-Priority`ヘッダは負の値を0として扱う**（`web/tests.rs`「Every negative priority is treated as priority(0)」）。番組情報の収集ジョブは −1 | ライブ視聴（ヘッダ経由）は0より下にできない。予約録画に1以上を指定すれば、視聴中のチューナーを奪って録画できる（§5.3） |
| 開始の失敗 | `start-recording-failed`で`state = failed`。**失敗した予約はEPGの更新でも直らず（`can_be_updated_by_epg`は`scheduled`／`rescheduling`のみ）、自動の再試行はない** | Miruneが失敗を知らせる。空きが出てもmirakcは録画し直さないので、Miruneが「今すぐ録る」（`POST /recorders`）で途中からでも録画するかを決定する（§3.2の7） |
| 時刻の追従 | `scheduled`／`rescheduling`の予約はEPGの更新で番組情報を置き換え、開始時刻が変われば`recording.rescheduled`。放送中の番組情報（EIT p/f）を追跡するonair trackerがあれば`tracking`になり、開始の遅れにも追従する。EPGから削除された番組は`removed-from-epg`で失敗 | Miruneは`rescheduled`を受けて予約の時刻を更新し、重なりを再計算する。onair trackerの有無はBの設定（`onair-program-trackers`）で決定され、**今のBの設定にはない**（§13） |
| 開始前に受信が切れた | program-filterが番組の開始前に終了する（終了コード222）と`need-rescheduling`で`rescheduling`になり、EPGで開始時刻が再確定するまで待機する | 取りこぼしの通知には含めない（mirakcが録画し直す） |
| 期限 | 予約は開始時刻から**15時間**（`MAX_DELAY_HOURS`）経過すると削除され、まだ録画していなければ`schedule-expired` | 終了した予約の状態は15時間はBから取得できる。coordinatorが長時間停止していたときの取り込みは、ファイルの走査で補完する（§7.3） |
| イベント（SSE `/events`） | `recording.started`／`stopped`／`failed`（理由つき）／`rescheduled`。**`failed`は理由も持つ（§13.1の6）**。`stopped`は成功・失敗に関わらず発生するので、`GET .../schedules/{programId}`の`state`（`finished`／`failed`）で結果を確認する | Bの`/events`をcoordinatorが購読する（現在はAのみ） |
| 録画中の情報 | `GET /api/recording/recorders`は`programId`、`startedAt`、パイプラインのみ。**ファイルの大きさ・長さはAPIにない** | 大きさはMiruneがファイルを`stat`する。長さは変換の元の検査（ffprobe）で確定する |
| mirakcがしないこと | 録画済みの一覧、ファイルの削除、録画のメタデータ（`docs/web-api.md`「out of scope」） | すべてMirune側（`program_media`、自動削除） |
| Bの再起動 | 設定の反映は再起動なので、**録画中の予約は途切れる**。再起動後の`recording`の予約は`recording`のまま残る（§13.1の1） | Bの反映は予約録画がない時間に行う（§6.3） |

### 1.2 EDCB（EpgTimerSrv）の外部からの操作手段（公開資料で確かめた）

Linuxの録画サーバーから使用できるもののみを挙げる。

| 手段 | 確かめたこと | 評価 |
| --- | --- | --- |
| **CtrlCmd（TCP）** | EpgTimerSrvの「ネットワーク接続を許可する」で開くTCPの口。EpgTimerNWが使用する仕組みと同じ（`Readme_EpgTimer.txt`）。プロトコルは4バイトのコマンド番号 ＋4バイトの大きさ ＋ 本文（バージョンつきの変種は2バイトの`CMD_VER = 5`を挟む）、応答は4バイトの結果（1が成功）＋大きさ＋本文。文字列はUTF-16LE、リトルエンディアン、時刻はUTC+9のSYSTEMTIME（KonomiTVの`CtrlCmdUtil.py`で確認）。**既定のTCPポートはEDCBの資料には書かれていない**。第三者の実装（edcb-tools）は4510を既定にしている。Linuxから使用できる公開の実装はPython（KonomiTVの`CtrlCmdUtil`：`sendAddReserve`／`sendEnumReserve`／`sendChgReserve`／`sendDelReserve`／`sendEnumRecInfoBasic`／`sendGetRecFilePath`／`sendEnumService`／`sendAddAutoAdd`／`sendGetNotifySrvInfo`（TCPではロングポーリング）など）とRust（edcb-tools）。**TypeScriptの実装は見つからなかった** | **おすすめ**。EpgTimerNWと同じ口なので安定しており、EDCB側に追加の導入物が不要である。Miruneは必要なコマンド（予約の列挙・追加・変更・削除、サービスの列挙、録画済みの列挙、ファイルパスの取得、状態の通知）のみをTypeScriptの薄いアダプタとして実装する |
| 内蔵HTTPサーバー（Lua） | xtne6f版のEpgTimerSrvは`EnableHttpSrv=1`でHTTPサーバー（既定5510、`HttpPublic`配下の`.lua`／`.html`、`api/`配下をLuaとして実行。アクセス制御の既定はlocalhostのみ、`lua52.dll`が必要。`Readme_Mod.txt`）。EMWUI 3はこの上で動作するWeb UI（README。`api/`の個々の名前と形はREADMEに記載されておらず、確認できなかった） | `api/`の中身は`HttpPublic`に何を配置したか（EDCB同梱、EMWUIなど）で異なり、形もバージョンで異なるので、他のプログラムから使用する口としては不安定。候補から除外する |
| 録画後のフック（`PostRecEnd`、`PostNotify`） | 録画の終了・通知の更新のたびにbat／ps1／lua／shを実行し、`$RecInfoID$`などのマクロを渡す（`Readme_Mod.txt`） | Windows側にMiruneへ通知するスクリプトを配置する必要があり、「URLを足すだけ」の手軽さに反する。CtrlCmdの録画済みの列挙（定期の取得）で代替できるので、使用しない |

- EDCBの予約の重なりは、**EDCB側が優先度で解決する**（「時間が重なり、チューナー不足が発生した場合、数値の高い予約が優先されて実行されます」）。登録の時点でのチューナー不足の判定結果を外部から取得できるか（予約データの重なりの項目）は確認できなかった（§13）。
- EDCBの予約にはONID・TSID・SID・EIDが必要である。Miruneの`channels`はTSIDを持たず、mirakcの`/api/services`もTSIDを返さない（`MirakurunService`に項目がない。ソースで確認）。**TSIDはEDCBのサービス一覧（`sendEnumService`）からONID＋SIDで引く**。

## 2. 全体の流れ

```
利用者（番組表・検索・番組の詳細）
  │ 「予約する」「毎回予約」
  ▼
web（API）── reservations / reservation_rules に行 ──► 合図（reservation キュー）
                                                            │
coordinator（録画サーバーに 1 つ）                           ▼
  ├─ 規則の展開（番組情報の取り込みのあと）：reservation_rules → reservations（番組ごと）
  ├─ 全録の局の予約（mode = timeshift）：チューナーは使わない。突き合わせが「残す番組」として扱う
  ├─ チューナーの予約（mode = tuner）
  │    ├─ 録り方 mirakc：POST /api/recording/schedules（B）、B の /events を購読、5 分ごとに読み直し
  │    └─ 録り方 EDCB  ：CtrlCmd で予約の追加・変更・削除、録画済みを定期に読む
  ├─ 重なりの計算（予約・視聴用チューナーの数と帯）→ 画面の印と通知
  └─ 取り込み：録画の完了 → program_media（kind=broadcast, status=recorded, origin=reservation）
                 → convert（ペイロード source=file）→ registry → 変換済み → 録画一覧・番組表・検索
encoder（どのマシンでも）：convert（ファイルから読む）、keep-copy（EDCB 方式で残すときだけ。ファイルから）
streamer：再生（コピーした DR と同じ読み手）
```

- **DBに書くのはwebとcoordinatorだけ**（`docs/design/skeleton.md` §4.1の原則）。encoderはペイロードの情報のみで動作する。
- **冪等**：予約の同期（`syncReservations`）は「DBの予約とBの予約を突き合わせて差を直す」1本の関数にし、SSEの合図・5分ごとの定期・webからの合図のどれで呼ばれても同じ結果になる（全録の突き合わせ`reconcile`と同じ流儀）。
- coordinatorはmirakc Bの`/events`を購読する（Aと同じ`runEventLoop`。切断されたら`recording_events`に記録する流儀も同じ）。Bがない構成（`MIRAKC_B_URL`未指定、パターン3・4）では、mirakc方式の予約は作成できない（§11）。

## 3. 録り方A：Miruneがmirakc Bで録る（既定）

### 3.1 mirakc Bの設定への追加（`buildMirakcConfig('mirakc_b')`）

| 項目 | 値 | 備考 |
| --- | --- | --- |
| `recording.basedir` | `/srv/mirune/archive`（コンテナ内。`MIRUNE_ARCHIVE_ROOT`のマウント先） | 1つしか設定できないので、変換済みの保存先（archive）の**親**にする。どの保存先に録画するかは`contentPath`の先頭のディレクトリで選択できる（§6.1） |
| `filters.decode-filter` | Aと同じ`arib-b25-stream-test -v 0` | 予約録画は復号しなければ再生も変換もできない。Aのコンテナのpcscdのソケット`/run/pcscd`を名前つきボリュームでBにも渡す（`PCSCD=0`のまま。`docs/design/skeleton.md` §2.1.1）。パターン4（上流のMirakurunが復号）では従来どおり付与しない |
| `onair-program-trackers` | **付けない** | 設定するとBがその局のEIT p/fを追跡して開始の遅れに追従できるが、追跡する局ごとにチューナーを使用し続ける。予約・視聴用のチューナーは少ない前提なので設定しない。EPGの`rescheduled`のみに依存する（§13） |
| `jobs.update-schedules` | 毎時41分 | 予約録画中は優先度 −1のジョブが負けてその回の局がスキップされるのみ（設計`tuner-pc.md` T8と同じ） |

既存の環境では、Bの設定は上の項目を持たない古いままなので、更新のコマンド（`update.sh`）が本体を再作成したあとに`admin mirakc generate --target b --reload-if-changed`を実行し、反映中の設定（`current/config.yml`）と異なるときのみ反映する（反映しないと、更新してもBの録画のAPIが404のままで、予約を録画できない）。

compose：`mirakc-b`に`${MIRUNE_ARCHIVE_ROOT}:/srv/mirune/archive`（**読み書き**）と`pcscd-run:/run/pcscd`を追加する。Bはrootで書き込むので、録画ファイルの所有者はrootになる。workerとwebは読み取りができればよいが、自動削除（worker）がファイルを削除するにはディレクトリへの書き込み権限が必要である。録画先のディレクトリ（`<保存先>/reserve/<局>/<yyyy>/<mm>/`）は、登録の前にcoordinatorが`mkdir -p`で作成する（`reservations/sync.ts`の`registerOne`。§13.1の8。coordinator自身が作成したディレクトリなので、Bがrootで書き込んだファイルも自動削除で削除できる）。

### 3.2 1回の予約の流れ（登録から録画まで）

1. **登録**（web、`POST /api/reservations { programId, keepAfter?, force? }`。応答は201 `{ id, mode, startAt, conflict }`。登録の決定方法は`packages/shared/src/db/reservations.ts`の`createReservation`）：
   - 番組が`programs`にあり（なければ404 `not_found`）、まだ終わっていないこと（`end_at > now`。終わっていれば409 `ended`）。放送中の番組は登録できる（今すぐ録る。§3.2の7）が、全録の局の放送中の番組は409 `airing`（「残す」を使用する）。予約・視聴用のmirakc Bをこのサーバーで準備しない構成は409 `no_backend`、有効な保存先がなければ409 `no_archive`。
   - 局が全録している（`timeshift_enabled`）なら**mode = `timeshift`**（§3.5。チューナーを使用しない。登録先がないので、行は最初から`scheduled`で`backend = 'none'`）。そうでなければ**mode = `tuner`**。
   - mode = `tuner`のとき：予約・視聴用チューナーが局の種類（地デジ／BS・CS）を受けられること（`tuners.role = reserve`の`band`。1台もなければ409 `no_reserve_tuner`「予約・視聴用のチューナーがないため、予約録画はできません」）。予約・視聴用が0台になる保存のときも、すでにあるチューナーで録画する予約は残す。Bの設定から局が消えるので、次の同期で登録し直しを試みて`waiting_epg`になり、開始までに予約・視聴用のチューナーを戻さなければ録画の失敗として通知する。保存の前の確認で、その予約の件数を知らせる（`docs/design/no-reserve-tuner.md` §4）。重なりの計算（§5）で不足すれば、`conflict`の内容を409で返す。画面が確認を表示し、「それでも予約する」なら本文の`force`を付けて登録する（`conflict = true`の印つき）。
   - 同じ番組の有効な予約（`cancelled`／`failed`／`expired`以外）があれば409 `already_reserved`。
   - 行を`status = 'pending'`で作成し、`signalReservationSync()`（`reservation`キューに`{ action: 'sync' }`、2秒の遅延、同じjobIdで集約する）。
2. **同期**（coordinator `syncReservations`。合図、Bのイベント、5分ごと、起動時。Bの`/events`はこの関数を早める合図にすぎず、イベントごとの処理は持たない。開始・終了・失敗は、同期がBの予約の状態を読み取って決定する）：
   - `pending`のtuner予約をBに`POST /api/recording/schedules`：`programId`、`options.contentPath = <保存先の相対パス>/reserve/<局>/<yyyy>/<mm>/<番組 ID>.ts`（§6.1。`<局>`は変換済みと同じ`channelDirLabel`で、全角を含む。ディレクトリは登録の前にcoordinatorが作成する）、`options.priority`（§5.3）、`tags: ['mirune', 'mirune:<予約の番号>']`。201なら`scheduled`、`external_id = programId`。
   - **404（BのEPGにまだない番組）**は`waiting_epg`にして次の同期で再試行する（Bは毎時41分にしか番組情報を更新しないので、全録していない局の新しい番組は最長1時間遅れる。開始が30分を切っても登録できなければ通知`reservation_not_registered`）。開始の60秒前になっても登録できなければ、自身で録画する（9）。400（`AlreadyExists`）なら`GET`で取得し、自分のタグがあれば取り込み、なければ`failed`（理由「ほかの道具の予約がある」。§13）。
   - Bの一覧（`GET /api/recording/schedules`）にあってDBにないもの：タグ`mirune`がなければ**触らない**（ほかの道具が使用している）。タグがあってDBの行が`cancelled`ならBから削除する（取り消しの取りこぼし）。
   - DBが`scheduled`なのにBにない（Bの再起動で`schedules.json`が壊れた、15時間の期限で削除された）：開始前なら`pending`にして再登録する。開始後なら §7.3の走査に任せる。
3. **時刻の変更**（`recording.rescheduled`、または同期でBの`program.startAt`が変わった）：`reservations.start_at`／`end_at`をBの値で更新し（`programs`はEPGの取り込みが別に更新する）、重なりを再計算する。新たに不足する予約には`conflict = true`と通知`reservation_conflict`。
4. **開始**（`recording.started`）：`status = 'recording'`。`reservations.recording_started_at`に録画の開始時刻を記録し、`program_media`に`status = 'recording_file'`の行を作成する（§16.2）。番組表の状態は「録画中」になる。
5. **終了**（`recording.stopped`）：`GET .../schedules/{programId}`を取得する。取り込みは`reservations/import.ts`で行う。
   - `finished`：ファイルを`stat`（0バイトなら失敗）。`program_media`の行を`status = 'recorded'`、`size_bytes`、`expires_at`（§6.2）に更新し、`storages.used_bytes`に加算する。録れた範囲は、始まりが録画の開始時刻と番組の開始の遅いほう、終わりが番組の終わりと取り込みの時刻の早いほうとする（`decideRecordedRange`、`packages/shared/src/domain/reservation-state.ts`）。`finished`でも60秒以上短ければ`is_partial`、90%未満なら`reservation_partial`を通知する。予約は`finished`。変換を積む（§3.4）。
   - `failed`：`failed_reason`を保存し、予約は`failed`。ファイルが0バイトでなければ**録れた分は取り込む**（`is_partial`。途中で中断した録画も視聴できるようにする。全録の`is_partial`と同じ扱い）。通知`reservation_failed`（理由を利用者の言葉に変換する：`start-recording-failed`は「チューナーを使えなかったため」、`pipeline-error`／`io-error`は「録画の途中で問題が起きたため」、`schedule-expired`／`removed-from-epg`は「番組情報が変わり、番組を見つけられなかったため」）。
6. **`recording.failed`**（`started`の前に来る開始の失敗、期限切れ、EPGからの消失）：5と同じく`failed`と通知。`need-rescheduling`は失敗にしない（`rescheduling`のまま待つ。番組表の状態の印は「予約」のまま）。
7. **開始に失敗したあとの録り直しと、途切れた録画の続き**：mirakcは空きが出ても録画し直さない。番組がまだ放送中で、予約・視聴用チューナーに空きができたら（別の録画が終了した、視聴が終了した）、coordinatorの同期が`POST /api/recording/recorders`（今すぐ録る）で**途中から録る**（§14の決定5。404なら9の自身での録画）。放送中に**録画が途切れた**ときも同じ処理を適用する（`sync.ts`の`settleInterrupted`）：
   - **途切れと見る場合**：放送の残りが1分より長いとき（`isAiring`）。該当は、Bのスケジュールが`recording`なのにrecorderがない／開始後にBからスケジュールが削除された（workerの再起動で自身で録画していた受信が切断された場合も）／自身で録画する予約の受信が途中で切断された（`broken`）／Bの`finished`。`finished`は、`followScheduleTimes`のあとの予約の終わりと`programs.end_at`の両方がまだ先のときのみ途切れと見なす（Bのみが把握している短縮を途切れと誤認し、次の番組の頭を録画するのを避ける）。判断に迷う場合は途切れと見なさない側に倒す。
   - **録れた分がないとき**：同じ行を`rescheduling`＋`failed_reason = start-recording-failed`に設定し直し、上の録り直しの対象にする。
   - **録れた分があるとき**：前半をその場で取り込み（予約は`failed`／`interrupted`。続きがあるので通知は送信しない）、同じ番組の**続きの予約**の行を作成する（`reservations.continues_id`に元の予約の番号。状態は`rescheduling`＋`start-recording-failed`で、以降は上の録り直しが動作する）。続きは独自の録画（`recordings`、`program_media`）を持ち、DRのパスは`<番組ID>-c<予約の番号>.ts`（続きの続きは、元の続きの印を除去して付与し直す）。変換済みのパスは予約の番号で区別されるので衝突しない。前半が終了しているので、`reservations_program_active_unique`は妨げない。
   - **上限と間隔**：続きは**1番組につき5回まで**（`continues_id`の鎖をたどって数える）。上限に達したら続きを録らずに結果を決定する。録り直しの合図は、中断した直後と、空きを待つ30秒ごとの遅延つき（jobId `reservation-resume-<予約の番号>-<30秒の刻み>`）。
   - **再生と一覧**：再生では、分割された録画と同じく番組の線（`program-timeline.ts`）が前半と続きを1本のシークバーに連結し、中断した間は空白になる（`split-recordings.md`）。予約の一覧は、続きのある予約を1番組1行に集約し、結果の文は「途中で途切れました（録画がない区間：約2分）。」（`mergeContinuations`）。
   - **通知**：番組の終了後に**鎖で1件**（§7.1）。前半の取り込みでは通知しない。
   - **時刻の追従**：自身で録画する予約は、30秒ごとに`programs.end_at`を取得し、早まっても延長されても、停止する時刻（終わりの3秒後）と`reservations.end_at`を合わせる。Bに予約がない`pending`／`waiting_epg`の予約も、同期で`programs`の時刻をコピーする（Bに予約があるときは`followScheduleTimes`が追従する）。追従の精度は番組情報の取り込み（10分ごと）まで。
8. **取り消し**（`DELETE /api/reservations/:id`）：行を`cancelled`にし、合図を送る。同期がBから`DELETE .../schedules/{programId}`する。録画中なら先に`DELETE .../recorders/{programId}`で停止する。停止した録画の録画できた分は5と同じく取り込む（`is_partial`。§14の決定6）。
9. **間際の予約を自分で録る**（§13.1の3）：
   - **きっかけ**：`POST /api/recording/schedules`（または7の「今すぐ録る」）が404で、番組が終了しておらず、開始まで60秒以内（放送中も含む）のとき。それより前は`waiting_epg`で待機し、開始の59秒前に同期が実行されるよう、遅延つきの合図（`reservation`キュー、jobIdは`reservation-near-start-<予約の番号>-<実行する時刻>`。開始が動くと実行する時刻も動き、待っている・動いている合図と同じIDは弾かれるため）を積んでおく。
   - **録り方**：coordinatorが、Bの局の受信`GET /api/services/{局のID}/stream?decode=1`を`X-Mirakurun-Priority`（予約の優先度1／2）つきで受信し、予約の`content_path`に書き込む（アダプタは`adapters/http-download.ts`の`downloadToFile`）。番組IDは不要なので、Bの番組情報に左右されない。受信は番組の開始の5秒前に開始し、終わりの3秒後に停止する。**番組の境目ではなく時刻で切る**ので、ファイルの前後に数秒の余りが生じる（Bの録画は番組の境目で切る）。
   - **状態**：最初のデータを書き込んだときに`recording`（`recording_started_at`、`external_id = 番組ID`）。受信を待機している間は`waiting_epg`のまま。画面の印と文言はBの予約録画と同じ。
   - **二重に録らない**：自身で録画している予約はcoordinatorのプロセスの中で記憶し、その間の同期はその予約をスキップする。録画している間にBの番組情報に番組が現れても、Bには登録しない。
   - **延長・短縮**：30秒ごとに`programs.end_at`を再取得し、延長されても早まっても追従する（10分ごとの取り込みがDBを更新した分まで。Bの`rescheduled`のような放送からの追従はない。7の時刻の追従）。
   - **終わり**：番組の終わりまで録画できたら、5の取り込み（`importRecording`）に渡す（予約は`finished`、変換を積む）。途中で受信が切断された（チューナーを奪われた、Bの再起動）ときは、放送が残っていれば7の続きを録画し、残っていなければ`interrupted`として録画できた分を取り込む。1バイトも録画できなかった（チューナーを確保できない）ときは、7と同じ印（`rescheduling`＋`start-recording-failed`）にする。次の同期が、放送中なら再試行し、終了していれば失敗にして通知する。
   - **workerの再起動**：受信も切断される。記憶は消失するので、次の同期が「`recording`なのにBに予約がない」と判断し、Bの再起動で中断した予約と同じく扱う（放送中なら7の続き、終了していれば`interrupted`として録画できた分を取り込む）。coordinatorを停止するとき（ロックを失ったとき）は、受信を自身で停止する。
   - **取り消し**：同期が受信を停止し、録画できた分を8と同じく取り込む。
   - **配置パターン**：B・保存先・coordinatorが録画サーバーにある構成（Miruneの録画の仕組みを使用するパターンのすべて）で同様に動作する。EDCB方式と追加の変換マシンは関わらない。
   - **あわせて行うこと**：(1) Bの`epg.programs-updated`でも予約の同期を早める。(2) 予約が`waiting_epg`になったときに番組情報の取り込みを1回積み、Bに渡すファイル（受ける印・写すファイル。`epg-sources.md` §2.2）をすぐ再生成する。
   - **取らなかった案**：Bの番組情報のジョブを10分ごとにする案（最悪で約10分待ち、期待を満たさない。録画サーバー自身のチューナーを電波ごとに1時間に6回開く）。mirakcの改造（ジョブを促すAPI）。Bの再起動で番組情報を読み込ませる案（ライブ視聴と録画が中断する）。

### 3.3 取り込み：`program_media`への載せ方

放送画質（DR）の実体の表`program_media`に、新しい値を追加する。

| 列・値 | 中身 |
| --- | --- |
| `kind = 'broadcast'`、新しい状態 **`recorded`** | 予約で録画したDRのファイル（archiveの保存先にある）。`copied`（残した番組のDRのコピー）に似るが、**録画そのもの**であり、ringにもmirakcの記録にも対応しない |
| 新しい列`origin text not null default 'timeshift'`（`timeshift`／`reservation`／`edcb`） | どの仕組みで録画したか。録画一覧の印「予約」、報告、自動削除の順番で使用する |
| 新しい列`reservation_id bigint null`（外部キーは設定しない。予約の表との循環を避ける。§0.1） | 取り込みの元の予約 |
| `mirakc_recorder`／`mirakc_record_id` | **null**（全録の記録ではない）。`program_media_broadcast_record_unique`はnullを除外するので影響しない |
| `storage_id`、`path`、`size_bytes`、`duration_ms`、`recorded_from`、`recorded_to`、`is_partial`、`expires_at`、`sha256`（省略可） | コピーしたDR（`copied`）と同じ意味で使用する。`duration_ms`は取り込み時点では`recorded_to − recorded_from`、変換の元の検査（ffprobe）の結果で登録（`registerConverted`）が確定した値に更新する（`retention.md` §6.2の7と同じ考え） |

状態の遷移：`recording_file → recorded → expired / deleted`（§16.2。`expired`／`deleted`は自動削除。`deleted_at`つき。削除の理由は変換済みと同じ`expired`／`deleted`を使用する。broadcastの状態のCHECKに含める）。

- **再生**：`getPlaybackSource`が`recorded`を`copied`と同じ`broadcast_copy`（archiveのファイルを読む）として返す。streamerは変更なし。`decideKeepCopyState`は`recorded`を「コピー済みの実体がある」と扱う（§3.4の「残す」）。
- **番組表・録画一覧・検索の状態の判定**（`lib/media-states.ts`、`guide-status.ts`）：`recorded`を「DRが残っている」に数える。録画中は「録画中」、予約済みで未開始は新しい印「予約」（§8.2）。
- **録画中の始めから再生**：録画の開始で`recording_file`の行を作成し、伸びるファイルの読み手で始めから再生できる（§16）。

### 3.4 変換・再生・残すへの載せ方

- **変換を積む**：予約で録画したDRは、**残す時間帯・全録のオン／オフに関わらず変換する**（予約は「録って見たい」意思表示のため）。`decideConversion`に入力`origin`を追加し、`reservation`／`edcb`なら`outside_hours`の判定をスキップする。画質・変換の設定・保持期間は従来どおり「ルール → ジャンル → 局の既定」（局の設定は全録していない局にもあるので使用できる）。優先度は`computePriority`のまま（残した番組0、ほかは古い順。DRの上書きの見込みはないので、上書きまでの時間による引き上げはない。予約のDRは上書きで消失しないので急がない）。
- **変換のペイロード**（`convertPayloadSchema`）：全録の記録は`recorder`・`recordId`で指定し（`source`なし）、予約で録画したDRは`recorder`・`recordId`を省略して **`source: { kind: 'file', storageId, storagePath, relPath, expectedSizeBytes }`** を渡す。encoderの段階1・2（準備・切り出し）は、`file`のときarchiveのファイルを作業領域`work/<mediaId>/src.ts`にコピーして大きさを照合する（切り出しの代わり。NFS越しでも同じ）。段階3以降は変更しない。追加の変換マシン（パターン5）はarchiveをNFSで共有している前提なので読み取りできる。`extracted.json`（取り出しの省略）も同じ形で使用できる。
- **変換済みの置き場**：`<保存先>/<局>/<yyyy>/<mm>/<番組ID>-r<予約の番号>.ts`（§0.1）。DRは`<保存先>/reserve/...`なので混在しない。
- **再生**：§3.3。DRと変換済みの両方があれば、DRが既定（放送画質が残っていればそれを再生する）。
- **残す**：予約で録画した番組で「残す」を選択すると、`insertKeep`が`decideKeepCopyState`でDRの実体を確認する。`recorded`があれば**コピーは要らない**なので`copied`（完了）にする（画面「DR（放送画質）も残しました」）。keep-copyのジョブは積まない。予約の`keepAfter`（§3.5、§4）は、取り込みの完了時に`insertKeep`（残す人はこのMiruneの行。`ensureHouseholdUser`）。
- **自動削除**（§6.2）：`recorded`のDRも自動削除の対象にする。残した番組は削除しない。
- **録画一覧**：再生できる実体があるので自動的に表示される（録画一覧に表示するのは予約で録画した番組と残した番組のみで、予約で録画した番組はこの範囲に含まれる）。行に印「予約」（`origin`）。分類の方法に「予約で録画した番組」の絞り込み（URLは`reserved=1`）を**足す**。
- **全録の番組か予約の番組かを、どの画面でも見分けられるようにする**。予約で録画した番組（チューナーで録画、EDCB）は、録画一覧の行・番組の詳細・再生画面の番組の情報・検索の結果に印「予約」を表示し、詳細と再生画面では「予約で録画」と表記する。全録の録画には印を付けない（通常の番組）。全録している局の番組を予約したもの（mode = `timeshift`）は全録の録画なので「予約」の印は付けず、放送後は残している番組の印（「残しています」）のみになる（予約の一覧では種類「全録から残す」として判別できる）。印の色は「残す」の緑と区別する（§8.1）。

### 3.5 全録している番組の予約

| 番組の状況 | 扱い | 理由 |
| --- | --- | --- |
| 局を全録していて、番組が放送前 | **mode = `timeshift`**：チューナーもBも使用しない。予約の行のみ作成する。放送が終わって全録の記録があれば、その時点で「残す」（`reservations/timeshift.ts`が`insertKeep`を呼ぶ。残す人はこのMiruneの行）。残すことで既存の仕組み（残す時間帯の外でも変換、優先度0、DRのコピー）を利用する。記録がないまま15分経過したら`timeshift-down`で失敗にする。画面には「この番組は全録で録画されます。放送が終了したら自動で残します。」 | 同じ番組を予約・視聴用チューナーでもう1本録画するのは、チューナーと容量の無駄。利用者が「予約」に求めるのは「確実に録れていて、消えないこと」で、全録ではそれが「残す」に当たる |
| 同上で、全録が停止している（`recording_down`の最中） | 登録は受け付ける（mode = `timeshift`）。番組の終了後に記録がなければ`failed`（理由「全録の録画が止まっていたため」）と通知。**全録が止まっているあいだも、予約・視聴用チューナーでは録らない** | 停止は通常は数分で復旧する。Bで代わりに録画する仕組みは、AとBの2つの実体の突き合わせが必要になる |
| 同上で、番組が録画中・放送中 | 予約ではなく「残す」をそのまま使用する（録画中でも選択できる）。「予約する」は表示しない | 全録では放送中の番組も録画できている |
| 全録していない局（BS・CS、全録を解除した地デジ、取り込んだだけの局） | **mode = `tuner`**：B（またはEDCB）で録画する | 本来の予約録画 |
| 全録していない局で、予約・視聴用チューナーがその種類を受けられない | 登録できない（409）。画面「BS・CSを受信できる予約・視聴用のチューナーがないため、この番組は予約できません。」 | 台数の検証（要件書「設定」1）と同じ基準 |
| 「録画する時間帯」（録画しない時間帯を設ける機能。未実装）で録画していない時間帯の番組 | 発生しない（全録は24時間）。実装するときは、その時間帯は「全録していない」と同じくmode = `tuner`にし、手放したチューナーとの競合はその機能の設計で決定する | その機能が未実装のため |

mode = `timeshift`の予約でも、`reservations`の行は作成する（一覧に表示され、取り消しできる。取り消すと「残す」にならないのみで、全録の録画は残る）。予約が付いた番組の番組表の印は「予約」（残したあとは「残す」）。

## 4. 毎回予約（シリーズ・キーワードの規則）

### 4.1 規則の形（`reservation_rules`）

規則はこのMiruneでひとつ（`docs/design/plain-server.md`）。`user_id`は持たない。マイグレーションは`0024_reservation_rules`。

| 列 | 中身 |
| --- | --- |
| `kind` | `series`（シリーズ。`series_id`）／`keyword`（`keyword`：検索と同じ正規化、`channel_id`（nullは全局）、`genre_lv1`（nullは全ジャンル）） |
| `keep_after` | 録画の完了時に自動で残す |
| `priority` | 予約の優先度（§5.3）。規則から作成する予約にコピーする |
| `enabled` | — |
| `created_at` | **作った時刻より前に始まる番組は対象にしない**（「毎回残す」「自動で残す」と同じ） |

- **展開**（coordinator `expandReservationRules`。番組情報の取り込みのあとと、規則の保存の合図で）：有効な規則ごとに、開始が`now + 15 分`以降で8日先まで（`rules.ts`の`HORIZON_MS`）の番組を検索し（シリーズは`programs.series_id`、キーワードは`search_text`への部分一致 ＋ 局 ＋ ジャンル）、有効な予約がなければ`reservations`に`rule_id`つきで作成する（§3.5のmodeの決定方法はそのまま）。同じ番組が2つの規則に該当しても予約は1つ（先の規則の`rule_id`）。
- **サブチャンネル**：地デジのサブチャンネルが主チャンネルと同じ番組を放送しているとき（番組表の`hasDistinctProgramming`の判定）、キーワードの規則は**主チャンネルだけ**を予約する（§14の決定8）。
- **規則の削除**（画面は「毎回予約をやめる」。無効にする操作は未実装）：その規則が作成した、まだ開始していない予約（`pending`／`waiting_epg`／`scheduled`／`rescheduling`）を取り消す。録画中・録画済みは保持する。
- **EDCBの自動予約（キーワード）は使わない**：Miruneが展開して1件ずつ送信する。Miruneの番組情報とEDCBのEPGがずれていても、Miruneが正になる。

### 4.2 「毎回残す」（既存）との関係

「毎回予約」と「毎回残す」は別の仕組みで、画面で出し分ける。全録している局のシリーズには「毎回残す」（`series_rules`）のみ、全録していない局のシリーズには「毎回予約」（`reservation_rules`）のみを表示する。キーワードの規則は「毎回予約」として1つの入口（検索の結果から）で作成し、該当した番組の局が全録ならmode = `timeshift`の予約（＝放送後に残す）、そうでなければチューナーで録画する。管理者の「番組ごとのルール」の「自動で残す」（`quality_rules.auto_keep`、このMirune全体、変換の設定も決定する）は、この出し分けに関わらない。

利用者から見ると、ボタンは局によってどちらか1つで、意味は「この番組の新しい回を、消えないようにしておく」で共通である。キーワードの規則が全録の局にも適用される点のみ、「毎回予約」の説明に「全録している局の番組は、全録の録画を自動で残します」と記載する。

`series_rules`を`reservation_rules`に統合して「毎回残す」を「毎回予約」にする形は取らない。仕組みは1つになるが、画面の言葉「毎回残す」（`ui-wording.md`）の変更と`series_rules`の移行が必要で、全録の局で「予約」と言うと「全録」と「予約」の区別が崩れる。

**シリーズの「毎回予約」は、局が全録していなければ出す**。あとで局を全録に追加したとき、その規則が作成する予約はmode = `timeshift`になる（自動で残す）ので、規則を再作成する必要はない。

## 5. チューナーの数の検証と重なりの知らせ方

### 5.1 数え方（`packages/shared/src/domain/reservation-plan.ts`、副作用なし）

入力：予約・視聴用のチューナー（`role = reserve`の`band`：gr／bs_cs／any）、mode = `tuner`でmirakc方式の有効な予約（`scheduled`／`pending`／`waiting_epg`／`recording`。時刻、局の`type`、`transport_group`、優先度）、必要なら追加しようとしている予約。

1. 各予約の占有区間 = `[start_at − 15 秒, end_at + 2 秒]`（準備と`--end-margin`）。
2. 同じ`transport_group`（同じ電波）で区間が重なる予約は**1本で数える**（mirakcがチューナーを共有する）。
3. 区間の端点ごとに、そのとき必要な本数を帯別に数える：地デジの電波の数`g`、BS・CSの電波の数`b`。充足する条件は`g ≤ gr + any`、`b ≤ bsCs + any`、`g + b ≤ gr + bsCs + any`（`any`を両方に使用できるが1本は1本）。
4. 不足する端点があれば、そのとき重なっている予約を`conflicts`として返す（追加しようとしている予約を含むときは、その予約の結果が「足りない」）。**どの予約が失敗するか**は、優先度が低いもの、同じ優先度なら**あとから始まるもの**（mirakcは先にチューナーを確保した側が保持し続け、同じ優先度では奪えない）。

ライブ視聴と番組情報の収集（毎時41分）はこの計算に**入れない**。どちらも予約録画より低い優先度にして、録画が開始すれば奪われる側にする（§5.3）。

### 5.2 知らせる時機

| とき | 知らせ方 |
| --- | --- |
| 登録の時点（web） | 409と`conflicts`。画面の確認「この時間帯はチューナーが足りません。重なる予約：○○（11/12（木）21:00）。このまま予約すると、どちらかが録画できません。」→「それでも予約する」「やめる」。登録したら`conflict = true` |
| 規則の展開（coordinator） | 作成した予約のチューナーが不足すれば`conflict = true`にして、通知`reservation_conflict`（予約ごとに1回。同期のたびの再計算（`conflicts.ts`）が通知する。§0.2） |
| 時刻の変更（`rescheduled`）、チューナーの割り当ての変更（設定の保存）、予約の取り消し | 全予約を再計算し、`conflict`が立った予約には通知し、解消した予約は印を解除する（通知しない） |
| 一覧・番組表・詳細 | `conflict`の予約に印「チューナー不足」と説明「同じ時間帯の予約が多いため、この予約は録画できない見込みです。」。番組表のマスは赤の枠と赤の印（`guide.md` §10.3） |
| 予約する前（詳細のカード・帯） | 番組を選択した時点で登録と同じ判定を登録せずに行い（`previewReservation`）、不足すれば「予約する」の上に注意の箱。受信できるチューナーがないなどは、ボタンの代わりに理由（`guide.md` §10.2） |
| 設定「チューナー」の欄 | 既存の「予約録画と視聴：地デジ：同時に1番組まで」の文に、予約があれば「今後7日で、同時に録画する予約が最大2番組あります。」を添える（任意。未実装） |

### 5.3 優先度（予約・ライブ視聴・番組情報の収集の順）

mirakcの取り合いは「厳密に高い優先度だけが奪える」（§1.1）。Web APIのヘッダは負の値を0に丸める。番組情報の収集は −1。

| 利用者 | 優先度 | 結果 |
| --- | --- | --- |
| 予約録画（ふつう） | **1** | 視聴中（0）のチューナーを奪って録画する。予約どうし（同じ値）は先に確保した側が勝つ |
| 予約録画（「優先」を付けた予約） | **2** | ふつうの予約を奪う。重なりの計算で「録画できる側」になる |
| ライブ視聴、局ロゴの収集（B経由） | 0 | 予約録画が開始すると切断される。再生画面は「予約録画が始まったため、視聴を終了しました。」と表示する（ライブ視聴の設計で記述する） |
| 番組情報の収集 | −1（mirakcの既定） | すべてに負ける |

全録（A）は別のmirakcなので関係しない（§14の決定4）。「優先」を付ける操作は未実装（`priority`の列はあり、すべて既定の1。§0.2）。

## 6. 保存先と自動削除

### 6.1 置き場（性能で決める：DBとDockerはSSD、録画はHDD）

| もの | 置き場 | 備考 |
| --- | --- | --- |
| 予約の表、規則、`schedules.json`（Bの状態ディレクトリ`MIRUNE_DATA_DIR/mirakc-b`） | SSD | 小さい |
| 予約で録画するDRのファイル | **変換済みの保存先（archive、HDD）** の`<保存先>/reserve/<局>/<yyyy>/<mm>/<番組 ID>.ts`。登録の時点で空きが最大の有効なarchiveを選択する（`createReservation`）。開始の前の保存先の入れ替えは下の段落 | 全録の録画先（ring）には配置しない：ringは局ごとの固定ファイルで、Bの書き込みで変換・再生の読み出しと重なる。archiveなら残す・自動削除・容量の表示（`storages.used_bytes`）の仕組みがそのまま使用できる |
| 変換済み | archive | — |
| 変換の作業領域 | `work/`（ローカル） | ファイルからのコピーも同じ |

開始の前の保存先の入れ替えは行わず、登録の時点で選択した保存先のまま録画する。開始の1時間前の同期で、選んだ保存先が無効になっている・空きが番組の見込み（7.5GB/時 × 長さ）を下回っていれば別の保存先でBに登録し直す（`DELETE` → `POST`）形を実装するかは未決。

容量の見積もり（設定画面の「全録に必要な容量」）には予約の分を含めない（予約の数が確定していないため）。保存先の空きの表示には反映される。

### 6.2 自動削除

予約で録画したDR（`recorded`）の`expires_at`は`recorded_to + その局の ring_days`（DRの期間。既定約2日。§14の決定3）とする。全録のDRと同じ「DR（放送画質）は約2日」の説明になる。変換済みは局の保持期間（既定2週間）保持される。同じ予約の変換済みが作成されるまでは期限を適用しない（`loadCandidates`で`expiresAt`をnullにする）。変換が2日以内に終了しなければ（まれ）、`overwrite_risk`と同じ通知を送信する。

取らなかった案：変換が`ready`になったら次の自動削除で削除する（DRで視聴できる期間がほぼない）、局の保持期間まで残す（DRが長期間残り、約7.5GB/時 × 番組の数だけ容量を使用する）。

共通：残した番組（`keeps`）は削除しない。空き容量のための削除では、`copied`と同じく**変換済みより先に**DRを削除する（`planRetention`の候補に`recorded`を追加するのみ）。実行の安全策（保存先と`MIRUNE_ARCHIVE_ROOT`の下の通常ファイルのみ、行をロックして`keeps`を再読み込みする）は自動削除全体と同じ。削除した行は`expired`／`deleted`（`deleted_at`つき）。

### 6.2.1 手での削除

番組の削除は自動削除のみとする決まりの例外である。**予約で録った番組（`program_media.origin = 'reservation'`）だけ**、手動で削除できる。全録の番組（`timeshift`）は自動削除のみ。EDCBに送信した予約（`edcb`）は、Miruneの置き場にファイルを持たないので対象にしない。

| 項目 | 決めたこと |
| --- | --- |
| 何を削除するか | 番組ごとに、予約で録画したDR（`recorded`）と変換済み（`ready`）を一括で。どちらか一方のみの削除は実装しない。全録の実体（同じ番組がリングにも残っているとき）には触れない |
| 削除できない | 録画中（予約が`recording`、または実体が`recording`）。APIは409`recording`。画面はボタンを表示しない |
| 変換の途中 | 変換待ち・切り出し・変換・検証の変換済みは、先に取り消す（行を`cancelled`にし、`jobs`も取り消し、既存の`cancelStaleConverts`でキューのジョブを除去し、停止の合図を送る） |
| 残している番組 | 削除できる。削除したあと、予約で録画した実体をすべて削除できていれば`keeps`の行も削除する（残すのをやめる）。削除できなかったものがあれば残す |
| 行の状態 | 自動削除と同じ。`deleted`（`deleted_at`つき）。`storages.used_bytes`から減算する。番組・視聴の位置・CM解析の行はそのまま（自動削除で削除したときと同じ） |

流れ（`DELETE /api/programs/:programId/recordings`）：

1. web：`judgeManualDelete`（`packages/shared/src/domain/manual-delete.ts`、副作用なし）で判定する。実体がない・すでにない番組は404、全録の番組は409`not_reserved`、録画中は409`recording`。
2. web：`retention`キューに`{ mode: 'delete-reserved', programId }`を積む（jobId `delete-reserved-<番組 ID>`）。積めなければ502。**webからファイルを直接消さない。**
3. coordinator（`delete-reserved.ts`）：同じ判定をもう一度行い、変換の途中を取り消し、変換済み → DRの順に`deleteConverted(reason: 'manual')`で削除する。`deleteConverted`は自動削除と同じ安全策（行を`FOR UPDATE`でロックして再読み込みする、保存先が`archive`、保存先と`MIRUNE_ARCHIVE_ROOT`の両方の下の通常ファイルのみ、シンボリックリンク拒否、先にすべての場所を確認する）を適用する。手動での削除のときは、`origin = 'reservation'`でなければ行をロックしたあとにも拒否する。保存先の外などで削除できなければ何も削除せず、`retention_path_rejected`を通知する。
4. web：実体が残っていないことを最長10秒、250ミリ秒おきに確認し、削除されていれば200`{ deleted: true }`、待機時間内に確認できなければ202`{ deleted: false }`（受け付けたのみ。画面は「削除を受け付けました。…」と表示して再読み込みする）。

画面：「削除する」ボタン（`DeleteReservedButton`）を、番組の詳細のカード（番組表・録画一覧・検索）、再生画面の番組名の欄の操作の並びに、予約で録画した番組にのみ配置する。「残す」と同じ枠の、文字を一段薄くした副ボタン。選択すると確認の枠（`ConfirmDialog`）：見出し「この番組を削除しますか？」、本文「DR（放送画質）と変換済みの番組を削除します。削除すると元に戻せません。」（残している番組は「この番組は残しています。削除すると、残すのもやめます。」を追加する）、ボタン「削除する」「やめる」。削除のあとは、詳細のカードを閉じて再読み込みする（録画一覧から削除される）。再生画面からは戻り先（録画一覧など）へ移動する。

### 6.3 Bの設定の反映と予約録画

Bの設定は、局の取り込みやチューナーの割り当てで変更される。再起動で録画中の予約が中断するので、`mirakc-config`のBの`apply`は、**`GET /api/recording/recorders`が空で、かつ15分以内に始まる予約がないとき**に行い、そうでなければ5分後に延期する（最長で次のメンテナンス時刻まで）。

延期の判定と処理（`apps/worker/src/roles/coordinator/mirakc-config.ts`の`findReserveBusy`と`deferForReservations`）：
- 延期する条件は、次のいずれか。(1) Miruneの予約（Bで録画するもの。`backend = mirakc`）が録画中（`recording`）。(2) Miruneの予約（`mode = tuner`、`backend = mirakc`）で、15分以内に開始する、または開始していて終了していないもの（`pending`・`waiting_epg`・`scheduled`・`rescheduling`）。(3) Bの`recording/recorders`に録画中の予約がある（Miruneの予約の外で開始した録画も停止しない。Bが応答しないときは確認しない）。EDCBに送信した予約は確認しない。
- 確認する時点は、動作中の設定と同じ中身で「入れ替えずに反映済みにする」判定のあと（入れ替えないなら再起動しないので延期しない）。Aの版は延期しない。
- 延期するとき、版の`scheduled_at`を次に確認する時刻（予約録画の終わりの見込み。不明なら5分後。どちらも最初に延期した時刻の次のメンテナンス時刻を越えない）にする。`error`に「予約録画中のため、録画が終わってから反映します。」を設定し、`mirakc-config`キューに別のIDで積み直す（ペイロードの`deferredSince`が最初に延期した時刻）。版は`pending`のまま。反映すると`error`は消去される。
- 最初に延期した時刻の次のメンテナンス時刻を過ぎたら、予約録画があっても反映する（予約が続いて、いつまでも反映されないのを避ける）。
- 画面：設定の「予約録画」（録画と全録の設定）の「反映の記録」に、「予約・視聴の設定：反映待ち　（日時）に保存。予約録画中のため、録画が終わってから反映します。」と表示される（延期している間は、反映の時刻は表示しない）。保存時の確認の文には、重なる予約録画の具体的な時刻を表示する（`packages/shared/src/domain/reserve-overlap.ts`の`findReserveOverlap`と`reserveOverlapText`）。延期する条件の定数（15分、状態）はworkerと共通である。反映の時刻（「今すぐ」は現在時刻、「メンテナンス時刻に反映」はその時刻）に、Bで録画するMiruneの予約が録画中、または15分以内に開始する（開始していて終了していない）なら、最初の1件を「11/12（木）21:00からの予約録画と重なるため、録画が終わってから反映します。」（「今すぐ」の反映で録画中なら「…からの予約録画を録画中のため、…」。メンテナンス時刻の反映は、その時刻に録画中でも「重なるため」と表記する）と表示する。重ならないときは通常の文。予約の抽出は`loadReserveWindows`（`apps/web/src/lib/reservations.ts`）で行い、設定画面の読み込みと保存前の確認（サーバーの見積もり）が`ApplyImpact.reserveWindows`として受け渡す。Bのrecorders APIの録画（Miruneの予約の外）とEDCBに送信する予約は確認しない。Aの反映はBに関係しないので変更しない。

**更新のコマンドがBの設定を流すとき**：`update.sh`の`admin mirakc generate --target b --reload-if-changed`は、設定画面の保存と同じ方法で延期する。再作成したBの設定が反映中と異なり、上の延期する条件（`findReserveBusy`）に該当するときは、合図を設定せずに版を`pending`で積み、coordinatorの`mirakc-config`が録画の終わりの見込み（最長で次のメンテナンス時刻）に反映する。更新のコマンドの画面には「予約録画中のため、予約・視聴用の設定は録画が終わってから反映します。」と表示し、更新は停止せずに続行する。延期しないとき（予約録画がない）はすぐ反映する。

**更新のコマンドがBそのものを入れ替えるとき**：Bのイメージは、`deploy/mirakc/`の中身の指紋（sha256）をラベル`mirune.build-hash`に持つ（composeのbuild引数`MIRUNE_BUILD_HASH`。インストーラーのbuildも同じ指紋を付与する）。`update.sh`は、動作中のBのラベルと現在の指紋が同じで、定義（config-hash）も同じなら、Bを入れ替えない。ビルドの作り置きの整理でイメージIDが変更されても、中身が同じなら中断しない。ラベルがない古いイメージは「違う」として扱う（初回のみ入れ替える）。異なるときは、管理コマンド`mirakc reserve-busy`（`findReserveBusy`と同じ条件。`busy=yes`か`busy=no`）で予約録画中かを確認し、録画中（確認できないときを含む）なら入れ替えを次の更新に回し、古いまま動作させる。ほかの更新は続行し、Bの設定の再作成（上の段落）も実行する。最後に「予約録画中のため、予約・視聴の仕組みは入れ替えませんでした。録画が終わってから、もう一度更新のコマンドを実行してください。」と表示する。AとBは同じDockerfile・同じタグのため、Bをbuildの対象から除外しても、Aのbuildが同じ中身を再作成する（入れ替えはupのみを見送る）。

## 7. 失敗・取りこぼしの知らせ、報告

### 7.1 通知（`raiseNotification`、既存の仕組み）

| 種類 | いつ | 本文（ですます調。「何が起きたか → 影響 → 確認してほしいこと」） |
| --- | --- | --- |
| `reservation_failed`（error） | 録画の開始・途中の失敗（§3.2の5・6） | 「予約した『○○』（11/12（木）21:00 ○○テレビ）を録画できませんでした。チューナーを使えなかったためです。予約の一覧で、同じ時間帯の予約を確認してください。」 |
| `reservation_conflict`（warning） | 新しい重なり（§5.2） | 「11/12（木）21:00に予約が3本重なり、チューナーが足りません。『○○』は録画できない見込みです。」 |
| `reservation_not_registered`（warning） | 開始30分前になってもBに登録できない（EPGにない、Bが応答しない） | 「予約した『○○』を予約録画に登録できていません。番組情報の反映待ちです。開始の時刻までに反映されないときも、時刻どおりに録画を始めます。」（BのEPGにない番組は、開始の間際にMirune自身が録画する。§3.2の9。この番組を受信できる予約・視聴用のチューナーがないときは、2文目からを「この番組を受信できる予約・視聴用のチューナーがありません。このままでは録画されません。」にする） |
| `reservation_partial`（info） | 録画できた長さが番組の90% 未満 | 「『○○』は途中までしか録画できませんでした（18分／30分）。」 |
| `reservation_partial`（info） | 放送中に録画が中断し、続きを録画できた（§3.2の7。鎖の最後の予約が終わったとき、鎖で1件。鍵`reservation_resume_end:<元の予約の番号>`） | 「予約した『○○』（11/12（木）21:00 ○○テレビ）は、録画が途中で途切れました。続きは録画しましたが、途切れた間（約2分）は録画できていません。録画一覧から再生できます。」 |
| `reservation_failed`（error） | 放送中に録画が中断し、続きを録画できなかった（同上） | 「予約した『○○』（11/12（木）21:00 ○○テレビ）は、録画が途中で途切れ、続きを録画できませんでした。録画できた分は録画一覧から再生できます。」 |
| `reservation_backend_down`（error） | 予約がある状態で、B（またはEDCB）に10分以上接続できない | Bは`host_down`の本文（「予約録画とライブ視聴ができないおそれがあります」）がすでにある。EDCB用に同じ形で追加する。**まだ作っていない**（種類の名前のみ`domain/notifications.ts`にあり、通知する処理はない） |

鍵は予約ごと（`reservation_failed:<id>`など、`once`）。クールダウンは既存の30分。

### 7.2 録画の報告との関係

`report recording`（`recording-report.md`）は全録の記録の切れ目を数えるもので、予約は対象外。予約の結果は管理コマンド **`report reservations --from --to`** を別に追加し、期間内の予約の数、成功・途中まで・失敗（理由別）・取り消し、チューナー不足で失敗した数をMarkdownで出力する。`report reservations`は未実装。

### 7.3 coordinatorが止まっていたときの取り込み

- 起動時に`syncReservations`を1回呼ぶ。Bの一覧（15時間は保持される）から`finished`／`failed`を抽出して取り込む。
- 15時間を超えて停止していたとき：Bの一覧にもう予約がない。**archiveの`reserve/`を走査**し（`sweepReserveFiles`。維持の時刻にも1回）、まだ実体（`program_media`）に関連付けられていないファイルを、予約の行（`content_path`）から検索して取り込む（終了した予約のみ。有効な予約は同期に任せる）。予約の行がないファイルは取り込まず、警告のログ（§0.2）。

## 8. 画面

画面は、既存の部品（`GuideDetail`、`KeepButton`、`AlwaysKeepButton`、`ProgramRow`、`SeriesCard`、`Badge`、`LinkButton`）と`tv-mode.md`の決まりに沿う。画面の言葉は §8.5。

### 8.1 置き場所

| 画面 | 足すもの |
| --- | --- |
| 番組表・検索の詳細のカード（`GuideDetail`） | 放送前の番組に主ボタン「**予約する**」（録画がないので「再生する」の位置）。全録の局なら選択したあとの文「この番組は全録で録画されます。放送が終了したら自動で残します。」、ほかの局なら「11/12（木）21:00から録画します。」。予約済みなら「予約を取り消す」と状態の文（「予約しています」「チューナーが足りないため、録画できない見込みです」）。シリーズがあれば「**毎回予約**」（全録していない局のみ。全録の局は「毎回残す」） |
| 番組表のマス | 予約済みの番組に、内側の青の枠と塗りの印「予約」（毎回予約の規則から作成した予約は「毎回予約」）。「チューナー不足」は赤の枠と、注意の記号つきの赤の印。登録待ちは青の破線（`guide.md` §10.3） |
| 検索の結果 | 各行の「詳細」から同じカード。結果の上に「**この条件で毎回予約**」（語・局・ジャンルをキーワードの規則にする。語が空なら表示しない） |
| 再生画面（`WatchCard`） | 変更なし（放送前の番組は再生画面を開けない）。予約で録画した番組には番組名の欄に「予約で録画した番組」の1行 |
| **予約の一覧**`/reservations`（新しい画面） | 上：見出し「予約」、件数、「毎回予約の一覧」への入口。区画「これからの予約」（日付ごとに集約し、行は 日時・局・番組名・種類の印（「チューナーで録画」「全録から残す」）・状態の印（「予約済み」「録画中」「チューナー不足」「登録待ち」）・「取り消す」）。区画「録画できなかった予約」（7日分：失敗と、一部のみ録画できたものを理由の文つきで表示する。一部のみのものは「再生する」で録画できた分を視聴できる。正常に録画できたものと取り消しは表示しない）。PCは表、スマホは`ProgramRow`と同じカードの並び。これからの予約の番組名を押すと、予約の画面の上に番組の詳細のカード（`GuideDetail`）を開く（`/reservations?program=<番号>`。番組表・検索と同じ形。閉じると`program`だけを外して予約の一覧に戻る） |
| **毎回予約の一覧**`/reservations/rules` | `SeriesCard`と同じ形で1件1枚：条件（シリーズ名／キーワード＋局＋ジャンル）、「今後7日で当たる番組：3本」（規則から作成した有効な予約の数。§0.2）、「毎回予約をやめる」。規則はこのMiruneでひとつで、人ごとに区別しない（「放送後に残す」「優先」を付ける操作は未実装） |
| メニュー（`nav.ts`） | 「予約」がある。スマホは下のタブの右端のユーザーのメニューから開く（`users.md` §21、§14の決定7） |
| ホーム | 入口のタイルに「予約」（`home.md`）。**まだ作っていない** |
| 設定「予約録画」（新しい区画。「全録」の区画の次） | 録り方（「この録画サーバーで録画する」「EDCBに送る」）、EDCBの接続先と確認のボタン（§9）、DRの扱い（決定3の値）、「優先」の既定、予約の保存先の説明。**まだ作っていない**。実装するときは管理者のみが編集する（`docs/design/users.md` §20） |

### 8.2 状態の印（`lib/reservation-messages.ts`、副作用なし、単体テストつき）

| 印 | 条件 |
| --- | --- |
| 予約 | 有効な予約があり、録画が始まっていない（`pending`／`scheduled`／`waiting_epg`／`rescheduling`） |
| 登録待ち | `waiting_epg`（番組情報の反映を待っている）。文「予約録画のソフトへの番組情報の反映待ちです。」 |
| チューナー不足 | `conflict = true` |
| 録画中 | `recording`（番組表の既存の「録画中」と同じ） |
| 予約で録画 | `recorded`のDRがある（録画一覧の行、詳細） |
| 録画できませんでした | `failed`（理由の文は §3.2の5） |

### 8.3 レスポンシブとテレビモード

- 通常モード：一覧はPCで表（日時・局・番組名・種類・状態・操作）、スマホで1行1カード（`ProgramRow`の流儀）。日付の区切りは録画一覧の「日付」の分類と同じ見た目。
- テレビモード：色ボタンに「予約する」を割り当てるか（`tv-mode.md` §3.8の表）は未決。

### 8.4 API

| メソッドとパス | 中身 |
| --- | --- |
| `GET /api/reservations` | 予約の一覧（これからの予約と、録画できなかった予約）。絞り込みの引数はない |
| `POST /api/reservations` | `{ programId, keepAfter?, force? }` → 201 `{ id, mode, startAt, conflict }`／404 `not_found`／409 `ended`／`airing`／`already_reserved`／`no_backend`／`no_reserve_tuner`／`no_archive`／`conflict`（`conflicts: [{ id, programName, channelName, startAt }]`つき。`force`なしのとき）。登録したら同期の合図を送る |
| `DELETE /api/reservations/:id` | 取り消し → 200 `{ cancelled: true }`／404 `not_found`／409 `already_done`（終了した予約）。録画中なら録画を停止し、録画できた分は保持される |
| `GET /api/programs/:programId/reservation` | 詳細のカード用（状態・種類・重なり）。番組がなければ404 |
| `PUT`・`DELETE /api/programs/:programId/always-reserve` | 番組のシリーズの「毎回予約」を付ける・やめる。`PUT`は200 `{ alwaysReserve: true, ruleId, name }`／404 `not_found`／409 `no_series`、`DELETE`は200 `{ alwaysReserve: false }`（まだ開始していない予約を取り消す） |
| `GET /api/reservations/rules` | 毎回予約の規則の一覧 |
| `POST /api/reservations/rules` | キーワードの規則を作成する（検索の「この条件で毎回予約」）。`{ keyword, channelId?, genreLv1? }` → 201 `{ ruleId }`（同じ条件の規則があれば200でその`ruleId`）／409 `empty`。保存で展開の合図 |
| `DELETE /api/reservations/rules/:id` | 毎回予約をやめる（規則を削除し、まだ開始していない予約を取り消す）→ 200 `{ deleted: true }`。なくても成功 |

- 誰でも呼び出しできる（予約も規則もこのMiruneでひとつ。予約した人・作成した人は保持しない）。別のサイトからの要求の拒否（`Sec-Fetch-Site`）などの入口の防御は、Next.jsのProxy（`apps/web/src/proxy.ts`）で一括して行う（`docs/design/plain-server.md` §8）。ルートごとの利用者の確認はない。
- 未実装のもの：`GET /api/reservations`の`from`・`to`・`status`、`POST /api/reservations`の`priority`、規則の`PUT /api/reservations/rules/:id`、`GET /api/reservations/rules/:id/matches`（該当する番組は一覧の応答に含める）、`GET/PUT /api/settings/reservation`、`POST /api/settings/reservation/edcb/test`。
- 手動での削除は`DELETE /api/programs/:programId/recordings`（§6.2.1）。

### 8.5 画面の言葉（`ui-wording.md` §4の追補）

| 用語 | 使い方 | 言い換えない |
| --- | --- | --- |
| 予約／予約する／予約を取り消す | 全録とは別に、番組を録画する約束。ボタンは「予約する」「予約を取り消す」、印は「予約」。全録している局の番組の予約は「放送が終了したら自動で残します」と説明する | 録画予約、タイマー、スケジュール、レコード |
| 毎回予約／毎回予約をやめる | シリーズまたはキーワードに当たる番組を毎回予約する規則（規則も録画もこのMiruneでひとつ）。全録している局のシリーズには表示せず、「毎回残す」を使用する。一覧の画面は「毎回予約の一覧」 | 自動予約、おまかせ予約、キーワード予約、シリーズ予約 |
| チューナーで録画／全録から残す | 予約の種類。前者は予約・視聴用チューナーで録画し、後者は全録の録画を放送後に残す | mode、tuner、timeshift |
| チューナー不足 | 同じ時間帯の予約が多く、録画できない見込みの印。説明「同じ時間帯の予約が多いため、この予約は録画できない見込みです。」 | 競合、コンフリクト、重複 |
| 登録待ち | 予約を録画の仕組みに登録できていない状態。説明「予約録画のソフトへの番組情報の反映待ちです。」 | EPG待ち、同期待ち |
| 録画の仕組み | mirakc BやEDCBを指す言い方（既存の「予約録画を起動できませんでした」と同じ） | mirakc、EpgTimer、バックエンド |
| 優先 | 予約に付ける印。「同じ時間帯にチューナーが足りないとき、この予約を先に録画します。」 | 優先度の数、priority |
| 予約で録画した番組 | 予約の録画のDR。録画一覧の印は「予約」 | 予約録画ファイル、録画済み |
| EDCB | 製品名なので画面に表示してよい（Mirakurunと同じ扱い）。「EDCBに送る」「EDCBの接続先」。EpgTimerSrv、CtrlCmd、ポート番号の欄以外の内部名は表示しない | EpgTimer、EpgTimerSrv、CtrlCmd |
| 途中まで録画 | 番組の長さに満たなかった録画。「途中までしか録画できませんでした（18分／30分）。」 | partial、欠け |

## 9. 録り方B：予約をEDCBに送る（配置パターン3）

EDCBに送る方式は**まだ作っていない**（アダプタ、設定「予約録画」、`channels.transport_stream_id`、`keepCopySources`の`file`もない）。この節は実装するときの設計案である。

### 9.1 対応範囲

| | 中身 |
| --- | --- |
| できる | 1回の予約の追加・変更（時刻の追従はEDCBが行う）・削除。毎回予約（Miruneが展開して1件ずつ送信する）。予約の一覧の状態（EDCBの予約一覧を定期に取得する）。録画の結果（録画済み一覧）。録画ファイルが録画サーバーから読み取りできるなら、変換・再生・残すの対象にする |
| Miruneではできない | **チューナーの数の検証**（EDCBのチューナーと他の予約をMiruneは把握していない。EDCBの予約一覧が返す重なりの情報を表示に使用できるかは未確認）。録画中の始めから再生。EDCBの録画ファイルの自動削除（**MiruneはEDCBのファイルを消さない**）。EDCB側の録画の設定（フォルダ、ファイル名、録画後のバッチ）はEDCB側で決定する |
| 前提 | EpgTimerSrvで「ネットワーク接続を許可する」が有効で、録画サーバーからTCPで到達できること（TailscaleまたはLAN。インターネットには公開しない）。録画ファイルを取り込むには、EDCBの録画フォルダを録画サーバーに**読み取り専用でマウント**（SMB／NFS）し、Windowsのパスの先頭とマウント先の対応を設定すること |

### 9.2 流れ

1. 設定「予約録画」で「EDCBに送る」を選択し、接続先（ホストとポート）を入力し、「接続を確認」（`sendEnumService`が返ること）。パスの対応（例：`D:\Rec\` → `/srv/mirune/edcb-rec/`）は任意。
2. 登録：`POST /api/reservations`は同じ。coordinatorの同期がCtrlCmdで`sendAddReserve`：ONID・SID・EIDは番組IDから、**TSIDはEDCBのサービス一覧をONID＋SIDで引いて**設定する（起動時と1日1回取得し、`channels.transport_stream_id`（新しい列、null可）に記録する）。番組名・開始・長さは`programs`から。録画設定はEDCBの既定（プリセット0）。コメント欄に`mirune:<予約の番号>`。戻りの予約IDを`external_id`に保存する。
3. 状態：`sendEnumReserve`を5分ごと（と`sendGetNotifySrvInfo`のロングポーリングで変化があったとき）に取得し、時刻の変化を`reservations`に反映する。EDCBの予約一覧の重なりの項目（チューナー不足の判定）が取得できれば`conflict`に反映する（§13）。
4. 取り消し：`sendDelReserve`。EDCB側で削除された予約は`cancelled`（理由「EDCBで取り消されました」）。
5. 結果：`sendEnumRecInfoBasic`を10分ごとに取得し、ONID・TSID・SID・EIDと開始時刻で予約と突き合わせる。成功なら`finished`、`recFilePath`をパスの対応で録画サーバーのパスに変換し、ファイルがあれば`program_media`に`origin = 'edcb'`、`status = 'recorded'`、`storage_id = null`、`path = マウント先の絶対パス`（**保存先の外のファイル**）で取り込む。ファイルが読み取れなければ予約は`finished`のまま、実体は作成しない（一覧に「EDCBで録画しました（ファイルは読めません）」）。
6. 変換：ペイロードの`source.kind = 'file'`にマウント先のパスを渡す（保存先なし）。変換済みはarchiveに配置する。
7. 残す：DRがマウント先（Miruneの保存先の外）にあるので、「残す」のDRは**keep-copyでファイルからarchiveへコピー**する（`keepCopySources`に`file`を追加する）。コピーしなければEDCB側で削除されたときにDRが失われる。
8. 自動削除：`origin = 'edcb'`の`recorded`は**候補にしない**（Miruneのファイルではない）。EDCB側で削除されたファイルは、再生の`source_unavailable`と、維持の時刻の存在確認で`overwritten`相当（`deleted_at`）にする。

### 9.3 アダプタ

`apps/worker/src/adapters/edcb/ctrl-cmd.ts`（TCP、フレーム、UTF-16LE、SYSTEMTIME、構造体の読み書き）、`edcb/commands.ts`（使用するコマンドのみ：予約の列挙・追加・変更・削除、サービスの列挙、録画済みの列挙、ファイルパス、通知の状態）。コマンド番号と構造体の形はKonomiTVの実装とEDCBの`CtrlCmdDef.h`で確認してから実装する（§13）。接続は1コマンド1接続（EpgTimerNWと同じ方式）。

## 10. データモデル（既存のスキーマに合わせる）

マイグレーションは`0023_reservations.sql`（`reservations`と`program_media`の変更）と`0024_reservation_rules.sql`（`reservation_rules`と`reservations.rule_id`）。列挙は`text`＋CHECK（`docs/design/skeleton.md` §3.1の決まり）。実装していないものは「未実装」と記載した。

| 表 | 列 | 制約・索引 |
| --- | --- | --- |
| **`reservations`**（新） | `id`、`program_id → programs`、`channel_id → channels`、`rule_id → reservation_rules null`（0024）、`mode text`（`tuner`／`timeshift`）、`backend text`（`mirakc`／`edcb`／`none`（timeshift））、`status text`（`pending`／`waiting_epg`／`scheduled`／`rescheduling`／`recording`／`finished`／`failed`／`cancelled`／`expired`）、`conflict bool`、`priority smallint`（1／2。既定1）、`keep_after bool`、`start_at`／`end_at`（予約時点と追従後の番組の時刻のコピー。一覧と重なりの計算に使用する）、`storage_id → storages null`、`content_path text null`（basedirからの相対）、`external_id text null`（mirakcは番組ID、EDCBは予約ID）、`failed_reason text null`、`recording_started_at`（録画の開始時刻。取り込みのときの`recorded_from`に使用する）、`media_id bigint null`（取り込んだDR。外部キーなし）、`synced_at`、`created_at`、`updated_at`。予約はこのMiruneでひとつなので`user_id`は持たない | `unique(program_id) where status not in ('cancelled','failed','expired')`（部分索引）、`index(start_at)`、`index(status)`、`index(program_id)`、`index(rule_id)` |
| **`reservation_rules`**（新） | `id`、`kind text`（`series`／`keyword`）、`series_id → series null`、`keyword text null`（正規化済み）、`channel_id → channels null`、`genre_lv1 smallint null`、`keep_after bool`、`priority smallint`、`enabled bool`、`created_at`、`updated_at`。規則はこのMiruneでひとつなので`user_id`は持たない | `unique(series_id) where kind = 'series'`、`check((kind = 'series') = (series_id is not null))`、`check((kind = 'keyword') = (keyword is not null))`、`check(priority between 1 and 2)` |
| `program_media`（変更） | `origin text not null default 'timeshift'`（`timeshift`／`reservation`／`edcb`）、`reservation_id bigint null`（外部キーなし）。broadcastの状態に`recorded`を追加し、削除の理由として`expired`／`deleted`もbroadcastで許す（CHECKを書き換え） | `index(reservation_id)` |
| `channels`（変更） | `transport_stream_id int null`（EDCB用。EDCBのサービス一覧から設定する）。**未実装**（EDCBの方式と一緒に実装する） | — |
| `settings`（キー） | `reservation.backend`（`mirakc`、既定）、`reservation.default_priority`（1）、`reservation.dr_expiry`（`ring_days`／`after_convert`／`retention`。決定3）、`reservation.edcb.host`、`reservation.edcb.port`（4510）、`reservation.edcb.path_map`（`[{ from, to }]`）、`reservation.edcb.poll_minutes`（10）。**未実装**（設定「予約録画」と一緒に実装する。現在は録り方はmirakc、DRの期限は §6.2で固定） | `domain/settings.ts`にzodで追加する |
| `notifications.kind` | §7.1の5種類を`domain/notifications.ts`の見出しにある（`reservation_backend_down`は名前のみで、通知する処理は未実装） | — |
| `jobs.kind` | 変更しない（変換は`convert`、コピーは`keep_copy`） | — |

キューとペイロード（`shared/queue`）：

- 新しいキュー **`reservation`**（合図。`signalJobOptions`）：`{ action: 'sync' | 'expand-rules' | 'sweep' }`。定期は`sync` 5分ごと、`sweep`（§7.3）を維持の時刻に。`expand-rules`は、規則の保存のときにwebが積む。番組情報の取り込みの終わりには、coordinatorが展開を直接呼び出す（キューを経ない）。
- `convertPayloadSchema.source`（§3.4）。`keepCopySources`の`file`（§9.2の7）は未実装（EDCBの方式と一緒に実装する）。
- BのSSE：`shared/mirakc/events.ts`に`recording.started`／`stopped`／`failed`／`rescheduled`のスキーマを追加する。

置き場所：

| 種類 | 場所 |
| --- | --- |
| 判定（副作用なし） | `packages/shared/src/domain/reservation-plan.ts`（重なり）、`reservation-rules.ts`（規則の照合、キーワードの正規化は`quality-rules.ts`の`normalizeKeyword`を使用する）、`reservation-state.ts`（録画できた範囲、録画先のパスなど）、`manual-delete.ts`（手動での削除の判定。§6.2.1） |
| DB | `packages/shared/src/db/schema/reservations.ts`、`db/reservations.ts`（読み書き） |
| coordinator | `apps/worker/src/roles/coordinator/reservations/`（`sync.ts`、`import.ts`、`rules.ts`、`conflicts.ts`（重なりの計算し直し）、`timeshift.ts`（全録の局の予約の後処理）、`sweep.ts`）。BのSSEは`coordinator.ts`が購読して同期の合図にする（`events.ts`は作成しなかった）。`edcb-sync.ts`は未実装 |
| encoder | `jobs/convert.ts`の段階1・2に`source.kind = 'file'`。`jobs/keep-copy.ts`の`file`は未実装（EDCBの方式と一緒に実装する） |
| アダプタ | `apps/worker/src/adapters/edcb/`（§9.3）は未実装。mirakcの録画APIは`shared/mirakc/client.ts`に追加する |
| web | `app/reservations/page.tsx`、`app/reservations/rules/page.tsx`、`app/api/reservations/**`、`app/api/programs/[programId]/reservation`・`always-reserve`、`components/ReserveButton.tsx`、`AlwaysReserveButton.tsx`、`lib/reservations.ts`、`lib/reservation-rules.ts`、`lib/reservation-messages.ts`、`GuideDetail`・`SearchResult`・`ProgramRow`・`nav.ts`の変更。`app/settings/reservation/page.tsx`は未実装 |
| mirakcの設定 | `shared/mirakc/config.ts`（Bの`recording.basedir`、decode-filter）、`deploy/compose.yml`（Bのマウント）。`reserve/`の下のディレクトリはcoordinatorが作成する（§3.1。entrypointは変更していない） |

## 11. 配置パターンでの確認

| パターン | mirakc方式 | EDCB方式 | 備考 |
| --- | --- | --- | --- |
| 1一体 | 使用できる。Bは録画サーバー。archiveは同じマシン | 使用できる（EDCBは別のWindows機） | — |
| 2分離（チューナーPCは配信だけ） | 使用できる。Bは録画サーバー、受信はcurl。録画中にチューナーPCが停止すると`pipeline-error`／`io-error`で失敗 → `reservation_failed`。§3.2の7で空きがあれば録画し直す | 使用できる | 帯域は全録と同じ前提（T7） |
| 3分離（予約はチューナーPC側） | **使用できない**（MiruneがBを準備しない。`deployment.manage_mirakc_b = false`）。設定「予約録画」で「この録画サーバーで録画する」を選択できなくする（「予約録画がこのサーバーにないため、予約できません。」） | **使用できる（この方式の本来の場面）** | チューナーPC側のmirakc B（Mirune管理外）の録画APIを使用する案は、ファイルの取り込みがEDCBと同じ問題になるので実装しない |
| 4既存のMirakurunを共用 | Bは録画サーバーにあり、受信はMirakurunから`decode=1`（上流が復号）。予約録画もEDCBと競合する（非推奨の理由そのもの） | 使用できる | 注意の文を表示する |
| 5変換マシンを追加 | 変換は`source.kind = 'file'`でarchive（NFS）から読む。coordinatorは録画サーバーのみ | 同じ。EDCBのマウントは録画サーバーのみでよい。`source.storageId`がnull（保存先の外のファイル）なら、**`convert-local`キュー**で録画サーバーのencoderのみが処理する（§14の決定9） | — |
| 6チューナーPCが複数 | 予約・視聴用チューナーが複数のマシンにまたがってもよい。重なりの計算は帯の合計で行う（台数の検証と同じ）。mirakcはどのマシンのチューナーを使用するかを自身で選択する | 使用できる | — |

## 12. テストと確認

| 対象 | テスト・確かめ方 |
| --- | --- |
| 1回の予約（mirakc方式） | 単体：状態の遷移（`reservation-state.ts`）、`decideConversion`の`origin`、`decideKeepCopyState`の`recorded`。結合：モックのmirakc B（録画APIとSSEを再生）＋Postgresで、登録 → started → stopped(finished) → `recorded` → convertのペイロード。実機：地デジの1番組を予約し、録画の完了から変換・再生まで。全録の局を予約して放送後に残ること |
| 重なりと優先度 | 単体：重なりの計算（同じ電波の共有、`any`の配分、優先度と開始順）。実機：予約・視聴用1本に2本の予約を重ね、片方が失敗して通知されること。「優先」の側が録画できること |
| 毎回予約 | 単体：規則の照合（正規化、局、ジャンル、`created_at`）。結合：取り込みのあとの展開で予約が増え、規則を削除すると未開始の予約が削除される |
| EDCB方式（未実装。アダプタ（CtrlCmd）、設定画面、同期、録画済みの取り込み、パスの対応、`keep-copy`の`file`） | 単体：フレームと構造体の読み書き（固定のバイト列）。結合：EDCBのモック（TCPで決まった応答）。実機：EDCBの環境に接続して1本予約し、録画済みが取得できること。ファイルのマウントはSMBで試す |
| 録画中の始めから再生（§16）、§3.2の7の録り直し | §16.7 |
| ホームのタイル、テレビモードの色ボタン | 未実装 |

## 13. 未確認事項

### 確認した事項（mirakc 3.4.92）

- `recording.basedir`を設定したBで予約すると、開始の15秒前に`recording.started`、終了の数秒後に`recording.stopped`が到着し、`GET .../schedules/{programId}`は`finished`になる。ファイルは`<basedir>/<contentPath>`（所有者root、0644。親ディレクトリはBが0755で作成する）。ただし終わりが番組の終了より遅れることがある（§13.1の9）。
- Bの再起動（設定の反映）中に録画中だった予約は、再起動後も`schedules.json`から`recording`のまま再読み込みされ、recorderはなく、ファイルは伸びず、`stopped`／`failed`は発生しない。番組が終了しても、15時間の期限でも削除されない（`maintain_schedules`は`recording`をスキップする）。`DELETE /api/recording/schedules/{programId}`では削除できる。§6.3の延期と、Miruneの後処理が必要である（§13.1の1）。
- `options.priority = 1`の予約録画は、ヘッダ優先度0の視聴中のチューナーを奪って開始する。同じ値（1対1、0対0）では奪えず、録画の開始は`failed`（`start-recording-failed`、`Tuner unavailable`）で、空きが出ても再試行されない。ヘッダの負の値は0として扱われる。
- Aが地デジ・BSの2局を復号しながら、Bの予約録画（復号あり）とBのライブ（`decode=1`）が復号できる（pcscd 1つに3クライアント）。
- `recording.rescheduled`はEPGの更新で`scheduled`／`rescheduling`の予約の開始時刻が変わったときのみ発生する（`can_be_updated_by_epg`。ソースで確認）。BのEPGの更新は毎時41分の1回で、**1局でもチューナーを確保できないとその回の残りの局をスキップする**（§13.1の3）。
- B（root）が0755で作成したディレクトリの中のファイルはUID 1000から削除できず、ディレクトリを0777にすれば削除できる（§13.1の8）。
- `contentPath`の`<局>`は、変換済みと同じ`channelDirLabel`（局名。全角を含む）で構成できる（§0.1）。
- チューナーを優先度の高い利用者に奪われて録画が途中で終了すると、`pipeline-error`ではなく **`finished`（成功）** になる（program-filterが入力のEOFで0で終了する）。`DELETE /api/recording/recorders/{programId}`で停止したときも`finished`。チューナーからの読み出しが遅れて終わり近くに数秒の欠落（PCRの飛び、全PIDのCCの飛び）が生じた録画も`finished`になる。

### 未確認

- [ ] 開始が数分遅れた番組の追従。
- [ ] pcscdの名前つきボリュームの構成で、Aの再作成後にBが自動で復旧するかと、起動順。
- [ ] 受信の途切れ（チューナーの異常）で`pipeline-error`／`io-error`がどう発生するか。
- [ ] EDCBのCtrlCmd：コマンド番号と構造体（`RESERVE_DATA`、`REC_FILE_INFO`、`EPG_AUTO_ADD_DATA`、サービス一覧）の正確な形。予約一覧の重なりの項目（チューナー不足の判定）の有無と意味。既定のポート（資料にない。4510は第三者の実装の既定）。EpgTimerSrvのアクセス制御（Tailscaleのアドレス帯を許可する必要があるか）。
- [ ] EDCBの録画ファイルをSMBで録画サーバーにマウントしたときの読み出しの速さ（変換の切り出し85MB/秒に対して）。

### 13.1 mirakc Bの挙動と、それに対する設計

1. **再起動後の`recording`の予約の片づけ**（§3.2の5・6、§6.3、§7.3）：coordinatorの同期で、Bの`recording`の予約のうち`GET /api/recording/recorders`にないものは「録画が途切れた」と判断し、`DELETE /api/recording/schedules/{programId}`で削除し、ファイルがあれば録画できた分を取り込む（`is_partial`）。番組がまだ放送中なら、§3.2の7の続きを録画する（録画できた分は別の録画として取り込み、続きを別の録画として録画する）。Bの起動のたびに発生しうるので、起動時の同期に含める。
2. **`finished`を成功と見なさない**（§3.2の5）：チューナーを奪われた録画も`finished`になるので、`is_partial`の判定（`recorded_from`／`recorded_to`と番組の時刻の比較、またはffprobeの長さ）を`finished`にも必ず適用し、短ければ`reservation_partial`を通知する。理由はmirakcからは判別できない（「録画の途中で問題が起きたため」のような一般の文にする）。長さが十分でも途中が欠落することがあるので、取り込みの検査でTSのCC・PCRの飛びを数え、`is_partial`とは別に「途中に欠けがある」を記録するかは未決。
3. **Bの番組情報の収集と予約録画の干渉**（§3.1、§3.2の2）：Bの`update-schedules`は、1局でもチューナーを確保できない（録画中・視聴中の別の局がある）と、その回の**残りの局をすべて**スキップする（mirakcのソースの`collect_schedules`の`?`）。予約録画中はBの番組情報が更新されず、`waiting_epg`（404）の解消が遅れる（`POST /api/recording/recorders`（今すぐ録る）も入力は同じ`programId`で、BのEPGにない番組は404）。BのEPGは約8日先まであるので、通常の予約は登録の時点でBにある。遅れるのは、直前に番組表に現れた番組と、Bの収集が長時間スキップされたときである。そこで、開始の60秒前になってもBに登録できない予約はMirune自身が録画する（§3.2の9）。mirakc 3.4.92には番組情報のジョブを促すAPIがなく（ルートは`web/api/mod.rs`のものがすべて。`epg/job.rs`の`InvokeUpdateSchedules`は外部から到達できない）、ジョブが動作するのはcronと起動時のみで、番組IDなしで受信できるのは局・電波の受信（`/api/services/{id}/stream`など）のみである。未確認（実機）：ヘッダの優先度1・2で視聴中（0）のチューナーを奪えること、時刻で切ったファイルが変換と再生でそのまま処理できること。
4. **終わった予約の読み方**（§1.1の「期限」、§7.3）：`finished`／`failed`の予約は`GET /api/recording/schedules`の一覧に残り、`GET /api/recording/schedules/{programId}`でも取得できる（開始時刻から15時間。`ProcessRecording`が動作したときに削除される）。`history`／`records`のAPIは3.4.92にない。
5. **SSEの購読の始めに`recording.started`が再送される**（`/events`に接続すると、録画中の予約ごとに`recording.started`が1回送信される）。coordinatorは`started`を冪等に扱う（`status`がすでに`recording`なら何もしない）。
6. **`recording.failed`は`programId`と`reason`を持つ**（`{"type":"start-recording-failed","message":"Tuner unavailable"}`）。`failedReason`は`GET .../schedules/{programId}`でも同じ形で読める。
7. **復号の組み方**（§3.1、`docs/design/skeleton.md` §2.1.1）：Aの`/run/pcscd`を名前つきボリューム`pcscd-run`にしてBにも渡す（`deploy/compose.yml`。entrypointは起動の前に残ったpidとソケットを削除する）。
8. **録画先のディレクトリの権限**（§3.1）：Bは親ディレクトリを0755で作成する。`reserve/<局>/<yyyy>/<mm>/`は、登録の前にcoordinator（Bの状態ディレクトリとarchiveに書き込みできる）が作成する。
9. **録画の終わりは番組の終了より遅れうる**（§3.2の5、§5.1、§6.3）：チューナーからの読み出しが実時間より遅れると、`recording.stopped`が番組の終了より1分以上遅れて到着することがある（中身は番組どおりの長さ）。そのため、(a) `recorded_to`は取り込みの時刻にせず、番組の終了時刻で抑える（`decideRecordedRange`）。(b) 番組の終了を過ぎても`recording`の予約を「途切れた」と見なさない（§13.1の1の判断は`recorders`にないことのみで行う）。(c) 重なりの計算（§5.1）の終わりの幅2秒は、同じチューナーで次の予約が続くときには不足することがある。(d) Bの反映の延期（§6.3）は、番組の時刻だけでなく`recorders`も確認する。
10. **予約の取り消しはSSEに出ない**：`DELETE /api/recording/schedules/{programId}`は`finished`／`failed`／`recording`のどれでも200で、イベントは発生しない。coordinatorは自身の取り消しをDBで把握しているので問題ないが、ほかの道具が削除した予約は5分ごとの再取得でしか判明しない。

## 14. 決定事項

### 14.1 決定事項の一覧

| # | 論点 | 決定 | 理由 |
| --- | --- | --- | --- |
| 1 | 全録している局の番組を予約したとき | チューナーを使用せず、全録の録画を放送後に残す（mode = `timeshift`） | 予約は全録していない番組も録るためのもので、同じ番組を2本録画すると容量とチューナーが無駄になる。何もしないと、残す時間帯の外の番組が変換されない |
| 2 | 「毎回予約」と「毎回残す」の関係 | 別の仕組みとし、局で出し分ける（§4.2） | §4.2 |
| 3 | 予約で録画したDRの期限 | 局のDRの期間（約2日。§6.2） | 全録のDRと同じ説明で対応できる |
| 4 | 優先度 | 予約1、「優先」の予約2、ライブ視聴・局ロゴの収集0、番組情報 −1（§5.3） | 録画を視聴より優先する |
| 5 | 開始に失敗した予約の録り直し（§3.2の7） | 番組中に空きができたら「今すぐ録る」で途中から録画する | 途中からでも残るほうがよい。`is_partial`で判別できる |
| 6 | 録画中に取り消した予約の録画できた分 | 取り込む（`is_partial`）。確認の文に「ここまでの録画は残ります」と記載する | — |
| 7 | 予約の一覧の入口 | メニューに「予約」を置く | レコーダーの「予約一覧」に当たる主要な画面 |
| 8 | キーワードの規則がサブチャンネルの同じ番組に当たるとき | 主チャンネルのみ | — |
| 9 | パターン5でEDCBのファイル（保存先の外）の変換 | 録画サーバーのencoderのみが処理する（`convert-local`キュー） | EDCB方式はパターン3の人向けで、変換マシンの追加と重なることは少ない |
| 10 | 作る順番 | mirakc方式を先に、EDCBは後 | — |

### 14.2 関連する設計

キューとペイロードは`skeleton.md`、チューナーの優先度は`tuner-pc.md` §5（Web APIのヘッダは負の値を0に丸めるが、予約録画の`options.priority`は丸めない）、画面の言葉は`ui-wording.md` §4と本書の §8.5。

## 15. 重なりの見せ方

番組表と詳細の重なりの表示（`guide.md` §10）に、予約の画面の表示を加える。

### 15.1 目的

番組を次々に予約してチューナー不足になったとき、どれを取り消せばよいかを判断できるようにする。全局を通して時間帯の重なっている番組を探せ、チューナーが複数あるならそれぞれで取り合う局が分かるようにする。色は増やさない。

| 求めること | 番組表と詳細（`guide.md` §10） | 予約の画面で補うこと |
| --- | --- | --- |
| 予約する前に、足りないと分かる | 詳細と帯に注意の箱（重なる予約の名前つき） | — |
| 予約した番組が表で分かる | 青の枠と印、チューナー不足は赤 | 予約が少なくても、表を送って探さずに済む |
| 全局を通して見る | すべての局で全種類、狭く | 局が多くても、重なっている番組を確認できる |
| 重なっている予約のうち、どれを取り消せばよいか | 「チューナー不足」の印は録画できない側にしか付かず、重なる相手は判別できない | まとまりごとに一度に確認し、その場で取り消せる |
| チューナーごとに、どこが重なり、どの局が取り合うか | 表示しない | チューナーを列にした時間の表 |

### 15.2 予約の画面の「チューナーごと」（EDCBのチューナー画面の形）

予約の全体をチューナーの列で配置する。

- **切り替え**：予約の画面の見出しの下に「一覧／チューナーごと」（局の範囲と同じ形の切り替え）。URLは`/reservations?view=tuners`（一覧は現在のURLのまま）。選択したほうは記憶しない（開くたびに一覧）。
- **表の形**：番組表と同じ向き。予約・視聴用のチューナーを列、時刻を縦に配置し、予約を帯（マス）で配置する。列の見出しは「チューナー1」と、下に受信できる放送「地デジ」「BS・CS」「地デジ・BS・CS」（並びは設定のチューナーの並び。機器の名前や内部の識別子は表示しない）。最後の列は「録画できない見込み」（不足する見込みの予約がある日のみ表示する）。
- **日**：番組表と同じ午前5時区切り。日付のタブは今日からこれからの予約のある最後の日まで（最大7日）。予約のない時間帯は詰めず、番組表と同じ縦の大きさ（`--guide-hour-px`）。開いたときの位置は番組表と同じ（今日は「いま」の1時間前、ほかの日は18時。`GuideScroller`を再利用する）。表の枠は画面の中で高さを決定してスクロールさせる（8時間ぶん、または画面の70%の低いほう）。
- **列の割り当て**（`planTunerLanes`、sharedの`reservation-plan.ts`に追加する。副作用なし）：開始の早い順に、空いていて受信できるチューナーへ。空いているのが複数なら、受信できる放送の少ないチューナーを先に使用する。`conflict`の予約は「録画できない見込み」の列。録画できない見込みの予約が同じ時間に重なるときは、その列の中を左右に分割する。録画の仕組みが実際に使用するチューナーとは異なることがあるので、表の上に「チューナーの割り当ては見込みです。」と添える。
- **実装**：読み出しは`lib/reservation-tuners.ts`（`getTunerSchedule`、表の形は副作用のない`buildTunerSchedule`）、表は`ReservationTunerGrid`（骨組みは番組表の`Guide.module.css`）。`conflict`は保存してある印（coordinatorが同期のたびに再計算する値）を使用し、列の割り当てのみを画面で計算する。表に配置するのは、その日にかかるチューナーで録画する有効な予約。
- **マス**：時刻・番組名・局。白地に灰の枠（局やジャンルで色を区別しない）。録画できない見込みのマスは赤の枠と赤の字（列の見出しが「録画できない見込み」なので、マスに印は追加しない）。予約の数がチューナーの台数を超えている時間は、時刻の列に薄い赤の帯を引く（どこが不足しているかを縦にスクロールして確認できる）。録画中のマスは印「録画中」。
- **押したとき**：マスは番組の詳細へのリンク（一覧の番組名と同じく、予約の画面の上に開く。`/reservations?view=tuners&day=<日>&program=<番号>`。閉じるとその日の表に戻る。詳細に「予約を取り消す」がある）。
- **全録から残す予約**はチューナーを使用しないので、この表には表示しない。表の上に「全録から残す予約（N本）は、チューナーを使わないため表にありません。」と添える（1本以上のとき）。
- **一覧の側の入口**：不足する見込みの予約があれば、一覧の上に注意の箱「チューナーが足りない予約が2本あります。」とリンク「チューナーごとに見る」（最初の不足する予約の日を開く）。
- **スマホ**：同じ表。列の最小の幅を100px（番組表は120px）にし、3列までは幅に収まる。4列からは横にスクロール。
- **色**：灰（通常の予約）、赤（録画できない見込み・不足する時間）の2系統のみ。

### 15.3 番組表からの入口

- 番組表の凡例の「予約」を選択すると、予約した番組のみを残してほかを薄く表示する（ジャンルの色の絞り込みと同じ仕組み。もう一度選択すると解除する）。全種類・狭くと合わせると、全局の予約を一度に確認できる。
- チューナー不足の注意の箱と、詳細の「チューナー不足」の説明に、リンク「重なっている予約を見る」（`/reservations?view=tuners&day=…`、その番組の日）を添える。

### 15.4 決定事項

| # | 論点 | 決定 | 取らなかった案 |
| --- | --- | --- | --- |
| 1 | 置き場所 | **予約の画面の切り替え「一覧／チューナーごと」** | 番組表に予約だけの細い列 |
| 2 | 見せる範囲 | **チューナーごとの予定の全体**（EDCBの形） | 足りない時間帯だけ |
| 3 | 表の向き | **番組表と同じ縦**（チューナーが列。スマホでも幅に入る） | 横の帯（チューナーが行） |
| 4 | 色 | **白地と灰の枠、録画できない側だけ赤、足りない時間は時刻の列に薄い赤** | 局ごとに色を分ける |
| 5 | 取り消し | **マスから番組の詳細を開いて取り消す**（一覧と同じ） | マスの中に「取り消す」のボタン |
| 6 | 番組表の入口 | **凡例の「予約」で絞り込み、注意の箱にリンク「重なっている予約を見る」（チューナーごとのその日）** | リンクのみ |

## 16. 録画中の予約を始めから再生する

録画中の予約を、伸びるファイルの読み手で始めから再生する機能の設計である。決定事項は §16.8。

### 16.1 対象と、作りの要点

- **対象は、Miruneがチューナーで録画する予約（mode = `tuner`）のみ**。mirakc Bの予約録画でも、Mirune自身が受信する録画（§3.2の9）でも同様に動作する。全録している局の予約（mode = `timeshift`）は、予約の行が`recording`にならず、全録の記録を現在の仕組み（`playback.md` §9.4）で始めから再生できるので、何も追加しない。EDCBに送信する方式（§9、未実装）は対象外で、その段で検討する。
- **要点は3つ**：(1) 録画の開始で`program_media`の行を作成する（新しい状態`recording_file`）。(2) streamerに、伸びているファイルの読み手を追加する。(3) 依頼は現在の`broadcast_copy`に`growing`の印を追加する。再生画面・番組の線・続きの位置・解像度の切り替え・キャプチャは、どれも実体の番号（`mediaId`）で動作しているので、行があれば現在の仕組みをそのまま利用できる。
- **取らなかった案**：
  - 行を作成せず、予約の番号で再生画面を開く案。再生画面（`getWatchTarget`）、番組の線（`program-timeline.ts`）、開始の依頼（`POST /api/playback/sessions`）、続きの位置がすべて`program_media`の行から構成されていて、行のない録画を混在させるには、それぞれに別の処理経路が必要になる。録画が終了した瞬間に番号が変わるので、再生中の画面の付け替えも必要になる。
  - 行を現在の`recording`（全録の録画中）で作成する案。`recording`を全録の記録として扱う所（「残す」のコピーの元`COPY_SOURCE_STATUSES`、全録の状態画面の「録画中」、全録を解除した局の後処理、変換前の上書きの通知）が予約の行を拾ってしまう。たとえば録画中に「残す」を選択すると、リングにない記録をコピーしようとして「残せなかった」になる。状態を区別しておけば、名前を挙げた所にしか現れない。

### 16.2 録画中の行（`program_media`の`recording_file`）

| 時点 | すること | 置く所 |
| --- | --- | --- |
| 予約を`recording`にした同期 | `recordings`の行（`ensureReservationRecording`）と、`program_media`の行を作成する：`kind = 'broadcast'`、`status = 'recording_file'`、`storage_id`、`path`（`reserveFilePath`の値）、`recorded_from`（録画の開始時刻と番組の開始の遅いほう）。大きさ・長さ・期限はnull。`reservations.media_id`に記録する | `reservations/import.ts`に`openRecordingMedia`を追加し、`sync.ts`の`recording`にする2か所から呼び出す |
| 同期のたび | `recording`でmode = `tuner`なのに`media_id`がnullの予約に、同じ行を作成する（更新の配備のときに録画中だった予約、行を作成する前に異常終了したとき）。何度呼び出しても同じ | 同上 |
| 取り込み（`importRecording`） | `media_id`の行が`recording_file`なら、**その行を`recorded`に更新する**（大きさ、長さ、範囲、`is_partial`、期限）。行がなければ作成する。`media_id`が`recorded`の行を指していれば`already`。番号が変わらないので、開いている再生画面と続きの位置はそのまま使用できる | `import.ts` |
| 1バイトも録画できなかった（`empty`） | 行を削除し、`media_id`をnullにする | `import.ts` |
| 維持の時刻の走査 | 予約が`recording`でないのに`recording_file`のままの行を、取り込みへ回す（ファイルがなければ削除する） | `reservations/sweep.ts` |

- マイグレーションは1本：放送画質の状態に`recording_file`を追加する（CHECKを拡張する）。表・列・ジョブ・キューは増えない。
- 状態の遷移：`recording_file → recorded → expired / deleted`、または`recording_file →（行を消す）`。
- **続き（`continues_id`）**：前半は中断した時点の取り込みで`recorded`になり、続きの予約は独自の`recordings`と`program_media`の行（パスは`<番組ID>-c<予約の番号>.ts`）を、自身の録画の開始時に持つ。同じ番組に、`recorded`の行がいくつかと、`recording_file`の行が最大1つ並ぶ。
- **`recording_file`を足す所**（ほかの所は状態の名前を挙げて選択しているので、追加しなければ現れない）：
  - 「録画中」として扱う：`lib/media-states.ts`に`isRecordingBroadcast`（`recording`と`recording_file`）を配置し、`programs.ts`（`getWatchTarget`の録画中の判定、ダウンロードの`recording`）、`program-timeline.ts`、`watch-states.ts`、`guide-status.ts`、`cm-playback.ts`、`download-options.ts`、`series.ts`、`packages/shared/src/domain/manual-delete.ts`の`status === 'recording'`を置き換える。
  - 「残っている・再生できる放送画質」：`LIVE_BROADCAST`、`PLAYABLE_BROADCAST`、`programs.ts`と`reservations.ts`のSQLの並び。
  - 「残す」：`decideKeepCopyState`は、`recording_file`を`recorded`と同じ「archiveに実体がある」と扱う（コピーは積まない。`COPIED_LIKE_STATUSES`）。
  - 追加しない所：`COPY_SOURCE_STATUSES`、`reconcile.ts`、`detached.ts`、`retention.ts`、全録の状態画面。自動削除は`recording_file`を削除しない。変換は取り込みで積む。手動での削除は、録画中は表示しない。

### 16.3 伸びているファイルの読み方

`adapters/playback/record-reader.ts`に`createGrowingFileReader({ path })`を追加する。形は現在の読み手（`RecordReader`）と同じで、streamerの追いかけ（`FOLLOW_POLL_MS`の2秒ごとの`snapshot()`）と位置の推定（`locateByTime`）はそのまま使用する。streamerはDBにもmirakc Bにも問い合わせず、**ファイルのみを参照する**。

- **書き込みの境**：リングと異なり、ファイルの末尾より先に古いデータはない。`stat`の大きさから末尾の余白（1MB）を引き、188バイトの倍数に切り下げた所までを「読める範囲」とする（書きかけのパケットを読まない）。全録のリングで必要なTOTの走査は不要である。
- **読める範囲の秒**：読める範囲の先から読んだ最初の映像PTSと、ファイルの頭の映像PTSの差（`ts-time.ts`の`readFirstVideoPts`。折り返しを考慮する）。大きさが変わったときのみ再読み込みする。
- **遅れ（`delaySec`）**：現在の時刻とファイルの更新時刻（mtime）の差。書き込みは続いているので、通常は数秒で、画面は「ほぼ生放送の時点まで再生できます。」になる（`describeLiveDelay`。文は現在のまま）。
- **録画の終わり**：大きさが15秒伸びなければ、録画は終了したと見なす（`recording = false`、読める範囲はファイルの全体）。そのあとは、全録の番組が放送の終わりを迎えたときと同じで、streamerは最後まで流してプレイリストを閉じる。番組の終わり・取り消し・途切れのどれでも同じ扱いになる。
  - 受信が15秒より長く停止してから復旧した場合は、セッションが先に閉じる。画面は現在の「再生が途中で止まりました。もう一度お試しください。」になり、「もう一度再生する」で続きから再開する（行はまだ`recording_file`なので、新しいセッションは伸びるファイルとして開く）。
  - 採用しなかった案：webがDBの状態を確認してstreamerに終わりを伝える案（streamerのAPIが1つ増え、5秒ごとの状態の再取得にDBの読み取りが加わる）。実機で終わりの誤判定が目立てば、こちらに切り替える。
- **始まった直後**：ファイルがまだない、または頭の映像PTSが読めない大きさのときは`source_unavailable`。画面は現在の「もう一度再生する」。
- **2つの録り方の違い**：

| | mirakc Bの予約録画 | Miruneが自分で受ける（§3.2の9） |
| --- | --- | --- |
| 書く者 | mirakc B（コンテナ、root） | coordinator（`downloadToFile`） |
| ファイルの頭 | 番組の境目（Bが番組で切る） | 番組の開始の5秒前（時刻で切る。頭に前の番組が数秒入る） |
| ファイルの終わり | 番組の境目 | 番組の終わりの3秒後 |
| 書き込みの細かさ | 未確認（§16.7） | 受けたチャンクごと（数十KB） |
| 読み手の扱い | 同じ | 同じ。頭の余りは、取り込みの`recorded_from`（番組の開始）と数秒ずれるが、録画の終了後の再生と同じずれで、ここでは修正しない |

- **パスの安全**：`broadcast_copy`と同じ。`MIRUNE_ARCHIVE_ROOT`の下の通常ファイルで、シンボリックリンクで外へ出ないこと。パスはDBの値のみで決定する。

### 16.4 依頼の形と、録画が終わった瞬間

- **依頼**（`packages/shared/src/playback`）：新しい`source`は追加せず、`broadcast_copy`に`growing: true`（省略可）を追加する。streamerの`inputs.openCopy`が、`growing`なら`createGrowingFileReader`、そうでなければ現在の`createStoredRecordReader`を選択する。`durationSec`は`growing`のとき使用しない（スキーマが正の数を求めるので、録画の開始からの秒を設定する）。状態の`reader`は`file`のまま。キャプチャの依頼（`captureRequestSchema`）は同じ部品を使用するので、追加しなくても受理される。
  - 新しい`source`にしない理由：場所の確認、変換の引数、5.1ch、キャプチャが`broadcast_copy`とすべて同じで、異なるのは読み手のみ。`source`を増やすと、再生・キャプチャ・ダウンロードの3つのスキーマと分岐に同じ枝を追加することになる。
- **web**（`getPlaybackSource`）：`recording_file`でpathのある行に、`{ kind: 'broadcast_copy', path, durationSec: 録画の開始からの秒, growing: true }`を返す。`getWatchTarget`は`broadcast.recording = true`、`stored = 'copy'`で、シークバーの全長は全録の録画中と同じく番組の終わりまで。
- **応答**：`recording: true`、`readableSec`、`delaySec`が返り、プレーヤーは全録の録画中と同様に動作する（遅れの案内、端での待機、Safariの等速への落とし。`playback.md` §9.4、§13）。CMの区間は付かない。DRのダウンロードは、全録の録画中と同じ扱い。
- **録画が終わった瞬間**：
  - 再生中のセッションは**切断しない**。読み手が終わりを検知して、最後まで流して閉じる。取り込みは行を同じ番号のまま`recorded`にするので、画面の付け替えも、続きの位置の移し替えも不要である。
  - 終了後に開いたセッションは、現在の`broadcast_copy`（大きさ固定）で読み込む。
  - 取り込みで積まれた変換が完了すれば、「変換済み」に切り替えできる。
  - 再生画面は、セッションの`recording`が真から偽に変わったときに、画面の元の情報を再取得する（`router.refresh()`）。全長・「録画中」の印・ダウンロード・削除のボタンが、録画済みの形になる。

### 16.5 続き（`continues_id`）があるとき

行があるので、現在の番組の線（`split-recordings.md`、`program-timeline.ts`）がそのまま機能する。前半（`recorded`）と、録画中の続き（`recording_file`）が1本のシークバーに並び、中断した間は空白になる。

- 前半を視聴し終えたら、線に沿って次の録画へ進む（分割された録画の現在の動作）。次が録画中の続きなら、伸びるファイルとして開く。
- **視聴中に続きが増える**場合のために、再生画面は、線に録画中の録画があるあいだ、または番組が放送中のあいだ、30秒ごとに画面の元の情報を再取得する（§16.4の再取得と同じ経路）。`mediaId`が変わらないので、プレーヤーは再作成しない（実装で確認する。§16.7）。
- 中断してから続きの録画が開始するまで（空きを待つ30秒ごとの再試行の間）は、線の先がない。前半の端まで視聴したら、現在の「追いついた」扱いで待機し、20秒伸びなければ「再生が途中で止まりました。」になる。続きが開始すれば、再取得のあとで先へ進める。
- 続きが5回まで増えても、行が増えるのみで構造は変わらない。予約の一覧は1番組1行（`mergeContinuations`）で、入口は番組のいちばん早い再生できる録画を開く。

### 16.6 画面と言葉

部品は既存のものを使用し、新しい言葉は作成しない。入口を表示する場所は §16.8の1・2。

| 画面 | 内容 |
| --- | --- |
| 番組表・検索の詳細のカード | 行が作成されると、番組の状態が全録の録画中と同じになり、主ボタン「再生する」と「現在録画中です。始めから再生できます。」が表示される（`guide-status.ts`）。予約の状態の文（`reservation-messages.ts`）は「**予約した番組を録画中です。始めから再生できます。**」。「予約を取り消す」も表示する |
| 予約の一覧（`/reservations`）の「これからの予約」 | 録画中の行に「再生する」を追加する（録画できなかった予約の「再生する」と同じ部品）。`GET /api/reservations`の録画中の行に、開く実体の番号を含める |
| 録画一覧 | 行があるので、何もしなければ録画中から「録画中」の印つきで表示される（残した全録の番組の録画中と同じ）。表示しない場合は、録画一覧の条件から`recording_file`を除外する |
| 再生画面 | 全録の録画中と同じ。「放送中の番組です。生放送の約◯秒前まで再生できます。」、番組名の欄の「予約で録画した番組」の1行 |

- `ui-wording.md`への追補：「録画中（予約）」の行に、上の表の文を追加するのみ。内部の言葉（`recording_file`、伸びるファイル）は画面に表示しない。
- APIは増えない。`GET /api/reservations`の応答に項目が1つ増える。

### 16.7 配置パターンとテスト

**配置パターン**：streamerは録画サーバーのworkerにあり（`MIRUNE_ROLES`は常に`coordinator,encoder,streamer`）、Miruneが録画する方式では、mirakc Bも保存先も録画サーバーにある。読み手はファイルを直接読む。

| パターン | 動くか |
| --- | --- |
| 1一体、2分離（チューナーPCは配信だけ）、4既存のMirakurunを共用、6チューナーPCが複数 | 動作する。受信元が異なるのみで、ファイルは録画サーバーのarchiveに伸びる |
| 3分離（予約はチューナーPC側） | 対象外。MiruneがBを準備しないので、Miruneが録画する予約がない（§11） |
| 5変換マシンを追加 | 動作する。追加のマシンはencoderのみで、再生は録画サーバーのstreamerが行う。録画中のファイルを追加のマシンが読むことはない（変換は取り込みのあと） |
| 保存先がNASなど（NFS）のとき | 動作する見込み。大きさと更新時刻がNFSの属性のキャッシュの分（数秒〜数十秒）遅れて見えるので、遅れの表示がその分だけ大きくなる。読める範囲を控えめに見積もるのみで、壊れたデータは読まない。15秒の終わりの判定がキャッシュの長さより短いと、終わりを誤判定する（下の確認項目） |

**テスト**：

| 対象 | 確かめ方 |
| --- | --- |
| 読み手`createGrowingFileReader`と、依頼の`growing` | 単体：追記していくファイルで、読める範囲が188の倍数で伸びること、15秒停止すると`recording = false`になること、書きかけのパケットを流さないこと。結合：テスト用のTSを少しずつ追記しながらセッションを開き、プレイリストが伸びて、停止すると閉じること |
| 状態`recording_file`、行の作成・更新・削除、webの状態の扱い | 単体：`isRecordingBroadcast`、`decideKeepCopyState`、`guide-status`。結合：モックのmirakc Bで、録画の開始で行が作成され、取り込みで同じ番号のまま`recorded`になること、`empty`で行が削除されること、続きで行が2つになること。録画中に「残す」を選択しても、コピーが積まれないこと |
| 再生画面の再取得（録画の終わり、続きが増えたとき） | 下の実機の項目 |

**確認した事項**（実機、地デジ）：録画中の予約を始めから再生でき、中断した前半の終わりから録画中の続きへ停止せずに進む。30秒ごとの画面の再取得で再生が中断しない。予約の一覧の「再生する」、録画一覧の「録画中」の印、録画中のダウンロードの案内が表示される。

**未確認**：

- [ ] mirakc Bの予約録画が、ファイルをどの細かさで書き込むか（数秒ごとに伸びるか）。末尾の余白1MBと、終わりの判定15秒が適切か。
- [ ] iPhoneのSafariでの生放送の端の待機と、等速への落とし。
- [ ] 視聴中に録画が終了する：中断せずに最後まで再生でき、画面が録画済みの形に変わること。そのあと変換が積まれること。
- [ ] 視聴中に予約を取り消す：録画できた分の端で終了すること。
- [ ] Mirune自身が受信する録画（間際の予約）で同じことができること。頭の数秒の余りで、位置の表示がどれだけずれるか。
- [ ] 保存先がNFSのときの遅れ。

### 16.8 決定事項

| # | 論点 | 決定 | 取らなかった案 |
| --- | --- | --- | --- |
| 1 | 予約の一覧に入口を出すか | **番組の詳細と、予約の一覧の録画中の行の両方に出す** | 番組の詳細のみ |
| 2 | 録画一覧に、録画中から並べるか | **並べる（「録画中」の印。残した全録の番組の録画中と同じ）** | 録画が終わってから並べる |
| 3 | 続きがあるとき | **前半を見終えたら続きへ進む（録画済みの再生と同じく1本につなぐ）** | 最初は今録っている録画のみ再生でき、つなぐのは録画が終わってから |

# シークバーのストーリーボード

再生画面のシークバーに、PCはポインターを重ねている間、スマホはバーを動かしている間、その位置のサムネイルと時刻を出す機能。再生の作りは`docs/design/playback.md`、線の秒（録画が分かれた番組）は`docs/design/split-recordings.md`、時刻の原点は`docs/design/cm-detection.md` §4.6に従う。

## 0. 決定事項

| 項目 | 決定 |
| --- | --- |
| 作る | ストーリーボードを作る |
| 出す場所 | **再生画面のシークバーの上のみ**。通常の表示・イマーシブの再生画面で出す（どちらも同じ`PlayerControls`を使うので、実装は1か所）。番組の詳細の場面の一覧には作らない |
| サムネイルのない番組 | 作成中・作れなかった・全録の記録だけの番組は、時刻のみ（サムネイルのための空白や「読み込み中」は出さない） |

## 1. 全体

```mermaid
flowchart LR
  R[registerConverted / registerKeepCopy<br/>coordinator] -->|storyboardキュー| E[encoder<br/>ffmpeg キーフレームのみ]
  E -->|画像と索引| A[(実体の隣<br/>x.sb-0.jpg、x.sb.json)]
  A -->|/api/storyboards/実体| W[web]
  W --> P[シークバー<br/>StoryboardTip]
  RET[retention.deleteConverted] -->|実体と一緒に消す| A
  CLI[mirune admin storyboards build] -->|既存の録画に一括で作る| E
```

DBに表も列も足さない。サムネイルがあるかは「実体の隣に索引（`.sb.json`）があるか」で決める。索引は画像を置いたあとに最後に置くので、索引があれば画像はそろっている。

## 2. 作るもの

実体（変換済み、またはコピーしたDR）1本につき、次の2種類のファイル。

| ファイル | 中身 |
| --- | --- |
| `<実体の名前>.sb-<n>.jpg`（nは0から） | サムネイルを100枚（10列 × 10行）ずつ並べた1枚の画像（スプライト）。サムネイルは幅160px、高さは映像の表示の比率から決める（16:9なら90px。1440×1080のSAR 4:3も16:9になる）。JPEG（`-q:v 5`） |
| `<実体の名前>.sb.json` | 索引：`intervalSec`（サムネイルの間隔）、`tileWidth`・`tileHeight`、`cols`・`rows`、`count`（サムネイルの数）、`sheets`（画像の数）、`shiftSec`（§4）、`version` |

- **間隔**：10秒おき。上限を720枚とし、長い番組は5秒の単位で広げる（2時間までは10秒、2時間1秒〜は15秒）。決め方は`packages/shared/src/playback/storyboard.ts`の`storyboardInterval`、`storyboardCounts`（単体試験あり）。サムネイルの数は切り捨て（`floor(長さ / 間隔)`、1枚は必ず作る）。
- **i番目のサムネイル**：ファイルの時刻でi × 間隔以後（0.5秒の余裕を見る）の最初のキーフレーム。再生の秒pからは、`round((p + shiftSec) / 間隔)`番目のサムネイルを引く（`storyboardTileAt`。一番近いサムネイル。範囲の外は両端）。
- **ffmpegの呼び出し**（`apps/worker/src/adapters/ffmpeg/storyboard.ts`。外部コマンドはここに閉じ込める）：

```
ffmpeg -nostdin -skip_frame nokey -i <実体> -map 0:v:0 -an -sn -dn
  -vf "select='gte(t,selected_n*10-0.5)',scale=160:trunc(160/dar/2)*2,setsar=1,tile=10x10"
  -fps_mode passthrough -q:v 5 -start_number 0 sb-%d.jpg
```

  `-skip_frame nokey`でキーフレームだけを復号し、番組全体は復号しない。`scale`の`dar`は映像の表示の比率（SARを含む）なので、縦横の比率が崩れない。ffmpegの`fps`フィルターは使わない：`round=near`（既定）は近い枠の中の**最後**のフレームを取るので、キーフレームだけの流れでは間隔の半分近く遅れたサムネイルが出た（手元の合成の映像で約4秒。試験`jobs/storyboard.integration.test.ts`が、4秒遅れのサムネイルを弾く）。
- **画像の大きさからサムネイルの高さを決める**：`tile`は端数の最後の画像も行と列を埋めた大きさで書くので、1枚目の画像の高さ ÷ 行数がサムネイルの高さになる（索引に書く）。
- **低い優先度**：`ionice -c3 nice -n 19`（既存の`adapters/cm/priority.ts`の`lowPriority`。CM解析・字幕の取り出しと同じ）。

### 2.1 計測（手元の合成の映像。目安）

検証に使用した環境（Apple Silicon、全録も変換もない状態）で、`mirune admin storyboards build`と同じffmpegの呼び出しを測った。映像は`testsrc2`の合成（1440×1080、29.97fps）。

| 実体 | 長さ | 元の大きさ | 所要 | サムネイル | 画像 |
| --- | --- | --- | --- | --- | --- |
| DR相当（MPEG-2、約17.5 Mbps、GOP 15コマ） | 1時間 | 7.9 GB | 15.6秒 | 360枚 | 4枚、合計0.7 MB |
| 変換済み相当（HEVC、約3 Mbps、GOP 60コマ） | 58分 | 1.3 GB | 14.6秒 | 347枚 | 4枚、合計0.7 MB |
| 同上（4分の短い映像、720p） | 4分 | 6〜60 MB | 0.4秒 | 24枚 | 1枚、約0.09 MB |

- 所要は長さにほぼ比例する（キーフレームだけを復号するので、ビットレートよりキーフレームの数に効く）。2時間の番組で約30秒（この環境）。CPUが遅い環境では数倍と見込むが、未確認。`nice 19`で走るので、変換と重なれば伸びる。
- 大きさは、合成の映像は平らなので小さい。実際の番組はサムネイルが細かいので、1枚のサムネイルが8〜10 KB（`-q:v 5`、160×90）と見て、1時間で3 MB前後、2時間で6 MB前後（上限の720枚で約6〜7 MB）と見込む（実録画では未確認）。目安の「2時間で数MB」に収まる見込み。

## 3. 作る時期

**変換済みができたとき**（`registerConverted`のあと）と、**DRをコピーしたとき**（`registerKeepCopy`のあと）に、coordinatorが`storyboard`キューに積む（`roles/coordinator/storyboard.ts`の`enqueueStoryboard`。DBの更新が済んでから積み、積み損ねても登録の結果は変えない）。ジョブIDは実体ごとに1つ（`storyboard-<実体の番号>`）。ペイロードは`{ mediaId, kind: 'converted' | 'broadcast', path }`で、encoderはDBを見ない。

- **全録のリングにしかない番組（残していない）は作らない**：リングのDRには、コピーされるまで`registerKeepCopy`が来ないので、ジョブが積まれない。リングから外した局（detached）のDRも同じ。
- **別のキュー、同時1本**（`roles/encoder/storyboard.ts`）：encoderごとに`concurrency: 1`。視聴のための変換が動いている、急ぎの変換が待っている、更新の合図がある間は始めず、60秒あとへ戻す（字幕の取り出しと同じ`cmDetectCommonBlock`。「変換を行う時間帯」は見ない。CPUが軽いため）。録画用のディスクが外れているときも待つ。workerが止まるとき（更新の入れ替え）は、ffmpegを止め、失敗にせず10秒あとへ戻す。
- **失敗**：1回だけ5分あとに再試行する（BullMQ）。それでも失敗した実体はサムネイルなしのまま（通知しない）。管理コマンドで作り直せる（§6）。実体がなければ（消えた）再試行せずに終わる。
- ffmpegが使えるencoderがない構成では作らない（サムネイルなし）。GPUは使わない。
- 予約で録ったDR（`recorded`）は、取り込み（`reservations/import.ts`の`importRecording`）のあとに積む（同じ低優先度・同時1本）。

## 4. 時刻の原点と録画の分割

再生の位置（プレーヤーの秒）とサムネイルの時刻を一致させる。ffmpegの時刻の0秒は、入力の`format.start_time`（流れの頭。映像と音声の早い方）。再生の0秒は実体ごとに違う（`cm-detection.md` §4.6）。

| 実体 | 再生の0秒 | `shiftSec`（再生の秒 + shiftSec = ffmpegの時刻） |
| --- | --- | --- |
| 変換済み | ffmpegの入力の0秒（`format.start_time`） | 0 |
| DR（放送画質） | 最初の映像のPTS（`playback.md` §9.3、`readFirstVideoPts`） | 最初の映像のPTS − `format.start_time`。音声の先行分で、0.3〜0.4秒程度。33ビットの折り返しをまたいでも正しい（`ptsDiffSec`）。読めなければ0 |

間隔は10秒以上なので0.4秒のずれはサムネイルを1枚ずらすほどではないが、境目で隣のサムネイルになることがあるため、索引に持たせて補正する。

**DRの再生中のサムネイル**：全録のリングのDRにはサムネイルを作らない（§3）。DRを再生している間は、同じ録画の変換済みのサムネイルを出す（`useStoryboard`に候補を順に渡し、最初に索引があった実体を使う）。DRの再生の0秒と変換済みの0秒の差は音声の先行分（0.3〜0.4秒）で、サムネイルの間隔より十分小さい。

**録画が分かれた番組**（`split-recordings.md`）：サムネイルは実体（録画ごとの変換済み／DR）ごとに持つ。画面は、いま再生している録画のサムネイルだけを出す。バーの位置（線の秒）をその録画の秒に直し（録画の秒 = 線の秒 − `partShiftSec(part)`。`useStoryboard`にそのshiftを渡す）、その録画の範囲の外（ほかの録画、録画がない区間）はサムネイルを出さず、時刻のみとする（`lib/storyboard-view.ts`の`storyboardTileForLine`）。ほかの録画のサムネイルは出さない（録画ごとの索引を線の上でつなぐ作りが要り、分かれた番組は少ないため）。

## 5. 保存と削除、配信

- **置き場**：実体の隣（同じディレクトリ）。名前は実体の拡張子を取った名前に`.sb.json`・`.sb-<n>.jpg`を足す（`storyboardMetaPath`、`storyboardSheetPath`）。つまり変換済みと、コピーしたDRと同じ保存先で、サムネイル（`.jpg`）と同じ扱い。作業は`MIRUNE_WORK_DIR`の下の一時のディレクトリで行い、画像を先に、索引を最後に置き場へ移す（`moveFile`）。途中で失敗しても、置き場に半端なファイルを残さない。作っている間に実体が消えたら、置いたものを片づける。
- **削除**：`retention.ts`の`deleteConverted`（自動削除、「残すのをやめた」あとの削除、予約録画の手での削除のすべてが通る）が、実体と一緒に消す（ストーリーボード → サムネイル → 本体の順。先に全部の場所を`dryRun`で確かめ、置き場の外・シンボリックリンクなら何も消さない）。実体の名前に`.sb.json`・`.sb-<n>.jpg`を付けた名前だけを見る（`isStoryboardFileName`）。「全録の環境の初期化」（`mirune admin reset files`）は、サムネイルと同じ分類として消す。
- **配信**（`apps/web/src/app/api/storyboards/`）：
  - `GET /api/storyboards/<実体の番号>`：索引（JSON）。zodで形を確かめ、古い形・壊れた索引は404。`cache-control: private, max-age=300`（作り直すことがあるので長くしない）。
  - `GET /api/storyboards/<実体の番号>/<n>`：画像。`cache-control: private, max-age=3600`。
  - ログインの守り（`proxy.ts`）の内側（`/api/`はすべて守られる）。番号は`^\d{1,15}$`、画像の番号は`^\d{1,3}$`の形だけ受け付ける。場所は**DBの実体のパスだけ**から作り（利用者の入力をパスに入れない）、置き場（`MIRUNE_ARCHIVE_ROOT`）の下かを実パスで確かめる（`isInsideRootReal`。サムネイル・キャプチャの配り方と同じ）。消えた実体（`deleted_at`あり）、置き場の外（リングのDR）、ファイルがない場合は404。

## 6. 管理コマンド

```
mirune admin storyboards build [--media 実体のID] [--kind converted|broadcast]
                               [--limit 本数] [--pause 秒] [--force] [--dry-run]
```

すでにある録画（変換済み（`ready`）と、ファイルで残るDR（`copied`、`recorded`）で、保存先がarchiveのもの）に、まだない実体の分を**新しい順に**作る。キューには積まず、コマンドの中で1本ずつ、低い優先度（§2）で作る。

| オプション | 意味 |
| --- | --- |
| `--media` | 1本だけ |
| `--kind` | 種類を絞る |
| `--limit` | 作る本数の上限（既定は対象すべて） |
| `--pause` | 1本作るごとの待ち（秒）。全録・変換に負荷をかけたくないときに使う（既定0） |
| `--force` | もうあるものも作り直す |
| `--dry-run` | 作らず、対象の数と元の大きさの合計を出す |

Ctrl-Cで、いま作っている1本を止めて終わる。1本ごとにサムネイルの数・画像の数・大きさ・所要を出し、最後に合計を出す。

## 7. 画面

`PlayerControls`（通常の表示、イマーシブが共通）のシークバーの真上に、サムネイルと時刻を出す（`components/player/StoryboardTip.tsx`、`Player.module.css`の`.storyboardTip`）。

- **出る条件**：PCはマウスをバーに載せている間（`pointermove`）、スマホはバーをつかんで動かしている間（既存のつまむ動き。指は横に動かすまでつまんだことにしない）。キーボードで位置を動かしたときは出さない。録画がない区間の上は、その区間の吹き出しを出すので、サムネイルは出さない。
- **見た目**：サムネイルは幅160px × `--ui-scale`（イマーシブは大きくなる）、角丸は`--radius-control`、細い縁取りは`--color-on-video`。時刻はサムネイルの下に`--color-video-overlay`の丸いチップで出す。中心はポインターの位置で、バーの両端では枠がバーの外へはみ出さないよう、枠の半分の幅だけ内側に寄せる（CSSの`clamp`）。CMの区間の印（金）はバーの線の高さにあり、サムネイルはその上に出るので重ならない。新しい色・新しい文言は足さない。
- **読み込み**：`useStoryboard(mediaId, span)`が、再生している実体の索引を1回読み、バーに触れた位置の画像を1枚ずつ読む（`prepare`）。画像を読み終えるまでサムネイルは出さず、時刻だけ（空の枠や「読み込み中」は出さない）。索引がない（404）と、何も出さず時刻のみ。
- **位置の引き方**：`lib/storyboard-view.ts`の`storyboardTileForLine`（線の秒 → 録画の秒 → サムネイル）と`storyboardTileStyle`（スプライトの一部を`background-size`・`background-position`の%で寄せる。枠の大きさに依らない）。

## 8. 試験と確かめ

- 単体：`packages/shared/src/playback/storyboard.test.ts`（間隔・枚数の決め方、時刻の対応、ファイル名）、`apps/web/src/lib/storyboard-view.test.ts`（線の秒からの引き方、CSS）、`apps/worker/src/cli/args.test.ts`（管理コマンドの引数）。
- 結合：`apps/worker/src/jobs/storyboard.integration.test.ts`（実物のffmpegと、明るさが時刻に比例する合成の映像。何番目のサムネイルが何秒のサムネイルか、DRの`shiftSec`、実体と一緒に消す、実体がないとき）、`apps/web/src/lib/storyboard-files.integration.test.ts`（配信のAPI、置き場の外・消えた実体・形の違う番号・壊れた索引は404）、`apps/worker/src/roles/coordinator/retention.integration.test.ts`（自動削除で一緒に消える）、`series.integration.test.ts`・`keep-copy.integration.test.ts`（登録のあとに仕事が積まれる）。

## 9. 実装の特徴と、限界・未確認

- **実装の特徴**：①ffmpegの`fps`フィルターでなく`select`で間隔のサムネイルを選ぶ（§2。`fps`は間隔の半分近く遅れる）。②録画が分かれた番組は、いま再生している録画のサムネイルだけを出す（§4）。③DBに状態を持たない（索引の有無が状態）。結果は実体の隣のファイルで、registryへの登録の依頼はしない。
- **限界**：キーフレームの間隔がサムネイルの間隔（10秒）より長いと、枠が飛んで以後のサムネイルが1枚ずつ早くずれる（放送のDRと変換済みでは起きない。起きるなら、サムネイルごとの時刻を索引に持たせる）。サムネイルは最大で、キーフレームの間隔の分（DRは約0.5秒、変換済みは数秒）だけ、指した位置より遅い。
- **未確認**：実録画（1440×1080、HEVCとMPEG-2）での所要と大きさ。実機のブラウザ（PCのポインター、スマホの指、Safari）での表示。HDDの上の実体を読むときの全録の書き込みへの影響（`ionice -c3`が効くか）。

# チューナーの検出とチャンネルのスキャンを、ISDBScannerとrecisdbに替える

DTVの処理は既存のライブラリ・道具を使い、独自実装を減らす。このマシン（録画サーバー）のチューナーの検出、チャンネルのスキャン、受信コマンドは次のとおりとする。

1. ISDBScanner（tsukumijima/ISDBScanner、MIT。単体の実行ファイル`isdb-scanner`、Linux専用）を、インストーラーと検出（初期設定の手順3、設定画面からの検出し直し）の両方で使用する。機種の表と都道府県の物理チャンネルの表は持たない。ネットワーク越しのマシンはmirakc／Mirakurun経由で調べる。
2. このマシンのチューナーの受信コマンドはrecisdb（kazuki0824/recisdb-rs。chardevとDVBv5の両方）にする（PT1〜PT3のchardev版のみrecpt1。§10の9）。復号はmirakcの`decode-filter`で行う。

## 0. 決定事項

| # | 決定 | 理由 |
| --- | --- | --- |
| I1 | **`isdb-scanner`とrecisdbは、mirakcのイメージ（`deploy/mirakc/Dockerfile`）にだけ入れる**。ホストには導入しない。インストーラーも、ビルドしたイメージを`docker compose run`で実行して使用する | デバイスはmirakcのコンテナにだけ渡している。導入する場所が1つなら、バージョンとSHA-256の固定も1か所で済み、ホストのOSの差異（recisdbのdebはUbuntu・Debianのみ）とアンインストールを考えなくてよい |
| I2 | **受信コマンドは小さな包み`mirune-tune`を通す**：`mirune-tune <デバイス> {{{channel_type}}} {{{channel}}}`。地デジのチャンネルに`T`を付与して`recisdb tune --device <デバイス> --channel <ch> --no-decode -`を`exec`する | 局の表（`channels.channel`）の書き方（`27`、`BS15_0`、`CS2`。Mirakurunの慣習）を維持するため。ネットワーク越しのマシンは接続先のAPIのパスにこの値を使用するので、recisdbの書き方（`T27`）を局の表に記録すると、このマシンとネットワーク越しを混在させた構成が壊れる。共用のチューナーは放送の種類で書き方が異なるので、コマンドの文字列だけでは記述できない（mirakcはコマンドをシェルに通さず語に分割して起動する前提で考える）。前例は`mirune-remote-stream` |
| I3 | **recisdbの復号は使わない**（`--no-decode`）。復号は`decode-filter`（`arib-b25-stream-test`＋`b25-select`） | recisdbは既定で復号する。指定しないと、カードを2か所から使用し、カードリーダーの選択（`b25-select`）と「暗号のまま録る」扱いが有効でなくなる |
| I4 | **検出の間、mirakcは止めない**。全録している局があるとき・録画中のときは、局の検出を断る。ISDBScannerは使用中のチューナーをスキップして空いているチューナーでスキャンする | 全録がオフなら、mirakc Aはチューナーを持ち続けない。停止して再開する手順（チューナー別のmirakcの形を含む）を作成せずに済む。予約・視聴（B）との競合は §4.3 |
| I5 | **coordinatorからの依頼は、状態ディレクトリの要求ファイル**（カードリーダーの確認と同じ流儀）。`deploy/mirakc/scan.sh`をentrypointが読み込む。インストーラーは同じ`scan.sh`を直接呼び出す | 前例（`card-reader.sh`、`redecode.sh`）と同じ。実装が1つで、結果の置き場と形も1つになる |
| I6 | **局の表の書き方は変えない**。`Channels.json`を`MirakcService`の形に変換して、`importServices`に通す（§5） | 局の表、リング、全録の設定、ネットワーク越しのマシンの取り込みを変更せずに済む |
| I7 | **機械が読む出力は`Channels.json`だけを使う**。`--list-tuners`は端末向けの表示なので、1つの正規表現で読む（§4.1）。スキャンの進み具合は経過時間で出す | ISDBScannerに機械向けの進み具合はない。バージョンとSHA-256で固定するので、表示の形は勝手に変わらない |
| I8 | **ネットワーク越しのマシンの局は、相手の局の一覧を読んで取り込む**（設定画面の`read-channels`／`import-channels`と同じ処理） | 都道府県の表を持たないので、スキャンする物理チャンネルの一覧がない。接続先（Mirakurun／mirakc）は自分の局の一覧をすでに持っている |
| I9 | **`scan-services.sh`（`mirune-scan-services`）は残す** | これは検出ではなく、動作しているmirakc A・Bの「局の確かめのジョブ」の包み（局なしの結果で全録の局が消失する不具合の対策）。ISDBScannerとは役割が異なる |
| I10 | recdvb・recpt1の型の受信コマンドは、DBのマイグレーションで機械的に書き換え、「更新のあと、次のメンテナンス時刻に反映する」仕組みで1回だけ反映する（§6） | 型からデバイスのパスが決定するので、検出し直さなくてよい。反映は設定の変更と同じ中断で済む |

## 1. 入れる場所とバージョンの固定

`deploy/mirakc/Dockerfile`（実行の段）に入れる。mirakc A・Bは同じイメージなので、Bも同じ受信コマンドを使用できる。

| 入れるもの | 取得元 | 固定 |
| --- | --- | --- |
| `isdb-scanner`（x86_64の単体の実行ファイル）→ `/usr/local/bin/isdb-scanner` | github.com/tsukumijima/ISDBScanner のリリース | `ARG ISDB_SCANNER_VERSION`、`ADD --checksum=sha256:` |
| `recisdb_<バージョン>-1_amd64.deb` | github.com/kazuki0824/recisdb-rs のリリース | `ARG RECISDB_VERSION`、`ADD --checksum=sha256:`。`apt-get install`で導入する（依存はaptに解かせる） |
| `deploy/mirakc/tune.sh` → `/usr/local/bin/mirune-tune` | リポジトリ | — |
| `deploy/mirakc/scan.sh` → `/usr/local/lib/mirune/scan.sh` | リポジトリ | — |

- バージョンは、DVB版ドライバーを扱えるもの（ISDBScanner 1.1.0以降、recisdb 1.2.0以降）にする。px4_drvは、インストーラーが導入するフォーク版（`installer.md` §20）がISDBScannerの求めるバージョンを満たす。
- ライセンス：ISDBScannerはMIT、recisdbはGPLv3。ライセンスの文は`/usr/local/share/mirune/third-party/`に配置する。リポジトリを取得してその場でビルドするので、利用者が上流から取得する形になる。イメージを配布する形（`installer.md` §1.2）にするときは、recisdbのソースの扱いを決定する（§10の12）。
- イメージはlinux/amd64のみ（arm64は対象外）。
- recdvb・recpt1は、元のmirakcのイメージに含まれているものがそのまま残る（移行の戻し先にもなる）。

`mirune-tune`の中身の基本の形（給電とPT1〜PT3のchardev版の扱いは §10の9）：

```sh
#!/bin/sh
# mirune-tune <デバイス> <放送の種類> <チャンネル>   例：mirune-tune /dev/pt3video2 GR 27
case "$2" in GR) ch="T$3" ;; *) ch="$3" ;; esac
exec recisdb tune --device "$1" --channel "$ch" --no-decode -
```

- 局の表の書き方とrecisdbの書き方の対応：地デジ`27` → `T27`、BS`BS15_0` → そのまま、CS`CS2` → そのまま（recisdbは`CS2`も`CS02`も受け付ける）。
- BSのTSIDでの選局（`--tsid`）は使わない（§10の10）。

## 2. 依頼の受け口（`deploy/mirakc/scan.sh`）

entrypointが読み込み、`handle_pcscd_request`の並びで要求を確認する（設定を待っている間、1プロセスの形、チューナー別のmirakcの形のどれでも通る）。同じファイルを、インストーラーがスクリプトとして直接呼び出せる（`scan.sh list`、`scan.sh scan`）。

- **要求**：状態ディレクトリの`isdb-scan`（`id=<英数字とハイフン>`、`mode=list|scan`）。受け付けたら削除する。配置するのは全録のmirakc A（`mirakcStateDir`）のみ。
- **結果**：状態ディレクトリの`isdb-scan.d/`。

| ファイル | 中身 |
| --- | --- |
| `result` | `id=`、`at=<epoch>`、`mode=`、`status=done\|failed\|timeout`、`by=web\|installer`、スキャンのときは`gr=`・`bs=`・`cs=`（局の数。コンテナの中の`jq`で数える） |
| `tuners.txt` | `--list-tuners`の出力そのまま（`mode=list`と、スキャンの前に毎回再取得する） |
| `Channels.json` | スキャンの結果（ISDBScannerが出したもの。ほかの出力（mirakc・Mirakurun・EDCBの設定）は使用せず、残さない） |
| `log.txt` | 最後のスキャンの標準出力（調査用。画面には表示しない） |

- `mode=list`：その場で実行する（`timeout 30`）。チューナーを選局しないので、全録が動作していてもよい。
- `mode=scan`：バックグラウンドで実行する（`.isdb-scan.running`に開始の時刻。`redecode.sh`と同じ形で、entrypointの監視を停止しない）。実行している間に到着した要求は受け付けない。`timeout 900`。出力は一時のディレクトリに出させ、`Channels.json`ができたときだけ`isdb-scan.d/`へ移動する（ISDBScannerはrecisdbがないときなども終了コード0で終了するので、成否は`Channels.json`の有無で決定する）。
- 呼び方：`COLUMNS=500 NO_COLOR=1 isdb-scanner --list-tuners`、`COLUMNS=500 NO_COLOR=1 isdb-scanner <出力先>`。`COLUMNS`は、端末でないときの80桁の折り返しで、長い機種名の行が切れないようにするため。`--exclude-pay-tv`は指定しない（§10の4）。
- 試験：`scan.test.ts`（作り物の`isdb-scanner`。`card-reader.test.ts`と同じ組み方）、`tune.test.ts`（引数の組み立て）。

## 3. インストーラー

インストーラーはmirakcより前に実行されるので、チューナーは空いている。

1. **デバイスをコンテナに渡すまで**：`detect_tuner_hw`（PCI・USBのIDからドライバーの要否）、`install_tuner_drivers`、`detect_tuner_nodes`（`compose.local.yml`に記述するノードとメジャー番号）。ISDBScannerはドライバーが導入されていないチューナーを検出できず、コンテナにデバイスを渡す前には実行できないので、ここは置き換えられない。
2. **イメージのビルドのあと、起動の前**に、`docker compose --profile "*" run --rm --no-deps --entrypoint /usr/local/lib/mirune/scan.sh mirakc-a list`を実行する。`compose.local.yml`のデバイスの渡し方がそのまま有効になる。結果は状態ディレクトリ（`<データの置き場>/mirakc-a/isdb-scan.d/`）に`by=installer`で残る。
3. **局の検出**は、新規に導入するとき（mirakc-aのコンテナがまだない）で、チューナーが1本以上検出されたときに行う。質問は、ほかの質問と一緒に最初に行う（回答の鍵`SCAN_CHANNELS`。回答の控えには残さない。既定は§10の6）。ビルドのあとに`… scan.sh scan`を実行し、ISDBScannerの表示（進み具合と検出された局）をそのまま端末に出力する。
4. **もう一度実行したとき・`--reconfigure`・`--regenerate-compose`**：`list`のみ実行する（全録が動作していても安全）。局の検出はしない。
5. `.env`には`MIRUNE_DETECTED_CARD_READER`を記録する。

表示方法（whiptail。`installer.md` §21の構成）：

- 最初の質問：「受信できる局をいま検出しますか？（約6分。アンテナをつないでから行ってください。あとでブラウザの初期設定でも検出できます）」（`--yesno`）。チューナーのハードウェアが検出されないときは質問しない。
- ビルドと検出の進みは端末に出力する（画面にしない）。
- 終わりの案内に、検出したチューナー（`tuners.txt`の行）と局の数（`result`の`gr`・`bs`・`cs`）を表示する。

失敗と時間：

| 場合 | 扱い |
| --- | --- |
| チューナーなし（ドライバーなし、再起動が必要、接続していない） | 停止しない。再起動して`--regenerate-compose`するよう警告する。検出はスキップする |
| 検出が0局・失敗・時間切れ（15分） | 停止しない。「局が見つかりませんでした。アンテナの接続を確かめて、ブラウザの初期設定で検出し直してください。」と出して進む |
| かかる時間 | 一覧は数秒。検出は地デジ13〜62chを全部と、BS・CSのチューナーがあれば3回で、約6分（上流の目安） |
| `--dry-run`、`--check` | 実行しない（実行するコマンドを表示するのみ） |

検出したチューナーと局は、Miruneに自動では登録しない（`installer.md` §20）。ブラウザの初期設定が、結果を初期値として使用する（§4）。

## 4. 初期設定ウィザードと設定画面

画面の配置と文は`isdb-scanner-ui.md`に記載する。

### 4.1 手順2 チューナー（このマシン）

- 機種を選択させない。「このマシン」を選択すると、`tuner_hosts`の行（`local`）を作成して`POST /api/setup/hosts/:id/detect`を依頼する（ネットワーク越しと同じAPI）。
- coordinatorの`detect-tuners`は、このマシンのとき、`mode=list`を依頼して`tuners.txt`を読み込む（`parseTunerList`、`packages/shared/src/domain/isdb-scan.ts`）。読むのは、3つの見出し（ISDB-T／ISDB-S／マルチ）と、`[Chardev|V4L-DVB] <名前> (<デバイスのパス>) (Busy)`の行のみ。
- 結果：見出しから受信できる放送（ISDB-T → 地デジ、ISDB-S → BS・CS、マルチ → 共用）、名前（`#1`などを除いたものを`tuners.preset`に記録し、画面の機種名に使用する）、デバイスのパス、使用中か。
- 画面は検出したチューナーをそのまま表示する：「PT3（地デジ2本、BS・CS 2本）が見つかりました。」。用途はMiruneが決定する（`decideTunerRoles`）。「次へ」で`tuners`に書き込む。名前は`t1`・`s1`・`m1`…、受信コマンドは`localTunerCommand(device)`（`mirune-tune <デバイス> {{{channel_type}}} {{{channel}}}`）。
- chardev版とDVB版の両方があるときは、ISDBScannerがchardev版を先に使用するので、受信の方法は選択させない。
- **見つからないとき**：確認すること（チューナーの接続、ドライバー、インストールのあとに接続したチューナーは`install.sh --regenerate-compose`と更新が必要）と、「もう一度確認」「ネットワーク越しのマシンを使う」を表示する。手入力（§7）は、許可されているときのみ表示する。
- 使用中（Busy）のチューナーも一覧に出す（登録はできる）。
- インストーラーの結果（`by=installer`の`tuners.txt`）があっても、手順2は開いたときに再取得する（数秒で済み、古い結果を表示しないため）。

### 4.2 手順2（ネットワーク越しのマシン）

`probeRemoteHost`で`/api/tuners`を読み込む。

### 4.3 手順3 チャンネルの検出

- 「受信できる局を検出」の1つのボタンと「約6分」の案内にする。都道府県は選択させない。
- `POST /api/setup/scan`の入力は`{ includeBsCs, reuse? }`。作業の種類は`scan-channels`。
- coordinatorの`scan-channels`：
  1. 全録している局があるか、録画器が録画中なら断る。予約・視聴（B）で予約録画が実行中である、または15分以内に開始する予約があるときも断る（ISDBScannerがBのチューナーを一時的に使用するため）。
  2. このマシンのチューナー（使わない以外）があれば、`mode=list`で空きを確認して、空いているチューナーが1本もなければ「チューナーがすべて使用中」で失敗にする。空きがあれば`mode=scan`を依頼し、`result`を5秒ごとに読み込む（上限15分）。`Channels.json`を`servicesFromIsdbScan`（§5）で変換して`importServices`に通す。
  3. ネットワーク越しのマシンがあれば、マシンごとに`importChannels`（接続先の`/api/services`を読み込んで取り込む）を通す（I8）。
  4. 結果は`found`、`channelsWithServices`、`importedCount`。BS・CSがあれば有料の局の確認を積む。
- **BS・CS**：ISDBScannerはBS・CSのチューナーがあれば必ずスキャンする（選択できない）。画面の「BS・CSの局も使う」は、取り込む放送の種類（`importServices`の`types`）として適用する。選択しなければ地デジのみ取り込み、あとで選択すれば、スキャンし直さずに`Channels.json`から取り込む（`reuse`）。
- **インストーラーの結果**：局の表が空で、`isdb-scan.d/Channels.json`があるとき、手順3は前の検出の結果を示し、「この結果を使う」（`reuse: true`。スキャンせずに取り込む）と「検出し直す」を出す。
- **進み具合**：`scanning`（経過と見込み360秒）、`importing`。検出した局は、完了してから順に追加する（`setup-wizard.md` §4.1）。`log.txt`を読み込んで途中から追加することはしない（端末向けの表示を読むことになるため。I7）。
- **0局のとき**：確認すること3つ、「もう一度検出する」「チューナーに戻る」。深夜は停波で検出されない局がある（上流の注意事項）ことを、たたんだ「見つからない局があるとき」に記載する。
- 検出のあと、mirakc Aは設定を待ったままにする。「全録を始める」で本来の設定が適用される。

### 4.4 設定画面「マシンと保存先」

- **チューナーの検出し直し**（このマシン）：`POST /api/settings/machines/hosts/:id/detect`。`mode=list`なので、全録中でも行える。検出したチューナーを一覧に反映する（登録済みのチューナーは、デバイスのパスで突き合わせて用途を維持する。新しく検出したものは「使わない」で追加する）。
- **局の取り込み**（このマシン。`channels/read`・`channels/import`）：全録している局がなく録画中でもなければ、ISDBScannerでスキャンしてから数を表示する。全録中は、mirakc A・Bの局の一覧から読み込む。前回の`Channels.json`があれば、その日付と数も表示して、スキャンし直さずに取り込める。
- ネットワーク越しのマシンは、接続先の一覧を読み込む。

### 4.5 coordinatorとAPI

- **要求の出し入れ**：`apps/worker/src/roles/coordinator/isdb-scan.ts`の`requestIsdbScan`が、状態ディレクトリに`isdb-scan`（`id=<UUID>`、`mode=`）を一時の名前から`rename`で配置し、`isdb-scan.d/result`の`id`が依頼したものと同じになるのを待つ（`card-reader.ts`と同じ形）。上限は、受け付けられるまで60秒（過ぎても要求のファイルが残っていれば、取り下げて`unverifiable`）、一覧は90秒（超えたら`unverifiable`）、スキャンは15分（超えたら要求を取り下げて`timeout`）。`scan.sh`は、スキャンのときに`result`のコピーを`scan-result`にも残す（あとの`list`が`result`を上書きしても、いつ・誰（web／installer）が検出したかが残る。`readLastScan`が読む）。
- **detect-tuners（このマシン）**：`listIsdbTuners`（`mode=list`。全録中でも行える）→`parseTunerList`。結果の`tuners[]`は`name`（`#1`などを除いた機種名）、`types`（地デジ`['GR']`、BS・CS`['BS','CS']`、共用`['GR','BS','CS']`）、`band`、`device`、`busy`、`driver`（`chardev`／`dvb`）。1本もなければ`failure: 'not_found'`（確認できて0本）、確認できなければ（要求が受け付けられない、出力が読めない）`failure: 'unverifiable'`。どちらも作業は`done`で返す（画面が種類で案内を出し分ける）。`parseTunerList`はデバイスのパスが決まった形（`isDetectedDevicePath`）でない行をスキップする（受信コマンドに指定できないため）。見出しが1つも読めなければ`null`（確認できない）。
- **scan-channels**：入力は`{ includeBsCs, reuse }`。`reuse`なら`Channels.json`だけを読み込む（なければ`no_previous_result`）。そうでなければ、このマシンのチューナー（使わない以外）があるときに、`assertCanScan`（全録している局→`timeshift`、録画器が録画中→`recording`、予約が`recording`または15分以内に開始する（`scheduled`・`rescheduling`）→`reservation`）→`mode=list`（0本なら`no_tuner`、全部`Busy`なら`tuners_busy`）→`mode=scan`（`result`を5秒ごとに読み込み、`scanning`の経過と見込み360秒を記録する）。ネットワーク越しのマシンは、マシンごとに接続先の局の一覧を読み込む（`remote_read`）。そのあと`importServices`に通す。取り込む放送は`includeBsCs`で決定し、偽なら地デジのみ（BS・CSもスキャンして`Channels.json`に残す）。取り込む局が0なら`no_channels`。結果には`lastScan`（検出した日時、放送ごとのテレビの局の数、`by`）を含める。
- **失敗の種類**：失敗した行の`result`に`{ kind: 'failed', reason }`を書き（`SetupFailure`）、`toTaskView`は`result`を`null`にして`errorKind`に出す。種類は`timeshift`、`recording`、`reservation`、`tuners_busy`、`no_tuner`、`timeout`、`unverifiable`、`scan_failed`、`no_channels`、`no_previous_result`、`remote_read`、`import_failed`、`other`（`setupFailureReasons`）。失敗の文は`error`に入れる。
- **read-channels／import-channels**：入力の`source`は`auto`（既定）か`last`。このマシンの`auto`は、全録している局がなく録画中でも予約録画中でもなければISDBScannerでスキャンして数える／取り込む（`source: 'scan'`）、そうでなければmirakc A・Bの一覧から読み込む（`source: 'list'`）。`last`はスキャンせずに`Channels.json`から。`read-channels`の結果に`source`と、前回の検出の要約`lastScan`を含める（設定画面が「調べてから数えた」のか「一覧から読んだ」のかを出し分け、前回の結果があればスキャンし直さずに取り込める）。**調べて数えたあとに取り込むときは、画面が`source: 'last'`を送る**（`auto`のままだと、取り込みでもう一度スキャンしてしまう）。ネットワーク越しのマシンは`source`によらず、常に接続先の一覧。
- **API**：`POST /api/setup/scan`は`{ includeBsCs, reuse? }`。`POST /api/setup/hosts/:id/detect`と`/api/settings/machines/hosts/:id/detect`はこのマシンにも通る。`channels/read`は本文`{ source? }`（省略できる）、`channels/import`は`{ types, source? }`。

## 5. `Channels.json`から局の表へ

`servicesFromIsdbScan(json): MirakcService[]`（`packages/shared/src/domain/isdb-scan.ts`。副作用なし）。`Channels.json`は`Terrestrial`・`BS`・`CS`の3つの配列（電波ごと。中に局の配列`services`）。形はzodで確認し、未知の欄は無視する。

| `MirakcService`の欄 | `Channels.json`の値 |
| --- | --- |
| `id`（`channels.mirakc_service_id`） | `network_id × 100000 + service_id`（mirakc・Mirakurunと同じ式） |
| `networkId`、`serviceId` | `network_id`、`service_id` |
| `name` | `service_name` |
| `type` | `service_type`（`importServices`は1（テレビ）だけ取り込む。ワンセグ・データ・臨時は含まれない） |
| `channel.type` | `Terrestrial` → `GR`、`BS` → `BS`、`CS`（CS1・CS2）→ `CS` |
| `channel.channel` | 地デジ`T27` → `27`、BS`BS15/TS0` → `BS15_0`、CS`ND02` → `CS2`（ISDBScannerの`physical_channel_recpt1`と同じ。局の表と同じ書き方） |
| `remoteControlKeyId` | `remote_control_key_id`（地デジのみ） |
| `logoId` | なし（すでにある値を残す） |

- 同じ局が複数の物理チャンネルで受信できる地域では、ISDBScannerが信号の強いほうだけを残す。
- 有料かどうか（`is_free`）は使用しない（「見られない有料チャンネルの印」の確認がそのまま動作する）。
- mirakcの設定の生成（`packages/shared/src/mirakc/config.ts`）は、このマシンのチューナーの`tuners.command`をそのまま使用し、局は`type`と`channel`をそのまま記載する。チューナー別のmirakcの形（`shards.ts`）も同じ。

## 6. 既存の環境の移行

対象は、このマシンのチューナーで、受信コマンドがrecdvb・recpt1の型のもの。

| 移行前の値 | 移行後の値 |
| --- | --- |
| `recdvb --dev <n> {{{channel}}} {{{duration}}} -` | `mirune-tune /dev/dvb/adapter<n>/frontend0 {{{channel_type}}} {{{channel}}}` |
| `recpt1 --device <パス> {{{channel}}} {{{duration}}} -` | `mirune-tune <パス> {{{channel_type}}} {{{channel}}}` |
| ほか（手入力） | 変更しない |

- DBのマイグレーション`0060_tuner_command_mirune_tune`が、`tuner_hosts.kind = 'local'`のチューナーのうち、型と完全に一致するものだけを`regexp_replace`で書き換える（recpt1のデバイスは`pt3video`・`pxmlt8video`・`px4video`の番号付きのみ。ほかのパスは手入力として残す）。ネットワーク越しのマシンと局の表は変更しない（I6）。
- 反映は：`update.sh`が本体を再作成したあとの`admin mirakc generate --target a --at-maintenance`が、設定の差異を検出して、次のメンテナンス時刻に反映する版を作成する（`timeshift-hot-change.md` §4.6）。Bも同じ。
- **全録を止めずには移せない**。受信コマンドが変更されるので、全録用の全チューナーのmirakcが再起動される（1回。停止するのは約3〜8秒と、書きかけのチャンクの分で最大約80秒。設定の変更と同じ）。**更新そのものでは、mirakc Aは作り直されない**（`update.sh`は、利用者が全録の再作成を選択したときだけ再作成する）。再作成しないあいだ、動作しているコンテナは古いイメージ（`mirune-tune`・recisdbがない）のままで、反映は動作しているコンテナの中で設定を読み直すだけなので、このまま受信コマンドが`mirune-tune`に切り替わると、全録が受信できなくなる。そこで、次の守りを設ける。受信の方法の切り替えには、全録の再作成が必要である。
- **更新の守り**（古いイメージのmirakcに、`mirune-tune`を使用する設定を反映しない）：
  - mirakcのentrypointが、起動のたびに状態ディレクトリへ`image-features`（1行1つ。`mirune-tune`と`recisdb`の両方があるイメージは`mirune-tune`の行）を書き直す（`lib.sh`の`write_image_features`）。AとBの両方。ファイルがない（古いイメージ）ときは、使用できないとみなす。
  - 設定を作成する側（`admin mirakc generate`。`--at-maintenance`・`--reload`・`--reload-if-changed`・指定なし。`--out`は試し書きなので守らない）と、反映する側（coordinatorの`applyRevision`。設定画面の保存で作成された版も含む）は、設定（チューナー別のmirakcの形なら各設定も）が`mirune-tune`を使用し、その状態ディレクトリの印にないとき、版を作成しない・反映しない（`imageLacksMiruneTune`）。生成コマンドは終了コード6（`EXIT_IMAGE_OUTDATED`）で終了し、`update.sh`が警告にして`--include-recording`での再作成を案内する。反映する側は版をfailedにして、「設定は反映していません」の通知を出す（録画は現在のまま継続する）。
  - 受信コマンドが`mirune-tune`でない設定（`tuner command-revert`で戻したもの、手入力）は、印がなくても作成できる・反映できる。
  - `update.sh`は、全録の設定の確認（`admin mirakc generate --target a --at-maintenance`）を、**全録を作り直したあとに**行う（再作成する前は、動作しているのが古いイメージのため）。再作成したあとは新しいイメージの印があるので、受信コマンドの切り替えが、次のメンテナンス時刻に反映する版になる。再作成を断ったときは、版は作成せず、警告を出す。Bも同じ守り（Bは更新で再作成されるが、予約録画中で入れ替えを延期したときは古いまま残る）。
- 戻し方：`admin tuner command-revert`（`revertTunerCommand`）が、このマシンのチューナーのうち、マイグレーション0060が書き換えた型（DVB版のフロントエンド0の`recdvb`、`pt3video`・`pxmlt8video`・`px4video`の`recpt1`）に該当するものだけを移行前の形に戻す。DBを書き換えるだけで、mirakcへの反映は`admin mirakc generate --target a --at-maintenance`（Bも）で行う（`tuner set`と同じ）。表にない形（検出したデバイスが`frontend1`など）と手入力は戻さない。recisdbで受信が悪くなったときに使用する。
- mirakcの設定の生成は`tuners.command`をそのまま記載する。`channel_type`は、mirakcの受信コマンドに渡る値（`channel_type`・`channel`・`extra_args`・`duration`）にある（`deploy/mirakc/remote-stream.sh`の前例）。
- 上流は、PT1〜PT3のDVB版ドライバーでの動作を確かめていない（ISDBScannerのReadme）。

## 7. 外すもの、残すもの

持たないもの：

| もの | 代わり |
| --- | --- |
| 機種の表 | 検出の結果、`localTunerCommand`、`isDetectedTunerCommand` |
| 都道府県の表、BS・CSの一覧 | ISDBScanner |
| 検出用の一時的なmirakcの設定 | `scan.sh`と`Channels.json` |
| インストーラーの機種の見当（`MIRUNE_DETECTED_TUNER`） | `tuners.txt` |
| 画面の機種の選択、受信の方法、デバイスの番号、都道府県の選択 | §4 |

残す：

- `deploy/mirakc/scan-services.sh`（I9）。
- `packages/shared`の`tuner-command.ts`：`isValidTunerName`、`isValidTunerCommand`、`isCustomCommandEnvFlag`、`bandFromTypes`、`localTunerCommand`、`isDetectedTunerCommand`、`isDetectedDevicePath`（`parseTunerList`が使用する）、`revertTunerCommand`。
- `detect_tuner_hw`、`install_tuner_drivers`、`detect_tuner_nodes`、カードリーダーの検出（§3の1）。
- ネットワーク越しのマシンの検出と局の取り込み（`remote-host.ts`、`channel-import.ts`）。
- `tuners.preset`の列（検出した機種の名前を記録する）。

**手入力の受信コマンド**（`tuner-command.md`）：

- `isDetectedTunerCommand`：`mirune-tune <デバイス> {{{channel_type}}} {{{channel}}}`と完全に一致し、デバイスが`/dev/dvb/adapter<数字>/frontend<数字>`か`/dev/<英小文字と数字>video<数字>`の形のもの。サーバー（`validateTunerList`。`commandsNotAllowed`）で確認する。
- 保存してあるコマンドは、そのままなら通す（移行していない型も、これで保存し直せる）。
- 手入力は、ISDBScannerが検出しない機器（対応していないドライバー、ケーブルテレビのパススルーなど）のために残す。許可の方法はインストーラーと管理コマンド。

## 8. 段の分け方と確かめ方

- 試験は作り物の道具で行う。`tuners.txt`と`Channels.json`は、実機の出力をサンプルにする。
- 実機では、全録を止めずに、`isdb-scanner --list-tuners`で全録中のチューナーにBusyが付き全録の欠けが出ないこと、空いているチューナーで`mirune-tune <デバイス> GR <ch>`を数分受信してドロップがないことを確かめる。
- `--list-tuners`は全録を停止せずに確認できる見込み（DVB版は読み取りで開いて名前を読み、使用中かは書き込みで開けるかで判定するだけで、選局しない）。スキャンは、空いている地デジのチューナーがあれば、コンテナの中で手動で実行すれば全録を停止せずに確認できる見込み（ISDBScannerは使用中のチューナーをスキップする）。画面からの局の検出は全録中は断るので、確かめるには全録の局を一時的にオフにする必要がある。
- インストーラーは`install-*.test.ts`（一覧、検出の質問、スキップする条件、0局）と、チューナーのないVMでの通しで確かめる。

## 9. 直す文書と画面の言葉

画面の言葉（`ui-wording.md`の決まり）：

- ISDBScanner、recisdb、`mirune-tune`、デバイスのパス、Busy、物理チャンネルは画面に表示しない。受信コマンドは「受信の設定」の欄にのみ表示される。
- `ui-wording.test.ts`の禁止の語に`recisdb`、`ISDBScanner`を含める。

## 9.1 配置パターンでの確認

| パターン | 動き |
| --- | --- |
| 一体（1） | このマシンのチューナーをISDBScannerで検出し、局をスキャンする。A・Bとも`mirune-tune` |
| 分離（2）・複数のチューナーPC（6） | このマシンのチューナーがなければ、`isdb-scanner`は実行しない。局は接続先の`/api/tuners`と`/api/services`から取得する |
| このマシンとネットワーク越しの混在 | 局の表の書き方が共通なので、同じ局をどちらのチューナーでも受信できる（I2・I6） |
| インストーラーで用意するチューナーPC（`tuner-pc-setup.md`） | チューナーPCで、このマシンのmirakcのイメージの`scan.sh`（ISDBScanner）を実行し、結果から設定を生成する。Miruneからは接続先の局の一覧を取り込む |
| 予約・視聴を用意しない（3）、既存のMirakurunを共用（4） | 影響しない |
| 変換マシンの追加 | 関係しない（変換マシンにmirakcはない） |
| Windows（WSL2） | このマシンのチューナーはない（一覧が空） |

## 10. 確認事項

1. **要件「対応チューナー」**。アプリはチューナーをmirakc / Mirakurunを通して使い、検出のときだけISDBScanner（recisdb）がこのマシンのチューナーを直接開く。
2. **都道府県は選択させない**。地デジは常に13〜62chの全部をスキャンし、約6分で固定。
3. **BS・CS**は常にスキャンし、「BS・CSの局も使う」を選択したときだけ取り込む。あとで選択すればスキャンし直さずに取り込める。
4. **有料の局**。`--exclude-pay-tv`は使用しない。指定するとCSをスキャンせず、BSの有料の局が設定から除外される。Miruneには「見られない有料チャンネルの印」があるので、局は全部取り込んで印で区別する。
5. **ネットワーク越しのマシンの手順3**は、接続先（Mirakurun／mirakc）の局の一覧を読み込んで取り込む（設定画面の「局の取り込み」と同じ処理）。
6. **インストーラーでの局の検出**は、チューナーが検出されたら質問する。既定は「はい」（`--yes`でも行う。約6分延長される）。検出したチューナーと局は自動で登録しない（`installer.md` §20）。
7. **既存の環境の移行**は更新で自動とする（マイグレーションと、「次のメンテナンス時刻に反映」。メンテナンス時刻に1回、全録が中断する。§6）。recisdbがPT3のDVB版ドライバーで安定して受信できないときの扱い（chardev版のドライバーに替える、DVB版のデバイスだけrecdvbを残す、上流に報告して待つ）は決まっていない。
8. **全録中の局の検出**は断る。
9. **アンテナへの給電（`--lnb`）**：
   - `mirune-tune`は、PT1・PT2・PT3のchardev版（`/dev/pt1video*`、`/dev/pt3video*`）のみ、recpt1（mirakcのイメージに含まれているもの）で受信する。局の表の書き方（`27`、`BS15_0`、`CS2`）をそのまま渡す。ほかはrecisdb。
   - 理由：recisdbのchardev版（1.3.2の`recisdb-rs/src/tuner/linux/character_device.rs`）は、`--lnb`がないと、BSでも地デジでも選局のたびに`PTX_DISABLE_LNB`を発行する。pt3_drv（m-tsudo/pt3の`pt3_pci.c`）とpt1_drv（stz2012/recpt1の`driver/pt1_pci.c`）は、これを受けると、使用中のBSのチューナーが1本以下ならボード全体の給電を切る（pt3_drvは`lnb_force=1`のときのみ無視する）。そのため、ドライバーの設定（`options pt3_drv lnb=2`など）での給電が有効にならず、BSを1本録画しているときに同じボードで地デジを選局すると、その録画の給電も切れる。recpt1は、BSのときだけ`LNB_ENABLE(0)`（0は「ドライバーの設定に従う」）を発行し、地デジでは給電のioctlを発行しない。px4_drvとDVB版のrecisdbには、この問題がない。
   - 残る問題：局の検出（ISDBScanner）は内部でrecisdbを使用するため、chardev版のPT1〜PT3でドライバーの設定から給電している環境では、BS・CSが検出されないことがある。検出は全録中・録画中には断るので、録画の給電は切らない。
   - 給電の設定：`tuners.lnb_power`でチューナーごとに持つ（既定はオフ。このマシンのBS・CSのチューナーのみ）。オンのチューナーは受信コマンドが`mirune-tune --lnb …`になり、BS・CSのときだけ給電する。局の検出は、このマシンのBS・CSのチューナーのどれかがオンなら給電する（検出が見るのはDBの値なので、初期設定は検出を頼むAPIで先に書く）。画面は、設定「マシンとチューナー」のチューナーの表（列「アンテナへの給電」）と、初期設定の局の検出（「チューナーからアンテナに給電する」）。BS・CSが見つからなかったときは、給電を案内する。管理コマンドは`tuner set --lnb on|off`。
10. **BSのTSIDでの選局**は使わない。ISDBScannerの設定は、px4_drvとDVB版でBSを`--tsid`で選択する（帯域の再編で相対の番号が変更されても受信できる）が、Miruneの局の表にはこの欄がない。再編のときは検出し直す。
11. **画面の配置**は`isdb-scanner-ui.md`のとおりとする。
12. **recisdb（GPLv3）の同梱**。その場でのビルドでは、利用者の環境が上流から取得する。イメージを配布する形にするときのソースの添え方（固定のソースをイメージに含める）は決まっていない。

## 11. 未確認

- `--list-tuners`を全録中に実行しても、録画に影響しないこと。
- recisdbの、PT3のDVB版ドライバーでの受信（ドロップ、長時間）と、`--no-decode`を指定したときの出力がrecdvbと同じ扱いで復号できること。
- 端末でないときの`isdb-scanner`の出力の形（色の符号、折り返し）。`COLUMNS`と`NO_COLOR`で十分か（不足すれば`TERM=dumb`を追加する）。
- スキャンのとき、recisdbがコンテナのpcscd（カード）にアクセスすること。全録がオフの間なので復号器とは重ならない見込みだが、解き直し（`redecode`）と重なったときの動作。
- ISDBScannerの局の名前（`service_name`）と、mirakcの局の名前の書き方の差異（全角・半角）。異なれば、全録を開始したあとの取り込みで名前が変更される。
- mirakcがコマンドをシェルに通すかどうか（`mirune-tune`はどちらでも動作する）。
- 予約・視聴（B）の番組情報のジョブと検出が重なったときの動作（ISDBScannerがスキップする、Bのジョブが次の回でやり直す見込み）。重なりが多ければ、検出の間だけBを待たせる要求を追加する。
- px4_drvの機種と、地デジ専用のDVBの機種での検出。

## 12. インストーラーとコードの構成

- **インストーラー**：`docs/design/installer.md` §22。`lib.sh`の`isdb_run`・`isdb_check_tuners`・`isdb_applicable`、`install.sh`の質問（`SCAN_CHANNELS`）、ビルドのあと・起動の前の確認と検出（`--dry-run`は表示のみ）、導入したあとの実行は一覧のみ。
- **受信コマンドの型**：`packages/shared`の`tuner-command.ts`（§7）。

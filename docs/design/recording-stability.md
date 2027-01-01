# 全録の安定性（固まり・落ち・起動失敗への備え）

全録が固まる・落ちる・起動に失敗する場合などへの備えの設計である。固まったmirakcの自動の起こし直し（§2）、DBの生存確認の待ち時間（§3）、起動に失敗して止まった全録の起こし直し（§4）、全録を落とされにくくする設定（§5）とHDDのI/Oスケジューラ（§6）などを扱う。

## 1. 備える対象

- mirakc A（全録）は、`deploy/mirakc/entrypoint.sh`と`shards.sh`の見張りが、mirakcの**終了**を5秒で起こし直す（`kill -0`で見る）。プロセスが生きたまま応えなくなった（固まった）ときは、終了しないので、起こし直せない。コンテナのhealthcheck（`healthcheck.sh`）はunhealthyにするだけで、Dockerは起こし直さない。
- Postgresの生存確認の待ちが短いと、I/Oで接続が待たされたときに失敗する。
- 起動のときにチューナーのデバイスがないと、mirakc-aのコンテナは起動に失敗して止まる。Dockerは起こし直さない。
- cgroupの守り（CPUの重み、`oom_score_adj`）がないと、メモリやCPUが足りないときに全録が変換やCM解析と同じ扱いになる。
- 全録のHDDのI/Oスケジューラが`none`だと、CM解析などの`ionice`が効かない。

## 2. 固まったmirakcの自動の起こし直し

見張りの輪（1プロセスの形は`entrypoint.sh`の動作中の輪、チューナー別のmirakcの形は`shards.sh`の`run_shard`の輪）に、API（`/api/version`）の問い合わせがある（`lib.sh`の`mirakc_hung`、`hang_kill`）。**続けて応えない回数がしきい値に達したら、そのmirakcを終わらせる**（TERM、10秒待ってKILL）。終わらせたあとは、mirakcが自分で終わったときと同じ道（`wait`→`write_restart_result crash`→`RESTART_DELAY`→起動）で起こし直す。ポートは、そのmirakcの`current/config.yml`の`server.addrs`の`http`から読む（A・B・チューナー別のmirakcのどれも、同じ読み方）。読めなければ見張らない。

| 設定 | 既定 | 根拠 |
| --- | --- | --- |
| `HANG_INTERVAL` | 30秒 | healthcheck（15秒）より粗くする。問い合わせ自体が負荷にならない軽さ（`/api/version`は状態を持たない）で、固まりの判定に秒単位の細かさは要らない。0で無効 |
| `HANG_LIMIT` | 6回 | 30秒×6回＝**3分以上**応えないときだけ終わらせる。I/Oが詰まっている最中に起こし直すと、リングの読み込みとdata-fileの検査が重なって悪化しうる。一時的な詰まり（HDDの一時停止、仮想マシンのバックアップなど。数十秒）では動かず、回復しない固まりだけを対象にする |
| `HANG_TIMEOUT` | 10秒 | healthcheckのtimeout（5秒）の倍。詰まった側の遅い応答を、失敗に数えすぎない |
| `HANG_GRACE` | 180秒 | 起動してからの180秒は見ない。起動の直後は、リングとdata-fileの検査とEPGの読み込みでAPIが遅い。`ROLLBACK_WINDOW`（60秒）と`CRASH_WINDOW`（60秒）より長いので、この起こし直しが「入れ替えた直後に落ちた」（戻し）や「続けて落ちた」（立て直し）の数に入らない |

- **残し方**：終わらせたあとの`restart-*.result`は`reason=crash`、`message`は「API が6回続けて応えず、固まったと見て終わらせた」。`recording_events`の理由は既存の4種（`reload`・`update`・`crash`・`start`）のままで、coordinatorの通知（`recording_down`・`recovered`）は録画の途切れの検出から出るので、矛盾しない。`inconsistent`は0にする（記録の異常ではないため、立て直しの対象にしない）。
- **やらないこと**：mirakcのAPI以外（チューナーの受信、リングの書き込みの滞り）は見ない。応えるが録画が止まっているmirakcは、coordinatorの`recording_down`の通知に任せる。

## 3. DBの生存確認の待ち時間

`deploy/compose.yml`のPostgresのhealthcheckは、`interval: 30s`（起動の直後は2秒おき）、`timeout: 15s`、`retries: 6`、`start_period: 120s`とする。生存確認の接続がI/Oで待たされても、短い待ちで失敗にしないためである。これは落ちること自体を防ぐものではない。落ちる場合は、Postgresのログ（`log_disconnections`で接続の名前と長さが残る）と終了コードから原因を調べる。healthcheckは状態の表示だけで、Dockerは起こし直さない（`restart: unless-stopped`が落ちたときに起こす）ので、待ちが長くても、落ちたときの復旧は遅くならない。

## 4. 起動に失敗して止まった全録の起こし直し

`deploy/storage/watch.sh`の`revive_failed`が起こし直す。タイマー（1分ごと）の1回ごとに、`mirakc-a`・`mirakc-b`・`worker`・`web`のコンテナが**エラーが残って止まっている**（`exited`か`dead`で`State.Error`がある。チューナーのデバイスがなく起動に失敗した、など）なら、`docker start`する。チューナー別のmirakcは`mirakc-a`の中で動くので、コンテナ1つの起こし直しで足りる。

起こさないもの：

- エラーなしで止まっているもの（利用者が止めた）。
- コンテナが作られていないもの（`managed-b`のprofileで外した`mirakc-b`、まだ作っていない`mirakc-a`は、`docker ps -a`に出ない）。
- 更新の最中のもの。`deploy/update/update.sh`が、コンテナを作り直す前（`--check`の終わりのあと）に`deploy/.update-state/running`にpidを書き、終わるか中断すれば消す（`on_exit`）。見張りはpidが生きているときだけ「更新の最中」とみなす（強制終了で印が残っても、pidが死んでいれば起こす）。
- 録画用のディスクが見つからない間と、戻ったあとの確認（`installer.md` §17.4。同じ見張りが起動を扱う）。

回数と間隔：1回目はすぐ、そのあとの間隔は60秒から始めて回ごとに倍（60、120、240、…秒。上限1800秒）、**8回で諦める**（`WATCH_REVIVE_BASE`、`WATCH_REVIVE_CAP`、`WATCH_REVIVE_MAX`）。諦めたことはログ（journal）に1回だけ残す。根拠：デバイスがないのは、チューナーのドライバの読み込みの遅れ（起動の直後）か、本当の故障（抜けた）。前者は数分で直るので短い間隔で足り、後者は起こし続けても直らないので、間隔を延ばして最後に諦める。8回で合計およそ1時間半（60＋120＋240＋480＋960＋1800＋1800秒）。動いていれば（`running`）数え直す。状態は`<MIRUNE_DATA_DIR>/storage-watch/revive-<サービス>`（「回数 最後の時刻」）。

この見張りは、systemdのタイマーから、またはcomposeの`guard`コンテナ（60秒のループ。`installer.md` §17.4.1）から動く。guardでは、更新の最中の印のpidを、ホストの`/proc`（`/host/proc`）で見る。ホストにsystemdの部品がある間はguardは動かない。

**限界**：

- 見張りのタイマー（`mirune-storage-watch.timer`）は、インストーラーが**システムのディスクとは別のディスクの置き場があるとき**だけ置く（§17.4）。ない環境では、この起こし直しは動かない。タイマーを常に置くようにするかは未決。
- **Windows（WSL2）の構成では`watch.sh`（systemd）がない**（`installer.md` §13）。対象外。同じ仕組みを入れるなら、WSL2のdistroでsystemdを有効にしたうえで同じタイマーを置くか、Windowsのタスクスケジューラ（起動のタスク、§13.3）が、定期的に`wsl -d <distro> -- sh deploy/storage/watch.sh`を呼ぶ形が考えられる（提案。未実装）。
- 通知は出さない（ログのみ）。録画が止まったことは、coordinatorの`recording_down`が知らせる。

## 5. 全録を落とされにくくする（`deploy/compose.yml`）

| サービス | 設定 | 理由 |
| --- | --- | --- |
| `mirakc-a` | `oom_score_adj: -500`、`cpu_shares: 2048` | メモリが足りなくなったとき、変換やCM解析より先に全録が殺されない。CPUが取り合いになったとき、既定（1024）の2倍の取り分。`-1000`（殺されない）は、暴走しても止まらないので使わない |
| `mirakc-b` | `oom_score_adj: -300`、`cpu_shares: 1536` | 予約録画も守る。全録よりは弱く |
| `postgres` | `oom_score_adj: -200` | DBが落ちるとMiruneは全録の状態を読めない |
| `worker` | `oom_score_adj: 300` | 変換・CM解析・再生の変換は、メモリが足りないとき全録より先に落ちてよい（キューが再実行する） |
| `asr` | `oom_score_adj: 500`（既存の`cpu_shares: 64`、`mem_limit`はそのまま） | 最も後回しにしてよい処理 |

メモリの上限は §10.3。

負の`oom_score_adj`はDockerデーモンがrootで動く構成（インストーラーの構成。rootlessのDockerは対象外）で設定できる。**composeのmirakc-aの定義を変えると、配備のとき全録のコンテナの作り直しが要る**（§7）。

## 6. HDDのI/Oスケジューラ

全録のHDDのスケジューラが`none`だと、CM解析・変換の読み出しに`ionice`（低い優先度）を付けても効かず、全録の書き込みが待たされる。

- **インストーラー**：全録の置き場所（`MIRUNE_RING_ROOT`）が載っているディスクの`/sys/block/<名前>/queue/scheduler`を読み、`none`なら**勧める文を表示する**（`lib.sh`の`io_scheduler_advice`、`disk_name_of`。`storage_guard`から呼ぶ）。**自動では変えない**。理由：udevの規則はこのマシンのほかのディスクにも及ぶ恒久の変更で、root権限が要り、Miruneの外のものに触れる。SSDやNVMeでは`none`が正しく、仮想ディスクでは種類が判別できない。表示だけなら、間違っていても害がない。対象外：NVMe、SDカード、`sd*`で回転ディスクでないもの。仮想ディスク（`vd*`）は、回転の印が当てにならないので勧める。
- **手順書**（`docs/runbook/install.md` 3.3「I/Oスケジューラ」）：確認の方法、一時的な変更、udevの規則での固定。
- **選び方**：既定は`mq-deadline`。`ionice`の優先度を確実に守らせるなら`bfq`。`mq-deadline`が優先度（ioprio）を扱うのは、カーネルの版による（新しいカーネルで扱う）。**この版の境目は確認していない**。

## 7. 配備と更新の表示

§5のcompose変更と§3のPostgresのhealthcheckのように定義が変わる更新では、配備のとき対象のコンテナが作り直される。

- **全録（mirakc-a）**：`update.sh`は、定義が変わったことを検出して（`composeのmirakc-aの定義が変わっています`）、確認（yes）なしには作り直さない（`--include-recording`を付けるか、対話でyes）。作り直すと全録が数十秒から約85秒途切れる。作り直さないまま進めると、`oom_score_adj`などは次の作り直しまで効かない（何も壊れない）。
- **postgres**：healthcheckの定義が変わるので、更新で作り直される（数秒のDBの停止。web・workerは再接続する）。
- **worker・asr**：`oom_score_adj`で定義が変わるので、更新で作り直される（worker は元々、更新のたびに作り直される）。

## 8. 試験

- `deploy/mirakc/entrypoint.test.ts`：固まったmirakcを終わらせて起こし直す（1プロセス、チューナー別のmirakcの形で、固まったものだけ）、応えている間は触らない、ポートが分からなければ問い合わせない。
- `deploy/install/install-storage.test.ts`：起動に失敗して止まった全録の起こし直し（鍵がなくても、間隔の倍化、8回で諦める、動いていれば数え直す、利用者が止めたものは起こさない、更新の最中は起こさない、ディスクが見つからない間は任せる）。
- `deploy/install/lib.test.ts`：`io_scheduler_advice`。
- 実機で確かめていないこと：固まったmirakcの実際の再現（I/Oを詰まらせた状態）、デバイスがない起動からの復旧、`oom_score_adj`が負でコンテナが作れること、`mq-deadline`のioprio。

## 9. 止まらない・気づかない経路への備え

録画や監視が止まりうる経路への備えである。

- **止める合図に応じないmirakc**：`wait`だけで待つと、固まったmirakcに設定の反映が重なったときに、1プロセスの形では永久に待つ。`stop_mirakc`は`hang_kill`と同じ「TERM、`MIRAKC_STOP_TIMEOUT`秒（既定10）待ってKILL」（`lib.sh`の`kill_mirakc`）とする。
- **見張りが先に消えて残るmirakc**：チューナー別のmirakcの形で、見張りのシェルだけが消える（根の強制終了、OOM）と、mirakcが残ったまま次のmirakcが起動し、同じリングに2つが書きうる。`start_mirakc`がpidを`shards/<名前>/.mirakc.pid`に書き、根が起こし直す前・止めた後に、残っていれば終わらせる（`shards.sh`の`kill_orphan_mirakc`）。
- **カードの確かめの時間切れ**：出力の文字列だけを見ると、pcscdが固まって時間切れになっても正常とみなしてしまう。`card_init_ok`は時間切れ（`CARD_PROBE_TIMEOUT`、既定10秒）も失敗に数える。失敗が2回続いたら起動し直し、起動し直しは30分の間隔をあける。
- **ジョブのログの書き込みの失敗**：`adapters/process/run.ts`のログに`error`の受け手がないと、ディスクの満杯などでworkerごと落ちる。書き込みに失敗したらログをあきらめて、コマンドは続ける。

まだ見ていないこと：APIは応えるが受信のデータが来ない状態（§2の「やらないこと」と同じ）。

## 10. 録画と取り合わないためのリソースの配分

### 10.1 確認した事項（2局の全録）

- 待機中のCPUは、全録のmirakcが1コアの約8%、全コンテナの合計で約14%。生存確認（healthcheck）の負荷は合計でも1コアの1〜2%で、間隔を延ばす効果は小さい。
- 変換はmirakcのAPI（`/records/{id}/stream`）で元を読むが、変換中のmirakcのCPUは1コアの約13%にとどまる。リングを直接読む形に替えても減るのは数%なので、替えない。
- 録画のHDDの使用率が90%を超える時間が長く続いても、地デジの番組の欠け（CCエラー）はほぼ0だった。この局数では、HDDの混雑は欠けの原因にならない。

局数が増えたとき、HDDとメモリの取り合いが欠けにつながらないように、次の上限を付けた。

### 10.2 大きなコピーの速さ（`adapters/paced.ts`）

CM解析のための取り出しと、DRのコピー（残す、DRのまま保存）は、塊ごとに、読み書きにかかった時間に応じて休む（`yielding`）。CM解析は同じ長さ、DRのコピーは4分の1。`ionice`は、I/Oスケジューラが`none`だと効かず、書き込みはカーネルがあとでまとめて書くので届かない。

速さの上限は数字で決めない。固定の値は特定のディスクに合わせた値になり、速いディスクを遊ばせ、局数の多い環境ではDRのコピーが録画に追いつかない。休む時間をかかった時間から決めれば、HDDでもNVMeでもそのディスクなりに譲り、混むほど長く休む。変換の取り出しには付けない（直接読みはエンコーダーの速さで自然に抑えられ、写す形は上書きが近いときに使うことがある）。

### 10.3 メモリとCPUの上限（`deploy/compose.yml`）

インストーラーと更新が、このマシンのメモリとCPUの大きさから決めて`.env`に書く（`deploy/update/lib.sh`の`ensure_resource_limits`）。すでに入っている値は変えない。

| サービス | 鍵 | 値 |
| --- | --- | --- |
| `worker` | `MIRUNE_WORKER_MEMORY` | メモリの6割。変換の道具を含む。上限を付けると、書き込みの溜め込み（dirty page）もこの枠の中で抑えられ、全録の書き込みを待たせにくい |
| `web` | `MIRUNE_WEB_MEMORY` | メモリの2割（1〜4GB） |
| `asr` | `MIRUNE_ASR_MEMORY`、`MIRUNE_ASR_CPUS` | メモリの半分（8GBまで）、CPUの半分 |

Nodeのヒープの上限は指定しない。Nodeがコンテナの上限から自分で決める。

全録（`mirakc-a`・`mirakc-b`）、`postgres`、`redis`には付けない。全録のコンテナは録画の書き込みのページキャッシュを数GB使い、上限を付けると録画の書き込みが待たされる。DBとキューは、上限で落とすと全体が止まる。

### 10.4 イベントループ

ロゴ解析の総当たりの計算（`jobs/cm/logo-estimate.ts`の`mostConnected`）は、1行ごとに譲る。workerは1つのプロセスで録画の監視と再生も動かしており、長い同期処理の間はどちらも止まる。

## 11. 止まりに気づけない・止まる経路への備え

- **起動し直すときのディスクの目印**：mirakcを起こし直すたびのリングの用意（`fill_ring`）でも目印を確かめる。全録の録画先の目印がなければ、リングを作らずに待つ（`lib.sh`の`ring_storage_ready`。`docs/design/installer.md` §17.3）。
- **全録の録画先の空き容量**：リングはスパースファイルで、1周目のあいだに少しずつ領域を使う。healthが1分ごとに、ディスクごとの空きと、リングがこれから使う分（見かけの大きさ − 使っている領域）を比べ、足りなければ`low_space`（鍵`low_space:ring`）で知らせる（`ring-space.ts`）。リングを作るときに領域を確保する（`fallocate`）のは、実機で確かめてから行う。
- **残った反映の合図**：mirakc-aが止まっている間に置かれた`reload`は受け取られずに残る。反映の待ちの上限（5分）より古い合図は反映中と見なさず、healthは録画の停止を数える（`health-common.ts`の`applyAnchor`）。
- **反映の途中でworkerを止めたとき**：待ちを打ち切ってもentrypointは入れ替えを続けるので、版は失敗にも通知にもせず`pending`のまま残し、次のcoordinatorが積み直して反映済みかを確かめる（`mirakc-config.ts`）。
- **coordinatorの起動の途中の失敗**：Workerを作ったあとに失敗したときは、作ったWorkerを閉じてからやり直す（閉じないと失敗のたびに増える。`coordinator.ts`）。

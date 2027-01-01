# インストーラーの設計

**インストーラー**の設計。新しい録画サーバーに、インストーラーと導入の手順書だけでMiruneを入れ、初期設定ウィザードまで進められるようにする。前提の確認、`.env`、置き場のディレクトリ、環境ごとのcompose、buildと起動を1本のコマンドに集約し、起動したあとは初期設定ウィザード（`docs/design/setup-wizard.md`）に引き継ぐ。更新は`deploy/update/update.sh`（`docs/design/skeleton.md` §2.5）が担い、インストーラーはその入口を整備する。

Tailscaleと画面のポートの扱いは`docs/design/plain-server.md` §10のとおりとする。**Tailscaleは任意**（HTTPSで公開する経路の1つ。tailscale serveを選択したときのみ設定し、ログインも補助する）、**画面のポートはLANの`MIRUNE_HTTP_PORT`（既定8730）**とする。

配り方は**リポジトリを取得して、その場でビルドする**形とする。Releasesとコンテナレジストリでイメージを配る形は作らない（§1.2）。

実装は`deploy/install/`にあり、実装上の判断は§12に記載する。インストールの手順書は`docs/runbook/install.md`。

## 0. 決定事項

| #   | 決定                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 理由                                                                                                                                                                                |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1  | インストーラーは**POSIX shの1本のスクリプト**`deploy/install/install.sh`（関数は`lib.sh`）にする。更新コマンドと同じ構成（`say`／`warn`／`step`、差し替えの`docker`で試験）                                                                                                                                                                                                                                                                                      | 新しいマシンにはNodeもpnpmもまだない。更新コマンドの道具立てと試験の方法をそのまま使用できる                                                                                            |
| I2  | **配り方はリポジトリの取得と、その場でのビルド**。利用者が自分で`git clone`し（インストーラーはトークンを扱わない）、`./deploy/install/install.sh`を実行する。インストーラーは`deploy/`の中身をそのまま使用し、イメージ（`mirune-web`、`mirune-worker:<変種>`、`mirune-mirakc`）をその場でbuildする。コンテナレジストリでイメージを配る形は§1.2 | composeは`build:`で構成してあり、更新コマンドもbuild前提なので、仕組みを増やさずに導入できる。レジストリで配ると認証の扱いが増える |
| I3  | **前提は確かめるだけで、ドライバ・OS・Dockerの設定は変えない**。例外：DockerとCompose、NVIDIA Container Toolkitは、利用者に確認してから公式の配布元から導入する（§14）。録画用のディスクのマウントと、空のディスクのフォーマットも、確認してから行う（§16）。このマシンのチューナーのドライバー（PT1・PT2・PT3のカーネルのドライバー、px4_drv）も、確認してから導入する（§20）。不足するものは、導入方法（手順書の節）を提示して停止する。例外は、Miruneのための設定で元の状態に復元できるもの（データの置き場のディレクトリの作成、`tailscale serve`（選択したときのみ））で、これも実行の前に1つずつ確認を取る                                                                                                                                                                                           | 利用者のマシンの状態を壊さない。インストーラーが変更したものは、すべて利用者が確認できる                                                                                              |
| I4  | **環境ごとの手書きのcomposeをやめ、インストーラーがマシンに合わせて`deploy/compose.local.yml`を生成する**。中身はチューナーのデバイスとカードリーダーの渡し方のみ。GPUは既存の`compose.nvidia.yml`／`compose.intel.yml`を重ねる（生成しない）。重ねる順は`.env`の`COMPOSE_FILE`に記述する                                                                                                                               | マシンに合わせたデバイスの設定を生成し、環境ごとの手書きのcomposeを置かない。GPUの重ねは機種に依存しないので静的なままでよい                                              |
| I5  | **秘密の値（Postgresのパスワード）は自動で作り、`.env`（0600）にのみ書く**。画面にも`install.log`にも出さない。再実行では既存の`.env`の秘密を引き継ぐ（再生成しない）                                                                                                                                                                                                                                                                                            | DBのデータがある状態でパスワードを変更すると、DBに接続できなくなる                                                                                                            |
| I6  | **置き場は「SSDかHDDか」を見分けて勧め、利用者が選ぶ**。DB（`MIRUNE_DB_DIR`）とDockerの置き場はSSD、全録のリング・変換版・バックアップはHDD（またはネットワークの保存先）。バックアップはDBと別のファイルシステムであることを確認する                                                                                                                                                                                                                            | 利用者の方針「DBとDockerはSSD、録画はHDD。空き容量だけで決めない」。`compose.yml`の`MIRUNE_BACKUP_ROOT`の必須と同じ理由                                                             |
| I7  | **冪等**：途中で停止しても同じコマンドを再実行してよい。完了していることはスキップする。**既にある環境（DBのデータ、Miruneのコンテナ）を見つけたら、データを消す操作も作り直しもせず**、`.env`と`compose.local.yml`の更新のみを提案し、起動は更新コマンドに任せる                                                                                                                                                                                                | 誤ってインストール済みのマシンで実行しても、録画とDBが守られる。全録（`mirakc-a`）の再作成は更新コマンドの確認を通す（skeleton §2.5）                                             |
| I8  | **対話と非対話を同じ質問の一覧で扱う**。端末の対話では、質問をwhiptailの画面（ウィザード）で提示する（§21）。対話では既定値つきで質問し、非対話は`--answers ファイル`（`KEY=VALUE`）と`--set KEY=VALUE`、`--yes`（残りは既定値）で渡す。回答（秘密を除く）は`deploy/.install-state/answers.env`に保存し、再実行の既定値にする                                                                                                                                                                                                             | 検証のVMで何度も実行する。利用者は対話で、開発は非対話で同じ経路を通る                                                                                                                  |
| I9  | **予約・視聴用（mirakc B）のコンテナは、いつも用意する**（`COMPOSE_PROFILES=managed-b`、`MIRAKC_B_URL`）。**インストーラーは、予約・視聴の仕組みを使うかを聞かない**（初期設定のウィザードのみで質問する。`docs/design/setup-wizard.md` R3、W9）。インストール済みの環境は、現在の`COMPOSE_PROFILES`のまま（`managed-b`を含まない環境は、そのまま）。鍵`MANAGE_B`（`--set`、`--answers`）を指定した場合は、警告を出して読み捨てる（停止しない）。`answers.env`にも記録しない | 使用するかはウィザードの`deployment.manage_mirakc_b`で決定する。コンテナの有無と使用の有無を二重に質問すると、既定が逆になり（コンテナは用意する、ウィザードは使用しない）、インストーラーで「用意しない」と回答した環境では、ウィザードで選択できても動作しない。設定がない間のBは待機するだけで害がない。ウィザードで配置パターン3・4を選択すれば、Bは使用されないまま残る |
| I10 | **起動の最後に、更新コマンドの基準（`update.sh --baseline`相当）を記録する**。インストーラーが`deploy/update/lib.sh`を読み込み、`record_files_baseline`／`record_image_baseline`を呼ぶ                                                                                                                                                                                                                                                                           | 最初の更新で「基準がないため判定できない」と出ないようにする                                                                                                                        |
| I11 | **インストーラーの表示はですます調**（`docs/design/ui-wording.md`の文体）。内部の名前（mirakc、ring、composeのサービス名）は、利用者が確認するコマンドの中にのみ出す                                                                                                                                                                                                                                                                                             | 利用者が読む文字列。更新コマンドも同じ                                                                                                                                              |
| I12 | **ポートは、web：`MIRUNE_HTTP_PORT`（既定8730。LANで待ち受け、`MIRUNE_HTTP_ADDRESS=127.0.0.1`にもできる）、mirakc B 40773（127.0.0.1）。mirakc Aはホストに出さない（同じマシンのMirakurunの既定40772と取り合わない）**。使用されていれば停止し、使用しているプロセスを提示する。webは、指定がなく8730が使用されていれば、8731〜8740の空きを提案する                                                                                                                                                                                                                                                                                                                                           | 変更可能にすると、手順書・tailscale serveの案内・BのURLが分岐する。固定にし、必要になったら`.env`の変数にする（§8）。webのポートのみ、`MIRUNE_HTTP_PORT`で変更できる                                                    |
| I13 | **アンインストールはアンインストーラー（`deploy/install/uninstall.sh`。§13.4）が担う**（`install.sh --footprint`は、作成したものの一覧を出力する）。設定・データベース・作業領域・再生の一時ファイルは必ず削除し、全録の録画・変換済み・バックアップは項目ごとに確認して削除する（既定は残す）。録画データのみを先に削除したいときは、初期化の道具（`deploy/reset/reset.sh`。設計は`docs/design/reset.md`）を使用する                                                                                                                                                                                                       | 削除は取り消せない。境目は §6.4                                                                                                                                                     |
| I14 | **レジストリから配る形への備えとして、`compose.yml`の`image:`に`MIRUNE_IMAGE_PREFIX`の受け口だけ用意する**（`${MIRUNE_IMAGE_PREFIX:-}mirune-web:${MIRUNE_VERSION:-dev}`の形。空なら現在と同じ文字列に解決される）。レジストリのホスト名やURLはリポジトリに記載しない。インストーラーの「取得」と「ビルド」は関数に分割し（`fetch_sources`、`build_or_pull_images`）、pullに差し替えられるようにする。バージョンの付け方は`release-update.md`（U2）による。表示用のバージョンは`MIRUNE_APP_VERSION`で渡し、`image:`のタグの`MIRUNE_VERSION`は、その場でbuildする配り方では空のままにする | レジストリのホスト名は環境ごとに異なる。受け口が空ならcomposeの`config-hash`は変わらず、既存の環境に影響しない                                                     |
| I15 | **インストーラーは認証に触れない**。リポジトリの取得は利用者が自分で行い（SSH鍵かHTTPSのトークン。手順書は一般的なcloneの手順を参照するのみで、トークンの作成方法や値を記載しない）、インストーラーはcloneの`deploy/`の中から実行されることのみを確認する                                                                                                                                                                                                            | 秘密はリポジトリにもログにも出さない。取得の認証は置き場（GitHub、GitLabなど）ごとに形が異なり、インストーラーに持たせると漏れる経路が増える                                 |
| I16 | **インストーラーは`git describe --always --dirty`を`.install-state/version`に記録する**。`image:`のタグの`MIRUNE_VERSION`は`dev`のままとする。バージョン、リリース、`GET /api/version`、画面のバージョンの表示は`release-update.md`（バージョンは同§3）による | その場でビルドする形では「どのコミットから作ったか」が判別できる必要がある |

## 1. 配り方

### 1.1 MVP：リポジトリを取得して、その場でビルド

1. 利用者が録画サーバーでリポジトリを`git clone`で取得する（認証が必要な場合は利用者が自分で完了し、インストーラーは関与しない。I15）。置き場はSSD（例`~/mirune`）。
2. `./deploy/install/install.sh`を実行する。インストーラーはcloneの`deploy/`の中身（`compose.yml`、`compose.nvidia.yml`、`compose.intel.yml`、`deploy/*/Dockerfile`、`update/`、`mirakc/`）をそのまま使用し、イメージをその場でbuildする（§2.7）。
3. 更新は、更新先のタグを取得（`git fetch --tags` → `git checkout <タグ>`）してから`./update/update.sh`（§5。手順書7.1。ブランチを追跡する開発の環境のみ`git pull`でもよい）。

buildの所要時間は、回線とCPUによるが10〜30分（`mirune-worker:nvidia`は5.43GB。NVEncCとtsreplaceのdeb、mirakcの上流イメージを取得する）。インストーラーは開始する前に見込みを表示する。手順書1の所要時間にもこれを記載する。

### 1.2 公開後の形：Releasesとコンテナレジストリ（今は作らない）

バージョン、リリース、画面と端末からの更新は`release-update.md`による。この節は、コンテナレジストリでイメージを配る場合の案である。次の表のうちバージョンのタグと表示の行は、同文書のU2・§3が優先する。

**イメージは配らない**。利用者がリポジトリを取得して、その場でイメージを組み立てる（§1.1）。次の表は配る場合の案で、**GHCRへのpushは予定しない**。

**配る場合に先に要ること**：イメージはGPLとLGPLのソフトウェアを含む（workerはmirakc-arib、FFmpeg（GPLのビルド）、CMの道具、mirakcはrecisdbとrecpt1、文字起こしはPyAVが同梱するFFmpeg（x264、x265）とpykakasi、webはLGPLのlibvips）。配る側は、(1)対応するソースを、入手先の案内だけでなく、イメージと同じ期間に提供する、(2)各ソフトウェアのライセンス文と著作権の表示をイメージに添える（`THIRD_PARTY.md`、`THIRD_PARTY_LICENSES.txt`、`/usr/local/share/mirune/third-party/`）、(3)Apache-2.0のNOTICEを添える、(4)NVIDIAの部品（CUDAのwheel）は、CUDA EULAの再配布の条件を確かめる、を満たす仕組みを作ってから、この節を再設計して実装する。

| もの                 | 中身（案）                                                                                                                                                                                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| イメージ             | タグ（`v0.1.0`）のpushでCIがweb、workerのcpu／intel／amd／nvidia、mirakcをbuildし、リポジトリと同じ置き場のコンテナレジストリにpush。タグは`mirune-web:0.1.0`、`mirune-worker:nvidia-0.1.0`の形。`latest`は付与しない            |
| Releaseの資材        | `install.sh`（`install/`と`update/lib.sh`を1本に結合し、先頭にバージョンと`MIRUNE_IMAGE_PREFIX`を埋めたもの）、`deploy/`の運用に必要なファイルのtar、`SHA256SUMS`。レジストリのホスト名はCIの定義済み変数から資材に埋め込み、リポジトリには記載しない（I14）                  |
| インストーラーの変化 | 「取得」がtarの展開に、「ビルド」が`docker compose pull`に変わる（I14の関数の差し替え）。`.env`に`MIRUNE_VERSION`と`MIRUNE_IMAGE_PREFIX`を転記する。`db-migrate`／`admin`の`pull_policy: never`は`missing`にする                                                          |
| 更新コマンドの変化   | `update.sh --release <tar>`で資材を検証・展開してpullに分岐。`mirakc-a`の再作成の判定（`image_fingerprint`：層のdiff IDと起動に影響する設定）は、pullしたイメージでも同じ値を取得できるので成立する。CIのbuildに切り替える最初の1回のみ、層が変わるので全録の再作成が必要である |
| バージョンの表示     | Dockerfileの`ARG MIRUNE_VERSION` → `ENV`、Mirune自身の`GET /api/version`、設定の「状態」とワーカーの一覧にバージョン                                                                                                                                                  |
| 認証                 | 公開のリポジトリなら、Releaseの資材もイメージも認証なしで取得できる。非公開で使用する場合は利用者が`docker login`を完了する形（インストーラーはトークンを扱わない）                                                                                                                     |

配る形への備えとして、次を入れてある（小規模で、既存の環境に影響しないもののみ）：

- `compose.yml`／`compose.nvidia.yml`の`image:`に`${MIRUNE_IMAGE_PREFIX:-}`を前置きする（空なら同じ文字列。`config-hash`は変わらない）。
- インストーラーの「取得」と「ビルド」を関数に分割する（`fetch_sources`は「cloneの中で実行されているかの確認」のみ、`build_or_pull_images`はbuildのみ）。
- `.install-state/version`に`git describe --always --dirty`を記録する（I16）。

### 1.3 認証

- リポジトリの取得は利用者が自分で行う（I15）。手順書はcloneの一般的な手順を参照するのみとし、トークンの作成方法や値、ホスト名を記載しない。
- インストーラーは、`git`の認証情報、`~/.docker/config.json`、トークンのどれにも触れない。cloneの`deploy/`の中から実行されていること（`compose.yml`と`../pnpm-lock.yaml`がある）のみを確認し、なければ「リポジトリを取得して、その中の`deploy/install/install.sh`を実行してください（手順書4）」と表示して停止する。

## 2. 流れ

`install.sh`は次の順に進む。各段は`step`（見出し）を出し、停止するときは「何が足りないか」「手順書のどの節を見るか」を表示する。終了コードは更新コマンドと同じ（0＝完了、1＝停止した、2＝完了したが確認してほしい点がある）。

```
0 引数と実行ユーザー → 1 前提の確認 → 2 既にある環境の検出 → 3 質問（置き場・GPU・デバイス・B・LANに開くか・画面のポート・tailscale serve）
→ 4 要約と確認 → 5 ディレクトリの作成 → 6 .env と compose.local.yml の生成 → 7 ビルド（レジストリから配る形では pull。§1.2）
→ 8 起動（DB → マイグレーション → 本体 → 全録） → 9 動作確認 → 10 案内（アドレス、tailscale serve）→ ウィザードへ
```

`install.sh`はリポジトリのcloneの`deploy/install/install.sh`として実行し、隣の`lib.sh`と`../update/lib.sh`を読み込む。

### 2.0 実行ユーザー

- **一般ユーザー（dockerグループ）で実行する**のを基本にする。そのユーザーのuid/gidが`MIRUNE_UID`／`MIRUNE_GID`（workerとadminの実行ユーザー）になる。
- root権限が必要なのはディレクトリの作成（`install -d -o <uid> -g <gid>`）のみで、その部分のみ`sudo`を使用する。実行するコマンドを提示してから`sudo`を呼ぶ。
- `sudo ./install.sh`で（rootで）実行されたら、`SUDO_USER`を実行ユーザーの既定値にして確認する。rootを`MIRUNE_UID`にしない（workerはrootで動作させない）。
- `docker info`がこのユーザーで通らなければ停止する：「このユーザーはDockerを操作できません。`sudo usermod -aG docker <ユーザー>`のあと、ログインし直してください（手順書3.2）」。

### 2.1 前提の確認

確認する項目、確認方法、停止するか警告かを表にまとめる。停止する項目は、`--check`のみの実行でもすべて列挙してから終了する（1つずつ修正して何度も実行せずに済むように）。

| 項目                     | 確かめ方                                                                                                                                                                                                                                                                                  | 止まる／警告                         | 足りないときの案内（手順書の節）                                                                                                                                              |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OS                       | `uname -s` = Linux、`uname -m` = x86_64。`/etc/os-release`のIDがubuntu／debian以外なら警告                                                                                                                                                                                                | 止まる（警告）                       | 3.1「OS」                                                                                                                                                                     |
| インストーラー自身の道具 | `sh`、coreutils、`lsblk`（util-linux）、`ss`（iproute2）、`curl`、`tar`。`lsusb`（usbutils）と`jq`は任意                                                                                                                                                                                  | 止まる                               | 3.1                                                                                                                                                                           |
| Docker Engine            | `docker version --format '{{.Server.Version}}'`が24以上。`docker info`がこのユーザーで通る                                                                                                                                                                                                | 止まる                               | 3.2「Docker」                                                                                                                                                                 |
| Docker Compose           | `docker compose version --short`が2.20以上（`up --wait --wait-timeout`、`config --hash`、`pull_policy`を使用する）                                                                                                                                                       | 止まる                               | 3.2                                                                                                                                                                           |
| live-restore             | `docker info --format '{{.LiveRestoreEnabled}}'`                                                                                                                                                                                                                                          | 警告                                 | 3.2「live-restore」（`daemon.json`と`systemctl reload docker`。更新コマンドも警告する）                                                                                       |
| Dockerの置き場           | `docker info --format '{{.DockerRootDir}}'`のファイルシステムがHDD（§2.3の判別）なら警告。空きが20GB未満なら停止する                                                                                                                                                                      | 警告／止まる                         | 3.3「ディスク」                                                                                                                                                               |
| GPU（NVIDIA）            | `nvidia-smi --query-gpu=name,driver_version --format=csv,noheader`。Container Toolkitは`docker info --format '{{json .Runtimes}}'`に`nvidia`、または`nvidia-ctk --version`。確認のうえ`docker run --rm --gpus all ubuntu:24.04 nvidia-smi -L`（小さなイメージを取得するので確認を取る） | GPUがあるのにToolkitがなければ停止する | 3.4「NVIDIA」。GPUがなければ変種`cpu`にし、「変換（HEVCへの置き換え）は、設定の「変換」でソフトウェアを選択すると動作します（時間がかかり、すべての番組には追いつかないことがあります）。全録とDR（放送画質）の再生は利用できます」と案内             |
| GPU（IntelとAMD）        | `/dev/dri/renderD*`があり、そのGPUのPCIのベンダー（`/sys/class/drm/renderD*/device/vendor`）がIntel（`0x8086`）またはAMD（`0x1002`）、かつ`render`グループがある（`getent group render` → `MIRUNE_RENDER_GID`）。仮想のGPU（virtio-gpuなど）は対象外。レンダーノードが複数のとき`MIRUNE_RENDER_NODE`も記述する（`docs/design/encoders.md` §7）                                                                                                                                                                                            | OK（renderのグループがなければ警告）                                 | 変種`intel`・`amd`のGPUで変換と再生を行う（`docs/design/encoders.md` §14）                                                                                                           |
| チューナーのデバイス     | §2.4の検出。1つもなければ「このマシンにチューナーはありません。チューナーのあるマシン（Mirakurun／mirakc）を初期設定で登録します」                                                                                                                                                        | なし（情報）                         | 3.5「チューナー」                                                                                                                                                             |
| カードリーダー           | `lsusb`でCCID（クラス0x0B）または既知のID（例`04e6:5810`）。`/dev/bus/usb`がある。**ホストのpcscdが動いていれば止まる**（`systemctl is-active pcscd.socket pcscd.service`。コンテナの中のpcscdと競合する）                                                                     | 止まる（pcscd）／情報                | 3.6「カードリーダー」（`sudo systemctl disable --now pcscd.socket pcscd.service`）。見つからなければ「復号はチューナーのあるマシン側で行う構成（配置パターン4）のみ使えます」 |
| ディスク                 | §2.3の一覧。候補が1つもマウントされていなければ警告（ルートに配置する）                                                                                                                                                                                                                       | 警告                                 | 3.3                                                                                                                                                                           |
| ポート                   | `ss -ltnH`で、画面のポート（既定8730。どのアドレスの待ち受けも確認する）と127.0.0.1の40773。使用されていれば`ss -ltnp`のプロセス名を添えて停止する                                                                                                                                                                                  | 止まる                               | 8「トラブルシューティング」。検証用の`mirune-mirakc-verify`が残っている場合はここで判明する                                                                                         |
| メモリ・CPU              | `/proc/meminfo`が3.5GiB（3,500,000 kB）未満なら警告（割り当て4GBの仮想マシンは、OSから約3.8GiBに見えるため通す）、`nproc`が2未満なら警告                                                                                                                                                                                                                                  | 警告                                 | 2「事前の準備」                                                                                                                                                               |
| 時刻                     | `timedatectl show -p NTPSynchronized`がnoなら警告（番組の時刻がずれる）                                                                                                                                                                                                                   | 警告                                 | 3.1                                                                                                                                                                           |
| Tailscale                | `tailscale status --json`の`Self.DNSName`（例`<マシン名>.<tailnet>.ts.net`）。なければ「情報」（任意。停止しない。LANの`http://<アドレス>:8730/`のみを案内する）                                                                                                                                | 警告                                 | 3.7「Tailscale」                                                                                                                                                              |
| 実行場所                 | cloneの`deploy/`の中から実行されている（`compose.yml`と`../pnpm-lock.yaml`、`web/Dockerfile`がある）。`git`があれば`git describe --always --dirty`を記録する                                                                                                                                | 止まる                               | 4「Miruneを取得する」。「リポジトリを取得して、その中の`deploy/install/install.sh`を実行してください」                                                                        |
| 既にある環境             | §2.2                                                                                                                                                                                                                                                                                      | 分岐                                 | —                                                                                                                                                                             |

### 2.2 既にある環境の検出と守り

次のどれかがあれば「インストール済みの環境」とみなす。

- `deploy/.install-state/`がある
- `deploy/.env`がある
- `docker ps -a --filter label=com.docker.compose.project=mirune -q`が空でない
- 回答した（または既定の）`MIRUNE_DB_DIR`の下に`postgres/PG_VERSION`がある

インストール済みのときの動作：

- 録画・DB・変換版のファイルには触れない。`docker compose down`、`-v`、`rm -rf`はインストーラーのどこにもない（試験で`calls.log`に出ないことを確認する）。
- `.env`は **秘密を引き継ぎ**、非秘密の値は「いまの値 → 新しい値」を1行ずつ提示して確認してから書き換える。`compose.local.yml`は再生成して差分を提示する。差分があれば「全録（mirakc-a）の定義が変わります。反映は`./update/update.sh`で行い、そこで全録の作り直しの確認を求められます」と表示して、**起動はしない**。
- 何も変更がなければ「インストール済みです。更新は`./update/update.sh`で行います」で終了する（終了コード0）。
- `--reconfigure`を指定したときのみ §3の質問を再度行う（置き場の変更では、既存のデータを移動しない。「ディレクトリの中身は移動しません。移動するときは手順書7.3」と表示する）。

### 2.3 置き場所の見分けと勧め方

```sh
lsblk -P -o NAME,TYPE,ROTA,SIZE,FSTYPE,MOUNTPOINT,MODEL   # ROTA=1 が回転ディスク（HDD）
df -P --output=target,avail                                # 空き
```

- マウント済みのファイルシステム（`/`、`/boot`系とtmpfsを除く）を一覧にし、**種類（SSD／HDD／不明）、容量、空き**を表にして提示する。VMの仮想ディスク（virtio、SCSI）は`ROTA`が実体と一致しないことがあるので「不明」とし、利用者に選択させる（手順書に、Proxmox側でSSDのエミュレーションを有効にすると`ROTA=0`になることを記載する）。
- 勧め方：
  - `MIRUNE_DATA_DIR`（既定`/var/lib/mirune`）と`MIRUNE_DB_DIR`（既定は同じ）：**SSD**。ルートがSSDならルートでよい。
  - `MIRUNE_RING_ROOT`：**HDDで最も大きいもの**の下の`mirune/ring`（例`/srv/mirune-ring/mirune/ring`）。HDDがなければSSDの下で警告（「録画の書き込みが続くので、SSDの寿命を縮めます」）。
  - `MIRUNE_ARCHIVE_ROOT`：HDDか、NFSのマウント。既定はリングと同じディスクの`mirune/archive`。「変換・再生の読み出しと全録の書き込みが重なるので、別のディスクがあればそちら」と添える。
  - `MIRUNE_BACKUP_ROOT`：DBと**別のファイルシステム**（`stat -c %d`が異なる）。既定はリングのディスクの`mirune/backup`。同じなら停止する（composeの必須と同じ理由）。停止するのは、**バックアップの置き場の質問に答えた直後**（全部の質問のあとではない）。対話では、同じディスクである理由を表示して再度質問し、同じディスクになる既定値は提示しない（別のディスクがなければ、既定なしで質問する）。`--yes`と`--set`では、その場で停止する。例外は、試用で導入する人が**明示**したときのみ：`--set ALLOW_BACKUP_SAME_DISK=yes`、または対話で「同じディスクに置く」と回答する。既定では許可しない。許可したときは、`.env`に`MIRUNE_ALLOW_BACKUP_SAME_DISK=yes`を記述し（再実行で停止しないように）、毎回の実行の警告（終了コード2）に「ディスクが壊れるとバックアップも失われる」を出す。`--check`は、ルート以外のディスクがなく、この許可もないとき、停止する理由として「要対応」にする（警告ではない）。
  - `MIRUNE_WORK_ROOT`（既定`MIRUNE_DATA_DIR/work`。空きが20GB未満なら警告。1番組あたり元の約2.5倍）、`MIRUNE_HLS_ROOT`（既定`MIRUNE_DATA_DIR/hls`。メモリに配置するなら`/dev/shm/mirune-hls`）。
- 空き容量の目安（放送画質 約7.5GB/時・局、標準 約2.3〜3.1GB/時）を表の下に出すが、**容量だけで決めない**。局数と日数はウィザードで決定するので、ここでは置き場のみを決定する。

### 2.4 チューナーとカードリーダーの検出と、`compose.local.yml`の生成

| 種類                                   | デバイスの印                                                                             | メジャー番号                           | 渡し方                                                                                                     |
| -------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| DVB（PT3の`earth_pt3`、ほかのDVB機種） | `/dev/dvb/adapter*`                                                                      | 212（固定）                            | `volumes: /dev/dvb:/dev/dvb`、`device_cgroup_rules: c 212:* rmw`（ディレクトリごと渡し、番号の変化に追従） |
| px4_drv（PX-MLT8PE、PX-W3U4など）      | `/dev/px4video*`、`/dev/pxmlt8video*`、`/dev/pxmlt5video*`、`/dev/isdb*video*`           | 動的。`stat -c %t`（16進）を10進に変換する | 各ノードを`devices:`で渡し、`c <メジャー>:* rmw`。USB機種は抜き差しでノードが消失するので、その旨を警告      |
| pt3_drv／pt1_drv（chardev版）          | `/dev/pt3video*`、`/dev/pt1video*`                                                       | 動的                                   | px4_drvと同じ                                                                                              |
| カードリーダー（USB、CCID）            | `/dev/bus/usb`。USBのインターフェースのクラス0x0b（Chip/SmartCard）で判別する（§12の16） | 189（固定）                            | `volumes: /dev/bus/usb:/dev/bus/usb`、`c 189:* rmw`。**mirakc-aのみ**（Bは復号しない。`PCSCD=0`）          |

生成する`deploy/compose.local.yml`（例：PT3とカードリーダー。試験の黄金ファイルは`deploy/install/testdata/compose.pt3-cardreader.yml`）：

```yaml
# Mirune のインストーラーが生成しました（<生成日>）。手で編集しないでください。
# 作り直す：./install/install.sh --regenerate-compose（チューナーとカードリーダーの定義が変わると全録の作り直しが必要です。反映は ./update/update.sh）
services:
  mirakc-a:
    volumes:
      - /dev/dvb:/dev/dvb
      - /dev/bus/usb:/dev/bus/usb
    device_cgroup_rules:
      - 'c 212:* rmw'
      - 'c 189:* rmw'
  mirakc-b:
    volumes:
      - /dev/dvb:/dev/dvb
    device_cgroup_rules:
      - 'c 212:* rmw'
```

- 項目の**並びを固定**する（volumesはdvb → px4系 → usb、rulesは212 → 動的 → 189）。並びが変わるとComposeの`config-hash`が変化し、全録の再作成の判定に該当してしまう。
- チューナーもカードリーダーもないマシン（パターン2で復号を接続先に任せる、など）では`services: {}`の空のファイルを生成し、`COMPOSE_FILE`の並びは常に同じにする。
- **GPU=nvidiaのとき、workerにGPUのデバイスを書く**（`daemon-reload`でコンテナのみがGPUを見失う不具合の回避策。`skeleton.md` §2.2.1）：`services.worker.devices`に、現在存在する`/dev/nvidia0`（台数分）、`/dev/nvidiactl`、`/dev/nvidia-uvm`、`/dev/nvidia-uvm-tools`、`/dev/nvidia-modeset`を`<パス>:<パス>`で記述する（`detect_nvidia_nodes`、`render_nvidia_worker`）。存在しないデバイスを記述するとコンテナが起動できないので、検出のときに存在したもののみにする。Windows（WSL2）は`/dev/nvidia*`がないので記述しない。`/dev/nvidia*`が1つもない、または`/dev/nvidia-uvm`がないときは警告して修正方法（`nvidia-modprobe -u -c=0`のあと`--regenerate-compose`）を案内する。`worker`の定義のみが変わるので、`mirakc-a`・`mirakc-b`のconfig-hashは変わらない（全録の再作成にならない）。チューナーもカードリーダーもなくGPUのみのときは、`mirakc-a`・`mirakc-b`は記述せず`worker`のみを記述する。
- 検出の結果（ノードの一覧とメジャー番号、GPUのデバイスは`nvidia-node <パス>`）を`.install-state/devices.txt`に記録し、再実行で変わっていれば差分を提示する。
- 配置パターンはここでは決定しない（ウィザードW9が決定する）。インストーラーが決定するのは「コンテナに何を渡すか」のみで、どれを全録に使用するかはウィザードの機種プリセット（W8）が担う。

GPUは`.env`の`MIRUNE_WORKER_FLAVOR`と`COMPOSE_FILE`の重ねで選択する：

| 検出             | `MIRUNE_WORKER_FLAVOR` | `COMPOSE_FILE`                                                                 |
| ---------------- | ---------------------- | ------------------------------------------------------------------------------ |
| NVIDIA + Toolkit | `nvidia`               | `compose.yml:compose.local.yml:compose.nvidia.yml`                             |
| IntelのiGPU      | `intel`                | `compose.yml:compose.local.yml:compose.intel.yml`（`MIRUNE_RENDER_GID`も記述する） |
| AMDのGPU         | `amd`                  | `compose.yml:compose.local.yml:compose.amd.yml`（`MIRUNE_RENDER_GID`も記述する）   |
| なし             | `cpu`                  | `compose.yml:compose.local.yml`                                                |

### 2.5 `.env`の生成

`deploy/.env`（0600、所有は実行ユーザー）に記述する。`.env.example`の並びと注釈を維持する（`.env.example`を雛形に、値を差し込む）。

| 鍵                                                                                                                   | 値の出どころ                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `POSTGRES_PASSWORD`                                                                                                  | 自動生成。`tr -dc 'A-Za-z0-9' </dev/urandom \| head -c 32`（英数字のみ。URLに埋め込む）。既存があれば引き継ぐ |
| `MIRUNE_BACKUP_ROOT`                                                                                                 | 質問（必須）                                                                                                  |
| `MIRUNE_VERSION`、`MIRUNE_IMAGE_PREFIX`                                                                              | 記述しない（既定の`dev`と空。レジストリから配る形への受け口。I14、I16）                                                         |
| `COMPOSE_FILE`                                                                                                       | §2.4の重ね。**更新コマンドはこれを読む**（§5）                                                                |
| `COMPOSE_PROFILES`、`MIRAKC_B_URL`                                                                                   | `managed-b`と`http://mirakc-b:40773`（I9。新しいインストールでは常に記述する。インストール済みの環境は現在のまま）。`recording`は絶対に追加しない |
| `MIRUNE_DATA_DIR`、`MIRUNE_DB_DIR`、`MIRUNE_RING_ROOT`、`MIRUNE_ARCHIVE_ROOT`、`MIRUNE_WORK_ROOT`、`MIRUNE_HLS_ROOT` | 質問（§2.3）。既定と同じなら注釈のまま記述しない                                                                |
| `MIRUNE_EXPORT_ROOT` | 質問しない（`--set EXPORT_ROOT`、前の答え、`MIRUNE_DATA_DIR/export`の順）。既定と同じでも記述する（NASをマウントするときに利用者が場所を確かめるため。`docs/design/export.md` §18） |
| `MIRUNE_WORKER_FLAVOR`、`MIRUNE_RENDER_GID`                                                                          | GPUの検出                                                                                                     |
| `MIRUNE_UID`、`MIRUNE_GID`                                                                                           | 実行ユーザー                                                                                                  |
| `MIRUNE_WORKER_NAME`                                                                                                 | 質問（既定`recording-server`）                                                                                |
| `MIRUNE_ROLES`                                                                                                       | `coordinator,encoder,streamer`（録画サーバーは常にこれ）                           |
| `MIRUNE_HTTP_ADDRESS`、`MIRUNE_HTTP_PORT`                                                                            | 質問（`LAN_ACCESS`、`HTTP_PORT`）。既定（`0.0.0.0`、`8730`）と同じなら記述しない                |

`MIRUNE_ENCODE_CONCURRENCY`などの変換の調整は記述しない（ウィザードと設定画面の範囲）。

### 2.6 ディレクトリの作成

`sudo install -d -o <uid> -g <gid> -m 0755`で作成する（既にあれば所有者を変更しない。所有者が異なれば警告して「workerが書けない可能性があります」）。

| ディレクトリ                                                    | 使う側                                                                                                  |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `MIRUNE_DATA_DIR/mirakc-a`、`MIRUNE_DATA_DIR/mirakc-b`          | admin／workerが`next/`と`reload`を書き込む。mirakcはroot                                                    |
| `MIRUNE_DATA_DIR/logs`、`MIRUNE_WORK_ROOT`、`MIRUNE_HLS_ROOT`   | worker（`MIRUNE_UID`）                                                                                  |
| `MIRUNE_RING_ROOT`、`MIRUNE_ARCHIVE_ROOT`、`MIRUNE_BACKUP_ROOT` | workerが保存先の確認（`probe-storage`）で下にディレクトリを作成する。リングのファイルはmirakc（root）が作成する |
| `MIRUNE_EXPORT_ROOT` | 利用者が下のフォルダーにNASなどをマウントし、workerが目印を書く（`docs/design/export.md` §2）。新しいインストールでのみ作成する。インストール済みの環境で場所を変えたときは、composeのバインド（`create_host_path: true`）がrootの持ち主で作成する |
| `MIRUNE_DB_DIR`                                                 | 作成するのはここまで。`postgres/`、`redis/`はコンテナが作成する（所有者はイメージが決定する）                     |

### 2.7 ビルドと起動

```sh
docker compose build                      # 本体（mirakc-a は profile recording なので入らない）
docker compose build mirakc-a
docker compose up -d --wait postgres redis
docker compose run --rm db-migrate
docker compose up -d --wait web worker
docker compose up -d --no-deps mirakc-b    # B を起こす構成のみ。--wait は付けない（設定がない間は unhealthy。§12 の 15）
docker compose --profile '*' up -d --no-deps mirakc-a      # --wait は付けない。設定がない間は待つだけで unhealthy のまま（ウィザードの局の検出が使う。§12 の 1）
```

- `BUILDX_NO_DEFAULT_ATTESTATIONS=1`を更新コマンドと同じく指定する。
- buildは`build_or_pull_images`の中で行う（I14）。レジストリから配る形では、ここが`docker compose pull`に変わる（§1.2）。
- `--skip-build`でビルドをスキップできる（イメージが既にあるとき。開発の検証用）。
- 起動のあと、`update/lib.sh`の`record_files_baseline`と`record_image_baseline`で基準を記録する（I10）。
- `up -d`に**引数なしは使わない**（更新コマンドと同じ守り。`mirakc-a`を名前で指定する）。
- `compose.yml`の変更は`image:`への`${MIRUNE_IMAGE_PREFIX:-}`の前置きのみ（§1.2の備え）。`pull_policy: never`のままとする。

### 2.8 動作確認

| 確認                                  | 方法                                                                                                                                      | 失敗したとき                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| コンテナが動作している                  | `docker compose --profile '*' ps --format '{{.Service}} {{.State}} {{.Health}}'`                                                          | 停止する。`docker compose logs <サービス>`を案内  |
| 画面の応答                            | `curl -fsS http://127.0.0.1:<画面のポート>/api/health`                                                                                              | 停止する                                          |
| 全録の受信の仕組み                    | コンテナが動作している。設定（`MIRUNE_DATA_DIR/mirakc-a/current/config.yml`）があるときのみ`curl -fsS http://127.0.0.1:40772/api/version` | 停止する（設定がないうちのunhealthyは正常。§12）  |
| GPUがコンテナから見える（nvidiaのみ） | `docker compose exec -T worker nvidia-smi -L`、`docker compose exec -T worker nvencc --check-hw`                                          | 警告（全録は動作する。変換ができない）              |
| カードリーダーがコンテナから見える    | `docker compose --profile '*' exec -T mirakc-a sh -c 'pcsc_scan -r'`（あれば）または`lsusb`の結果                                         | 警告。「B-CASカードが読めないと復号できません」 |

### 2.9 案内とウィザードへの引き渡し

- LANで待ち受けるとき（既定）：「LANのPC・スマホのブラウザで`http://<LANのアドレス>:8730/`を開くと、初期設定が始まります」。LANのアドレスは`ip -4 route get`、なければ`hostname -I`（判別できなければ`<このマシンのアドレス>`）。続けて「ログインはありません。設定の変更とユーザーの管理は、管理者のみが行います。アクセスできるのはLANとTailscaleからのみです。自分のドメインやリバースプロキシでの公開には対応していません」。
- 127.0.0.1のみのとき：`http://127.0.0.1:<ポート>/`でのみ待ち受けること、ほかの端末から開くにはtailscale serveを設定することを案内する。
- tailscale serveを選択したとき（質問`TAILSCALE_SERVE`。Tailscaleのコマンドがあるときのみ質問する）：
  - 未ログインなら、`tailscale up`（sudo）を実行し、ログインのアドレスをそのまま表示し、`qrencode`があれば`qrencode -t ANSIUTF8`で2次元コードを添える。`tailscale status --json`の`BackendState`が`Running`になるまで待つ（最長10分）。時間切れ・失敗なら、tailscale serveをスキップして、あとで実行するコマンドを案内する（インストールは完了。終了コード2）。
  - tailnetのHTTPS証明書（`CertDomains`）が無効なら、`tailscale serve`を試さずに、MagicDNSとHTTPS証明書の有効化を案内する（手順書3.7）。
  - 確認を取ったうえで`sudo tailscale serve --bg --https=443 http://127.0.0.1:<ポート>`を実行し、`tailscale serve status`を提示し、「`https://<マシン名>.<tailnet>.ts.net/`を開くと初期設定が始まります（PWAとしてインストールできます）」と表示する。
- Tailscaleのコマンドがないとき：質問せずに、HTTPSで開きたいときは手順書3.7を参照するよう案内するのみ（自動では導入しない）。ログインがないので、Tailscaleなしでも画面を使用できる。
- 最後に、作成したもの（`.env`、`compose.local.yml`、ディレクトリ、コンテナ、tailscale serve）と、次に行うこと（更新は`./update/update.sh`、手順書7）を表示する。

## 3. 質問の一覧（対話と非対話）

| 鍵（`--set`／answers） | 質問（対話の文）                                                   | 既定値                                            | 書く先                                 |
| ---------------------- | ------------------------------------------------------------------ | ------------------------------------------------- | -------------------------------------- |
| `RUN_USER`             | Miruneを動かすユーザー                                             | 実行ユーザー（rootなら`SUDO_USER`）               | `MIRUNE_UID`／`MIRUNE_GID`             |
| `DATA_DIR`             | 設定と作業データの置き場（SSDを勧めます）                          | `/var/lib/mirune`                                 | `MIRUNE_DATA_DIR`                      |
| `DB_DIR`               | データベースの置き場（SSD）                                        | `DATA_DIR`                                        | `MIRUNE_DB_DIR`                        |
| `RING_ROOT`            | 全録の録画の置き場（HDDを勧めます）                                | 最大のHDDの`mirune/ring`、なければ`DATA_DIR/ring` | `MIRUNE_RING_ROOT`                     |
| `ARCHIVE_ROOT`         | 変換済みの番組と残した番組の置き場                                 | リングと同じディスクの`mirune/archive`            | `MIRUNE_ARCHIVE_ROOT`                  |
| `BACKUP_ROOT`          | 設定と番組情報のバックアップの置き場（データベースと別のディスク） | リングと同じディスクの`mirune/backup`             | `MIRUNE_BACKUP_ROOT`                   |
| `ALLOW_BACKUP_SAME_DISK` | バックアップをDBと同じディスクに置くことを許す（試し用。yes / no）。対話では、同じディスクを回答したときの再質問で「同じディスクに置く」を選択すると、yesになる | no | `MIRUNE_ALLOW_BACKUP_SAME_DISK`（yesのときのみ） |
| `WORK_ROOT`            | 変換の作業領域                                                     | `DATA_DIR/work`                                   | `MIRUNE_WORK_ROOT`                     |
| `HLS_ROOT`             | 再生の一時ファイルの置き場                                         | `DATA_DIR/hls`                                    | `MIRUNE_HLS_ROOT`                      |
| `EXPORT_ROOT`          | 録画のバックアップ用の置き場（質問しない。`docs/design/export.md` §18） | 前の答え、なければ`DATA_DIR/export`           | `MIRUNE_EXPORT_ROOT`（常に記述する）   |
| `GPU`                  | 変換に使うGPU（nvidia／intel／amd／none）                               | 検出の結果                                        | `MIRUNE_WORKER_FLAVOR`、`COMPOSE_FILE` |
| `LOCAL_TUNERS`         | このマシンのチューナーを使う（yes／no）                            | 検出できたらyes                                   | `compose.local.yml`                    |
| `CARD_READER`          | このマシンのB-CASのカードリーダーを使う（yes／no。値`remote`は、警告してnoとして扱う。`docs/design/tuner-pc-decode.md` §5） | 検出できたらyes                                   | `compose.local.yml`                    |
| `WORKER_NAME`          | この録画サーバーの内部の名前（変えなくてよい）                     | `recording-server`                                | `MIRUNE_WORKER_NAME`                   |
| `LAN_ACCESS`           | LANのほかの端末から開けるようにする（yes／no。noは127.0.0.1のみ） | yes                                           | `MIRUNE_HTTP_ADDRESS`（yesなら記述しない） |
| `HTTP_PORT`            | 画面のポート                                                       | 8730（使用されていれば8731〜8740の空きを提案）      | `MIRUNE_HTTP_PORT`（既定なら記述しない） |
| `TAILSCALE_SERVE`      | tailscale serveを今設定する（yes／no。Tailscaleがあるときだけ聞く） | ログイン済みならyes、未ログインならno             | （実行のみ）                           |
| `GPU_SMOKE_TEST`       | GPUの動作確認に小さなイメージを取り込んでよい（yes／no）           | yes                                               | （実行のみ）                           |
| `ASR`                  | 音声の文字起こしを追加する（yes／no。§19）                         | 新規：NVIDIAならyes、ほかはno。インストール済み：現在の状態 | `COMPOSE_PROFILES`にasr、`MIRUNE_ASR_FLAVOR`、`MIRUNE_ASR_URL` |
| `ASR_REMOVE_MODELS`    | 取り外すとき、取得済みのモデルも削除する（yes／no。入れていた環境のみ）   | no（残す）                                        | （実行のみ）                           |

非対話：

```sh
./deploy/install/install.sh --answers /path/to/answers.env --yes     # 足りない答えは既定値。既定値のないものが足りなければ止まる
./deploy/install/install.sh --set RING_ROOT=/srv/hdd/mirune/ring --set GPU=nvidia --yes
./deploy/install/install.sh --check                                  # 前提の確認だけ（終了コードで結果）
./deploy/install/install.sh --dry-run                                # 何を書き、何を作るかを見せる。何も変えない
./deploy/install/install.sh --regenerate-compose                     # compose.local.yml だけ作り直す（差分を見せる。起動しない）
./deploy/install/install.sh --reconfigure                            # 質問をやり直す（データは移さない）
./deploy/install/install.sh --footprint                              # 作ったものの一覧（§6.4）
./deploy/install/install.sh --skip-build                             # ビルドを飛ばす
```

`answers.env`は`KEY=VALUE`のみ（秘密は含めない。`POSTGRES_PASSWORD`が記述されていれば警告して無視する）。回答（秘密を除く）は`deploy/.install-state/answers.env`に保存し、次の実行の既定値にする。

## 4. ファイルと状態

| 置き場                                                                              | 中身                                                                                                    | git                |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------ |
| `deploy/install/install.sh`                                                         | 本体（POSIX sh）。`deploy/update/lib.sh`と`deploy/install/lib.sh`を読み込む                             | 含める             |
| `deploy/install/lib.sh`                                                             | 検出（ディスク、デバイス、GPU、ポート、Tailscale）、`.env`とcomposeの生成、質問の読み書き。試験から読み込む | 含める             |
| `deploy/lib/disks.sh` | 録画用のディスクの判別・フォーマット・マウント（§16）。`install.sh`・`uninstall.sh`と、画面からのディスクの追加（`guard`。`disk-wizard.md` §4）が読み込む | 含める |
| `deploy/install/install.test.ts`、`lib.test.ts`、`package.json`、`vitest.config.ts` | 試験（§7）                                                                                              | 含める             |
| `deploy/compose.yml`、`deploy/compose.nvidia.yml`                                   | `image:`に`${MIRUNE_IMAGE_PREFIX:-}`の前置き（レジストリから配る形への受け口。§1.2）                  | 既存に追加         |
| `deploy/compose.local.yml`                                                          | 生成物                                                                                                  | `.gitignore`に追加 |
| `deploy/.install-state/answers.env`                                                 | 回答（秘密なし）                                                                                        | `.gitignore`に追加 |
| `deploy/.install-state/devices.txt`                                                 | 検出したデバイスとメジャー番号                                                                          | 同上               |
| `deploy/.install-state/install.log`                                                 | 実行の記録（秘密なし。`.env`の中身は記録しない）                                                          | 同上               |
| `deploy/.install-state/version`                                                     | 導入したときの`git describe --always --dirty`（I16）                                                      | 同上               |
| `deploy/.update-state/`                                                             | 更新コマンドの基準（インストーラーが最初の記録を書き込む）                                                  | 既存               |
| `docs/runbook/install.md`                                                           | インストールの手順書（§8）                                                                              | 含める             |

`compose.yml`の先頭の注釈には「インストーラーが生成する`compose.local.yml`で渡す」と記載し、`image:`には`${MIRUNE_IMAGE_PREFIX:-}`を前置きする（§1.2の備え）。生成する`compose.local.yml`の黄金ファイルは`deploy/install/testdata/compose.pt3-cardreader.yml`。レジストリのホスト名は記載しない。コンテナのイメージを配るCIの仕組みは作成しない（§1.2）。

## 5. 更新コマンドとのつながり

バージョンの取得、元のバージョンへの復元、画面からの更新は`release-update.md`（§6〜§8）を参照する。

- **重ねるcomposeの覚え場所は`deploy/.env`の`COMPOSE_FILE`**。Docker Compose自身が`.env`の`COMPOSE_FILE`と`COMPOSE_PROFILES`を読むので、`update.sh`も手動で実行する`docker compose`も、引数なしで同じ重ねになる（`update.sh`の`-f`は上書き用のまま）。
- インストーラーは`.env`に`COMPOSE_PROFILES=recording`を記述しない。更新コマンドの`profiles_include recording`の警告と整合する。
- 起動の最後に基準を記録する（I10）。更新コマンドの`--baseline`と同じ関数を使用するので、判定の基準が2つにならない。
- `compose.local.yml`を再生成すると`mirakc-a`の定義が変わり、更新コマンドが「composeのmirakc-aの定義が変わっています」と表示して確認を求める。インストーラーは再生成したあと自分では`up`せず、「反映は`./update/update.sh`」と表示する（§2.2）。
- **更新は、更新先のタグの取得（`git fetch --tags` → `git checkout <タグ>`）→ `./update/update.sh`**（buildする）。インストーラーは何も変更しない。更新コマンドは、`db-migrate`の直前にデータベースのバックアップを1回作成し（`--no-db-backup`で省略できる）、`mirakc-b`は`--wait`の対象にしない（初期設定の前でも更新できる）。マイグレーションの規則は`docs/design/skeleton.md` §3.1。
- **作るときの入力が変わっていないイメージは作り直さない**（作成が更新の時間の大半を占めるため）。`update.sh`は、web・worker・asr・mirakcのイメージごとに、Dockerfileが読み込むもの（COPY／ADDの元と`.dockerignore`。試験、`node_modules`、`.next`、`dist`は除く）の名前と中身から指紋を計算し、`compose.yml`のbuild.args（`MIRUNE_WEB_BUILD_HASH`など）でイメージのラベル`mirune.build-hash`に格納する。次の更新で、composeのタグのイメージのラベルが現在の指紋と同じなら、そのサービスをbuildから除外し、「変わっていないため、作り直しません」と表示する。イメージがない、ラベルがない、指紋が異なる、指紋を計算できない、`--rebuild`、のどれかなら作成する。インストーラーはラベルを付与せずにすべて作成する（そのあとの最初の更新で、1回のみ再作成する）。workerとasrのflavorはタグが別なので指紋に含めない。asrを作成しないときは、帯域の注意も表示しない。`mirakc-a`の変更の判定は、イメージの中身（層）で行うので、再作成しなければ「変更なし」のまま、全録を不要に停止しない。入力のパスは`deploy/update/lib.sh`（`web_build_hash`など）とCIの設定のイメージごとの`changes`で同じ範囲にしてあり、Dockerfileの入力を変更したら両方を合わせる。
- **レジストリから配る場合**（§1.2。作成していない）：`update.sh`に「`MIRUNE_IMAGE_PREFIX`が空ならbuild、あればpull」の分岐と、資材（tar）を検証して入れ替える`--release`を追加する。`mirakc-a`の再作成の判定のうち、イメージの指紋（`image_fingerprint`：層のdiff IDと起動に影響する設定。イメージIDやタグに依らない）は、pullしたイメージでも同じ値を取得できる。ただし、判定はcomposeの`mirakc-a`の定義の`config-hash`も比べるので、`image:`にバージョンのタグを入れると、バージョンごとに再作成の確認になる。pullの配り方では、定義の比較から`image:`の行を除く必要がある（`release-update.md` §14の注）。CIのbuildに切り替える最初の1回は層が変わり、全録の再作成（確認つき）が必要である。

### 5.1 更新のあとの、古いイメージとビルドの作り置きの片づけ

更新を繰り返すと、buildのたびに古いイメージと作り置き（build cache）が残る。放置すると数十GBを超えて、インストーラーの前提の確認（`/var/lib/docker`の空き20 GB以上）で停止するようになる。利用者が手作業やAIの操作なしで更新を続けられるよう、**更新コマンドが成功したあとに自分で片づける**。

**いつ**：`update.sh`の最後（全録の確認の後）。次のすべてを満たすときのみ行う。

- 更新が最後まで進んだ（途中で中止したときと`--check`は、そこまで到達しない）
- 本体のコンテナ（`db-migrate`、`admin`、`reset`を除く。全録があれば`mirakc-a`も）が、すべて動作している。動作していないものがあれば「動いていないコンテナがあるため、片づけません」と表示してスキップする（原因を修正して再度更新するとき、復元するためのイメージを残す）
- `--keep-images`が指定されていない

**イメージ**：削除するのは「Miruneのイメージで、いま使っていないもの」のみ。

| 区分 | 扱い | 判定 |
| --- | --- | --- |
| 動作している（停止しているものも含む）Miruneのコンテナのイメージ | 残す | `docker ps -a --filter label=com.docker.compose.project=mirune`のコンテナの`.Image` |
| composeのタグが指しているイメージ（`mirune-web`、`mirune-worker:<変種>`、`mirune-mirakc`） | 残す | `docker compose config`の`image:`を`docker image inspect`で引いたID。`mirakc-a`を再作成しなかったとき、buildしただけの新しいイメージを残す |
| **1つ前のバージョン**のイメージ（復元するときに使用する） | 残す | 下の「1つ前の決め方」 |
| **復元の記録のイメージ**（`previous-release`・`previous-release.new`の`image=`の行） | 残す（次の更新の整理まで） | 記録のID。控えのタグ`<リポジトリ>:prev-<タグ>`（例`mirune-web:prev-dev`）も付ける（`release-update.md` §8.3） |
| 控えのタグのうち、復元の記録にないもの（2つ前のバージョン） | **外す**（残すイメージに付いたものは外さない） | `mirune-web`・`mirune-worker`・`mirune-asr`・`mirune-guard`の`prev-*`のタグ |
| 上のどれでもない、Miruneが作成したイメージ（古いbuildでタグを失った`<none>`のもの、使用していない変種の`mirune-worker:cpu`など） | **消す** | 候補の判定は下 |
| `postgres`、`redis`などMirune以外のイメージ、コンテナ、ボリューム（DB、録画） | **触れない** | 候補に含めない。`docker volume`と`docker container`は呼ばない |

- **候補**：Composeのプロジェクトのラベル`com.docker.compose.project=mirune`が付与されたイメージ（Composeは、buildしたイメージに付与する）と、名前が`mirune-web`、`mirune-worker`、`mirune-mirakc`（`MIRUNE_IMAGE_PREFIX`の前置きがあってもよい）のイメージ。名前だけでなくラベルも確認するのは、タグを失った古いbuildを検出するため。Dockerfileにラベルは追加しない（追加するとイメージが変わり、更新のたびに`worker`の入れ替えと変換の待ち合わせが1回発生する）。
- **消し方**：候補を1つずつ`docker image rm <ID>`（`-f`なし）で削除する。コンテナが使用していれば、Dockerが拒否するので、それは数えない。`docker image prune -a`は使用しない（Mirune以外の使用していないイメージも削除されるため）。
- **復元の記録との関係**：`previous-images`は「動作しているイメージが変わった更新」で書き換わる一方、復元の記録（`previous-release`）はバージョンが変わった更新でのみ書き換わる。バージョンの変わらない更新（全録のみの再作成、途中で停止した更新のやり直し）のあとは2つが食い違うので、記録のイメージを整理で削除すると、復元が「元のバージョンのイメージ（…）が残っていないため、復元できません」で停止する。そのため、整理は復元の記録のイメージも残す。
- **1つ前の決め方**：更新の開始時に、動作しているMiruneのコンテナのイメージ一覧を記録する（`IMAGES_BEFORE`）。更新が終了して、動作しているイメージの一覧が**変わっていたときだけ**、記録した一覧を`deploy/.update-state/previous-images`に書き込む（それが「1つ前」）。変わっていない更新（何も変更のない更新）では書き換えないので、続けて更新しても1つ前が削除されない。2つ前は次の更新で削除される。
- **安全側の倒し方**：動作しているイメージの一覧を取得できなかったとき（`docker ps`の失敗など）は、イメージを1つも削除しない。

**ビルドの作り置き**：合計が上限（既定10GB。`UPDATE_CACHE_MAX`で`20GB`のように変更できる）を超えた分のみを、使用されていない古い順に削除する。`docker builder prune -f --max-used-space 10GB`。この引数がないDocker（`docker builder prune --help`に`--max-used-space`がない古いバージョン）では、同じ意味の`--keep-storage 10GB`に切り替える。作り置きはDocker全体で共有され、Mirune分のみを選択できない。削除されても次のbuildが遅くなるだけで、データも動作も失わない。
- **上限を10GBにする理由**：更新は、作る前にDockerの保存場所の空きを20 GB求める（下の「作る前の空きの確認」）。以前の既定の40GBでは、100 GB前後のディスクで、イメージ（約20 GB）と作り置きだけで空きが20 GBを切り、次の更新を開始できなくなった。10GBであれば、頻繁に使用する段（依存の取得など）は残り、作り直しになるのは長く使用されない段のみである。
- **日数で消さない理由**：作成時の入力が変わっていないイメージは再作成しない（上記）ので、文字起こし（asr。cudaのpip installと約1.5 GBの取得）やmirakc（b25selectのコンパイル）の段の作り置きは、長く使用されないことがある。日数で削除すると、これらが消えて、部品が変わったときの更新が毎回遅くなる。大きさの上限であれば、使用されていない古いものから、ディスクを守る分のみを削除し、頻繁に使用する段は残る。
- **`UPDATE_CACHE_KEEP`**：`720h`や`30d`の形で`.env`などに指定すると、上限での片づけに加えて、その期間より古い作り置きも削除する（`--filter until=`。既定は何もしない）。
- **権限の問題の避け方**：`docker builder prune`は`~/.docker/buildx/.lock`に書き込む。過去に`sudo`で実行してroot所有のファイルが作成されていると、一般の利用者では失敗する。片づけの呼び出しのみ、空の一時ディレクトリを`BUILDX_CONFIG`に渡して実行し（`mktemp -d`。終了したら削除する）、実行するユーザーと`~/.docker`の所有者が食い違っていても動作するようにした。標準のビルダー（Docker自身）はその設定の置き場がなくても動作する。`compose build`は変更していない（そちらが同じ権限で停止する環境は、`sudo chown -R "$USER" ~/.docker`で修正する。手順書7.1）。

**知らせ方**：片づけの結果を1行で表示する（ですます調、`docs/design/ui-wording.md`の単位の書き方）。
- 空きが増えたとき：「使っていない古いイメージ3個とビルドの作り置きを片づけ、空きが約31.2 GB増えました。」（空きは、Dockerの保存場所があるディスクの`df`を片づけの前後で比較した値。作り置きは数えられないため、この差を使用する）
- 増えなかったが何か削除したとき：「使っていない古いイメージ3個とビルドの作り置きを片づけました。」
- 何もなかったとき：「片づけるものは見つかりませんでした。」

**失敗したとき**：更新は成功として終了する（終了コードは0のまま。`警告`の件数にも数えない）。作り置きを片づけられなかったときは「注意：ビルドの作り置きを片づけられませんでした（更新は完了しています）。手で片づけるときは、docker builder prune -f --max-used-space 10GB を実行してください。」（古いDockerでは`--keep-storage 10GB`）と1行のみ表示する。イメージの削除に失敗した分は、数えないだけで何も表示しない（使用しているコンテナがあるなど、通常の拒否）。

**中止したとき**：イメージを作り始めてから更新が失敗・中断したときも、終わりに作り置きを上限まで減らす（イメージは消さない。動作しているかを確かめていないため）。整理は最後の段のみで行うので、中止を重ねると作り置きが増え続け、空きが足りなくなるためである。`--keep-images`のときは行わない。

**作る前の空きの確認**：イメージを作るサービスがあるときは、作る前にDockerの保存場所の空きを確かめる（`--check`を含む）。20 GB未満なら、次の順に整理して測り直す。
1. Miruneのラベルの付いた、名前のないイメージ（`docker image prune -f --filter label=com.docker.compose.project=mirune`。タグの付いたイメージ、控えのタグ`prev-`、動作しているイメージは消えない）と、作り置きを上限まで。
2. まだ足りなければ、使用されていない作り置きをすべて（`docker builder prune -af`）。
3. それでも足りなければ、何も作らずに停止する。「整理しても、Dockerの保存場所（…）の空きが約18.0 GBで、20 GBに不足しています。内訳は、イメージが約…、ビルドキャッシュが約…で、それ以外は録画などほかのデータです。」（内訳は`docker system df`）。動作しているコンテナには触れていない。

**止めるオプション**：`--keep-images`（イメージも作り置きも片づけない。作る前の空きの確認での整理は行う）。作り置きの上限は`UPDATE_CACHE_MAX`。

**インストーラーの前提の確認との関係**（空きが20 GB未満のとき）：

- 停止するとき（新しいインストール、`--check`、インストール済みの再実行）は、次を案内する。Miruneが導入されているなら`./update/update.sh`（最後に片づける。ただし更新はbuildするので、空きが極端に少ないと更新自体が停止する。そのときは次のコマンドを手動で実行する）。手動で片づけるなら`docker image prune -a -f --filter until=12h`と`docker builder prune -f --filter until=24h`（前者はMirune以外で使用していないイメージも削除されると添える）。
- **インストール済みの環境の`--regenerate-compose`と`--reconfigure`は、止めずに警告にする**。この2つは`compose.local.yml`と`.env`を書き込むだけで、buildもコンテナの再作成もしない。ここで停止すると、空きが不足する環境では、更新コマンドが案内する`--regenerate-compose`（録画用のディスクの目印を配置する操作）が先に進めず、片づけの前に設定を修正できなくなる。空きが不足することは警告に残し、更新の前に片づけるよう添える。停止するのは、buildが空きを使用する新しいインストールと、`--check`などの確認である。
- 新しいインストール（Miruneのコンテナも状態もない）は、buildが空きを使用するので、停止する。

## 6. 手で構成した環境をインストーラーの形に移す

cloneの`deploy/`から手で構成し、イメージをその場でbuildして動作させている環境は、§1.1の形と同じなので、移すのはcomposeの形と`.env`のみでよい。

### 6.1 寄せることの是非

インストーラーの形に移すことを推奨する。理由：(1) 手書きのcomposeがなくなる、(2) インストーラーの再実行の守り（§2.2）が働く、(3) 別のマシンに移行するときと同じ手順になる。

### 6.2 手順（全録を止めずに）

1. `git pull`して`./deploy/install/install.sh --check` → 前提の確認の結果のみを参照する（pcscdが無効なこと、live-restore、ポートがMirune自身で使用されていると表示されること。ポートの検査は、インストール済みの環境では自分のコンテナを除く）。
2. `./deploy/install/install.sh --dry-run` → インストール済みと判定され、生成される`compose.local.yml`と`.env`の差分が表示される。`compose.local.yml`が手書きのcomposeと同じ中身であることを確認する。
3. `./deploy/install/install.sh` → `.env`に`COMPOSE_FILE`と、現在の実際の値（`MIRUNE_ARCHIVE_ROOT`、`MIRUNE_BACKUP_ROOT`、`MIRUNE_WORKER_FLAVOR`など）を揃えて記述する。既存の`POSTGRES_PASSWORD`はそのまま。`.install-state/`が作成される。起動はしない。
4. `cd deploy && ./update/update.sh --check` → `mirakc-a`の定義のハッシュが**変わらない**（ファイル名が異なっても中身が同じなら`config --hash`は同じ。`image:`への`${MIRUNE_IMAGE_PREFIX:-}`の前置きも、空なら同じ文字列に解決される）ことを確認する。変わるなら、volumesやrulesの並びの相違である（録画を停止してまで移さない）。
5. 手書きのcomposeを削除する。
6. 次に全録の再作成が必要な更新（mirakcのイメージの更新など）のときに、再作成が`compose.local.yml`の重ねで正しく行われることを確認する。

### 6.3 全録への影響

手順4でハッシュが同じなら**途切れない**。異なったときは、利用者の確認のうえ、ほかの全録の変更と合わせて1回（数十秒〜約85秒）に収める。インストーラーは`mirakc-a`を自分では再作成しない。レジストリのイメージへ移行するときは、層が変わるので1回の再作成（確認つき）が必要である（§1.2）。

### 6.4 アンインストールと初期化の境目

| 操作                             | 何を削除するか                                                                                                                                                                                                                                        | 誰が担うか                                                                                                                                    |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 初期化（ウィザードからやり直す） | リング、変換版、残した番組のDRのコピー、DBの番組と録画の記録、`setup.wizard`の印。コンテナと`.env`は残す                                                                                                                                              | 初期化の道具（`deploy/reset/reset.sh`と管理コマンド`admin reset …`。`docs/design/reset.md`、手順書`docs/runbook/reset.md`） |
| アンインストール（Miruneを削除する） | **必ず削除**：コンテナ・ボリューム・イメージ、データの置き場（設定と作業データ、データベース、作業領域、再生の一時ファイル）、`.env`、`compose.local.yml`、`.install-state/`、`tailscale serve`の設定。**選んで削除**：全録の録画、変換済みの番組、バックアップ（既定は残す） | アンインストーラー（`deploy/install/uninstall.sh`。§13.4。手順書9）。`install.sh --footprint`は、作成したものの一覧（パス、コンテナ名、イメージ名、tailscaleの設定）を出力する |

初期化の道具とアンインストーラーはどちらも、録画と記録の削除を確認つきで行う。インストーラー（`install.sh`）は`rm -rf`を持たない（I7）。録画データのみを先に削除したいときは、初期化の道具を使用し、そのあとでアンインストールする。

## 7. テストの仕方

### 7.1 手元（macOSのDocker。本物のデバイスがない）

`deploy/install/`に`deploy/update/`と同じvitestの構成を配置し、**差し替えのコマンドをPATHの先頭に置いて**`install.sh`を実行する。差し替えるもの：`docker`、`lsblk`、`df`、`stat`、`ss`、`lsusb`、`nvidia-smi`、`nvidia-ctk`、`tailscale`、`systemctl`、`timedatectl`、`uname`、`id`、`sudo`（引数をそのまま実行し、`calls.log`に記録する）、`install`。`/dev`の代わりは`INSTALL_DEV_ROOT`（lib.shが`/dev`の前置きを環境変数で差し替えられるようにする）。

| 場面                                                 | 確かめること                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 新しいマシン、PT3 + カードリーダー + NVIDIA          | 生成した`compose.local.yml`が黄金ファイル（`deploy/install/testdata/compose.pt3-cardreader.yml`）と**一致**。`.env`に`COMPOSE_FILE=...nvidia.yml`、`MIRUNE_WORKER_FLAVOR=nvidia`、`POSTGRES_PASSWORD`が32文字の英数字、`.env`が0600。`MIRUNE_VERSION`／`MIRUNE_IMAGE_PREFIX`は記述されない。`calls.log`の順（build → build mirakc-a → up postgres redis → run db-migrate → up --wait web worker → up mirakc-b → up mirakc-a）。`.install-state/version`に`git describe`の値。`.update-state/`に基準。終了コード0 |
| cloneの外から実行                                    | 停止する（`compose.yml`と`../pnpm-lock.yaml`がない）。`docker`が呼ばれない                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| px4_drv（`/dev/pxmlt8video0..7`、動的メジャー）      | `devices:`に8本、`c <メジャー>:* rmw`                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| チューナーもカードリーダーもない                     | `services: {}`。案内の文に「チューナーのあるマシン」                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| GPUなし                                              | `cpu`、変換ができない旨の警告、終了コード2                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ホストのpcscdが動作している                            | 停止する（終了コード1）。`docker compose up`が呼ばれていない                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ポートが使用されている                                 | 停止する。プロセス名が表示される                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Dockerなし／Composeが古い                            | 停止する。両方の不足が1回の実行で列挙される                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| インストール済み（`.env`あり、postgresのデータあり） | `down`、`-v`、`rm`が`calls.log`にない。秘密が引き継がれる。`compose.local.yml`の差分が表示され、`up`が呼ばれない                                                                                                                                                                                                                                                                                                                                                                                                   |
| 2回目の実行（変更なし）                              | ファイルが1つも書き換わらない（mtime）。終了コード0                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 非対話（`--answers` + `--yes`）                      | 質問の読み取りが1回もない（stdinを閉じて実行する）。既定値のない回答が不足すれば停止する                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 秘密が漏れない                                       | 標準出力・標準エラー・`install.log`に`POSTGRES_PASSWORD`の値が含まれない                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| バックアップがDBと同じディスク                       | 停止する（回答した直後。`ALLOW_BACKUP_SAME_DISK=yes`を明示したときのみ許可し、警告に出す）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `--dry-run`                                          | ファイルもディレクトリも作成されず、`sudo`が呼ばれない                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

加えて、生成した`compose.local.yml`を実際の`docker compose -f compose.yml -f compose.local.yml -f compose.nvidia.yml config`に通す（`docker`があれば。デバイスがなくても`config`は通る。CIにない環境ではスキップする）。lintは`shellcheck`（更新コマンドと同じ）。

`${MIRUNE_IMAGE_PREFIX:-}`の前置き（§1.2の備え）は、`docker compose config`の出力の`image:`が、前置きを追加する前と同じ文字列になることで確認する（`config --hash`が変わらないことの根拠）。

### 7.2 Linuxの空のVMでの通し

1. ProxmoxにUbuntu 24.04のVMを作成する（4 vCPU、8GB、ディスク2本：64GBをルート（SSDの印）、500GBを`/srv/hdd`にマウント（HDDの印。ProxmoxのSSDエミュレーションで`ROTA`を切り替えて、判別の両方を試す））。チューナー・GPUなし。
2. 手順書のみを参照して進める（開発者の補助なし）：OS → DockerとCompose → live-restore → Tailscale → リポジトリの取得（`git clone`）→ `./deploy/install/install.sh`。
3. 期待：前提の確認でDocker不足により停止し、導入したあと通る。置き場の表に2本のディスクが表示され、既定がSSD／HDDに分かれる。GPUなしの警告。build（所要時間を記録する）と起動と動作確認が通り、`https://<VM>.<tailnet>.ts.net/`でウィザードの手順1が表示される。
4. ウィザードの手順2で、別の拠点のMirakurun（Tailscale越し。優先度は低く）または手元のモックのmirakcを「チューナーのあるマシン」として登録し、局の検出まで進めて終了する（全録は開始しない。稼働中の環境と競合しないようにする）。
5. 同じVMで再度`install.sh`を実行し、インストール済みの守りが機能すること（何も変わらない、終了コード0）を確認する。`--reconfigure`で`RING_ROOT`を変更し、「移しません」の案内と`update.sh`への誘導が表示されることを確認する。
5b. 再取得（変更がなくてよい）→ `./update/update.sh`を実行し、更新の経路がインストールの直後に通ること（基準が記録されていて`unknown:`が表示されない）を確認する。
6. 実機のデバイス（PT3、px4_drv、カードリーダー）での生成は、実機の初回のインストールで確認する。

## 8. インストールの手順書の目次（`docs/runbook/install.md`）

利用者向け。ですます調。内部の名前（mirakc、ring、compose、worker）は、実行するコマンドの中以外には出さない（「全録の受信の仕組み」「変換の仕組み」「設定と作業データ」のように表現する）。各節に「確認のコマンドと、期待する出力」を添える。

1. **はじめに** — できること、所要時間（前提に1〜2時間、インストーラーに15〜40分。ビルドが大半）、この手順書で扱う範囲（録画サーバー。チューナーのあるマシンは`tuner-pc-mirakurun.md`）
2. **用意するもの** — マシン（x86_64、メモリ8GB以上を推奨）、ディスク（SSDとHDDの役割）、チューナー（PT3、PX-MLT8PE、ほか）、B-CASカードとカードリーダー、GPU（NVIDIA、Intel、AMD。なければ変換はソフトウェアになる）、Tailscaleのアカウント（任意）、（Proxmoxの場合）パススルーの注意
3. **前提を入れる**
   1. OS（Ubuntu 24.04 LTSを推奨する。時刻合わせ）
   2. Docker EngineとCompose（公式の手順への参照、dockerグループ、live-restoreの有効化）
   3. ディスクのマウント（`/etc/fstab`、SSD／HDDの判別、ProxmoxのSSDエミュレーション）
   4. NVIDIAのドライバとContainer Toolkit（確認：`nvidia-smi`、`docker run --rm --gpus all ... nvidia-smi`）
   5. チューナーのドライバ（PT3：カーネル同梱のDVB、`ls /dev/dvb`。PX系：px4_drvの導入方法と`ls /dev/px*video*`）
   6. カードリーダー（接続するのみ。OSのpcscdを停止する：`sudo systemctl disable --now pcscd.socket pcscd.service`）
   7. Tailscale（任意。HTTPSで開くときのみ。導入、ログイン、MagicDNSとHTTPS証明書の有効化）
4. **Miruneを取得する** — `git clone`（認証が必要な場合は一般的なcloneの手順を参照するのみとし、トークンの作成方法・値・ホスト名は記載しない）、取得する場所（SSD。例`~/mirune`）
5. **インストーラーを実行する** — コマンド、質問の意味と回答方法（§3の表を利用者の言葉で）、停止したときの読み方（止まる／確認してほしい点）、所要時間
6. **ブラウザで開く** — 2つの開き方（LANのhttp、tailscale serve）の相違、ほかの開き方には対応しないこと、ログインがないこと（開いた人は誰でも操作できる）、ここから初期設定（→ ウィザードの手引き`docs/design/guide.md`に相当する利用者向けの説明へ）
7. **インストールのあと**
   1. 更新（タグの取得 → `./update/update.sh`。全録の再作成の確認の意味）
   2. バックアップの置き場と復元方法
   3. 置き場の変更・ディスクの追加（データの移動方法。ルートの下にマウントする考え方）
   4. ログの確認方法（`docker compose logs`）
8. **トラブルシューティング** — 前提の不足ごとの対処、ポートの衝突（検証用のコンテナの残り）、カードリーダーが読めない（pcscdの競合）、GPUがコンテナから見えない、Tailscaleのアドレスで開けない（HTTPS証明書・MagicDNS）、「このアドレスでは開けません」（421。LANのアドレスかTailscaleの名前で開く）
9. **アンインストール** — アンインストーラーの使用方法（`install.sh --footprint`の一覧と、削除するコマンド）
10. **付録** — 質問と既定値の一覧、非対話の例（`answers.env`）、インストーラーが作成するものの一覧、`.env`の鍵の意味

## 9. 配置パターンでの確認

| パターン                         | インストーラーの動き                                                                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 1一体                            | チューナーとカードリーダーを検出して`compose.local.yml`に渡す。GPUを重ねる。Bを起動する                                                       |
| 2分離（チューナーPCは配信だけ）  | チューナーなし、カードリーダーあり（録画サーバーで復号）。`compose.local.yml`はmirakc-aにUSBのみ。Bを起動する。チューナーPCはウィザードで登録 |
| 3分離（予約はチューナーPC側）    | 2と同じ生成。Bは起動するが使用されない（I9。ウィザードで使用しないと選択した構成）                                                           |
| 4既存のMirakurunを共用（非推奨） | チューナーもカードリーダーもない → `services: {}`。復号は接続先の側。案内で「お試しの構成です」と添える                                         |
| 5変換マシンの追加                | 録画サーバーのインストーラーは変わらない。変換マシン用は`MIRUNE_ROLES=encoder`の別の回答の組にする（skeleton §2.4、決定D7）        |
| 6チューナーPCが複数              | 2と同じ。マシンの登録はウィザード                                                                                                           |

## 10. 未確認事項（実装と実機での確認）

- px4_drvのデバイスノードを`devices:`で渡し、コンテナの中の受信コマンドで受信できるか（PX-MLT8PEで確認する）。
- VMの仮想ディスクでの`lsblk`の`ROTA`の値と、ProxmoxのSSDエミュレーションの効果。
- `nvidia-smi`がworkerのコンテナの中で動作すること（Toolkitの`utility`が導入する）。`nvencc --check-hw`の出力の読み方。
- `tailscale serve --bg --https=443`の失敗時の表示（HTTPS証明書が無効なtailnet）と、案内の文。
- `pcscd.socket`が有効なホスト（Ubuntuの`pcscd`パッケージを導入すると有効になる）で、停止する案内のみで十分か（コンテナの中のpcscdがUSBを使用できるか）。

## 11. 決定

1. **レジストリから配る形への備え**：`compose.yml`・`compose.nvidia.yml`の`image:`に`${MIRUNE_IMAGE_PREFIX:-}`を前置きし、インストーラーは取得（`fetch_sources`）とビルド（`build_or_pull_images`）を関数に分割する。空なら全サービスの`config --hash`は変わらない（`compose.test.ts`で確認する）。
2. **バージョンの記録**：`git describe --always --dirty`を`.install-state/version`に記録する（`/api/version`と画面のバージョンの表示は`release-update.md`）。workerの起動ログについては§12の4。
3. **取得の手順書**：一般的なcloneの手順を参照するのみとし、SSH鍵を推奨する。トークンの作成方法・値・ホスト名は記載しない。
4. **手で構成した環境の移行**：§6の手順による（実行は利用者の確認のあと）。
5. **イメージを配る形（§1.2）**：作成しない。作成するときに再設計する。

## 12. 実装で判明した事項

実装上の判断と注意点。実装は`deploy/install/`、試験は`deploy/install/*.test.ts`。

1. **全録（mirakc-a）の起動に`--wait`を付けない**。設定がない間のmirakc-aは待機するだけで、ヘルスチェックに通らない。`up --wait`はunhealthyで失敗するので、`up -d --no-deps mirakc-a`のみとし、動作確認（§2.8）はコンテナの動作と、設定がそろっているときのみAPIの応答を確認する。
2. **カードリーダーの確認に`pcsc_scan`を使わない**。mirakcのイメージに含まれていない。`docker compose exec mirakc-a test -d /dev/bus/usb`でデバイスの見え方のみを確認する（警告）。
3. **`lsblk -P`（キーと値の組）で読む**（`-J`は使用しない）。`jq`を必須にしないため。仮想ディスク（名前が`vd`／`xvd`、または型式にQEMU・VMwareなど）の`ROTA=1`は「不明」、`ROTA=0`は仮想側がSSDと明示したものとしてSSDとみなす。
4. **バージョンはworkerの起動ログに残さない**。イメージに焼く（Dockerfileの`ARG`/`ENV`）と、docsのみのコミットでもworkerのイメージが変わり、更新のたびにworkerの再作成と変換の待ち合わせが発生する。`.install-state/version`と`install.log`に記録する。起動ログにも記録するなら、`.install-state/version`をworkerに読み取り専用でマウントする案がある（workerの定義が1回変わる）。
5. **試験用の`/dev`の前置きは`INSTALL_DEV_ROOT`**。ほかに`INSTALL_MEMINFO`、`INSTALL_OS_RELEASE`、`INSTALL_STATE_DIR`、`INSTALL_HEALTH_WAIT`。
6. **インストール済みの環境の既定値**：`.env`に記述されていない置き場（`MIRUNE_RING_ROOT`など）は、推奨した場所に変更せず、docker composeの既定（データの置き場の下）のままにする。推奨した場所に変更すると、録画やデータの場所が変わってしまうため。`.env`にあるほかの項目（`MIRUNE_CONVERT_MODE`など）と`MIRUNE_ROLES`は残す。
7. **`.env`を書き換える前に`.install-state/env.backup`へ1世代残す**（インストール済みの環境のみ。所有者のみ読み書き）。手で構成した環境を移して、ハッシュが変わったときに復元できるように。
8. **`--regenerate-compose`は質問せず**、前回の回答（`answers.env`）と検出の結果を使用する。
9. **`tar`は必須の道具にしない**（使用するのは、資材のtarを展開する場合のみ）。
10. **ディスクの検出の限界**：`lsblk`が返す、マウント済みのブロックデバイスのみを候補にする。ZFS、btrfsのサブボリューム、ネットワークの保存先（NFS）は候補に出ない（`--set`で指定する）。
11. **試験**：`install-new`／`install-check`／`install-rerun`／`install-run.test.ts`（差し替えのdocker、lsblk、df、stat、ss、lsusb、nvidia-smi、tailscale、systemctl、sudoなどで場面を実行する。PATHを作り物のみにするので、導入されていないコマンドの場面も作成できる）、`lib.test.ts`（関数）、`compose.test.ts`（実際の`docker compose config`）。Linuxのshと同じ解釈の確認は`INSTALL_TEST_DASH=1`を指定して実行する（dashで通ることを確認した）。`shellcheck`は、手元に導入されていなかったため、dockerのイメージ（`koalaman/shellcheck:stable`）で通した（§12の17）。
12. **途中で止まったインストールは、続きから進める**。最後まで完了したインストールには`.install-state/completed`の印を残す（動作確認が通ったあと。インストール済みの経路で設定ファイルを書き込んだときも）。状態ディレクトリがあって印がなければ「前回のインストールが途中で止まっています」と表示して、インストール済みの守り（§2.2）にせず、新規のインストールの経路で続ける（`.env`の秘密は引き継ぎ、完了しているものはスキップする）。状態ディレクトリのない環境（手で構成した環境）は、コンテナや`.env`の有無でインストール済みと判定する。
13. **インストール済みの環境のGPUは、`.env`ではなく実際に動作している形で決める**。`.env`に古い`MIRUNE_WORKER_FLAVOR=cpu`が残り、実際は手動で渡した`COMPOSE_FILE`でnvidiaの重ねを使用していることがある。変種は、動作しているworkerのイメージのタグ、動作しているコンテナのラベル`com.docker.compose.project.config_files`、環境変数`COMPOSE_FILE`、`.env`の`COMPOSE_FILE`の順に確認し、食い違えば「注意：変換の仕組みはnvidiaの形で動作しています（根拠：…）」と表示して、動作している形を採用する。`.env`の`MIRUNE_WORKER_FLAVOR`と`COMPOSE_FILE`は実態に合わせる差分として表示される。`--set GPU=`の指定は優先する。動作しているのがnvidiaなのにGPUを検出できないときは、停止せずに警告する。
14. **全録（mirakc-a）の定義が変わるかは、`config --hash`で判定する**（中身が同じでも、ファイルの有無や文字列の比較では「変わります」になるため）。ファイルの有無や文字列ではなく、現在の重ね（動作しているコンテナのラベル、なければ環境変数・`.env`の`COMPOSE_FILE`）と、新しい重ね（生成する`compose.local.yml`と`.env`）の`docker compose --profile recording … config --hash mirakc-a`を比較する（mirakc-aはprofile recordingなので、有効にしないと「no such service」になる）。同じなら「定義は変わりません」、異なれば「変わります」、出力できなければ「判定できませんでした。`./update/update.sh --check`で確認してください」。
15. **予約・視聴用（mirakc-b）の起動にも`--wait`を付けない**（1のmirakc-aと同じ事情）。初期設定の前のmirakc-bは、設定がない間は待機するだけで、ヘルスチェックに通らないので、`--wait`の対象に含めると「mirakc-b is unhealthy」でインストールが停止する。`up -d --wait --wait-timeout 300 --no-deps web worker`のあとに`up -d --no-deps mirakc-b`（待機しない）を呼び、動作確認（§2.8）もmirakc-bのunhealthyを停止の理由にしない。試験のハーネスは、mirakc-bとmirakc-aがunhealthyを返し、`--wait`の対象に含めると失敗する構成にする。更新コマンド（`update.sh`）も同じで、`mirakc-b`を`--wait`の対象に含めず、別に`up -d --no-deps mirakc-b`で起動する。更新の前から正常（healthy）に動作していたときのみ`--wait`を指定して復帰を待つ。これで、初期設定の前でも更新できる。
16. **カードリーダーは、USBのインターフェースのクラスで見分ける**。Realtekの複合デバイス（`0bda:0169`）のように、`lsusb`の説明が「Mass Storage Device」で、機種のIDの一覧や言葉の一致に当たらないものがある（SDカードのリーダーとICカードのリーダーが1つのデバイスに同居する）。`/sys/bus/usb/devices/*/bInterfaceClass`が`0b`（Chip/SmartCard）のものがあれば検出する（`lsusb`も権限も不要である）。`/sys`が読めないときは`lsusb -v`の`bInterfaceClass 11`、それでも見つからないときは説明の言葉と機種のID。SDカードのリーダーのみ（クラス08）は検出しない。試験用の前置きは`INSTALL_SYS_ROOT`。
17. **`shellcheck`を`deploy/`の下のすべてのshに通した**（install、update、reset、mirakcのentrypointと各`lib.sh`）。`docker run --rm -v "$PWD/deploy:/mnt:ro" koalaman/shellcheck:stable --shell=sh --external-sources --source-path=SCRIPTDIR install/install.sh install/lib.sh update/update.sh update/lib.sh reset/lib.sh reset/reset.sh mirakc/lib.sh mirakc/entrypoint.sh`（`deploy/`で実行）の出力が空になる。修正したのは`ls | grep`の2か所（グロブのforに）、使用していない変数1つ、`src=env`の引用。修正しないものは理由をコメントに記述した：ファイルをまたいで読まれる変数（`LOG_KEEP`、`RUN_FLAVOR`、`RUN_FLAVOR_SRC`）、`trap`から呼ばれる関数、空白で分けて数える`set -- $1`、実行時に決定する`source`。POSIX shのまま。

## 13. Windows版とアンインストーラー

Windows版のインストーラーと、アンインストーラー。アンインストーラーは、WSL2、Docker、録画などを利用者に確認して削除し、Miruneの環境を完全に消せるようにする。画面（ウィザード）で進められる。方式は`docs/design/windows.md`（WSL2＋Docker Engine。composeと`install.sh`をそのまま動作させる）。手順書は`docs/runbook/install-windows.md`。

### 13.1 ファイル

```
deploy/windows/
├─ install-windows.cmd     入口（ダブルクリック）。管理者でなければ UAC で昇格して bootstrap.ps1 を起こす。ASCII、CRLF
├─ uninstall-windows.cmd   アンインストールの入口（同じ形で uninstall.ps1）
├─ bootstrap.ps1           インストール。既定は画面（ウィザード）。-Check（確かめるだけ）、-NoGui（文字だけ）、-Screenshot（画面を画像に）
├─ uninstall.ps1           アンインストール。既定は画面。-Check（一覧だけ）、-NoGui、-Yes -Remove 項目
├─ lib.ps1                 判定と処理の関数（画面・文字・試験から同じものを使う）
├─ gui.ps1                 WPF のウィザード（Windows 11 の見た目。インストール 8 画面、アンインストール 4 画面）。長い処理は別の runspace
├─ tasks/mirune-boot.ps1   起動のタスクの本体（%ProgramData%\Mirune に写して登録する）
├─ distro/prepare.sh       Linux の環境の中の下ごしらえ（root。POSIX sh）。lib.ps1 が中身を渡して動かす
└─ tests/                  lib.Tests.ps1（Pester）、check.ps1・check.sh（構文・PSScriptAnalyzer・Pester をコンテナで）
deploy/install/uninstall.sh   Linux 版（と Linux の環境の中）のアンインストーラー
```

- PowerShellはWindows PowerShell 5.1（Windows 11に標準）で動作する書き方にし、**UTF-8（BOMつき）**で保存する（BOMがないと5.1は日本語を誤読する）。起動時に`[Console]::OutputEncoding`をUTF-8にし、`WSL_UTF8=1`でwsl.exeの文もUTF-8にする。`.gitattributes`で`*.cmd`と`*.ps1`をCRLF、`*.sh`をLFにした（Git for Windowsでチェックアウトしてもshが壊れないように）。
- 画面はWPF（Windows PowerShell 5.1と .NET Frameworkに標準で搭載されているもの。追加のソフトやビルドなし）で、Windows 11の見た目（Fluent）に寄せる。部品の形（角の丸いボタン・入力・カード・一覧、丸みのあるチェックとラジオ、細いスクロールバー、InfoBar、窓の中に重ねる確認（ContentDialogの形））は`gui.ps1`のXAMLのリソースに自前で記述する（.NET 9のFluentテーマは5.1では使用できない）。文字はSegoe UI Variable（日本語はYu Gothic UI）、記号はSegoe Fluent Icons。色はWinUIの既定のテーマの値に寄せ、Windowsのアクセントカラー（`HKCU\Software\Microsoft\Windows\DWM`の`AccentColor`。読めなければ既定の青）を、ライトでは少し暗く、ダークでは明るくして使用する。ライトとダークは「アプリ モード」（`AppsUseLightTheme`）に従う。窓の背景はMica（`DwmSetWindowAttribute`の`DWMWA_SYSTEMBACKDROP_TYPE`、Windows 11 22H2以降）を使用し、設定できなければ淡い単色。ダークのときはタイトル バーも暗くする（`DWMWA_USE_IMMERSIVE_DARK_MODE`）。窓を作成する前にPer-Monitor v2のDPI対応を宣言し、125%・150% でもぼやけないようにする。窓は大きさを変更できる（最小880×600。一覧は2段の行で、狭くなると折り返す）。`-Screenshot`は窓を出さずにRenderTargetBitmapで各ページを描画し、ライト・ダーク × 100%・150% の画像を保存する。画面と文字の両方が`lib.ps1`の同じ関数（`Get-MirunePrerequisites`、`Invoke-MiruneInstall`、`Get-MiruneUninstallItems`、`Invoke-MiruneUninstall`など）を使用する。インストールとアンインストールは別のrunspaceで実行し、記録をConcurrentQueue経由でタイマーが画面に反映する（画面が固まらない）。
- Linuxの環境の中の処理（パッケージ、Docker Engine、Toolkit、ディスクの初期化、fstab、リポジトリ）は`distro/prepare.sh`に集約し、PowerShellからは中身をbase64で渡して実行する（引用や日本語のパスが壊れない。Windowsのファイルの行末がCRLFでも動作する）。結果は「鍵=値」の行と、最後の`result=ok`で返す。

### 13.2 インストールの流れ（`Invoke-MiruneInstall`）

Windowsの録画サーバーには、チューナーもカードリーダーも接続しない（`docs/design/tuner-pc-decode.md` §6）。復号はチューナーPCで行う。画面の手順「チューナーPC」で、チューナーPCの用意（`install.sh --tuner-pc`。カードリーダーもチューナーPCに接続する）と、初期設定の手順2での登録を示す（選択する項目はない）。完了の画面と文字の流れの最後にも、同じ案内を表示する（`Get-MiruneTunerPcHint`）。`bootstrap.ps1`の`-CardReader`・`-NoCardReader`・`-InstallUsbipd`は、指定されても無視して、その旨を表示する。

画面で先に質問した回答（WSL全体を停止してよいか、録画用のディスク）を「計画」に集約し、次の順に進める。どの手順も「済んでいれば飛ばす」で、何度実行してもよい（2回目以降は何も変更しない）。

1. **Linuxの環境（distro）**：`wsl --install Ubuntu-24.04 --name <名前> --location %LOCALAPPDATA%\wsl\<名前> --no-launch`。配布の一覧を取得できないとき（WindowsのTLSの失敗など）は、Ubuntuの公式の置き場からrootfsを取得し、SHA256SUMSで照合して`--from-file`で導入する。
2. **中を整える**（`prepare.sh base`）：不足する道具のみaptで導入する。ユーザーは`/etc/wsl.conf`の既定、uid 1000、Windowsのユーザー名の順で決定する（なければ作成する）。`/etc/wsl.conf`に`[boot] systemd=true`、`[user] default=<ユーザー>`（ほかの項目は残す）。変更されたら`wsl --terminate`。**interopの登録を戻すサービス**（`mirune-wsl-interop.service`）を配置する：systemdを有効にすると起動の途中でWSLのinteropの登録が消失し、Windowsの`tailscale.exe`が「Exec format error」で動作しない（`/etc/binfmt.d`はWSLでは読まれない）。
3. **`.wslconfig`**：`[wsl2] vmIdleTimeout=-1`、`[general] instanceIdleTimeout=-1`を追加する（ほかの項目は残し、元の値は記録に残す）。反映の`wsl --shutdown`は、ほかのdistroとDocker Desktopも停止するので、画面で同意を得たときのみ行う。同意がなければ次の再起動で反映され、それまでは起動のタスクによる維持で十分である。`memory`は変更しない（既定のWindowsの半分。16 GB未満なら前提の確認で通知する）。
4. **Docker EngineとToolkit**（`prepare.sh docker`、`toolkit`）：Docker公式のapt、`daemon.json`に`live-restore`、dockerグループ。NVIDIAのドライバがWindowsにあればToolkitと`nvidia-ctk runtime configure`。Linux用のドライバは導入しない。
5. **録画用のディスク**：作成方法は2つで、画面と文字のみの進め方の両方でこの順に表示する（§13.6）。1つ目（既定）は既存のドライブの上にdiskpartでVHDXを作成して`wsl --mount --vhd <パス> --bare`、2つ目は物理ディスクを`Set-Disk -IsOffline` → `wsl --mount \\.\PHYSICALDRIVE<n> --bare`。Linuxの環境の中で、渡す前後のディスクの一覧の差（物理ディスクはシリアルも照合）で判別し、大きさを1% まで照合してから、GPT＋ext4（ラベル`<名前>-hdd`、16文字まで）にする。`/etc/fstab`に`LABEL=… /srv/<ラベル> ext4 defaults,nofail 0 2`を記述し、`wsl --terminate`で再起動する（起動時のfstabは、セッションとsystemdの両方のmount namespaceに入る。`wsl --mount --name`は使用しない：マウントがセッション側のmount namespaceにしか入らず、Dockerを動かすsystemdの側から見えないため）。ディスクの番号は起動ごとに変わることがあるので、記録にはUniqueIdとシリアルを保存する。すでに準備されたディスク（fstabのラベルがマウントされている）は、そのまま使用し、記録がなければ検出したディスクを記録する。
6. **カードリーダー**：何もしない。`state.json`に`CardReader`（WSLに渡したカードリーダーの記録）があれば、`usbipd detach`し、Miruneが`bind`したものは`unbind`して、記録を消す（Windowsに戻す）。usbipd-winはアンインストールしない（アンインストーラーの選択項目に残す）。
7. **リポジトリ**：Windowsに取得したリポジトリを、Linuxの環境の`~/mirune`にコピーする。`.git`があれば`git clone`（originはWindowsのリポジトリ。更新はWindows側で取り込んでから、Linuxの環境の中で`git fetch --tags && git checkout <タグ>`）、なければtarでコピーしてshの行末をLFにする。
8. **起動のタスク**（§13.3）を登録して実行する。
9. **`install.sh`への引き渡し**：`--yes --set RING_ROOT=/srv/<ラベル>/mirune/ring --set ARCHIVE_ROOT=… --set BACKUP_ROOT=… --set CARD_READER=no --set GPU=nvidia|none --set LOCAL_TUNERS=no`で質問なしに実行する。`install.sh`の`run_priv`（sudo）のため、実行の間のみ`/etc/sudoers.d/mirune-install`でパスワードなしのsudoを許可し、終了したら削除する。
10. **`tailscale serve`**（Windowsの管理者で。任意で、選択したときのみ）：`https://…/`の443がMiruneの画面（`.env`の`MIRUNE_HTTP_PORT`。既定8730）に向いていれば完了。443をほかの用途が使用していれば上書きしない（警告のみ）。Windowsから`http://127.0.0.1:<ポート>/api/health`に到達できるかも確認する。

停止したときは、停止した手順と理由（利用者向けの文）を画面と記録（`%ProgramData%\Mirune\install.log`）に出力する。再度実行すれば、完了した手順をスキップして続きから進む。

### 13.3 起動のタスク

- 名前は`Mirune boot`（ほかの名前のdistroは`Mirune boot (<名前>)`）。既定のトリガーはログオン時（`-BootTrigger Startup`で起動時）。実行は**いまのユーザー、S4U（パスワードを保存しない。画面に窓を出さない）、最上位の特権**。SSHなどのネットワークのログオンでは`USERDOMAIN`がワークグループの名前になり登録に失敗するので、ユーザーは`WindowsIdentity.GetCurrent().Name`で取得する。
- 本体は`%ProgramData%\Mirune\mirune-boot.ps1`にコピーする。`%ProgramData%\Mirune`は、継承を無効にして管理者とSYSTEMのみが書き込める形にする（管理者の権限で動作するスクリプトを、ほかのユーザーが書き換えられないように）。
- 中身：記録（`state.json`）のディスクをWSLに渡す（`--bare`。完了していればスキップする）→ カードリーダーを渡す（記録があるときのみ。新しい導入では記録を作らないので、何もしない。挿入するUSBポートが変わっていればInstanceIdで再検索する）→ Linuxの環境を起動する → `wsl -d <名前> -u root -e sleep infinity`で維持する。Linuxの環境が停止したら（`wsl --shutdown`など）、30秒後に最初から再実行する。タスクの実行時間の上限はなし。

### 13.4 アンインストール

- **dockerグループ**：`uninstall.sh`と`install.sh --footprint`も、`install.sh`と同じく、dockerグループに追加されているが再ログインする前なら、`sg docker`で再実行する（`reexec_in_docker_group`）。Dockerが導入されているのに接続できないときは、本番では**何も変更せずに止める**（コンテナを残したまま、データのみを削除することはしない）。`--dry-run`は一覧を出力する。
- **イメージ**：`mirune-*`に加え、`docker compose config --images`が出力するイメージ（postgres、redisなど）を数える。Mirune以外のコンテナが使用しているものは数えない（削除しない）。
- **親のディレクトリ**：インストーラーが`install -d`で作成したディレクトリと、その親（存在しなかったもの）を`.install-state/created-dirs`に記録する。アンインストールは、データを削除したあと、空のもののみを子から順に`rmdir`する（マウント先と、システムのディレクトリは除く）。

**必ず削除するもの**（Miruneが作成したもの。画面では印を解除できない）と、**項目ごとに選ぶもの**に区別する。削除する前に一覧（取り消せないものは赤）を提示し、最後に環境の名前（Linuxはマシンの名前）を入力させる。

| | Windows（`uninstall.ps1`） | Linux（`uninstall.sh`） |
| --- | --- | --- |
| 必ず削除する | 起動のタスク、維持する処理、`tailscale serve`のMiruneの行き先、カードリーダーの受け渡し（記録が残っているときのみ。detach、Miruneがbindしたならunbind）、録画用のディスクのWSLへの接続（`wsl --unmount`）、Linuxの環境（`wsl --unregister`。中のDocker Engine・Toolkit・コンテナ・データベース・設定もすべて）、`.wslconfig`に追加した項目（元の値に復元する）、`%ProgramData%\Mirune` | コンテナ・名前つきボリューム・ネットワーク・イメージ（project `mirune`）、データの置き場（設定と作業データ、データベース、作業領域、再生の一時ファイル）、`.env`・`compose.local.yml`・`.install-state`・`.update-state`、`tailscale serve`のMiruneの行き先 |
| 選択する | 録画したデータ（録画用のディスクの`mirune/`の下）、録画用のディスクのファイル（既存のドライブに作成したとき）か、録画用のディスクをWindowsに戻す（ディスクを丸ごと使用したとき。中身を削除してNTFSで初期化）、usbipd-win（winget）、WSLそのもの（`wsl --uninstall`。ほかのdistroも使用できなくなることを提示する） | 全録の録画、変換済み・残した番組、バックアップ、Dockerのビルドの一時データ、GPUの確認のイメージ、Docker EngineとCompose（ほかのコンテナとイメージの数を提示する）、NVIDIA Container Toolkit、リポジトリ |

- 「Miruneが作ったもの」は記録（`state.json`）で判別する。記録のない環境（手動で準備した環境）では、記録にないもの（ディスクの接続、カードリーダー、`.wslconfig`）には触れない。
- Linuxの環境の中のDocker EngineとToolkitは、Linuxの環境と同時に削除されるので、Windowsでは項目を分けない。
- Linux版は、残すと回答した置き場がデータの置き場の中にあっても削除しない（その上のディレクトリは中身のみ削除する）。マウント先は中身のみを削除する。`/`、`/var`、`/srv`などシステムのディレクトリは削除しない。
- 初期化（`reset.sh`）とは別物：初期化は設定ウィザードから再度行うために録画と記録を削除し、コンテナ・イメージ・`.env`は残す。アンインストールは環境を削除する。

### 13.5 `install.sh`のWSL2への対応（POSIX shのまま。Linuxの動きは変えない）

- `is_wsl2`（`/proc/sys/fs/binfmt_misc/WSLInterop`か`uname -r`の`microsoft`）。試験用の前置きは`INSTALL_PROC_ROOT`。
- 置き場の判別：ルートのext4.vhdx（`/mnt/wslg/distro`と表示される）は`/`に読み替え、`/mnt/wslg/*`・`/usr/lib/wsl/*`・`/mnt/<ドライブ>`は候補から除外し、ほかのマウント（Windowsから渡したディスク）はSSDの印がなければHDDとみなす。Windowsのドライブ（`/mnt/c`や9p・drvfs）を置き場にすると停止する。
- **mount namespace**：セッションで見えるマウントが、systemd（pid 1、Dockerを実行する側）の`/proc/1/mountinfo`にもあるかを確認し、なければ停止して`wsl --terminate`を案内する（前提の確認と、置き場の検証の両方）。`/proc/1/mountinfo`はrootでなくても読める。
- **画面のポート**（`docs/design/plain-server.md` §2・§10）：`compose.yml`のwebを`${MIRUNE_HTTP_ADDRESS:-0.0.0.0}:${MIRUNE_HTTP_PORT:-8730}:3000`とし、`--set HTTP_PORT`と`.env`の`MIRUNE_HTTP_PORT`で変更できる（既定と同じ値は記述しない）。`MIRUNE_WEB_PORT`は読まない。指定がなく8730が使用されていれば、8731〜8740の空きを提案する（LinuxもWSL2も）。動作確認、`tailscale serve`の行き先、`reset.sh`の画面のURLもこのポートを使用する。WSL2（NAT）では、LANのほかの端末から到達できないので、案内は「このPCのブラウザで`http://localhost:<ポート>/`」と、tailscale serveを設定したときの`https://<名前>/`（LANから直接開く設定は未確認で、インストーラーに含めない）。
- GPU：`nvidia-smi`がPATHになければ`/usr/lib/wsl/lib/nvidia-smi`を使用する。`/dev/dri`をIntelのGPUとみなさず、`intel`は選択できない。Toolkitがないときの案内をWSL2用にする（Linux用のドライバは導入しない）。
- Tailscale：distroの中に`tailscale`がなければ、Windows側の`tailscale.exe`（`INSTALL_TAILSCALE_EXE`）から名前を取得する。`tailscale serve`はdistroの中では実行せず、Windows側で行う（distroの中のインストーラーは質問しない）。Windows側のインストーラーは、「HTTPSで開く設定（任意）」を選択したときのみ設定し、未ログインなら「Tailscaleにログイン」のボタン（`tailscale login`）で補助する（`docs/design/plain-server.md` §10.2）。
- 試験：`install-wsl.test.ts`（WSL2の場面と、Linuxで変わらないこと）、`uninstall.test.ts`、`prepare.test.ts`（`prepare.sh`のwsl.conf・fstab・sudoers・守り）。

### 13.6 録画用のディスクの選び方

ディスクの中身を消すことを望まない利用者もいるので、中身を消さない作成方法を1つ目（既定）にする。

| 順 | 画面の言葉 | 中身 |
| --- | --- | --- |
| 1（既定） | 今あるドライブに、録画用の場所を作る（中身は消えません） | ドライブの一覧（`Get-MiruneVolumeCandidates`）から選択する。固定のドライブで、NTFSかReFS、USBでないもの（USBのドライブは選択できない。抜けると録画が停止し、中のext4が壊れることがあり、ドライブの文字も変わりうるため）。空きの多い順に、HDDかSSDか（`Get-PhysicalDisk`の`MediaType`）、空きと全体、地デジ1局で何日分（1日180 GB）を表示する。既定で選択するのは、Windowsのドライブ（C:）以外で空きが最も多いもの（`Select-MiruneDefaultVolume`。なければ選択せずに利用者に任せる）。ファイルは`<ドライブ>:\Mirune\<ラベル>.vhdx`。最大の大きさの既定は空きの8割（`Get-MiruneVhdDefaultSizeGB`。C:はさらに64 GBを残す。上限は設けない）。64 GBに満たないドライブは選択できない。回答は`Test-MiruneVhdChoice`で確認する（場所の形、既存のファイル、一覧にないか使用できないドライブ、64 GB未満、空きより大きい）。C:を選択すると「Windowsと同じドライブです。録画の書き込みで、Windowsの動作が遅くなることがあります。」を表示する |
| 2 | 空いているディスクを丸ごとMirune専用にする（中身はすべて消えます） | 物理ディスクを使う流れ（オフライン、`wsl --mount --bare`、2回の確認、番号の入力）。「録画に一番向いている方法です」と添える |

- 画面では、選択した作成方法の一覧と入力のみを表示し、もう一方は説明の1行のみにする（窓の高さに収めるため）。
- 最大の大きさは、あとから拡大できない（`docs/design/windows.md` §5の6）。画面に「あとから最大の大きさを変えることはできないため、ここで決めてください」と記載する。
- 文字のみの進め方（`-NoGui`）は、番号で作成方法を選択する（既定は1）。`-Yes`で回答がなければ、1つ目の既定（空きが最も多いドライブ、空きの8割）で作成する。中身を削除するのは`-DiskNumber`を指定したときのみ。
- 記録（`state.json`）の`Disk`に`SizeGB`を追加した。`-Check`は、VHDXの最大の大きさから現在のファイルの大きさを引いた分が、ドライブの空きより大きければ「確認」（`Get-MiruneVhdShortfall`）にする。`SizeGB`のない古い記録では確認しない。
- アンインストールの「録画用のディスクのファイル」（`vhd-file`）は、中の録画もすべて削除され、ドライブのほかのファイルはそのままであることを記載する。

## 14. DockerとNVIDIA Container Toolkitを入れる

Windowsのインストーラーは、WSL2のdistroの中にDockerとNVIDIA Container Toolkitを導入する（`deploy/windows/distro/prepare.sh`の`docker`・`toolkit`）。手作業やAIの操作を前提にしないため、**Linuxのインストーラーも、利用者に確かめてから、DockerとComposeとNVIDIA Container Toolkitを入れる**。I3の「Dockerの設定は変えない」の例外である。GPUのドライバとOSの設定は変更しない。

### 14.1 決定

| # | 決定 | 理由 |
| --- | --- | --- |
| D1 | **対象はUbuntuのLTS（`VERSION_ID`が偶数の年の`.04`。22.04、24.04、26.04）とDebian 12以降の、x86_64（amd64）**。`/etc/os-release`の`ID`で判定する（`ID_LIKE`のみがubuntuの派生、たとえばLinux Mintは対象にしない）。対象でなければ導入せず、手順書3.2を提示して停止する。Windows（WSL2）では導入せず、Windows側のインストーラーを再実行するよう案内する（distroの中にはWindows側が導入する） | Docker公式とNVIDIA公式のaptリポジトリが扱うもの。派生は`VERSION_CODENAME`がDockerのリポジトリの名前と一致しない |
| D2 | **入れ方は公式のaptリポジトリ**。Docker：鍵`/etc/apt/keyrings/docker.asc`、`/etc/apt/sources.list.d/docker.list`（`https://download.docker.com/linux/<ubuntu｜debian> <codename> stable`）、`docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin`。NVIDIA：鍵`/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg`、`/etc/apt/sources.list.d/nvidia-container-toolkit.list`（`stable/deb`の一覧に`signed-by`を追加する）、`nvidia-container-toolkit`。置き場とパッケージはWindowsの`prepare.sh`と同じ。`get.docker.com`の一括のスクリプトは使用しない。作成した一覧の先頭に「Miruneのインストーラーが置きました」の注釈を配置する。すでにどちらかの一覧（`docker.list`・`docker.sources`、`nvidia-container-toolkit.list`）があれば書き換えない | アンインストーラー（`uninstall.sh`）が削除する置き場と同じにする。何をどこから導入するかを、利用者が確認できる |
| D3 | **入れる前に、入れるものと配布元を示して聞く**。回答の鍵は`INSTALL_DOCKER`（DockerとCompose、dockerグループ）と`INSTALL_NVIDIA_TOOLKIT`（yes／no、既定yes）。`--set`と`--answers`で指定でき、`--yes`では既定（導入する）で進む。noなら導入せずに停止し（終了コード1）、手順書を案内する。`--check`と`--dry-run`は導入せず、導入するものと実行するコマンドを提示する。回答は`answers.env`に保存しない（導入したあとは質問することがない） | 対話の既定は質問する。非対話は現在の`--yes`と回答の鍵の規則（I8）に統一する |
| D4 | **入っているDockerは、入れ替えも更新もしない**。Engineが24より古ければ停止する（更新するとdockerdが再起動し、ほかのコンテナも停止するため）。Composeが不足するとき：Docker公式の系統（`docker-ce`）なら`docker-compose-plugin`と`docker-buildx-plugin`を追加する（dockerdは再起動しない）。Ubuntu・Debianの標準の系統（`docker.io`、`docker-compose-v2`）なら追加せずに案内する（その系統のComposeを追加するか、手順書3.2でDocker公式のものに入れ替える）。どちらでもない（snap、手動で配置したものなど）なら手順書3.2を案内する。`docker`のコマンドがなくても、`docker.io`・`docker-compose`・`docker-compose-v2`・`podman-docker`・`containerd`・`runc`のどれかが導入されていれば導入しない（`containerd.io`がこれらを置き換える） | 利用者のマシンで動作しているものを、無断で置き換えない |
| D5 | **GPUのドライバは入れない**。`nvidia-smi`が動作せず、PCIにNVIDIAの表示のデバイス（`/sys/bus/pci/devices/*`の`vendor`が`0x10de`、`class`が`0x03`で始まる）があれば警告し、手順書3.4（ドライバを導入して再起動してから、再度実行する）を案内する。Toolkitは、`nvidia-smi`が動作するときのみ導入する | ドライバはカーネルとセキュアブートに関係し、再起動が必要である。失敗するとGPUごと使用できなくなる |
| D6 | **Toolkitを入れたら`nvidia-ctk runtime configure --runtime=docker`を実行し、Dockerは再起動せず`systemctl reload docker`で読み直す**。`runtimes`は再読み込みで反映される設定なので、動作中のコンテナ（ほかのプロジェクトのものも）は停止しない。再読み込みで`docker info`の`Runtimes`に`nvidia`が表示されなくても停止せずに警告する（composeのGPUの指定はToolkitのフックで動作し、`runtime: nvidia`は使用しない。GPUの動作確認（§2.1）で確認する）。Dockerを再起動しないので、そのための確認は設けない | 「Dockerを再起動すると、ほかのコンテナも止まる」を避ける。手順書3.4も再読み込みを案内している |
| D7 | **新しく入れるDockerには、入れる前に`/etc/docker/daemon.json`（`{"live-restore": true}`）を置く**。すでにあれば触らない（live-restoreの警告は出る） | 導入した直後に起動するdockerdから、更新・再起動で全録を停止しない設定にする。Windowsと同じ |
| D8 | **インストーラーを実行したユーザー（sudoで実行したときはsudoを呼んだユーザー）をdockerグループに入れる**。Dockerを導入するときと、Dockerはあるがこのユーザーが操作できないとき。確認の文に「dockerグループのユーザーは、管理者と同じ権限でDockerを操作できます」と記載し、`INSTALL_DOCKER`の回答に含める。グループに追加したあとは、再ログインせずに`sg docker`でインストーラーを最初から再実行する。すでにグループに追加されていて、再ログインする前の状態のときも、同様に再実行する | Miruneの動作ユーザーと、更新・初期化のコマンドはDockerを操作する。`usermod`のあとのログインし直しを利用者に求めずに済む |
| D9 | **順番は「前提の確認」→「Dockerの用意」（確かめる、入れる、グループ）→ インストーラーを最初から実行し直す → 前提の確認（Dockerがある状態で）→ 質問**。再実行は環境変数`MIRUNE_INSTALL_REEXEC=1`で1回のみにする。引数（`--set`、`--answers`など）と実行した場所はそのまま渡す | Dockerの置き場の空き、ポートの所有者、GPUのランタイムなどの確認にはDockerが必要である。質問より前に導入し、確認を再実行するのが最も単純 |
| D10 | **アンインストーラーでそのまま削除できる**（置き場とパッケージが同じ）。一覧の先頭に注釈があれば「Miruneのインストーラーが入れたもの」と添える | 削除するかどうかを利用者が決定するときの手がかり |

`INSTALL_FS_ROOT`（`/etc`と`/usr/share/keyrings`の前置き）と`INSTALL_SYS_ROOT`（`/sys`）で、試験は書き込む場所を一時ディレクトリに切り替える。apt-get、curl、gpg、systemctl、usermod、sg、nvidia-ctkは作り物にする（`harness.ts`）。作り物のapt-getは、`docker-ce`を導入すると作り物のdockerを配置し、`nvidia-container-toolkit`を導入すると作り物の`nvidia-ctk`を配置する。

### 14.2 `--yes`とdockerグループの扱い

1. **`--yes`のとき、Dockerを入れるか**：導入する（既定yes）。導入しない非対話の実行は`--set INSTALL_DOCKER=no`。
2. **dockerグループに入れるか**：追加する（`INSTALL_DOCKER`の確認に含める）。追加しないなら、Miruneの操作にはsudoが必要な形になり、更新・初期化のコマンドの構成から変わる。

### 14.3 試験（`install-docker.test.ts`）

Dockerがない（導入し、再実行して最後まで進む）、Composeが古い（`docker-ce`なら追加する）、`docker.io`が導入されている（入れ替えずに停止する）、`containerd`のみ導入されている、対象でないOS、Toolkitがない（導入し、再読み込みする。再起動しない）、ドライバがない（警告のみ）、拒否したとき（何も導入せずに停止する）、`--yes`のとき、`--check`と`--dry-run`（何も導入しない）、dockerグループ（追加して`sg`で再実行する。再ログインする前の状態）、`daemon.json`があるとき（触らない）。

### 14.4 実機での確かめ方（新しいVM）

1. Ubuntu 24.04 LTSのVMを作成する（GPUを渡す。Dockerは導入しない）。ドライバを導入して再起動し、`nvidia-smi`が動作することを確認する。
2. リポジトリを取得して`./deploy/install/install.sh --check`：「入れる」にDockerとComposeとToolkitが表示され、何も変更されないこと。
3. `./deploy/install/install.sh`：Dockerの用意の確認に回答し、sudoのパスワードを入力する。導入したあと「最初から実行し直します」と表示され、前提の確認で`Docker Engine`・`Compose`・`Container Toolkitあり`・`live-restoreが有効`がOKになること。そのままGPUの動作確認、ビルド、起動まで進むこと。
4. `id -nG`にdockerがあること（再ログインしたあと）、`cat /etc/docker/daemon.json`、`docker info --format '{{json .Runtimes}}'`に`nvidia`があること。
5. 同じコマンドを再度実行して、Dockerの用意が表示されないこと。`./deploy/install/uninstall.sh`の一覧に「Miruneのインストーラーが入れたもの」が表示されること（削除しなくてよい）。
6. できればDebian 12でも1から3を行う。

## 15. 環境による不具合への対処

1. **sudoで実行しても、設定ファイルをrootのものにしない**。`.env`（600）、`compose.local.yml`、`.install-state/`、`.update-state/`の所有者がrootになると、動作ユーザーの`docker compose ps`が「open deploy/.env: permission denied」になる。rootで動作しているときは、終了するとき（`on_exit`。停止したときも、`--reconfigure`、`--regenerate-compose`も）に、これら4つを`chown -R MIRUNE_UID:MIRUNE_GID`する（`own_written_files`）。権限は変更しない。
2. **ポートの確認は、待ち受けのアドレスを見る**。`tailscale serve --tcp 40773 tcp://127.0.0.1:40773`（EDCBを予約・視聴用のmirakcに接続するため）を設定すると、tailscaledがtailnetのアドレスの40773で待ち受ける。Miruneは40772・40773・40780〜40799を127.0.0.1で待ち受けるので、実際には競合しない。`port_listener`にMiruneの待ち受けのアドレスを渡し、Linuxの規則（`addr_conflicts`）で競合するときのみ停止する。127.0.0.1は、127.0.0.1と、すべてのアドレスの待ち受け（`0.0.0.0`、`*`、`[::]`）とのみ競合する。画面の0.0.0.0（LANから開く）は、どのIPv4のアドレスとも競合する（Linuxは、特定のアドレスで待ち受けている同じポートに0.0.0.0で待ち受けさせない）。IPv6の特定のアドレス（`[::1]`、tailnetの`fd7a:…`）とは競合しない（Composeの公開はIPv4のみ）。前提の確認の時点の画面の待ち受けは、`--set LAN_ACCESS=no`か`.env`の`MIRUNE_HTTP_ADDRESS=127.0.0.1`なら127.0.0.1、ほかは0.0.0.0として確認し、回答で変われば再確認する。
3. **すでにある置き場に、動作ユーザーが書き込めることを確認する**。`RING_ROOT`にディスクのマウント先そのもの（所有者root、755）を指定すると、workerが`EACCES`で置き場所を作成できず、初期設定の保存先の確認が失敗する。
   - インストーラー：新規に導入するとき、既存の置き場（`dir_list`）を、動作ユーザーが書き込めるか（所有者・グループ・その他の、書き込みと実行の権限。`dir_writable_by`）で確認する。書き込めなければ、インストールする内容の要約のあとに一覧を表示し、所有者を動作ユーザーにしてよいかを質問する（回答の鍵`FIX_DIR_OWNER`、既定yes。`--yes`なら変更する。置き場のディレクトリのみで、中は変更しない）。noなら`sudo chown`の手順を表示して停止する。システムのディレクトリ（`is_protected`。`/`、`/srv`、`/var`、`/tmp`、ホームなど。アンインストーラーと同じ一覧）は変更せずに停止し、下にMirune用のディレクトリを指定するよう案内する。`--dry-run`は一覧と、質問する内容のみを提示する。
   - worker（`probe-storage`）：置き場所を作成できない・書き込めない理由が権限（`EACCES`、`EPERM`）か読み取り専用（`EROFS`）なら、失敗にせず`writable: false`と`notWritableReason`（`permission`／`read_only`）を返す（容量は、存在する最も近い親で計測する）。ほかの理由は失敗。
   - web：書き込めないときの文を理由ごとに分ける（`storageNotWritableText`）。permissionなら、動作ユーザーに書き込む権限がないことと、置き場所の所有者を修正すること（手順書8）を記載する。
4. **チューナーごとの全録のポート（40780〜40799）は、範囲の公開として確認する**。Miruneのmirakc-aは`127.0.0.1:40780-40799->40780-40799/tcp`のように範囲で公開し、`docker ps`の欄も範囲で表示されるが、「インストール済みのMiruneが使っている」の判別は、`:<ポート>->`の一致のみでは足りない。`ports_cover`で範囲の公開も確認する（ほかのコンテナの名前を表示するときも同じ）。あわせて、範囲のポートが使用されているときは、使用しているものごとに、連続する番号を「40780〜40782、40790」のように集約して1行で列挙する。`--reconfigure`と`--regenerate-compose`も、同じ前提の確認を通る。

## 16. 録画用のディスクを用意する

手作業を前提にしないため（§14と同じ）、**インストーラーが、録画用のディスクのマウントと、空のディスクのフォーマットを手伝う**。I3の例外である。RAIDやLVMを構成する、パーティションを再作成する、ネットワークの保存先（NFSなど）をマウントする、は行わず、手順書で案内する。

### 16.1 ディスクの見分け（`disk_candidates`）

`lsblk -b -P -o NAME,PKNAME,TYPE,ROTA,RO,RM,SIZE,MOUNTPOINT,MODEL,FSTYPE,UUID,PTTYPE`を読み、ディスク（`TYPE=disk`）ごとに次のどれかに分類する。

| 分け | 条件 | 扱い |
| --- | --- | --- |
| 出さない | OSのディスク（ディスクの中に`/`、`/boot`、`/boot/efi`などのマウントか、swapがある）。LVM・RAID・暗号化・ZFS・bcacheの部品（`TYPE`が`lvm`・`raid*`・`crypt`・`md`、`FSTYPE`が`LVM2_member`・`linux_raid_member`・`crypto_LUKS`・`zfs_member`・`bcache`）。読み取り専用（`RO=1`）。取り外せるもの（`RM=1`。USBメモリやカードリーダー）と、**32 GiB未満**のもの。`loop`・`rom`・`zram` | 候補にも出さない |
| マウントできる（`mount`） | マウントしていないパーティション（またはディスクそのもの）で、`FSTYPE`がext4・xfs・btrfs、UUIDがあり、`/etc/fstab`に記述されていない | 「このディスクを録画に使いますか？」と質問する。使用するなら、中身は削除せずにマウントする |
| 空（`blank`） | パーティションがなく、`FSTYPE`も`PTTYPE`もない（`lsblk`で確認する）。フォーマットの直前に、管理者の権限の`wipefs`で署名がないことを再確認する | 機種名・容量・デバイス名を表示して、ext4にフォーマットしてよいかを質問する |
| 見せるだけ（`show`） | ほかのもの：マウント済み、`/etc/fstab`に記述されている、ext4・xfs・btrfsでないファイルシステム（NTFS、exFATなど。Linuxの所有者と権限を持てない）、ファイルシステムのないパーティションがある、空のパーティションの表だけがある | 触らない。理由を添えて一覧に出す |

「データがあるディスク」は、録画に使用できない形のもの（見せるだけ）を指すと解釈した。ext4・xfs・btrfsでフォーマット済みのものは、中に何かあっても削除せずにマウントするだけなので、「マウントできる」に分類する。

仮想マシンの仮想ディスク（名前が`vd`・`xvd`、型式にQEMU・VMwareなど）は、ROTAが実体と一致しないので、種類を「不明（仮想ディスク）」と表示し、「録画には、HDDの上に作った仮想ディスクを使ってください」と添える（§2.3と同じ判別）。

### 16.2 聞き方と答えの鍵

- 新規に導入するときのみ行う（インストール済みの環境、`--regenerate-compose`、Windows（WSL2。Windows側のインストーラーがディスクを準備する）では行わない）。質問の最初、置き場所の候補の一覧の前。
- **マウント**：対話では、候補ごとに「このディスクを録画に使いますか？」。既定は、ルート以外のディスクがマウントされていなければyes、あればno。非対話では鍵`MOUNT_DISKS`（`sdb1,sdc1`のようにデバイス名をカンマ区切り、または`none`）。`--yes`で鍵がなければマウントしない（`--set MOUNT_DISKS=…`の案内を出す）。
- **フォーマット**（データが削除される操作）：対話では「フォーマットしますか？」（既定no）に続けて、デバイス名（例`sdc`）を入力してもらい、一致したときのみ行う。非対話では鍵`FORMAT_DISKS`（デバイス名をカンマ区切り）で明示したときのみ。`--yes`のみではフォーマットしない。鍵の名前が空のディスクに該当しなければ停止する（デバイス名は起動のたびに入れ替わることがあるが、フォーマットするのは空のディスクのみなので、別のディスクのデータを削除することはない）。
- 2つの鍵（`MOUNT_DISKS`、`FORMAT_DISKS`）は`answers.env`に保存しない（`SETUP_KEYS`）。
- `--check`は候補を「情報」として表示するのみ、`--dry-run`は実行するコマンドと、マウントする場所を表示するのみで、何もしない。

### 16.3 マウントとフォーマットの手順

- **マウント先**：`/srv/mirune/disk1`、`disk2`…のうち、`/etc/fstab`になく、ないか空のディレクトリのもの（試験は`INSTALL_DISK_BASE`で置き場を切り替える）。
- **`/etc/fstab`の行**：印の注釈の行（`# Miruneのインストーラーが足しました（docs/design/installer.md §16）`）と、`UUID=<uuid> <マウント先> <種類> <オプション> 0 <fsck>`。オプションはext4が`defaults,nofail,noatime`（fsck 2）、xfs・btrfsが`defaults,nofail`（fsck 0）。`nofail`は、ディスクが接続されていなくてもOSが起動するように。
- **確かめてから書く**：同じUUIDかマウント先がすでにあれば追加しない（二重に追加しない）。追加する行のみのファイルを`findmnt --verify --tab-file`で確認し、通らなければ何も変更せずに停止する（ほかの行の古い誤りで停止しないよう、追加する行のみを確認する）。書き込む前に`/etc/fstab.mirune.bak`にコピーし、書き込んだあとに`mount <マウント先>`。マウントに失敗したら、`/etc/fstab`をコピーから復元して停止する。
- `/etc/fstab`に書き込んだあと、`mount`の前に`systemctl daemon-reload`する。実行しないと、過去に同じ場所にあったディスクのmountの単位（古いUUID）がsystemdに残り、アンインストール → 再インストールのとき、新しいマウントが解除されることがある。ディスクを準備するのはMiruneのコンテナを起動する前で、GPUのデバイスは`compose.local.yml`に明記する（§2.4）ため、daemon-reloadでGPUを見失う問題（skeleton §2.2.1）は発生しない。マウントに失敗して`/etc/fstab`を復元したときも、daemon-reloadする。アンインストーラーも、行を削除したあとにdaemon-reloadする。
- **フォーマットの途中で失敗したとき**：パーティションを作成したあと、パーティションが現れない・`mkfs`が失敗したときは、`wipefs -a`でパーティションの表を削除し、空のディスクの状態に戻して停止する（直前に署名のない空のディスクだと確認してあるので、削除してよい）。戻さないと「パーティションの表だけがあるディスク」になり、インストーラーが録画に使用できるディスクとして表示しなくなる。
- **fstabにあるかの判定**：`UUID=`、`LABEL=`、`PARTUUID=`、`PARTLABEL=`、`/dev/名前`、`/dev/disk/by-*/…`のどの書き方でも「fstabに書かれている」と判定する（`lsblk`のLABEL、PARTUUID、PARTLABELの欄と照合する）。見落とすと、未マウントのディスクが候補に表示され、2本目の行を追加してしまう。
- **マウントのあと、状態を書く前に止まったとき**：準備したマウント先を`.install-state/prepared-mounts`に記録し、再実行したとき、まだマウントされているものを置き場所の既定に使用する（準備したあとは候補に表示されないため、記録しないと既定が変わる）。
- **フォーマット**：直前に、デバイスがあること、マウントされていないこと、空のままであること（`lsblk`の分けと、管理者の権限の`wipefs -n -i -O TYPE`）を再確認し、どれかが異なれば何もせずに停止する。`sfdisk`でGPTのパーティションを1つ作成し（`label: gpt`、`,,L`）、`partprobe`・`udevadm settle`のあと、`mkfs.ext4 -q -L mirune-diskN -m 0`。UUIDを`blkid -p`で読み取り、上のマウントに進む。パーティションを作成したあとに失敗したときは、そのディスクは空でなくなるので、次の実行では「見せるだけ」になる（手順書で、`wipefs -a`で空に戻す方法を案内する）。
- マウントしたディスクは、置き場所の既定に使用する（全録＝1つ目、変換済み・バックアップ＝2つ目があればそれ、なければ1つ目）。マウントの直後の所有者はrootだが、置き場所のディレクトリ（`mirune/ring`など）はインストーラーが動作ユーザーを所有者として作成するので、初期設定で書き込める。

### 16.4 アンインストーラー

`/etc/fstab`の印の注釈と、その次の行を見つけたら、項目`fstab`（「インストーラーが/etc/fstabに足した行（マウント先）。外すと、次の起動から自動でマウントされなくなります。ディスクの中身は消しません」）として確認する。選択されたら、録画などのデータを削除したあとに、マウントされていれば`umount`し（失敗したら、その行は残す）、`/etc/fstab`から印と行を削除する。ディスクの中身を削除するかは、「全録の録画」などの項目で決定する。削除したあと、マウント先（`/srv/mirune/diskN`）が空なら削除し（再インストールしたときに同じ場所を使用できるように）、`/srv/mirune`も空なら削除する。空でなければ、ディスクがマウントされていない間に、このマシンのディスクに書き込まれたものなので、残して通知する。

### 16.5 試験と実機での確かめ

- 試験（`install-disks.test.ts`）：lsblk・wipefs・sfdisk・partprobe・udevadm・mkfs.ext4・blkid・mount・umount・findmntを作り物にし、`/etc/fstab`は`INSTALL_FS_ROOT`の下に書き込む。判別（OSのディスク、LVM、小さいもの、取り外せるもの、読み取り専用、NTFS、マウント済み、fstabにあるもの、仮想ディスク）、マウント（fstabの行、二重に追加しない、確認に失敗したら何も変更しない、マウントに失敗したら復元する）、フォーマット（入力が異なれば何もしない、`--yes`のみではしない、鍵で明示したときのみ、直前に署名が見つかれば何もしない）、`--check`と`--dry-run`、アンインストーラー（行を削除する、umountに失敗したら残す）。
- 実機（新しいVM）：
  1. Ubuntu 24.04のVMに、空の仮想ディスク（40 GB以上）と、ext4でフォーマット済みの仮想ディスク（中にファイルを1つ配置する）を追加する。Proxmoxでは、HDDの上のストレージに作成する。
  2. `./deploy/install/install.sh --check`：フォーマット済みが「録画に使えるディスク」、空のものが「空のディスク」として表示され、OSのディスクが表示されないこと。何も変更されないこと。
  3. `./deploy/install/install.sh --dry-run`：マウント先、`/etc/fstab`に追加する行、フォーマットのコマンドが表示され、何も変更されないこと。
  4. `./deploy/install/install.sh`：フォーマット済みを「使う」、空のものを「フォーマットする」と回答し、デバイス名を入力する。`/srv/mirune/disk1`・`disk2`にマウントされ、`/etc/fstab`に印つきの2行が追加され、配置したファイルが残っていること。置き場所の既定がそこを指すこと。
  5. VMを再起動して、2つともマウントされること。一方の仮想ディスクを取り外して起動しても、OSが起動すること（`nofail`）。
  6. 再度インストーラーを実行して、ディスクの質問が表示されず、`/etc/fstab`が二重にならないこと。
  7. `./deploy/install/uninstall.sh`で`fstab`の項目を選択し、行が削除され、ディスクの中身が残ること。

## 17. 録画用のディスクが外れているときに、ルートのディスクへ書かない

composeの置き場所のバインドを短い書き方にすると、元の場所がなければDockerが作成する。録画用のディスクを取り外して起動すると、ルートのディスクの上に置き場所（`/srv/mirune/disk1/mirune/ring`など）が作成され、全録が動作していればルートのSSDを埋める。マウント先そのものを置き場所にし、`nofail`を指定した構成も同じである。そのため、すべてのバインドを`create_host_path: false`にそろえ、ホスト側の仕組みでディスクが戻ったら起こし、Miruneの外からも知らせる。

### 17.1 置き場所のバインドを作らない形にする

全録の録画（`MIRUNE_RING_ROOT`）、変換済み（`MIRUNE_ARCHIVE_ROOT`）、バックアップ（`MIRUNE_BACKUP_ROOT`）を、それをマウントする**すべてのサービス**で長い書き方にし、`bind.create_host_path: false`にする。1つでも作成する書き方が残ると、先に起動したそのサービスのためにDockerが空のディレクトリを作成し、ほかのサービスも「ある」とみなして起動してしまう（起動の順はOSの起動のときには決定しない）。作業領域・再生の一時ファイル・データベース・設定と作業データは、通常ルートのディスク（SSD）にあり、取り外されないので現在のまま（作成する書き方）にする。

置き場所のディレクトリがないとき（インストーラーがマウントしたディスクが取り外されている。置き場所はマウント先の下）に起動しないもの：

| サービス | つなぐ置き場所 | 起動しないと止まるもの |
| --- | --- | --- |
| mirakc-a | 全録の録画 | 全録 |
| mirakc-b | 変換済み（予約で録画するDRの置き場） | 予約録画、全録していない局の番組情報の収集、予約・視聴のライブ |
| worker | 全録の録画、変換済み、バックアップ | 変換、再生、残すコピー、自動削除、バックアップ、coordinatorの見張りと通知、初期設定の作業 |
| web | 変換済み（読み取り）、バックアップ（読み取り） | 画面 |
| admin、reset | 変換済み・バックアップ（adminは書き込む）、すべて（reset） | 管理コマンド、初期化 |

ディスクがない間は、Miruneの画面もcoordinatorの通知も動作しない。そのために、Miruneの外の見張り（§17.4）が通知する。置き場所のディレクトリはあるが、ディスクがマウントされていない（マウント先そのものを置き場所にしている）ときは、サービスは起動するので、目印（§17.2）で停止する。

置き場所のバインドの書き方が変わるので、更新のコマンドでmirakc-aの定義が変わる（全録の再作成で数十秒から約85秒中断する。更新の確認に表示される）。CHANGELOGの「更新時の注意事項」に記載する。

### 17.2 目印のファイル

- 置き場所（ホストの`MIRUNE_RING_ROOT`、`MIRUNE_ARCHIVE_ROOT`、`MIRUNE_BACKUP_ROOT`）の直下に`.mirune-storage`を配置する。中身は`KEY=VALUE`の行：`mirune_storage=1`、`kind=ring|archive|backup`、`install_id=<MIRUNE_INSTALL_ID>`、`created=<ISO 8601>`、`host_path=<ホストのパス>`。所有者は動作ユーザー、権限0644。秘密は含めない。
- `.env`に2つの鍵を追加する：`MIRUNE_INSTALL_ID`（インストールごとの印。英数字32文字。なければ作成する）と、`MIRUNE_STORAGE_MARKERS`（目印を確認する置き場所の種類。`ring,archive,backup`のカンマ区切り）。**`MIRUNE_STORAGE_MARKERS`が空か、ないときは、どこも確かめない**（目印を配置していない環境は、目印を確認せずに動作する）。
- 目印は「`.mirune-storage`があり、`MIRUNE_INSTALL_ID`があればその行も一致する」とき有効。別のインストールのディスクを差し替えたときも、見つからない扱いにする。
- **置くのは、置き場所がルートのディスクと別のファイルシステムにあるときだけ**（`stat -c %d`でルート`/`と比較する）。ルートのディスクの上なら配置せず、`MIRUNE_STORAGE_MARKERS`にも含めない（取り外されることがないので保護する必要がない）。そのとき、`/etc/fstab`にあるマウント先（`/`とswapを除く）の下なのに、そこがマウントされていなければ、「マウントされていないかもしれません」と警告する（現に取り外されている状態で目印を配置してしまわないため）。
- 配置する場面：新規に導入するとき（ディレクトリを作成したあと）と、`install.sh --regenerate-compose`（既存の環境）。更新のコマンド（`update.sh`）は、`.env`に`MIRUNE_STORAGE_MARKERS`がなければ、`--regenerate-compose`で目印を配置するよう案内する（自分では配置しない。置き場所の確認とsudoが必要なため）。
- コンテナの中のパス：`/srv/mirune/ring/.mirune-storage`、`/srv/mirune/archive/.mirune-storage`、`/srv/mirune/backup/.mirune-storage`。composeは`MIRUNE_STORAGE_MARKERS`と`MIRUNE_INSTALL_ID`を、mirakc-a・mirakc-b・workerに渡す。

### 17.3 目印を確かめるところ

- **全録と予約・視聴（mirakc-a・mirakc-b。`deploy/mirakc/entrypoint.sh`）**：mirakcを起動する前（1プロセスの形もチューナー別のmirakcの形も、監督のループに入る前）に、このコンテナにマウントされている置き場所（`/srv/mirune/ring`、`/srv/mirune/archive`のうち、ディレクトリのあるもの）のうち、`MIRUNE_STORAGE_MARKERS`にある種類の目印を確認する。なければmirakcを起動せずに待機し（1分ごとにログ）、現れたら起動する。待機している間、ヘルスチェックは通らない。pcscdは先に起動しておく（待機している間もBが復号に使用できるように）。
  起動したあとも、mirakcを起動し直す前とリングを用意する前（`lib.sh`の`prepare_ring`）に、全録の録画先（`ring`と、その下に足した保存先）の目印を毎回確認する。なければリングを作らずに待機する（1プロセスの形の設定の反映なら、その版を退ける）。録画先をrslaveでつないだ構成で、動いている最中にディスクが外れたとき、マウント先の空のディレクトリ（親のディスク）にリングを作り直して録画を続けないため。
- **worker**：置き場所に書き込む・削除する前に目印を確認し、なければ書き込まない（変換の書き出し、予約録画の取り込み、残すコピー、自動削除、記録とファイルの照合（消失したと見なして記録を削除しない）、バックアップ、全録から除外した局のリングの片づけ）。目印がないあいだは、その作業を「あとでやり直す」扱いにする（ジョブは失敗にせず延期する。定期の作業はスキップする）。
- **coordinatorの見張り（`storage-mounts.ts`）**：現在の「別のファイルシステムとしてつながっていたか」の見張りに、目印の見張りを追加する。`MIRUNE_STORAGE_MARKERS`の置き場所の目印がなければ「見つからない」とし、継続時間のしきい値（`health.recording_down_minutes`）を過ぎたら、Discordに「録画用のディスクが見つかりません」（どの置き場所か、停止しているもの、確認が必要なこと：ディスクの接続とマウント。文は「確認してください」で、画面の言葉の規則（`docs/design/ui-wording.md`）に合わせる）を送信する。復旧したら「録画用のディスクが戻りました」。全録の状態の画面とホームの帯にも、見つからない間は表示する（coordinatorがRedisの`mirune:health:storage-marker`に、見つからない種類と開始時刻を書き込み、webが読み取る）。
- 注意：ディスクがマウントされていない状態で起動したコンテナは、あとでホストがディスクをマウントしても中から見えない（Dockerのバインドの既定の伝播方法）。コンテナの中で待機していても開始できないので、復旧したときは外の見張り（§17.4）がコンテナを再起動する。

### 17.4 Miruneの外の見張り（systemd）

インストーラーが、確認してから（回答の鍵`STORAGE_WATCH`、yes / no、既定yes。`--yes`なら配置する。**システムのディスクとは別のディスクの置き場（全録、変換済み、バックアップのどれか）がないときは、見張るものがないため、聞かず、置かない**）次の部品を配置する。

- `/etc/systemd/system/mirune-storage-watch.service`（`Type=oneshot`、`User=<動作ユーザー>`、`SupplementaryGroups=docker`、`ExecStart=/bin/sh <リポジトリ>/deploy/storage/watch.sh`。動作ユーザーがdockerグループに所属していなくても、見張りがdockerを使用できるようにする。`docker`グループが`/etc/group`にないときは警告する）と`mirune-storage-watch.timer`（起動の30秒後から1分ごと）。動作ユーザー（dockerグループ）で実行し、rootでは実行しない（スクリプトは動作ユーザーが書き換えられる場所にあるため）。
- `/etc/systemd/system/docker.service.d/mirune-storage.conf`：`Wants=`と`After=`で、置き場所のあるマウント（`systemd-escape --path --suffix=mount`の名前）を待つ。`RequiresMountsFor=`（`Requires=`）は使用しない。ディスクがないとマウントが失敗し、Dockerそのものが起動せず、ほかのプロジェクトのコンテナまで停止するため。`Wants=`なら、マウントの失敗（`nofail`のディスクは、見つからなければ既定90秒で断念する）のあと、Dockerは起動する。起動時に、マウントが少し遅れるだけの競合を解消するのが役目である。
- `.path`の単位は使用しない：`.path`はinotifyで監視するが、マウントでは、マウント先の下のファイルの出入りの通知が発生しないので、目印が「現れた」ことを検知できない。代わりに、1分ごとのタイマーで確認する。
- 配置したあと`systemctl daemon-reload`し、タイマーを有効にする（GPUを使用する動作中のコンテナは、`compose.local.yml`のデバイスの明記（§2.4、skeleton §2.2.1）で、daemon-reloadでもGPUを見失わない）。
- アンインストーラーは、これらを必ず削除する（Miruneが作成した設定として。タイマーを停止して、ファイルを削除し、daemon-reload）。

見張り（`deploy/storage/watch.sh`、POSIX sh）の1回分：

0. 鍵の有無にかかわらず、起動に失敗して止まった`mirakc-a`・`mirakc-b`を、間を空けて起動し直す（`revive_failed`。`docs/design/recording-stability.md` §4）。ディスクが見つからない間と、戻ったあとの確認（3）は、そちらが起動を扱うので行わない。
1. `deploy/.env`を読み、`MIRUNE_STORAGE_MARKERS`の置き場所（ホストのパス）の目印を確認する。鍵がなければ、ここで終わる（0のあと）。
2. 見つからない置き場所があれば、その開始時刻を状態のディレクトリ（`<MIRUNE_DATA_DIR>/storage-watch/`。動作ユーザーのみが読み書き）に記録する。
   - **workerのコンテナが動いていなければ**、3分継続したら1回、継続する間は6時間ごとに、DiscordのWebhookへ「録画用のディスクが見つかりません」を送信する。
   - **workerが動いていれば、まずcoordinatorが知らせる**（二重に送信しない役割分担）。ただし、**動いている最中にディスクが外れる**と、コンテナはマウント済みのファイルシステムを保持したままで目印が見え続け、coordinatorは検知できない。そこで、開始から「しきい値＋4分」（3分＋coordinatorの1分ごとの確認の猶予）経過しても、**その始まり以降の`storage_missing`の通知が`notifications`にない**なら、見張りが自分で通知する（本文は「Miruneはまだ動いていますが、ディスクが外れているおそれがあります」）。通知の有無は、postgresのコンテナの`psql`で数える。数えられなければ（データベースが動作していない）送信しない。
   - **dockerを使えない・一時的に失敗した**（権限がない、デーモンの再起動の最中）ときは、workerが動作しているかを判別できないので、「動いていない」と誤認しない。状態（開始時刻）は残し、通知せず、コンテナにも触れずに、次の回に回す。
3. すべての目印があり、前回見つからなかったなら、Miruneのコンテナのうち**置き場所が見えていないものだけ**を再起動する（対象：mirakc-a、mirakc-b、worker、web）。
   - 動作中（running、restarting）：見つからなかった置き場所をマウントしているコンテナで、①**中から目印が見えない**（`docker exec … test -f <コンテナの中の置き場所>/.mirune-storage`が失敗。マウントが遅れて起動した）、または②**ディスクが外れる前から動いている**（起動が「始まりの時刻－2分」より前。古いマウントを保持していて、再接続したディスクが見えない）ときのみ`docker restart`する。目印が中から見えている、正常に起動したコンテナには触れない（起動のたびに全録が中断し、変換が停止するのを避ける）。
   - 作成されたまま起動できなかったもの（`created`）、起動に失敗したもの（`exited`で`State.Error`が残っているもの）は`docker start`する。**エラーなしで止まっているもの（利用者が止めたもの）は起こさない**。
   - この見張りが通知していたなら、「録画用のディスクが戻りました。全録を再開しました」を送信する。
   - コンテナの一覧を読み取れなかったときは、状態を削除せず、次の回に再実行する。
4. Webhookは、Miruneのデータベースの設定（`settings`の`notify.discord_webhook_url`）を、postgresのコンテナの`psql`で読み取る（`docker exec`）。値は変数に格納するのみで、画面にもログにも出さない（送信するときは`curl`の標準入力で渡し、コマンドの引数に出さない）。未設定、またはpostgresが動作していなければ送信しない（ログに理由のみ残す）。

### 17.4.1 systemdからコンテナへ（guard）

見張りは、Docker Composeの小さなコンテナ`guard`でも動かせる。コンテナなら、systemdの部品の配置・更新・削除をインストーラーが持つ必要がなく、見張りもほかのコンテナと同じ更新の流れに載り、Dockerがない構成（WSL2を含む）でも同じ形で動く。ただし、インストーラーとアンインストーラーはsystemdの部品（§17.4）を扱い、その部品がある間、guardは何もしない。

- **コンテナ**：`deploy/compose.yml`の`guard`（イメージは`deploy/storage/Dockerfile`。Alpine、docker CLI、curl、GNU date）。`deploy/storage/watch.sh`を60秒のループで動かす。profileなし（どの構成でも起動する）、`restart: unless-stopped`、メモリの上限は64MB、待ち受けのポートはなし。
- **渡すもの**：`/var/run/docker.sock`（コンテナの一覧・起動・再起動・`exec`に使う。rootと同じ権限になるため、このコンテナには置き場所のバインドも待ち受けも持たせない）、ホストの`/`を読み取りで`/host`（伝播は`rslave`。ホストのマウントがshared／slaveのときのみ作れる。後からマウントしたディスクが見えるために必要）、`deploy/`を読み取りで`/deploy`（`.env`と更新の最中の印）、状態の名前つきのボリューム`guard-state`（`/state`）。**置き場所（全録・変換済み・バックアップ）のバインドは持たない**ので、ディスクがなくても必ず起動する。
- **`watch.sh`の対応**：環境変数`MIRUNE_HOST_ROOT=/host`があるとき、ホストのパス（置き場所の目印、更新の印のpidの`/proc`、systemdの部品）に前置きを付けて読む。`docker inspect`が返すマウントの元はホストのパスのままなので、コンテナへの`exec`の確認はそのまま動く。環境変数がなければ前置きを付けない（systemdから動く形）。
- **二重に動かさない**：ホストに古い部品（`/etc/systemd/system/mirune-storage-watch.timer`）がある間、guardは何もしない（ログは1回）。
- **起こし直しの対象**：起動に失敗して止まったコンテナの起こし直し（`recording-stability.md` §4）は、mirakc-a・mirakc-bに加えてworker・webも対象にする。

実機で確かめること：①`rslave`のバインドで`/`を渡せること（systemdのホスト、WSL2）、②ディスクを取り外す・戻すと、`/host`の中の目印の有無が変わること（コンテナを作り直さずに）、③`docker restart`の対象がsystemdの場合と同じになること、④更新の最中（`.update-state/running`のpidがホストの`/proc`にある間）は起こさないこと。

### 17.5 試験と実機での確かめ

- 試験：compose（`compose.test.ts`。置き場所のバインドが`create_host_path: false`になる、環境変数が渡る）、インストーラー（目印を配置する・配置しない、`.env`の鍵、systemdの部品と確認、`--regenerate-compose`、アンインストーラー）、見張り（`install-storage.test.ts`の「Miruneの外の見張り」。ホストの前置き、systemdの部品があるときは動かない、worker・webの起こし直しを含む。見つからない、workerが動作しているときは送信しない、3分と6時間、復旧したら再起動する、Webhookが未設定）、entrypoint（目印がなければ待機し、現れたら起動する。鍵がなければ待機しない）、worker（書き込む前の確認）、coordinator（通知と画面）。
- 実機：
  1. 初期設定を完了し、全録を開始する。`cat /srv/mirune/disk1/mirune/ring/.mirune-storage`、`grep MIRUNE_STORAGE deploy/.env`、`systemctl list-timers mirune-storage-watch.timer`を確認する。
  2. VMを停止して、全録の録画先の仮想ディスクを取り外して起動する。`ls -la /srv/mirune/disk1`にMiruneの置き場所が作成されていないこと、`docker compose ps -a`でmirakc-a・worker・webが起動していないこと、3分ほどでDiscordに「録画用のディスクが見つかりません」が到着すること、`df -h /`が増えていないこと。
  3. VMを停止してディスクを再接続して起動する（または、動作したままディスクを再接続して`sudo mount -a`）。1分ほどでコンテナが起動し、全録が再開し、「録画用のディスクが戻りました。全録を再開しました」が到着すること。
  4. マウント先そのものを置き場所にした構成：置き場所のディスクを取り外すと、mirakc-aは起動して目印を待機し（`docker compose logs mirakc-a`）、ルートのディスクに書き込まないこと。workerが動作しているので、coordinatorから通知が到着すること（外の見張りからは到着しないこと）。画面の帯に表示されること。
  5. 目印のない環境：`MIRUNE_STORAGE_MARKERS`がない`.env`で、目印を確認せずに動作すること。`install.sh --regenerate-compose`で目印が配置され、鍵が追加されること。

### 17.6 ディスクが外れているときの追加の守り

1. **ディスクが外れている間の実行で、守りを落とさない**。`--regenerate-compose`、`--reconfigure`、新しいインストールは、置き場所がルートのディスクの上に見えても、次のように扱う。
   - すでに目印で保護している種類（`.env`の`MIRUNE_STORAGE_MARKERS`にあり、置き場所が以前と同じもの）は、保護の対象から除外せず、目印も再配置せずに警告する（`KEEP_MARKERS`）。
   - それ以外の種類で、`/etc/fstab`のマウント先の下なのにマウントされていなければ（新しいインストール、保護していなかった環境）、ディレクトリも作成せず、`.env`も書き込まずに停止する（ディスクを接続して`sudo mount <マウント先>`してから、再度実行する）。警告のみで進むと、ルートのディスクに録画を開始してしまう。
   - 置き場所を別の場所へ変更した（`--reconfigure`）なら、「外れている」のではないので、ルートのディスクの上の新しい置き場所は、保護の対象から除外する。
2. **`--reconfigure`で置き場所を変えたときは、新しい置き場所に目印を置く**。インストール済みの分岐でも`storage_guard`を通す（確認のあと、`.env`に書き込む前）。新しい置き場所がなければ、動作ユーザーを所有者として作成してから目印を配置する。見張りが導入されていれば、新しい置き場所のマウントを待つ部品も合わせる。配置しないと、全録が目印を待ち続け、変換が「録画用のディスクが見つかりません」で再試行を続ける。
3. **置き場所の下に足したディスク**（保存先ごとに目印を配置し、追加したディスクは「次の更新から使える」）。
   - **バインドの伝わり方**：Dockerのバインドは、既定の`rprivate`では、コンテナを作成したあとにホストで追加したマウントをコンテナ内へ伝播しない。置き場所のバインドに`propagation: ${MIRUNE_BIND_PROPAGATION:-rprivate}`を指定し、インストーラーは、**ホストのマウントがshared／slave（`/proc/self/mountinfo`の任意の欄に`shared:`か`master:`がある）のときだけ**`.env`に`MIRUNE_BIND_PROPAGATION=rslave`を記述する（`storage_guard`。`host_mount_propagates`）。privateのホストでrslaveにすると、Dockerがコンテナを作成できない（`path … is mounted on … but it is not a shared or slave mount`）ため、確認してから使用する。rslaveなら、ホストの置き場所の下に追加したマウントが、コンテナの中へ伝播する。定義が変わるので、`mirakc-a`などは次の更新で再作成される（全録の再作成の確認が表示される）。確認した事項：rslaveで作成済みのコンテナは、変換済みの保存先の下にホストでマウントしたディスクが、再作成せずにworker・web・mirakc-bの中から見え、そのまま保存先に登録して使用できる。全録の録画先（mirakc-a）の下への追加は同じ仕組みだが、実機では確かめていない。手順書7.3は、設定があれば再作成は不要とし、登録の前にコンテナの中から見えることを確認する手順を記載する。確かめる置き場所は、伝わり方を指定したバインドの元のすべて（全録の録画先、変換済み、バックアップ、録画のバックアップ用の置き場所`MIRUNE_EXPORT_ROOT`）で、1つでもprivateなら記述しない（録画のバックアップ用の置き場所は`docs/design/export.md` §18）。Windows（WSL2）では、インストーラーのセッションとDocker（systemd、pid 1）でマウントの見え方が別なので、`/proc/1/mountinfo`で確かめる（`bind_propagation`）。WSL2ではルートの伝わり方がprivateのことがあり、その場合は記述しない（どちらの側の値がprivateかは未確認で、実機で確かめる。`docs/design/export.md` §13の6）。
   - **保存先ごとの目印**：coordinatorが、1分ごとの確認（`checkStorageMounts`）の中で、登録した保存先（有効なもの）のうち、置き場所の根（全録の録画先、変換済みの保存先）の下にあるものを確認する。根と**別のファイルシステム**としてマウントされているもの（`stat().dev`が根と異なる）に、目印（`.mirune-storage`。`kind`と`install_id`を含む）を配置し、保存先のパスを、mirakc Aの状態ディレクトリの`sub-storage-markers`（1行1パス、コンテナの中のパス）に書き込む。根と同じファイルシステムのディレクトリには配置しない（取り外されて空になったディレクトリを「ある」と認めてしまうため）。一覧に追加したものは、取り外されて目印が見えなくなっても一覧に残す。保存先の登録が解除されたら一覧からも除外する。
   - **一覧を読む側**：全録のentrypoint（`missing_storage_markers`）は、一覧にあるものが`/srv/mirune/ring`の下なら、その目印がなければ起動せずに待機する。変換（`convert.ts`）は、書き込み先の保存先が一覧にあれば、その目印がなければ、書き込まずにあとで再実行する（`StorageMarkerGuard.checkSubStorage`）。
   - 限界：目印を配置するのは、保存先を登録して1分ほどあとで、そのときすでに取り外されていたディスクには配置できない。動作中にディスクが取り外されても、コンテナは古いマウントを保持し続けて書き込めてしまう（見張りが、coordinatorの通知がなければ自分で通知し、復旧したときに、古いマウントを保持したコンテナを再起動する。§17.4）。
4. **全録が元の変換は、最初に全録の録画先の目印を確かめる**（`convert.ts`。リングが元の変換とCM解析も確認する）。ディスクのみが取り外された状態で起動したとき、全録のmirakcは目印を待機するだけで記録を返せず、変換が試行回数を使い切って失敗になっていた。目印がなければ、mirakcに接続せずにあとで再実行する。
5. **管理コマンドのバックアップ（`backup now`、`backup restore`）は、バックアップの置き場の目印を確かめる**。なければ拒否する（ルートのディスクへ作成しない、空のディレクトリから復元しない）。adminのcomposeに`MIRUNE_STORAGE_MARKERS`と`MIRUNE_INSTALL_ID`を渡す。
6. **見張りの見直し**：§17.4。

## 18. 検出したチューナーとカードリーダーをwebに渡す

初期設定ウィザードの「準備の確認」にカードリーダーを表示するため、インストーラーは検出の結果をwebに渡す。チューナーの機種は渡さない（チューナーの確認はISDBScannerで行う。§22、`docs/design/isdb-scanner.md`）。

- インストーラーは、`.env`に`MIRUNE_DETECTED_CARD_READER`（`yes` / `no`）を記述する（`build_env`。新規に導入するとき、`--reconfigure`、再実行したとき）。`.env`に`MIRUNE_DETECTED_TUNER`があれば削除する。`--regenerate-compose`は`.env`に書き込まないので、変化しない。
- composeはwebに渡し、webは`apps/web/src/lib/detected-devices.ts`の`readDetectedDevices`で読み取る。初期設定ウィザード（`docs/design/setup-wizard.md` R7）が、手順1の準備の確認のカードリーダーの行（全録の仕組みに依頼した確認の結果が出るまでと、確認できなかったときの代替）に使用する。
- カードリーダーの検出は`detect_card_reader`（USBのインターフェースのクラス0x0b）。
- 試験：`install-detected.test.ts`（カードリーダー）、`compose.test.ts`（webに渡る）、`detected-devices.test.ts`（webの読み取り）。

## 19. 音声の文字起こし（asr）の追加と取り外し

`docs/design/transcript-search.md` §6の13・14・18、§7.1・§7.9を参照する。

- **質問**：「音声の文字起こしを追加しますか？番組の音声を文字にして、検索で探せるようにします。約5GBを取得します。」。NVIDIAのGPUがない環境（`GPU`がnvidia以外）は、続けて「このPCでは処理に時間がかかり、すべての番組には追いつきません。」。新しいインストールの既定は、nvidiaならyes、ほかはno。インストール済みの環境の既定は、現在の状態（`.env`の`COMPOSE_PROFILES`にasrがあるか）。再度質問してEnterを押しても、追加も削除もしない。
- **「はい」のとき**：`.env`の`COMPOSE_PROFILES`にasrを追加し（`recording`は追加しない）、`MIRUNE_ASR_FLAVOR`（`GPU=nvidia`ならcuda、ほかはcpu）と`MIRUNE_ASR_URL=http://asr:9200`を記述する。モデルの置き場（`${MIRUNE_DB_DIR}/asr-models`。SSD、DBと同じ側）を、`MIRUNE_UID:MIRUNE_GID`を所有者として作成する（Dockerに作成させると所有者がrootになり、非rootのasrがモデルを書き込めない）。NVIDIAのGPUの`/dev/nvidia*`の明記は、workerと同じものを`compose.local.yml`の`asr`にも記述する。
- **新しいインストール**：イメージのビルド（`compose build`は`.env`のprofileでasrも作成する。進捗はインストーラーの画面に表示される）のあと、`compose up -d --no-deps asr`で起動する（待機しない。モデルの取得は起動のあとに進み、設定の画面に表示される）。動作確認で、asrが動作しているかを確認する（起動の直後の状態は確認しない）。
- **`--reconfigure`での追加**：`.env`、`compose.local.yml`、モデルの置き場のみを書き込む（コンテナには触れない、の規則のまま）。イメージのビルドと起動は`update.sh`が行う（workerに`MIRUNE_ASR_URL`が渡るので、workerの入れ替えも必要である。変換中の番組を待つ流れは変わらない）。置き場がすでにあって所有者が異なれば、動作ユーザーに修正する。
- **`--reconfigure`での取り外し**：`.env`から削除し、asrのコンテナを停止して削除する（`docker compose --profile "*" rm -sf asr`。変換と全録は停止しない）。取得済みのモデルを削除するかを質問する（`ASR_REMOVE_MODELS`。データの削除なので既定は残す）。文字起こし済みのテキスト（DB）は削除しない。
- **`update.sh`**：asrのprofileが有効な環境では、`compose build`が、asrのイメージも作成する（ほかの本体と同じ流れ）。作成する前に、モデルの置き場がなければ停止する（Dockerに作成させないため）。イメージのビルドの取得（CUDAの部品など、約1.5GB）は帯域を制限できないので、開始する前にその旨と、全録に欠落が生じうることを表示する（`transcript-search.md` §7.1）。asrの再作成は`up -d --wait --no-deps`で、worker・webと同じ流れ。asrが導入されていない環境には追加しない。使用していない古いイメージの片づけの対象に`mirune-asr`を追加した。
- **アンインストーラー**：モデルの置き場はデータベースの置き場の下なので、データベースの削除と同時に削除される。イメージの一覧には`mirune-asr`が含まれる。
- **Windows（WSL2）**：Windowsのインストーラーは、現時点では`ASR=no`を渡し、追加しない（WSL2のDockerからCTranslate2のCUDAが動作するかが未確認。`docs/runbook/install-windows.md`の10）。確認したら、画面の質問を追加する。
- **試験**：`install-asr.test.ts`（質問と既定、`.env`、置き場、`--reconfigure`の追加と取り外し）、`update.test.ts`（asrの扱い）。ほかのインストーラーの試験は、ハーネスが`ASR=no`を追加して質問なしの流れで通す（質問を試すときは`MIRUNE_TEST_ASR_ASK`）。

## 20. このマシンのチューナーの検出とドライバーの導入

このマシンに接続したチューナーを検出して、必要なドライバーを導入する。検出したチューナーは、Miruneに自動で登録しない。チューナーの一覧と局の検出は§22で行い、登録はブラウザの初期設定で行う。

### 20.1 見つけ方

- デバイスのノード（`/dev/dvb`、`/dev/px4video*`など）のみでは、ドライバーが導入されていないチューナーが「チューナーなし」になる。そのため、`detect_tuner_hw`（`lib.sh`）で、`/sys/bus/pci/devices/*`と`/sys/bus/usb/devices/*`のIDから機種とドライバーを判別する。対象はこのマシンに接続したもののみ（別のマシンのチューナーは初期設定で登録する）。Windows（WSL2）では確認しない。
- IDの出どころ：PT3は`drivers/media/pci/pt3/pt3.c`の`PCI_DEVICE_SUB(0x1172, 0x4c15, 0xee8d, 0x0368)`（`1172`はAlteraの汎用のIDなので、サブシステムまで一致したもののみ）、PT1・PT2は`drivers/media/pci/pt1/pt1.c`の`10ee:211a`・`10ee:222a`（モジュールは`earth-pt3`・`earth-pt1`）。PX系とe-Betterはpx4_drv（tsukumijima版）の`driver/px4_usb.h`の17件（ベンダー`0511`）。
- 必要なドライバー（`tuner_drivers_needed`）：PT系はDVB（`/dev/dvb/adapter*`）もchardev版のノード（`/dev/pt3video*`、`/dev/pt1video*`）もないとき、PX系はpx4_drvのノード（`px4`、`pxmlt`、`pxm1ur`、`pxs1ur`、`isdb`で始まるもの）がないとき。
- `detect_tuner_nodes`は、px4_drvが作成する`/dev/pxm1urvideo*`と`/dev/pxs1urvideo*`も渡す。USBの抜き差しの警告も、px4_drvのノードすべてに出す。

### 20.2 入れ方

Dockerと同じく、前提の確認で「入れる」に列挙し（`plan_item`）、「足りないものの準備」で確認して（`INSTALL_TUNER_DRIVER`、既定yes）導入し、前提の確認から再実行する（`reexec_installer setup`）。対象はUbuntuとDebian（`/etc/os-release`の`ID`）。ほかのOSは、検出した機種と必要なドライバーを警告に出すのみ。

| ドライバー | 行うこと |
| --- | --- |
| `earth_pt3`、`earth_pt1` | このカーネルにモジュールがなければ（`modinfo -n`）、Ubuntuでは`linux-modules-extra-$(uname -r)`を導入する（クラウド向けのカーネルなど、追加のモジュールが含まれていないとき）。Debianは標準のカーネルに含まれているので、なければ停止して手順書を提示する。`modprobe`で読み込む |
| `px4_drv` | 配布物`px4-drv-dkms_0.7.1_all.deb`（github.com/tsukumijima/px4_drvのリリース）を取得し、SHA-256（GitHubがリリースの配布物に付けた値`91ae2a4f…`）を確認してから、`dkms`と`linux-headers-$(uname -r)`を導入し、debを導入し、`/etc/modprobe.d/px4_drv.conf`に`options px4_drv tsdev_max_packets=11155`を置いてから`modprobe px4_drv`。チューナーごとのバッファの既定（2048パケット、地デジで約0.2秒）は、ホストのディスクへの大量の書き込みでCPUが空かないとあふれて全局が同時に欠けるため、2 MiBに収まる約1秒分にする。ファームウェア（`it930x-firmware.bin`）はdebに含まれる。DKMSなので、カーネルの更新でも再ビルドされる |

- 導入したあとに`udevadm settle`でデバイスのファイルを待つ。再実行してもデバイスが見えない（再起動が必要な機種）ときは、停止せずに「再起動して`--regenerate-compose`」と警告して進む（`MIRUNE_INSTALL_REEXEC=setup`で残りがチューナーのドライバーのみのとき）。
- 「入れない」と回答したら、警告して、このマシンのチューナーを使用せずに進む（Docker・Toolkitのように停止しない。チューナーのないマシンとしても動作するため）。ほかに導入するものがなければ、再実行しない。
- Secure Boot（`mokutil --sb-state`）が有効なら、前提の確認で警告し、`modprobe`に失敗したら鍵の登録（`mokutil --import /var/lib/dkms/mok.pub`、再起動して「Enroll MOK」）を提示して停止する。登録のパスワードは利用者が決定するので、インストーラーは行わない。
- アンインストーラーはドライバーを残す（Dockerと同じく、Mirune以外も使用しうるもの）。
- 試験の差し替え：`INSTALL_PX4_DRV_SHA256`（作り物の配布物に合わせる）。

### 20.3 試験と実機での確かめ

- `install-tuner-driver.test.ts`：PX-MLT8PEを検出してpx4_drvを取得・確認・導入・読み込み、再実行してデバイスを渡す。SHA-256の不一致で停止する。導入しないと回答したら進む。読み込んでもデバイスが作成されなければ警告して進む。デバイスがあれば導入しない。`--dry-run`。PT3でlinux-modules-extraを導入する・導入しない。PT2。サブシステムの異なるAlteraの機器。Debianで停止する。
- **実機では未確認**：px4_drvのdebの導入（dkmsでのビルドと読み込み、Secure Bootの有無）、linux-modules-extraからのearth_pt3の読み込み、ドライバーを導入した直後にデバイスが作成されるまでの時間。

## 21. 画面のウィザード（whiptail）

ウィザードはターミナルの画面とする（whiptail。矢印キーと選択肢、手順の表示。Windowsのウィザードと同じ流れ）。whiptailがない・非対話では、文字の質問にする。

- **作り**：質問の中身と回答の規則は変更せず、`ask`・`ask_yes`と、直接読み取っていた4か所（フォーマットの確認のデバイス名、バックアップの置き場の再入力、開始する前の確認、設定の書き換えの確認。`confirm_or_die`）の質問方法のみを差し替える（`tui_ask`）。はい・いいえは`--yesno`、選択（`choice:`、`cardplace`）は`--menu`（項目の右に説明。GPUは「NVIDIAのGPU（NVENC）」など）、ほかは`--inputbox`。題は手順の名前（`step`の`CURRENT`）、上の帯は「Miruneのインストール」。質問の文の終わりの「（a / b）」の書き添えは、選択肢と重複するので削除する（Cのロケールでも動作するよう、英小文字の選択肢の形のみを確認する）。
- **使う条件**：`whiptail`があり、標準入力と標準出力が端末で、`locale charmap`がUTF-8のとき。`--text`、`--yes`、`--check`、`--footprint`では使用しない。試験は`INSTALL_TUI=1`で端末でなくても使用させる。
- **表示した文**：`say`と`warn`の文は、画面に隠れるので保持し（`TUI_BUF`）、次の質問の前に、スクロールできる画面（`--scrolltext --msgbox`）でまとめて表示する。前提の確認の結果、ディスクの一覧、要約がここに表示される。最初に「ようこそ」の画面で手順の一覧を表示し、ブラウザの初期設定はインストールのあとと記載する。
- **中止**：Escと「キャンセル」は中止（はい・いいえの画面の「いいえ」は回答）。「続きから始めます」と添えて終了する（冪等のまま）。
- ビルドや起動の進捗、最後の案内（アドレス）は、端末に出力する（画面にしない）。
- 試験：`install-wizard.test.ts`（ようこそ、確認の結果の画面、GPUの一覧と既定、選択した回答、Escでの中止、`--text`、`--yes`、whiptailなし）。作り物のwhiptail（`harness.ts`）は、`whiptail-pick`（質問の文で回答を選択する）か`whiptail-answers`（順に）の回答を返し、なければ既定のまま決定する。
- **実機では未確認**：実際のwhiptail（newt）での日本語の表示（全角の幅、折り返し）と、端末の大きさ。Ubuntuの標準の端末とSSHで確認する。

## 22. チューナーの確認と局の検出（ISDBScanner）

`docs/design/isdb-scanner.md` §3を参照する。

チューナーが見つかったら、受信できる局の検出をするか質問する。既定は「はい」。`--yes`でも行う。

- **順序**：ドライバーの導入とデバイスの渡し（§20。ここは変更しない。ISDBScannerはドライバーがないチューナーを検出できず、デバイスをコンテナに渡す前には実行できない）→ イメージのビルド → **チューナーの確認（と局の検出）** → 起動。インストーラーはmirakcより前に動作するので、チューナーは空いている。
- **流し方**：`docker compose --profile "*" run --rm --no-deps -T --entrypoint sh mirakc-a /usr/local/lib/mirune/scan.sh list|scan`（`lib.sh`の`isdb_run`）。`compose.local.yml`のデバイスの渡し方がそのまま適用される。`scan.sh`は更新の要求の受け口（`docs/design/isdb-scanner.md` §2）と同じもので、結果は状態ディレクトリ（`<データの置き場>/mirakc-a/isdb-scan.d/`の`result`（`by=installer`）、`tuners.txt`、`Channels.json`、`log.txt`）に残る。**Miruneには自動で登録しない**。ブラウザの初期設定の手順3で、この結果を「この結果を使う」で使用できる。
- **質問**（新規に導入するとき、チューナーのデバイスが見つかり、「このマシンのチューナーを使う」のときのみ。`SCAN_CHANNELS`。回答の控え（`answers.env`）には残さない＝導入したあとは質問しない）：「受信できる局をいま検出しますか？（約6分。アンテナ線をチューナーに接続してから行ってください。あとでブラウザの初期設定でも検出できます。yes / no）」。画面（whiptail。§21）は`ask`の`--yesno`、文字（`--text`）は`[Y/n]`。ほかの質問と同時に、最初のほうで質問する。
- **一覧**（`list`）：チューナーの確認は毎回（質問の有無にかかわらず）実行する。選局しないので、全録が動作していても安全である。見つかった行（`[V4L-DVB] Earthsoft PT3 (Terrestrial) #1 (/dev/dvb/adapter1/frontend0)`など）をそのまま表示する。導入したあとの実行（再実行、`--reconfigure`、`--regenerate-compose`）は、新しいデバイスの設定で一覧のみ実行する（あとから接続したチューナーが見えるかの確認。局の検出はしない）。
- **局の検出**（`scan`）：新規に導入するとき、チューナーが1本以上見つかり、回答が「はい」のとき、ビルドのあとに実行する。ISDBScannerの表示（進捗と検出した局）を端末にそのまま出力する。地デジ13〜62chをすべてと、BS・CSのチューナーがあれば3回で、約6分（上流の目安）。
- **止めずに進む場合**（案内を出して続ける。終了コードは2＝確認してほしい点がある）：チューナーが1本も見つからない（再起動と`--regenerate-compose`を案内）、一覧を取得できなかった（コンテナの実行に失敗）、局が0、検出の失敗、時間切れ（15分＝`scan.sh`の上限）。それぞれ「ブラウザの初期設定で検出し直してください」と案内する。チューナーのハードウェアが見つからないときは、質問しない・実行しない。
- **`--dry-run`**：実行するコマンド（一覧と、回答が「はい」なら検出）を表示するのみで、何も実行しない。
- **`MIRUNE_DETECTED_TUNER`は書かない**（§18）。
- 試験：`install-scan.test.ts`（作り物のdockerが、実際の`scan.sh`を作り物の`isdb-scanner`（`harness.ts`）で実行する。一覧と検出の順序、結果の置き場、回答の控えに残さない、「いいえ」、チューナーなし、使用しない、導入したあと、0本、0局、失敗、時間切れ、実行の失敗、`--dry-run`、回答の形）。
- **実機では未確認**：新しいマシンの初回のインストールでの通し、実際のwhiptailでの質問の表示。

## 23. チューナーPCのモードと、VMの中のUSBのチューナーの警告

設計は`docs/design/tuner-pc-setup.md`。

- **チューナーPCのモード**（`install.sh --tuner-pc`。本体は`deploy/install/tuner-pc.sh`）：チューナーのあるマシンに、ドライバー（§20の導入をそのまま使用する）、mirakc（Mirune本体のイメージをそのまま使用する。復号しない）、局の検出（§22と同じ`scan.sh`）、設定の生成、起動までを行い、Miruneに登録するURLを案内する。Proxmoxのホストでは、ドライバーをホストに導入し、LXCを作成してその中で動作させる。I3（前提は確認するのみ）の例外に、LXCの作成が加わる（確認してから行い、アンインストールで削除できる）。
- **チューナーPCでの復号**：チューナーPCに接続したカードリーダーで復号し、40772の接続元を録画サーバーに限る。LAN越しのカードリーダー（usbip）は使用しない。設計は`docs/design/tuner-pc-decode.md`。
- **VMの中の警告**：VMの中でpx4_drvの機種（USBのチューナー）を見つけたら、ドロップすることを警告し、`LOCAL_TUNERS`の既定を`no`にする（§3の既定「検出できたらyes」の例外）。このとき、ドライバーの導入（§20）と局の検出（§22）は行わない。PT1〜PT3とカードリーダーは通常の扱いとする。

# インストーラーでチューナーPCを用意する

要件の「システム構成」の「仮想化」（USBのチューナーはVMにパススルーせず、ホストで受信してパターン6のチューナーPCとして登録する）を受けて、ホストにドライバー、LXCの中にmirakc、MiruneにはURLで登録する構成を、インストーラーで作成できるようにする設計である。既存のMirakurun／mirakcをURLで追加する経路（`tuner-pc.md`）と併存する。

決まりは次のとおりとする。

1. Proxmoxのホストでは、インストーラーがLXCを作成し、その中でmirakcを動かす。ホストにDockerもmirakcも導入しない。ドライバー（px4_drv）はホストに導入する。
2. インストーラーのチューナーPCのモードで、ドライバーの導入、mirakcの用意、ISDBScannerでの局の検出、Miruneへの登録の案内（URL）まで行う。
3. VMの中でMiruneをインストールしているときにUSBのチューナーを見つけたら、警告してホストでの手順を案内する。既定は「このマシンのチューナーとして使用しない」（使用することも選択できる）。PCIeのチューナー（PT3など）とカードリーダーは、VMにパススルーしてよい。

Miruneの本体（web、worker、DB）には、テーブル・ジョブ・APIを追加しない（チューナーPCは、`tuner_hosts`のURLの登録で使用する）。

## 0. 決定事項

| #   | 決定                                                                                                                                                                                                                                                                                                                                                                     | 理由                                                                                                                                                                                                                                                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | **入口は`deploy/install/install.sh --tuner-pc`**。本体は別のスクリプト`deploy/install/tuner-pc.sh`（POSIX sh）で、`install.sh`は引数を渡して`exec`するのみ。`lib.sh`の関数（表示、質問、whiptail、チューナーの検出、ドライバーの導入、Dockerの導入）をそのまま使用する                                                                                                   | 利用者が覚えるコマンドを1つにする。チューナーPCの流れは、Miruneの流れ（置き場、GPU、DB、`.env`、更新の基準）とほとんど重ならないので、`install.sh`の中で分岐させると、どちらの流れも読みにくくなる                                                                                                                                                                                  |
| P2  | **2つの段に分ける**：「ホストの段」（ドライバーの導入。Proxmoxでは、LXCの作成とデバイスの渡し）と「受信の段」（Docker、イメージ、局の検出、設定の生成、起動、案内）。Proxmox以外（UbuntuとDebianの実機）は、同じマシンで2つを続けて実行する。Proxmoxでは、ホストの段がLXCの中で受信の段を実行する。利用者が自分で作成したLXCの中で実行したときは、受信の段のみを実行する | 段の境目が、ドライバー（カーネル。コンテナの中からは導入できない）とそれ以外の境目と一致する。受信の段は3つの環境で1つの実装になる                                                                                                                                                                                                                                                  |
| P3  | **mirakcのイメージは、Mirune本体のもの（`deploy/mirakc/Dockerfile`）をそのまま使用する**。チューナーPC用のDockerfileは作成しない。受信コマンドは`mirune-tune`、局の検出は`scan.sh`（ISDBScanner）、起動は`mirune-entrypoint`（`PCSCD=1`。カードリーダーなしのときは0）                                                                                                                                | recisdb・ISDBScanner・mirakcのバージョンとSHA-256の固定が1か所のままになる。BS・CSのチャンネルの表記（`tuner-pc.md`のT10）と、PT1〜PT3のchardev版でのrecpt1の使用も、`mirune-tune`がそのまま担う。復号は§0のP6のとおり                                                                                                                         |
| P4  | **イメージは変更しない**。設定の生成のスクリプト（`deploy/tuner-pc/config.sh`）はイメージに含めず、実行するときにコンテナへマウントして、イメージの中の`jq`で実行する                                                                                                                                                                                                    | `deploy/mirakc/`の中身を変更すると、Mirune本体の次の更新で全録（mirakc A）の作り直しの確認が必要になる。チューナーPCのために、すべての利用者の全録を1回中断させない                                                                                                                                                                                                                 |
| P5  | **設定の生成はシェル（`jq`と`sed`）**。`packages/shared/src/mirakc/config.ts`は使用しない。入力はISDBScannerの`Channels.json`と`tuners.txt`、出力は`<状態ディレクトリ>/next/config.yml`と`reload`                                                                                                                                                                        | `config.ts`はDBの中身（局の表、割り当て、リング）から全録の設定を作成するもので、チューナーPCにはDBもNodeもない。worker／adminのイメージをチューナーPC（メモリ1GBのLXC）でビルドするのは重い。必要な変換は「物理チャンネルの表記」と「チューナーの一覧の読み取り」の2つのみで、TypeScriptの実装（`physicalChannelOf`、`parseTunerList`）と同じ結果になることを試験で確認する（§12） |
| P6  | **チューナーPCのmirakcは、チューナーPCに接続したカードリーダーで復号する**（`tuner-pc-decode.md` §3）。局の表記はMiruneと同じ（`27`、`BS15_0`、`CS2`）。ジョブは既定のまま（番組情報も収集する） | 復号はチューナーのあるマシンで行う。表記を揃えれば、このマシンのチューナーとの混在も、複数のチューナーPCも、局の表を変更せずに使用できる（T10）。mirakc Bが番組情報を接続先から写す経路（`epg-sources.md`）がそのまま動作する |
| P7  | **待ち受けは`0.0.0.0:40772`（IPv4のみ）**。ポートは固定で、使用されていれば停止する。このマシンのIPv4アドレスがすべてグローバルアドレスのときは停止する                                                                                                                                                                                                                  | Mirakurunの既定のポートで、Miruneの登録の画面の例と一致する。mirakcには接続元の制限がないので、IPv6のグローバルアドレスでは待ち受けない（§10）                                                                                                                                                                                                                                      |
| P8  | **Proxmoxのホストで作成するLXC**：非特権、Debian 13のテンプレート、CPUはホストのすべて（コア数を指定しない）、メモリ1GB、ディスク8GB、`features: nesting=1,keyctl=1`、`onboot: 1`。大きさは質問しない。チューナーのデバイスは`devN: <デバイス>,mode=0666`で渡す。アドレスの既定はDHCP                                                                                                                        | この構成でドロップ0件を確認している。mirakcは受信したデータを送出するのみで、処理は軽い。コア数を2に限ると、ホストのディスクへの大量の書き込みの間にrecisdbの番が回らず、全局が同時に欠ける                                                                                                                                                                                                                                                                 |
| P9  | **LXCの中へは、リポジトリの必要な部分のみを`pct push`で渡し、`pct exec`で受信の段を実行する**。渡すのは`deploy/mirakc/`、`deploy/tuner-pc/`、`deploy/install/tuner-pc.sh`、`deploy/install/lib.sh`。置き場は`/opt/mirune-tuner/`で、リポジトリと同じ相対パスにする                                                                                                       | LXCの中に`git`と認証を持ち込まない（`installer.md`のI15）。相対パスが同じなので、受信の段は自分がどこで実行されているかを区別しなくてよい                                                                                                                                                                                                                                           |
| P10 | **インストーラーが作成したLXCには、タグ`mirune-tuner`を付け、CTIDをホストの状態ファイルに記録する**。再実行とアンインストールでは、CTID・タグ・ホスト名の3つが一致するLXCのみを操作する。ほかのVMとLXCには触れない。`pct destroy`は、アンインストールで確認を取ったときのみ                                                                                              | 利用者のProxmoxには、ほかのVMとLXCがある。取り違えると復元できない                                                                                                                                                                                                                                                                                                                  |
| P11 | **冪等**。再実行は、完了していることをスキップする。動作しているチューナーPCのmirakcを作り直すとき（受信が約1分中断する）と、局を検出し直すとき（検出の間、受信が停止する）は、確認を取る。`--yes`では、作り直しは行い、検出し直しは行わない                                                                                                                             | `installer.md`のI7と同じ。全録が動作している間の再実行で、黙って中断させない                                                                                                                                                                                                                                                                                                        |
| P12 | **Miruneへの登録は案内のみ**（URLと、画面のどこで入力するか）。インストーラーは、Miruneの設定を書き換えない                                                                                                                                                                                                                                                              | 登録・検出・用途の選択・反映の確認は、すでに初期設定の手順2と設定「マシンと保存先」にある（`tuner-pc.md` §1）。チューナーPCの側からMiruneのAPIを呼ぶには管理者の確認の仕組みが必要になり、Miruneがまだ導入されていない順序でも動作しなくなる                                                                                                                                        |
| P13 | **VMの中の`install.sh`は、px4_drvのチューナーを見つけたら警告し、`LOCAL_TUNERS`の既定を`no`にする**。ドライバーの導入も局の検出も行わない。明示して`yes`にしたときは、警告を出して従来どおり進む。すでに`yes`で導入済みの環境は、回答を変更せず、実行のたびに警告する（終了コード2）                                                                                     | 導入済みの環境の回答を黙って変更すると、`compose.local.yml`が変わり、全録の作り直しが必要になる。移行は利用者が時期を選択する                                                                                                                                                                                                                                        |
| P14 | **ホストに追加するものは、ドライバーと、起動のときにデバイスとLXCを揃える小さなサービス（§4.6）のみ**。アンインストールで、サービスは削除し、ドライバーは残す                                                                                                                                                                                                            | `installer.md`のI3（確認してから導入する。元の状態に復元できる）と §20（ドライバーは残す）に揃える                                                                                                                                                                                                                                                                                  |

## 1. 全体の形

```
Proxmox のホスト（または実機の Ubuntu / Debian）
  カーネルのドライバー（px4_drv） → /dev/pxmlt8video0 …
  └ LXC（Proxmox のみ。実機ではこの層がない）
      └ Docker：mirune-mirakc のイメージ（PCSCD=0、復号あり）
          mirakc  http://<チューナーPCのアドレス>:40772
              ↑ curl …/api/channels/{type}/{channel}/stream?decode=1
録画サーバー（VM でもよい）：Mirune。tuner_hosts に URL を登録し、decoded: true で受ける
  カードリーダーはチューナーPCに接続する
```

Miruneから見ると、インストーラーが用意したチューナーPCも、利用者が自分で用意したMirakurun／mirakcも、同じ「ネットワーク越しのマシン」である。

## 2. 入口と対象

```sh
./deploy/install/install.sh --tuner-pc            # 対話（whiptail。installer.md §21）
./deploy/install/install.sh --tuner-pc --check    # 前提の確認のみ
./deploy/install/install.sh --tuner-pc --yes --set CT_STORAGE=local-lvm
./deploy/install/install.sh --tuner-pc --uninstall
```

`--check`、`--dry-run`、`--text`、`--yes`、`--answers`、`--set`は`install.sh`と同じ意味。`--rescan`（局を検出し直す）、`--uninstall`、`--stage service`（受信の段のみ。ホストの段がLXCの中で使用する内部のオプション）を追加する。

| 環境                                    | 見分け方                                                                 | 行うこと                                                                                                                                       |
| --------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Proxmox VEのホスト                      | `pveversion`と`pct`があり、`/etc/pve`がある                              | ホストの段（ドライバー、LXC）→ LXCの中で受信の段                                                                                               |
| UbuntuのLTS、Debian 12以降の実機        | `/etc/os-release`の`ID`。`systemd-detect-virt`が`none`                   | ホストの段（ドライバー）→ 同じマシンで受信の段                                                                                                 |
| コンテナの中（利用者が作成したLXCなど） | `systemd-detect-virt --container`が`none`以外                            | 受信の段のみ。チューナーのデバイスが見えなければ、「ホストでドライバーを導入し、デバイスをこのコンテナに渡してください」と表示して停止する     |
| VMの中                                  | `systemd-detect-virt --vm`が`none`以外                                   | PCIeのチューナー（PT系）のみなら実機と同じ。px4_drvのチューナーがあれば、§6と同じ警告を表示して停止する（`--set ALLOW_USB_IN_VM=yes`で進める） |
| Miruneが導入済みのマシン                | `deploy/.env`がある、またはcomposeのプロジェクト`mirune`のコンテナがある | 停止する：「このマシンにはMiruneが導入されています。このマシンのチューナーは、Miruneが直接使用します。」                                       |
| ほかのOS、Windows（WSL2）               | —                                                                        | 停止する。既存のMirakurunをURLで登録する経路を案内する                                                                                         |

対象のProxmox VEは、LXCへのデバイスの渡し（`devN`）があるバージョン。確認したのは9.1のみで、下限は未確認（§13）。対象のチューナーは、`detect_tuner_hw`が判別する機種（px4_drvの機種とPT1〜PT3）。Proxmoxのホストの段が扱うのは、chardevのデバイス（px4_drvの機種）のみとする。PT系は、VMにPCIeでパススルーする形を案内する（要件「仮想化」）。

## 3. 流れ

```
ホストの段   0 引数 → 1 前提の確認 → 2 チューナーの検出とドライバーの導入
             →（Proxmox）3 質問（CTID・ストレージ・ブリッジ・アドレス）→ 4 要約と確認
             → 5 テンプレートの取得 → 6 LXC の作成 → 7 デバイスの渡しと起動 → 8 ファイルを渡す
             → 9 LXC の中で受信の段を実行 → 10 起動のサービスを置く（§4.6）
受信の段     1 前提の確認（Docker、ポート、デバイス）→ 2 質問（給電、局の検出）→ 3 Docker の導入
             → 4 イメージのビルド → 5 チューナーの確認（list）→ 6 局の検出（scan。約 6 分）
             → 7 設定の生成 → 8 起動 → 9 動作確認 → 10 案内（URL と、Mirune での登録の手順）
```

終了コードは`install.sh`と同じ（0＝完了、1＝停止した、2＝完了したが確認してほしい点がある）。受信の段の終了コードは、ホストの段がそのまま引き継ぐ。

### 3.1 受信の段

- **前提**：Docker（なければ`installer.md` §14の導入をそのまま使用する。LXCの中ではrootで実行するので、`sudo`は使用しない）、ポート40772が空いていること、チューナーのデバイスが1つ以上あること。
- **イメージ**：`docker compose -f deploy/tuner-pc/compose.yml build`。ビルドの文脈はリポジトリの直下（LXCでは`/opt/mirune-tuner`）で、Dockerfileは`deploy/mirakc/Dockerfile`。DockerfileがCOPYするのは`deploy/mirakc/`の中のみなので、§0のP9の部分のみで足りる。
- **チューナーの確認と局の検出**：`installer.md` §22と同じ呼び方（`docker compose run --rm --no-deps -T --entrypoint sh mirakc /usr/local/lib/mirune/scan.sh list|scan`）。結果は状態ディレクトリの`isdb-scan.d/`に残る。BS・CSのアンテナへ給電するときは`ISDB_LNB=1`を渡す。局が0、失敗、時間切れのときは、設定を生成せずに停止する（Miruneの本体と異なり、局がなければチューナーPCは役に立たない）。アンテナ線の接続を確認して、もう一度実行するよう案内する。
- **設定の生成**：§5.2。
- **起動**：`docker compose up -d --wait`。起動のときに`next/config.yml`のみがあれば、entrypointがそれを使用する。再実行で設定が変わったときは、`reload`を置いて反映する（mirakcが起動し直す）。
- **動作確認**：`/api/version`が応答すること、`/api/tuners`の本数が生成した本数と一致すること、`/api/services`に局が1つ以上出ること（局の確かめのジョブが終わるまで最大3分待つ）、地デジの1局（なければBSの1局）を`/api/channels/<type>/<channel>/stream?decode=0`で10秒受信して、データが届くこと。復号の確認は`tuner-pc-decode.md` §3.3。
- **案内**：§7.3の文。

### 3.2 ホストの段（Proxmox以外）

`installer.md` §20の`detect_tuner_hw`、`tuner_drivers_needed`、`install_tuner_drivers`をそのまま使用する。ドライバーを導入してもデバイスが見えないときは、Miruneの本体と異なり、停止する（再起動してからもう一度実行するよう案内する）。続けて、同じマシンで受信の段を実行する。

## 4. Proxmoxのホスト

### 4.1 ドライバー

- `install_tuner_drivers`のpx4_drvの手順を、カーネルのヘッダーのパッケージの名前のみ差し替えて使用する。Proxmoxのカーネル（`uname -r`が`-pve`で終わる）では`proxmox-headers-$(uname -r)`、パッケージがなければ`pve-headers-$(uname -r)`（古いバージョンの名前）。`linux-headers-$(uname -r)`はProxmoxにはない。
- **カーネルの更新への備え**：ヘッダーの総称のパッケージ（Proxmoxは`proxmox-default-headers`、Ubuntuは`linux-headers-generic`、Debianは`linux-headers-amd64`）があれば、同時に導入する。動作中のカーネルのヘッダーのみでは、カーネルを更新したあとの再起動で、DKMSがドライバーをビルドできず、デバイスが作成されない（全録が停止する）。総称のパッケージがないときは、警告に「カーネルを更新したあとは、もう一度このコマンドを実行してください」と表示する。
- `apt-get update`が失敗しても（契約のないエンタープライズのリポジトリが有効なままのProxmoxで起こる）、ヘッダーのパッケージを導入できれば進む。導入できなければ、Proxmoxのリポジトリの設定を確認するよう案内して停止する。インストーラーは、Proxmoxのリポジトリの設定を変更しない。
- udevの規則（デバイスのグループと権限）は、px4_drvのdebに含まれる。Secure Bootの扱いは`installer.md` §20.2と同じ。

### 4.2 テンプレートとストレージ

- テンプレート：`pveam update`のあと、`pveam available --section system`から`debian-13-standard_*_amd64`の最新（`sort -V`）を選択する。置き場は`pvesm status --content vztmpl`の最初のストレージ（通常は`local`）。すでにあれば（`pveam list`）取得しない。
- ルートのディスクのストレージ（`CT_STORAGE`）：`pvesm status --content rootdir`の一覧を、種類と空きを付けて提示する。既定は`local-lvm`があればそれ、なければ空きが最大のもの。1つもなければ停止する。
- CTID（`CT_ID`）：既定は`pvesh get /cluster/nextid`。入力された番号が使用されていれば、質問し直す。

### 4.3 LXCの作成

```sh
pct create <CTID> <テンプレートの置き場>:vztmpl/<テンプレート> \
  --hostname mirune-tuner --unprivileged 1 --features nesting=1,keyctl=1 \
  --memory 1024 --swap 512 --rootfs <ストレージ>:8 \
  --net0 name=eth0,bridge=<ブリッジ>,ip=dhcp \
  --nameserver <IPv4のDNSサーバー> --onboot 1 --tags mirune-tuner
```

- **ネットワーク**：ブリッジ（`CT_BRIDGE`）の既定は`vmbr0`（1つのみならそれ）。アドレス（`CT_ADDRESS`）の既定は`dhcp`で、固定にするときは`192.0.2.20/24`の形と`CT_GATEWAY`を指定する。VLANは`--set CT_VLAN=<番号>`のみ（質問しない）。
- **DNS**：`--nameserver`には、ホストの`/etc/resolv.conf`の最初のIPv4のDNSサーバーを指定する（`CT_NAMESERVER`で変更できる）。指定しないと、IPv6のDNSサーバーのみがLXCに引き継がれて名前を解決できず、Dockerの導入とイメージのビルドが失敗することがある。
- 作成の前に、実行するコマンドと、作成するLXCの大きさを表示して確認を取る（`CT_CREATE`）。
- 作成したら、CTIDをホストの状態ファイル（`/var/lib/mirune-tuner/host.env`）に記録する。

### 4.4 デバイスの渡し

- `detect_tuner_nodes`が見つけたchardevのデバイスを、番号の順に`pct set <CTID> --dev0 /dev/pxmlt8video0,mode=0666 --dev1 …`で渡す。インストーラーが使用するのは、LXCの設定にすでにある`devN`を除いた、空いている番号。再実行では、状態ファイルに記録した自分の`devN`を削除してから付け直す（利用者が手で追加した`devN`には触れない）。
- 渡したら`pct start`（起動していれば`pct reboot`。デバイスの追加は起動のときに適用される）。LXCのIPv4アドレスが決定するまで、最大60秒待つ（`pct exec <CTID> -- ip -4 -o addr show dev eth0 scope global`）。
- LXCの中のDockerには、受信の段が`compose.local.yml`の`devices:`と`device_cgroup_rules`（`render_service`と同じ形）で渡す。

### 4.5 LXCの中での実行

- ホストで、P9のファイルを1つのtarにまとめ、`pct push <CTID> <tar> /tmp/mirune-tuner.tar`で渡し、`pct exec <CTID> -- sh -c 'mkdir -p /opt/mirune-tuner && tar -xf /tmp/mirune-tuner.tar -C /opt/mirune-tuner'`で展開する。受信の段の回答（給電、局の検出）は、`KEY=VALUE`のファイルを同じ方法で渡す。
- `pct exec <CTID> -- sh /opt/mirune-tuner/deploy/install/tuner-pc.sh --stage service --yes --answers /tmp/mirune-tuner.answers`。質問はホストの段がすべて先に済ませるので、LXCの中は非対話で実行する。表示（ISDBScannerの進捗を含む）は、そのままホストの端末に出力される。
- テンプレートに`curl`と`ca-certificates`がなければ、受信の段が最初にaptで導入する。

### 4.6 起動のときにデバイスとLXCを揃える（ホストのサービス）

USBの機器は、起動のときの認識とファームウェアの読み込みに数秒かかる。次の2つの場合に、利用者の操作なしで復旧できるようにする。

- **起動の順序**：ホストの起動で、デバイスが作成される前にLXCの自動起動（`onboot`）が実行されると、渡すデバイスがなく、LXCが起動に失敗するおそれがある。
- **デバイスの番号の変化**：USBの抜き差しやドライバーの読み込み直しで、デバイスのメジャー番号・マイナー番号が変わると、動作しているLXCの中のデバイスは古い番号のままになり、受信できなくなる。

ホストに次を配置する（`installer.md` §17.4の録画用のディスクの見張りと同じ流儀）。

| 置くもの                                        | 中身                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/usr/local/lib/mirune-tuner/host-sync.sh`      | `deploy/tuner-pc/host-sync.sh`のコピー（リポジトリのcloneが削除されても動作するように）。状態ファイルのCTIDとデバイスの一覧を読み込み、(1) デバイスが揃うのを最大120秒待つ、(2) LXCが停止していれば`pct start`、(3) 動作していて、ホストとLXCの中でデバイスの番号（`stat -c %t:%T`）が異なれば`pct reboot`。揃わなければ、理由をjournalに出力して失敗で終了する |
| `/etc/systemd/system/mirune-tuner-sync.service` | oneshot。`After=pve-guests.service`、`WantedBy=multi-user.target`                                                                                                                                                                                                                                                                                               |
| `/etc/udev/rules.d/99-mirune-tuner.rules`       | 対象のデバイスの`add`で、上のサービスを開始する（`TAG+="systemd"`、`ENV{SYSTEMD_WANTS}`）                                                                                                                                                                                                                                                                       |

デバイスがないときに`pct start`が失敗することは、確認している（§17）。番号の変化は未確認だが、(3)は実装する。LXCの再起動の間は受信が中断するが、Miruneの側は`tuner-pc.md` §4の流れ（mirakcが録画し直す）で復旧する。チューナーPCが停止している間は、Miruneのhost-healthが「マシンが止まっています」を通知する（既存）。

## 5. イメージ、compose、設定の生成

### 5.1 compose（`deploy/tuner-pc/compose.yml`。リポジトリに含める）

- プロジェクト名は`mirune-tuner`、サービスは`mirakc`の1つ。`build`は`context: ../..`、`dockerfile: deploy/mirakc/Dockerfile`、`image: mirune-mirakc`。
- `network_mode: host`（待ち受けは設定の`server.addrs`で決定する）、`restart: unless-stopped`、`environment: PCSCD: '1'`（カードリーダーなしのときは`compose.local.yml`で`'0'`）、ログの回転は本体と同じ（`max-size: 10m`、`max-file: '3'`）。
- ボリューム：`${MIRUNE_TUNER_DATA_DIR:-/var/lib/mirune-tuner}/mirakc:/var/lib/mirakc`（設定、局の検出の結果、番組情報）。`MIRUNE_STORAGE_MARKERS`は渡さない（録画用のディスクがないので、目印を待たない）。
- `healthcheck`は本体と同じ`mirune-healthcheck 40772`。
- デバイスは、インストーラーが生成する`deploy/tuner-pc/compose.local.yml`で渡す（`render_service mirakc no`。カードリーダーは`tuner-pc-decode.md` §3.3のとおり渡す）。`.gitignore`に追加する。

### 5.2 設定の生成（`deploy/tuner-pc/config.sh`）

```sh
docker compose run --rm --no-deps -T -v "$PWD/deploy/tuner-pc/config.sh:/config.sh:ro" \
  -e TUNER_PC_LNB=<0|1> --entrypoint sh mirakc /config.sh
```

入力は`/var/lib/mirakc/isdb-scan.d/`の`Channels.json`と`tuners.txt`。出力は`/var/lib/mirakc/next/config.yml`（一時ファイルに書き込んでから移す）と、中身が変わったときのみ`reload`。

```yaml
server:
  addrs:
    - http: 0.0.0.0:40772
epg:
  cache-dir: /var/lib/mirakc/epg
channels:
  - name: <その電波の最初の局の名前>
    type: GR
    channel: '27'
tuners:
  - name: pxmlt8video0
    types: [GR, BS, CS]
    command: mirune-tune /dev/pxmlt8video0 {{{channel_type}}} {{{channel}}}
```

| 項目                     | 作り方                                                                                                                                                                                                                           |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channels`               | `Channels.json`の`Terrestrial`・`BS`・`CS`の電波ごとに1件。`type`は`GR`・`BS`・`CS`、`channel`は地デジ`T27` → `27`、BS`BS15/TS0` → `BS15_0`、CS`ND02` → `CS2`（`physicalChannelOf`と同じ規則。`isdb-scanner.md` §5） |
| `tuners`                 | `tuners.txt`の`[Chardev]`・`[V4L-DVB]`の行ごとに1件（`parseTunerList`と同じ正規表現）。`types`は、行の`(Terrestrial)`が`[GR]`、`(Satellite)`が`[BS, CS]`、`(Multi)`が`[GR, BS, CS]`。`name`はデバイスのパスの最後の部分          |
| `command`                | `mirune-tune <デバイス> {{{channel_type}}} {{{channel}}}`。給電するとき（`TUNER_PC_LNB=1`）は`mirune-tune --lnb …`。Miruneの本体が生成する形と同じ                                                                               |
| `filters`                | カードリーダーがあるときは`decode-filter`を記述する（`tuner-pc-decode.md` §3.3）                                                                                                                                                                                                         |
| `jobs`                   | 記述しない（mirakcの既定。局の確かめ、時計合わせ、番組情報の収集）                                                                                                                                                               |
| `timeshift`、`recording` | 記述しない（録画しない）                                                                                                                                                                                                         |

チューナーが0本、または電波が0件のときは、何も書き込まずに失敗で終了する。YAMLは`jq`で文字列を引用して出力する（局の名前に記号が含まれても壊れないように）。

`mirune-scan-services`（局が1つも受信できなかったときに、前回の局を使用し直す包み）をチューナーPCでも使用するかは、局の確かめのジョブの失敗が起こるかを確認してから決定する（§13）。ストリームのAPI（`/api/channels/…`）は局の一覧に依存しないので、全録の受信には影響しない。

### 5.3 Miruneの側

登録（`tuner_hosts`、URL）、検出（`probeRemoteHost`）、局の取り込み、用途の選択は、`tuner-pc.md`のとおり。復号と受信の扱いは`tuner-pc-decode.md` §2・§3.5のとおり。「ほかの録画に譲る」は使用しない（接続先がmirakcなので有効にならない）。

## 6. VMの中でMiruneをインストールするとき（`install.sh`）

- **見分け**：`systemd-detect-virt --vm`が`none`以外（`kvm`、`qemu`、`vmware`、`oracle`、`microsoft`など。コマンドがなければ、`/sys/class/dmi/id/sys_vendor`が`QEMU`のとき）で、かつ`detect_tuner_hw`の結果に`|px4_drv`の行があり、その機器がつながるUSBのコントローラーが仮想のもの（下の「対象の機器」）である。WSL2は対象外（従来どおり、このマシンのチューナーを確認しない）。
- **対象の機器**：px4_drvの機種はすべてUSBの機器である（PX-MLT8PEも、PCIeからは電源のみを取り、データはマザーボードのUSBのピンヘッダーを通る）。ドロップするのは、qemuが仮想のUSBのコントローラーで中継するときのみなので、チューナーの機器の`/sys/bus/usb/devices/usbN`の親のPCIの機器を見て、PCIのベンダーが`1b36`（qemuのxHCI）か、サブシステムのベンダーが`1af4`（qemuのICH9のUHCI・EHCIなど）のときのみ対象にする（qemuのUSBのコントローラーは、すべてこのどちらかである）。USBのコントローラー（マザーボードのもの、または増設したUSBのカード）をPCIでVMにパススルーした場合は、ゲストのカーネルが直接USBを扱うので対象にしない。PT1〜PT3（PCIe）とカードリーダーは対象にしない。
- **前提の確認の警告**（`--check`でも表示する）：

  > このマシンは仮想マシンで、USB接続のチューナー（PX-MLT8PE）が見つかりました。仮想マシンにUSBで接続したチューナーは、受信の途中でドロップが発生し、録画の映像と音声が乱れます。チューナーは仮想化のホスト（Proxmoxなど）で受信し、ネットワーク越しのマシンとしてMiruneに登録してください。ホストで ./deploy/install/install.sh --tuner-pc を実行すると、必要な設定を行います（手順書3.5）。

- **質問**：`LOCAL_TUNERS`の質問の文に「（仮想マシンでは推奨しません）」を追加し、既定を`no`にする。`--yes`でも`no`になる。
- **`no`のとき**：ドライバーの導入（`INSTALL_TUNER_DRIVER`）を列挙しない。`compose.local.yml`にチューナーのデバイスを記述しない（カードリーダーは従来どおり渡す）。チューナーの確認と局の検出（`installer.md` §22）を行わない。最後の案内に、ホストでの手順とURLの登録を追加する。終了コードは2。
- **`yes`を明示したとき**（`--set LOCAL_TUNERS=yes`、または対話で選択）：警告を残したまま、従来どおり進む。終了コードは2。
- **導入済みの環境**（回答の控えに`LOCAL_TUNERS=yes`がある）：回答を既定値として使用し（従来の動作）、実行のたびに警告を表示する。
- VMの側のUSBのパススルーの設定を外すのは、利用者がProxmoxの画面で行う（インストーラーはVMの中からは変更できない）。手順書に、順序（チューナーPCを用意する → Miruneに登録して用途を割り当てる → VMのUSBのパススルーを外す → VMで`--reconfigure`を実行して`LOCAL_TUNERS=no`にする）を記載する。ホストのpx4_drvは、VMにパススルーしている間は機器を使用できないので、チューナーPCの用意の前に、VMのパススルーを外してVMを停止するか、機器を外す必要がある。ホストの段は、px4_drvを導入してもデバイスが作成されないとき、この案内を表示する。

## 7. 質問と文言

### 7.1 質問の一覧（`--tuner-pc`）

| 鍵                     | 質問（対話の文）                                                                                             | 既定値                                | 聞く場面                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------- | -------------------------------------- |
| `INSTALL_TUNER_DRIVER` | チューナーのドライバーを導入しますか？                                                                       | yes                                   | ドライバーが必要なとき（既存の鍵）     |
| `CT_CREATE`            | チューナーを動作させるコンテナ（LXC）を作成しますか？                                                        | yes                                   | Proxmox、未作成のとき                  |
| `CT_ID`                | コンテナの番号                                                                                               | 空いている次の番号                    | 同上                                   |
| `CT_STORAGE`           | コンテナのディスクを配置するストレージ                                                                       | `local-lvm`、なければ空きが最大のもの | 同上                                   |
| `CT_BRIDGE`            | コンテナを接続するネットワークのブリッジ                                                                     | `vmbr0`                               | 同上（ブリッジが2つ以上のとき）        |
| `CT_ADDRESS`           | コンテナのアドレス（dhcp、または192.0.2.20/24の形）                                                          | dhcp                                  | 同上                                   |
| `CT_GATEWAY`           | ゲートウェイのアドレス                                                                                       | なし                                  | アドレスを固定にしたとき               |
| `CT_NAMESERVER`        | （質問しない）                                                                                               | ホストの最初のIPv4のDNSサーバー       | —                                      |
| `CT_VLAN`              | （質問しない）                                                                                               | なし                                  | —                                      |
| `INSTALL_DOCKER`       | Dockerを導入しますか？                                                                                       | yes                                   | Dockerがないとき（既存の鍵）           |
| `LNB_POWER`            | BS・CSのアンテナへ、チューナーから電源を供給しますか？（テレビやブースターから供給しているときは「いいえ」） | no                                    | BS・CSを受信できるチューナーがあるとき |
| `SCAN_CHANNELS`        | 受信できる局をいま検出しますか？（約6分。アンテナ線をチューナーに接続してから行ってください）                | 初回はyes、2回目以降はno              | 初回と`--rescan`                       |
| `RECREATE`             | チューナーの受信を約1分中断して、設定を反映しますか？                                                        | yes                                   | 動作しているmirakcを作り直すとき       |
| `ALLOW_USB_IN_VM`      | （質問しない）                                                                                               | no                                    | —                                      |

回答の控えは、ホストの段が`/var/lib/mirune-tuner/host.env`（Proxmox）、受信の段が`deploy/.install-state/tuner-pc/answers.env`に残す。秘密の値はない。

### 7.2 文体

表示はですます調で、`ui-wording.md`に従う（`installer.md`のI11）。mirakc、recisdb、ISDBScannerの名前は表示しない（「チューナーの受信の仕組み」「局の検出」）。LXC、Proxmox、Docker、ストレージ、ブリッジは、利用者がProxmoxの画面で見る名前なのでそのまま表示する。新しい文は`wording.test.ts`の対象にする。

### 7.3 最後の案内

> チューナーPCの用意が完了しました。
> アドレス：http://192.0.2.20:40772
> 見つかったチューナー：8本　受信できる局：地デジ10
>
> 次に、Miruneの画面で登録します。
>
> 1. 設定の「マシンと保存先」（初期設定の途中なら手順2）で、マシンを追加し、上のアドレスを入力します。
> 2. 「チューナーを検出」を選択し、チューナーごとに用途を選択して保存します。
> 3. 局を取り込みます。
>
> アドレスをDHCPで割り当てています。ルーターの設定で、このアドレスを固定してください。アドレスが変わると、全録が停止します。

DHCPの文は、アドレスがDHCPのときのみ表示する。LXCではLXCのアドレス、実機では`lan_address`の結果を表示する。

## 8. ファイルと状態

| 置き場                                                                                                | 中身                                                                                                                                       | git                                               |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `deploy/install/tuner-pc.sh`                                                                          | チューナーPCのモードの本体（ホストの段、受信の段、`--uninstall`）                                                                          | 含める                                            |
| `deploy/install/install.sh`                                                                           | `--tuner-pc`（`tuner-pc.sh`を`exec`）、§6の警告と既定                                                                                      | 既存に追加                                        |
| `deploy/install/lib.sh`                                                                               | `is_vm`、`is_container`、`is_proxmox_host`、`kernel_headers_package`、`usb_tuner_in_vm`。`install_tuner_drivers`のヘッダーの名前の差し替え | 既存に追加                                        |
| `deploy/tuner-pc/compose.yml`                                                                         | §5.1                                                                                                                                       | 含める                                            |
| `deploy/tuner-pc/config.sh`                                                                           | §5.2                                                                                                                                       | 含める                                            |
| `deploy/tuner-pc/host-sync.sh`                                                                        | §4.6                                                                                                                                       | 含める                                            |
| `deploy/tuner-pc/compose.local.yml`                                                                   | 生成物（デバイス）                                                                                                                         | `.gitignore`に追加                                |
| `deploy/.install-state/tuner-pc/`                                                                     | 受信の段の回答、実行の記録                                                                                                                 | `.gitignore`に追加（既存の`.install-state/`の中） |
| `/var/lib/mirune-tuner/mirakc/`                                                                       | チューナーPCのmirakcの状態（設定、局の検出の結果、番組情報）                                                                               | —                                                 |
| `/var/lib/mirune-tuner/host.env`（Proxmoxのホスト）                                                   | CTID、自分が付けた`devN`の番号、回答                                                                                                       | —                                                 |
| `/opt/mirune-tuner/`（LXCの中）                                                                       | P9のファイル                                                                                                                               | —                                                 |
| `deploy/install/install-tuner-pc.test.ts`、`install-vm-usb.test.ts`、`deploy/install/tuner-pc-config.test.ts` | §12                                                                                                                                        | 含める                                            |
| `docs/runbook/install.md`                                                                             | 3.5に「仮想マシンとUSBのチューナー」、新しい節「チューナーPCを用意する」（Proxmoxと実機）、付録の鍵とオプション                            | 既存に追加                                        |

## 9. 再実行、更新、アンインストール

- **再実行**：ホストの段は、ドライバーが導入済みならスキップし、状態ファイルのLXCがあれば作成せずにデバイスの渡しを確認する（差があれば付け直して`pct reboot`。確認を取る）。受信の段は、イメージの入力（`deploy/mirakc/`）と設定が変わらなければ、何も作り直さない。
- **チューナーを追加・交換したとき**：同じコマンドを`--rescan`付きで実行する。デバイスの渡しとチューナーの一覧が作り直され、設定が反映される。そのあと、Miruneの設定「マシンと保存先」で「チューナーを検出」を選択する。
- **更新**：`./deploy/update/self-update.sh --tuner-pc`を実行するか、リポジトリを更新してから同じコマンドを実行する。イメージの入力が変わっていればビルドし、確認（`RECREATE`）のあと作り直す。Miruneの更新コマンド（`update.sh`）は、ほかのマシンには作用しない。チューナーPCの更新が必要なのは、mirakc・recisdbのバージョンを上げたときと、`mirune-tune`を修正したときのみで、リリースノートに記載する。更新が必要なときは、Miruneの設定のマシンのカードに表示する（`release-update.md` §10）。
- **局の検出のし直し**（`--rescan`）：検出の間はチューナーPCのmirakcを停止する（ISDBScannerは使用中のチューナーをスキップするので、全録が全チューナーを使用していると検出できない）。全録が約6分中断することを表示して、確認を取る。
- **アンインストール**（`--uninstall`）：受信の段で作成したもの（コンテナ、イメージ、`/var/lib/mirune-tuner/`、`compose.local.yml`）を削除する。Proxmoxでは、P10の3つが一致するLXCについて、番号とホスト名を表示して削除するかを質問する（`pct stop`と`pct destroy`）。§4.6のサービスと規則を削除する。ドライバーとDockerは残す。Miruneの側の登録（`tuner_hosts`）は、利用者が設定の画面で削除する。Miruneのアンインストーラー（`uninstall.sh`）は変更しない。

## 10. 待ち受けの安全

チューナーPCは復号するので、40772の接続元を録画サーバーのアドレスに限る（`tuner-pc-decode.md` §4）。

`plain-server.md`の方針（開けるのはLANとTailscaleからのみ。公開を拒否する）は、Miruneのweb（8730）についての決定で、mirakc A・Bは127.0.0.1か、公開しない。チューナーPCのmirakcは、録画サーバーから届く必要があるので、LANに40772を開ける。これは`tuner-pc.md` §6（接続先は同じLANにあることを前提とし、インターネットに公開しない）の範囲である。

- **届くもの**：放送のストリーム、局とチューナーの一覧、番組情報、mirakcの設定の表示。mirakcのAPIには、コマンドを実行させる操作も、設定を書き換える操作もない。
- **起こりうる害**：LANのほかの機器がチューナーを使用して、全録のチューナーが不足すること。これは既存のMirakurunでも同じで、LANの信頼の置き方は民生機と同じとする（`tuner-command.md` §1）。
- **対策**：(1) 待ち受けはIPv4の`0.0.0.0`のみとし、IPv6では待ち受けない（IPv6のグローバルアドレスが割り当てられたLANで、外部から届かないように）。(2) このマシンのIPv4アドレスがプライベートアドレス（10/8、172.16/12、192.168/16）でもCGNAT（100.64/10）でもないときは停止する。(3) 手順書に、ルーターでこのポートを外部へ転送しないこと、リバースプロキシやトンネルの配下に配置しないことを記載する。(4) 接続元を限るnftablesの規則（`tuner-pc-decode.md` §4）。

## 11. 配置パターンでの確認

| パターン                                                  | 動き                                                                                                                                                                                           |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 一体（1）                                                 | 変わらない。実機の録画サーバーでは、従来どおりこのマシンのチューナーを使用する。VMの録画サーバーにUSBのチューナーを渡している構成のみ、§6の警告でパターン2・6への移行を案内する                |
| 分離（2）                                                 | チューナーPC1台を`--tuner-pc`で用意し、URLを登録する。既存のMirakurunのURLを登録する経路も同じく使用できる                                                                                     |
| 予約・視聴を接続先に残す（3）、既存のMirakurunを共用（4） | 関係しない（既存のMirakurunを使用する構成）。                                                                           |
| 複数のチューナーPC（6）                                   | チューナーPCごとに`--tuner-pc`を実行する。表記が同じなので、インストーラーで用意したマシンどうしも、このマシンのチューナーとの混在も動作する（T10）。既存のMirakurunとの混在は、従来と同じ制約 |
| 変換マシンの追加                                          | 関係しない                                                                                                                                                                                     |
| 録画サーバーがVM、チューナーPCが同じホストのLXC           | 要件「仮想化」の形。受信はホストのブリッジの中で完結する                                                                                                                                     |
| Windows（WSL2）                                           | `--tuner-pc`は使用できない（停止する）。録画サーバーがWindowsでも、LinuxのチューナーPCをURLで登録できる                                                                                        |

## 12. 試験

`deploy/install/`の既存の構成（差し替えのコマンドをPATHの先頭に配置する。`harness.ts`）を使用する。

- **作り物の道具の追加**：`pveversion`、`pct`（`create`・`set`・`start`・`reboot`・`status`・`config`・`push`・`exec`・`stop`・`destroy`を`calls.log`に記録し、設定を一時ファイルに保持する。`exec`は、作り物のLXCの中として、別の`FAKE_DEV_ROOT`と別のPATHでコマンドを実際に実行する）、`pveam`、`pvesm`、`pvesh`、`systemd-detect-virt`、`dkms`。`docker`は既存の作り物（実際の`scan.sh`を作り物の`isdb-scanner`で実行する）を使用する。
- **`install-tuner-pc.test.ts`**：

| 場面                          | 確かめること                                                                                                                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Proxmox、PX-MLT8PE、初回      | 呼び出しの順（ヘッダーとドライバー → `pveam` → `pct create` → `pct set`（8本）→ `pct start` → `pct push` → `pct exec`）。`pct create`の引数（非特権、`nesting=1,keyctl=1`、タグ、`--nameserver`がIPv4）。ヘッダーが`proxmox-headers-<バージョン>` |
| Proxmox、2回目（変更なし）    | `pct create`・`pct set`・`pct reboot`が呼ばれない。コンテナを作り直さない                                                                                                                                                                         |
| Proxmox、デバイスが増えた     | 自分の`devN`のみ付け直す。利用者の`devN`が残る                                                                                                                                                                                                    |
| ほかのLXCが同じ番号・タグなし | 触れずに停止する                                                                                                                                                                                                                                  |
| 実機（Ubuntu）                | `pct`が呼ばれない。`linux-headers-<バージョン>`と総称のパッケージ                                                                                                                                                                                 |
| コンテナの中、デバイスなし    | 停止する。ドライバーを導入しない                                                                                                                                                                                                                  |
| VMの中、px4_drvの機種         | 停止する。`ALLOW_USB_IN_VM=yes`で進む                                                                                                                                                                                                             |
| Miruneが導入済み              | 停止する                                                                                                                                                                                                                                          |
| ポート40772が使用されている   | 停止する。プロセス名が表示される                                                                                                                                                                                                                  |
| 局が0、検出の失敗             | 設定を書き込まず、起動せずに停止する                                                                                                                                                                                                              |
| グローバルアドレスのみ        | 停止する                                                                                                                                                                                                                                          |
| `--rescan`、作り直し          | 確認の質問が表示される。`--yes`では検出し直さない                                                                                                                                                                                                 |
| `--uninstall`                 | 3つが一致するLXCのみ`pct destroy`。「いいえ」で残す。ドライバーを削除しない                                                                                                                                                                       |
| `--dry-run`、`--check`        | 何も作成しない。`pct create`が呼ばれない                                                                                                                                                                                                          |

- **`deploy/install/tuner-pc-config.test.ts`**：`config.sh`を実際の`jq`で実行する。`deploy/install/testdata`の`Channels.json`と`tuners.txt`（地デジのみ、地デジ・BS・CSの共用、PT3のDVB）から生成した設定が黄金ファイルと一致すること。**同じ入力を`servicesFromIsdbScan`と`parseTunerList`に通した結果と、`type`・`channel`・デバイスの組が一致すること**（2つの実装がずれないように）。給電ありで`--lnb`が付与されること。チューナー0本・電波0件で失敗すること。
- **`install-vm-usb.test.ts`**：VMとpx4_drvの機種で、警告、既定が`no`、`compose.local.yml`にデバイスがない、ドライバーを導入しない、局の検出を実行しない、終了コード2。`LOCAL_TUNERS=yes`の明示で従来どおり。導入済みの`yes`を変更しない。VMとPT3では警告しない。実機では警告しない。
- lintは`shellcheck`。生成した`compose.yml`と`compose.local.yml`は、`docker`があれば`docker compose config`に通す。

## 13. 確認した事項と未確認事項

確認した事項：ホストのpx4_drv（`proxmox-headers`）、非特権のLXCへの`devN`（`mode=0666`）、LXCの中のDocker、recisdbでの受信、`network_mode: host`での待ち受け、IPv4の`--nameserver`、MiruneからのURLの登録と全録（ドロップ0件）。デバイスがないときの`pct start`は失敗し、LXCは停止のまま（§17）。

未確認：

- [ ] Mirune本体のmirakcのイメージが、メモリ1GB・ディスク8GBのLXCの中でビルドできること（手作業の構成は、小さなDockerfileを使用した）。ビルドの時間とディスクの使用量
- [ ] LXCの中で、ISDBScannerがチューナーを一覧に出力し、局を検出できること
- [ ] `mirune-entrypoint`が、`PCSCD=0`・リングなし・目印なしで、`next/config.yml`から起動すること
- [ ] `devN`が使用できるProxmox VEのバージョンの下限。`pve-headers`の名前のバージョンでの動作
- [ ] `proxmox-default-headers`（総称のパッケージ）の有無と、カーネルを更新して再起動したあとにDKMSが再ビルドされること
- [ ] ホストの再起動のあとに、§4.6のサービスがLXCを起動すること
- [ ] USBの抜き差しとドライバーの読み込み直しで、デバイスの番号が変わるか。LXCの再起動で復旧するか（§4.6の(3)）
- [ ] `pct push`と`pct exec`での受け渡しと、`pct exec`越しの表示（進捗）の出力
- [ ] チューナーPCのmirakcの局の確かめのジョブが、全録が全チューナーを使用している間に失敗して、局の一覧が空になるか（`mirune-scan-services`の要否）
- [ ] USBのコントローラーをPCIでVMにパススルーしたときに、ドロップしないこと（§6で対象から外す根拠）
- [ ] インストーラーで作成した構成で、ドロップ0件が続くこと（24時間）
- [ ] 実際のwhiptailでの、新しい質問の表示

## 14. 実装の構成

| 部分 | 中身 |
| --- | --- |
| VMの中の警告（§6） | `lib.sh`の`is_vm`・`usb_tuner_in_vm`、`install.sh`の警告と既定、`install-vm-usb.test.ts`、手順書3.5 |
| 受信の段（§3.1、§5） | `deploy/tuner-pc/compose.yml`・`config.sh`、`tuner-pc.sh`の受信の段と実機のホストの段、`install.sh --tuner-pc` |
| Proxmoxのホストの段（§4.1〜§4.5） | ヘッダーの名前、テンプレート、LXCの作成、デバイスの渡し |
| 起動のサービス（§4.6）とアンインストール（§9） | `host-sync.sh`、systemdのunit、udevの規則 |

## 15. 決定事項

| # | 事項 | 決定 |
| --- | --- | --- |
| 1 | LXCの大きさとアドレス | 大きさは固定（CPUはホストのすべて、1GB、8GB）で質問しない。アドレスの既定はDHCPで、ルーターでの固定を案内する |
| 2 | 40772の接続元の制限 | 録画サーバーのアドレスに限る（`tuner-pc-decode.md` §4） |
| 3 | USBのコントローラーをPCIでVMにパススルーしている場合 | 警告しない（§6。仮想のUSBのコントローラーのときのみ警告する） |
| 4 | すでにVMの中でUSBのチューナーを使用している導入済みの環境 | 回答は変更せず、実行のたびに警告する |
| 5 | アンインストールでのLXCの削除 | 番号とホスト名を表示して質問する。既定は「削除する」（LXCの中に残すべきデータはない） |
| 6 | ホストに配置するサービス（§4.6） | 配置する |
| 7 | カーネルのヘッダーの総称のパッケージ | チューナーPCのモードに加えて、`installer.md` §20（Miruneのマシンにpx4_drvを導入するとき）でも導入する |

## 16. 関係する文書

`tuner-pc.md`、`tuner-pc-decode.md`、`installer.md` §23、`isdb-scanner.md` §9.1（チューナーPCでもISDBScannerを実行する）。手順書は`docs/runbook/install.md`（§8）。

## 17. 実装の決まり

### 受信の段

- **`next/ring-plan.tsv`**：`config.sh`は、空の`next/ring-plan.tsv`も作成する。このファイルがないと、entrypointの`promote_next`が設定を`rejected/`に移して使用しない（§5.2）。
- **起動の順序**：`up -d`（`--wait`なし）→`config.sh`→反映と応答を待つ、の順にする。`current/`があるとき、entrypointは起動時に`next/`を使用せず`reload`も削除するので、§3.1の順では`--rescan`のあとや作り直しのときに新しい設定が反映されない。初回は設定がないので、`--wait`が失敗する（§3.1）。
- **チューナーの`types`**：行の表記ではなく、ISDBScannerの一覧の見出し（`Available ISDB-T/ISDB-S …`）から決める（`parseTunerList`と同じ）。`[Chardev] PLEX PX-MLT8PE`のような行には`(Multi)`がない（§5.2）。
- **DVBのチューナーの名前**：`adapter1`のように、アダプターの名前にする。パスの最後の部分では、すべて`frontend0`になる（§5.2）。
- **給電と局の検出の質問**：チューナーの一覧のあとに質問する。BS・CSのチューナーの有無は、イメージをビルドしたあとにしか分からない。2回目以降、給電の設定は`--rescan`か`--set`のときのみ変更する（§7.1）。
- **カーネルのヘッダー**：§15の7のとおり、総称のヘッダーのパッケージを、`install.sh`のドライバーの導入でも導入する。UbuntuのHWEのカーネルでは、`linux-headers-generic`がHWEの更新に追従しないことがあり、`linux-headers-generic-hwe-<バージョン>`が要る（未確認）。
- **待ち受けの安全**：停止するのは、このマシンのIPv4アドレスがすべてグローバルアドレスのときのみ（§10）。グローバルアドレスとTailscaleのアドレスを両方持つマシンでは停止せず、`0.0.0.0:40772`がグローバルアドレスの側にも開く。手順書で、そのようなマシンをチューナーPCにしないよう案内する。

### Proxmoxのホストの段

- **LXCの中の実行**：`--stage service`と`--yes`の固定（§4.5）は使用しない。給電、局の検出、作り直しの質問は、LXCの中の状態（チューナーの一覧、前の検出の結果、イメージ）で決まるので、ホストでは先に質問できない。`pct exec`で同じ`tuner-pc.sh`を実行し、ホストの`--yes`・`--rescan`・`--text`と、`--set`・`--answers`の回答を引き継ぐ。LXCの中は、コンテナの判定で受信の段のみになる。
- **`devN`の記録**：状態ファイルには「番号:デバイス」を記録し、番号とデバイスの両方が一致する`devN`のみを自分のものとする。利用者がその番号を付け直していれば、触れない。
- **カーネルのヘッダーの総称**：Proxmoxでは`proxmox-default-headers`と、動作中の系列の`proxmox-headers-<系列>`の両方を導入する（既定ではない系列のカーネルを使用していても、更新に追従する）。
- **記録した番号のLXCがないとき**：利用者が削除したとみなして、新しく作成する。
- **rootの確認**：Proxmoxのホストでは、rootで実行していなければ停止する。

### 起動のサービスとアンインストール

- **Proxmox VE 9の動作**：設定の`devN`のデバイスがないと、`pct start`は`Device /dev/… does not exist`で失敗し、LXCは停止のままになる。`pct set --devN`は、ないデバイスの指定を拒否する。px4_drvのデバイスのメジャー番号は動的で、LXCの中のデバイスは起動のときの番号で作成される。
- **操作の対象**：`host-sync.sh`も、番号、ホスト名、タグの3つが一致するLXCのみを操作する。
- **待ちと比較**：待つのは状態ファイルに記録したデバイス。比較は`%t:%T`。LXCの中でコマンドを実行できないときは、再起動せずに失敗で終了する。LXCの中にデバイスがないときは、番号の違いとして再起動する。
- **多重の実行**：oneshotは、実行中の開始の要求が同じジョブにまとまるので、排他の仕組みは作らない。短時間に何回も開始しても失敗しないように、`StartLimitIntervalSec=0`を指定する。
- **配置**：デバイスの受け渡しのあと、LXCの中の受信の段の前に配置する（受信の段で停止しても、起動の順序の備えが残る）。ファイルは内容が変わったときのみ書き、そのときのみ`daemon-reload`と`enable`を実行する。
- **アンインストール**：LXCを残したときは、`host.env`も残す（次の用意で同じLXCを使用する。削除すると、同じデバイスを持つ2つ目のLXCを作成してしまう）。サービスと規則は削除する。実機とLXCの中では質問せずに削除し、`compose.local.yml`もデータの置き場もなければ何もしない（Miruneのマシンで実行しても、Miruneのイメージを削除しないように）。

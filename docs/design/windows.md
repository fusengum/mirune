# Windowsで動かす（調査と設計）

Miruneの本体（録画サーバーと変換ワーカー）をWindowsのマシンにも導入できるようにする（要件「OS」の節と「v2以降」8）ための調査と設計である。画面の待ち受けはLANの`8730`（`MIRUNE_HTTP_ADDRESS`・`MIRUNE_HTTP_PORT`）で、tailscale serveは任意の経路とし、利用者のヘッダーは読み取らない（`plain-server.md`）。WSL2（NAT）では、`0.0.0.0:8730`で待ち受けても、到達するのはWindowsの`localhost`のみで、LANのほかの端末には到達しない（portproxyなどは未確認で、インストーラーに組み込んでいない。§3.6）。

調査は公開資料（Microsoft Learn、各プロジェクトのREADME・CHANGELOG・ソース・Issue、Tailscale・Docker・NVIDIA・Redisの公式資料）で行い、出典を各項に記載した。資料で確認できなかったことは**未確認**と記載し、§9の検証項目に移した。一次資料で確認したものには（一次）、第三者の報告のみのものには（報告）と印を付ける。

## 0. 結論

Windowsの録画サーバーは「チューナーPCがあれば使える」構成として扱う。復号はチューナーPCで行うので、Windowsにはカードリーダーを接続せず、usbipd-winも使わない（`tuner-pc-decode.md` §6）。画面のインストーラーは、チューナーPCが要ることを示す手順「チューナーPC」を表示し（選択する項目はない）、WSLの`install.sh`には`CARD_READER=no`を渡す。最後の案内で、チューナーPCのURLを初期設定の手順2で登録するよう示す。以前のバージョンでWSLに渡したカードリーダーは、再インストールのときにWindowsに戻し（`usbipd detach`、Miruneが`bind`したものは`unbind`）、`state.json`の記録を消す。

残る難しさ：チューナーPCが別に1台要る。録画のディスクはVHDXか`wsl --mount`。変換はNVIDIAのみ。ログオンなしの起動は保証しない（§5）。チューナーPCから8波（約140Mbps）をNAT越しに受けてドロップしないかは未確認（§9の7）。

1. **おすすめは「WSL2の中のDocker Engineで、いまのcomposeをそのまま動かす」**（方式A）。Mirune本体のコンテナ（mirakc A/B、web、worker、Postgres、Redis）とインストーラー（POSIX sh）はWSL2のUbuntuでそのまま動作する見込みで、Windows専用に書き直す部分は「Windows側の下ごしらえ」（WSL2とDocker Engineのインストール、常時稼働の設定、ディスクのマウント、Tailscale）を行うPowerShellのブートストラップのみになる。
2. **Windowsで直に動かす（方式C）は、録画サーバーには取れない**。中核のmirakcがLinux専用（`fallocate64`、Unixシグナル、Unixソケットの資格情報）で、Mirakurunも4.0.0でWin32対応を完全に削除した。方式Cが成り立つのは**変換ワーカーだけ**（tsreplace・NVEncC・QSVEncC・VCEEncC・ffmpeg・Node・PostgresクライアントにWindows版がある）で、配置パターン5「変換マシンを追加」のWindows版として、あとで追加できる。
3. **チューナーが最大の制約**。WSL2にPCIeのデバイスは渡せない（PT3は不可）。USBのチューナーはusbipd-winで渡せるが、ドライバ（px4_drv）をWSL2のカーネルに組み込み、ファームウェアをカーネル側で読み込ませる必要があり、成功例が見つからない（DVBのUSBチューナーは失敗の報告がある）。**当面のWindows本体は「チューナーは別のLinuxのチューナーPC（配置パターン2・6）から取る」構成に限る**のが現実的である。
4. **Windows側のチューナー（BonDriver）から全録のストリームを取る経路（方式B）は、HTTPで出す道具がない**。BonDriverProxyEx＋Linuxクライアント、EDCBのTCP送信（ヘッダなしのポート22000〜22999）、TSTaskのTCP/UDP送信のように「TSを標準出力に出せる」経路はあるので、mirakcの受信コマンドに組み込むこと自体は可能である。ただし優先度ヘッダ・台数の検証・復号の置き場所が現在の設計（curl＋`X-Mirakurun-Priority`）と合わないため、**別の「受信元の種類」として後から足す**位置づけにし、方式Aのあとに回す（§10）。
5. **動くはずだが実機で確かめるべきこと**：NVENC（tsreplace＋NVEncCがWSL2で動作した報告はある。NVIDIAの公式な記述はない）、`wsl --mount`したHDDへの連続書き込み、tailscale serve（Windows側）からWSL2の127.0.0.1:8730への到達、ログオンなしの起動。QSVとAMDはWSL2では使用できない（Mesaのd3d12 VA-APIのみ）。

## 1. 前提と範囲

- 「Windowsで動かす」の対象は要件どおり**録画サーバーと変換ワーカー**。チューナーPC側のWindows（パターン3のEDCB）は、従来どおり対象外で、変更しない。
- Windows 11（22H2以降、x64）を前提にする。Windows 10は、WSLのStore版で機能の多くを使用できるが、`vmIdleTimeout`・`[boot]`・ミラーモードなどWindows 11限定の設定が多く（出典 §3.7）、対象にしない。
- 動作する形は1つ（§4）。方式BとCは「将来足す形」として設計の方向のみを示す。
- 当初の要件「OS」の「Windowsの録画サーバー（WSL2を含む）は対象外。WSL2ではチューナーとQSVを安定して使えない」は、本調査でも**チューナー（PCIe不可・USB未証明）とQSV（不可）については裏づけられた**。変化したのは、NVENCと、チューナーを別マシンに配置する構成なら成り立つ、という2点である。

## 2. 方式の候補と比較

| 観点 | A. WSL2＋Docker Engine（おすすめ） | B. 録画サーバーはWSL2、チューナーはWindows側 | C. Windowsで直に動かす | （参考）D. Hyper-VのLinux VM |
| --- | --- | --- | --- | --- |
| Miruneのコンテナ | そのまま動作する見込み（Linuxのコンテナ） | Aと同じ | mirakcが動作しない（§3.1）。変換ワーカーのみ可 | そのまま動作する（通常のLinux） |
| インストーラー | 現在の`install.sh`をWSL2の中で実行。Windows側にPowerShellのブートストラップを追加する | Aと同じ ＋Windows側のチューナー配信の設定 | 全部PowerShellで書き直し（Postgres・Redis互換・Node・ツールのインストール、サービス化） | 現在の`install.sh`がそのまま |
| チューナー（PCIe：PT3） | 不可（§3.2） | Windows側のBonDriverで使用できる。配信の経路が別途必要 | 可（BonDriver）。ただしmirakcが動作しないため全録に使用できない | 不可（クライアントHyper-VにDDAはない。未確認） |
| チューナー（USB：PLEX系） | usbipd-winで渡せるが、px4_drvのカーネル組み込みとファームウェアの問題で成功例なし（§3.2） | Windows側でpx4_drvのWinUSB版 ＋BonDriver | 同左 | USB/IPで渡す形は同じ問題 |
| チューナーを別のLinux機に置く（パターン2・6） | **可**。現在の経路（curl）のまま | 可 | 全録はできない | 可 |
| B-CASカードリーダー | 使わない（復号はチューナーPC。§0） | Windows側で復号して`decoded: true`にする方法もある | WinSCardで可 | USB/IPで渡す（未確認） |
| NVENC | 動作した報告あり（tsreplace＋NVEncC、2026-10）。公式の記述なし | 同左 | 可（Windows版NVEncC） | 不可の見込み（LinuxゲストへのGPU-Pは未確認） |
| QSV / AMD | 不可（Mesa d3d12のVA-APIのみ） | 同左 | 可（Windows版QSVEncC・VCEEncC） | 不可の見込み |
| 録画の置き場 | `wsl --mount`したext4のHDD（起動ごとにマウントし直す）。vhdxは1TB上限、`/mnt/c`は遅い | 同左 | NTFSに直接 | VMにVHDXか物理ディスク |
| ネットワーク・Tailscale | TailscaleはWindows側。`tailscale serve` → WSL2の127.0.0.1:8730（NATのローカルホスト転送かミラーモード。未確認） | 同左 | Windows側で完結 | VMの中にTailscale |
| 常時稼働 | アイドル停止の無効化、ログオンなしの起動は非公式（§3.7） | 同左 | Windowsサービスにすれば素直 | Hyper-VのVMは自動起動できる |
| 作る量 | 小（ブートストラップ ＋ インストーラーのWSL対応） | 中（＋ 受信元の種類の追加、Windows側の配信の手順） | 大（録画サーバーは不可能） | 小（Mirune側の変更なし。ただしNVENCを使用できない） |

Dは「Windows機にLinuxのVMを立てて、いまのLinux版をそのまま入れる」案で、Mirune側に変更がなく最も素直だが、NVENCを使用できない見込みのため変換ができず、要件を満たさない。GPUを使用しない録画サーバー（パターン5で変換を別のLinux機に任せる）なら成り立つ。本書では採用しないが（§10）。

## 3. 調査の結果（出典つき）

### 3.1 部品のWindowsでの動作

| 部品 | Windows直（方式C） | WSL2（方式A・B） | 出典 |
| --- | --- | --- | --- |
| mirakc（タイムシフト録画） | **不可**。`mirakc-core/src/config.rs`がリングファイルの確保に`libc::fallocate64`を使用する（4箇所）。`mirakc/src/serve.rs`と`rebuild_timeshift.rs`が`tokio::signal::unix`、`web/peer_info.rs`が`tokio::net::unix::UCred`。CIはLinuxとmacOS（「macOSは非公式」の注記）のみで、Windowsのターゲットはない。Dockerイメージもlinux/amd64・arm64・386・arm/v7のみ（一次：mainブランチのソースを確認） | 可（Linuxのコンテナ） | https://github.com/mirakc/mirakc 、Docker Hub `mirakc/mirakc` |
| Mirakurun | **不可**。`package.json`の`os`は`["linux","darwin"]`。CHANGELOG：3.9.0-rc.4（2023-04-09）でWin32対応を非推奨、4.0.0-beta.7（2025-03-14）で「Win32: Completely removed support」（一次） | 可 | https://github.com/Chinachu/Mirakurun/blob/master/CHANGELOG.md |
| Node.js 22 LTS | 可（msi・zip） | 可 | https://nodejs.org/dist/ |
| PostgreSQL 16 | 可（EDBのインストーラー。x86-64） | 可 | https://www.enterprisedb.com/downloads/postgres-postgresql-downloads |
| Redis | **Redis自身のWindows版はない**。redis.ioは「Memurai（RedisのWindows互換パートナー）」か「WSL2の中のRedis」を案内する（一次）。Memuraiの無償版は10日で再起動が必要で本番向けでない（一次：Memuraiのサイト）。BullMQはRedis 6.2以降、またはValkey・Dragonflyを対象にし、Memuraiへの言及はない（一次） | 可（コンテナ） | https://redis.io/docs/latest/operate/oss_and_stack/install/archive/install-redis/install-redis-on-windows/ 、https://docs.bullmq.io/guide/redis-tm-compatibility |
| tsreplace 0.22 | 可（Windows 10/11 x86/x64） | 可（deb） | https://github.com/rigaya/tsreplace |
| NVEncC / QSVEncC / VCEEncC | 可（Windows 10/11） | NVEncCは可（§3.4）。QSVEncC・VCEEncCは不可 | https://github.com/rigaya/NVEnc 、QSVEnc、VCEEnc |
| ffmpeg | 可（gyan.devのビルドはnvenc・libvpl（QSV）・amfを含む） | 可 | https://www.gyan.dev/ffmpeg/builds/ |
| B-CASの復号（libaribb25） | 可（`libaribb25_v0.2.10_windows.zip`に`arib-b25-stream-test.exe`・`B25Decoder.dll`。WinSCardを使用する） | 可（deb＋pcscd） | https://github.com/tsukumijima/libaribb25/releases |
| PC/SC | WinSCardがOSに組み込み | pcscd＋libccid（コンテナ内。`skeleton.md` R4） | https://learn.microsoft.com/en-us/windows/win32/api/winscard/ |

MirakurunのWindows版として、コミュニティのフォーク（4.xにWindows起動のスクリプトを追加したもの）が1つ見つかったが、READMEに「開発ブランチで正常な動作は保証しない」とあり、APIも本家と異なるとされる（一次：そのフォークのREADME）。Miruneの前提にはしない。

### 3.2 チューナー

**PCIe（PT3など）**：WSL2はGPUを準仮想化（`/dev/dxg`）で提供するのみで、PCIeのデバイスを渡す仕組み（DDA）はない。要望のIssue（microsoft/WSL #5492）は2020-06から開いたままで、Microsoftの約束はない（一次）。→ **不可**。
- https://github.com/microsoft/WSL/issues/5492 、https://learn.microsoft.com/en-us/windows/wsl/wsl-config（`[gpu] enabled`：「para-virtualization」）

**USB（PLEX PX-W3U4 / Q3U4 / MLT系）**：usbipd-winでUSBのデバイスをWSL2に渡せる（Microsoft Learn「Connect USB devices」。Windows 11 build 22000以降、WSLカーネル5.10.60.1以降。「USBの接続はWSLに標準では備わっていない」「WSLに渡している間はWindowsから使えない」。一次）。共有（`usbipd bind`）は再起動後も残るが、接続（`usbipd attach --wsl`）は再起動のたびに再実行が必要で、`--auto-attach`は前面で実行し続けるプロセスである（一次：usbipd-winのREADMEとReleases）。アイソクロナス転送はv1.1.0から対応（一次）。
- 問題は**ドライバ**：px4_drvはカーネルモジュールで、ファームウェア（it930x）をカーネルが読み込む。usbipd-winのWikiは「標準のWSL2カーネルにないデバイス種別はカーネルを自分で組む」とし（一次）、DVBのUSBチューナーを渡した報告（usbipd-win #467、2022、開いたまま）は、カーネルを再ビルドしても「firmware download failed -11」で停止し、同じ機器がHyper-VのUbuntuでは動作した、という結末である（一次：Issue。同じ作者の #390は、ファームウェアは配布物の`/lib/firmware`ではなくカーネル側（隠れたVMのルート）から読み込まれるため難しい、と説明する）。px4_drvのREADME・IssueにWSLへの言及はない（一次：なし）。→ **成功例なし。未確認のまま。本体のWindows対応の前提には置かない**（§9の検証項目に残す）。
- https://learn.microsoft.com/en-us/windows/wsl/connect-usb 、https://github.com/dorssel/usbipd-win 、https://github.com/dorssel/usbipd-win/wiki/WSL-support 、https://github.com/dorssel/usbipd-win/issues/467 、https://github.com/dorssel/usbipd-win/issues/390 、https://github.com/tsukumijima/px4_drv

**Windows側のドライバ（BonDriver）からTSをネットワークに出す既存の手段**（方式Bの材料）：

| 手段 | 形 | Linux側の受け口 | 復号 | 評価 |
| --- | --- | --- | --- | --- |
| Mirakurun（Windows版） | HTTP（Mirakurun互換） | 現在のcurlがそのまま使用できる | arib-b25 | **本家は4.0.0でWin32を廃止**。フォークは開発版（§3.1） |
| BonDriverProxyEx（Windows） ＋BonDriverProxy_Linuxのクライアント | 独自のTCP。Linux側に`BonDriver_Proxy.so`と、BonDriverを開いて`SetChannel`し**TSを標準出力に書く`sample`** がある（`-o`を省略するとstdout。一次：`sample.cpp`） | mirakcの`tuners[].command`に`sample -b BonDriver_Proxy.so -s <space> -c <ch>`の形で指定できる（mirakcは「TSをstdoutに出すコマンド」なら何でもよい。一次：mirakc `docs/config.md`） | Windows側（BonDriverのB25は含まない。別途） | **最有力**。ただしHTTPでないので`X-Mirakurun-Priority`も`/api/tuners`の読み取り（台数・復号の検出）もない。space／channel番号はBonDriverのチャンネル空間で、mirakcの`channel_type`／`channel`との対応表が必要 |
| EDCB（xtne6f版）のNetworkTV（TCP送信） | EDCBが**クライアントとして接続**しに来る。ポートが22000〜22999かビット0x10000で8バイトのヘッダなしの生TS（一次：`SendTSTCPMain.cpp`） | Linux側で`nc -l`などで待ち受けるコマンド。チャンネルの切り替えはEDCBのTCP制御API（4510）で`openViewStream`のような操作が必要（KonomiTVが使用している。一次：KonomiTVのソース） | EDCB側でB25Decoder.dll | 予約録画と競合する優先度がEDCBの都合で決まる。全録に適さない |
| TSTask（Windows） | UDP／TCPの生送信（`/protocol`、`/address`、`/port`） | 待ち受け | 「CAS処理は実装されていない」（一次：TSTask.txt） | チャンネル切り替えの外部APIが弱い |
| Spinel | 独自。長く更新なし（報告） | なし | — | 採用しない |
| BonDriver_Mirakurun／BonDriver_mirakc | **逆方向**（WindowsのTVTestがLinuxのmirakcを参照する） | — | — | 対象外 |

出典：https://github.com/u-n-k-n-o-w-n/BonDriverProxy 、https://github.com/u-n-k-n-o-w-n/BonDriverProxy_Linux 、https://raw.githubusercontent.com/xtne6f/EDCB/work-plus-s/SendTSTCP/SendTSTCP/SendTSTCPMain.cpp 、https://github.com/tsukumijima/KonomiTV 、https://raw.githubusercontent.com/DBCTRADO/TSTask/master/Doc/TSTask.txt 、https://github.com/mirakc/mirakc/blob/main/docs/config.md（「上流の Mirakurun互換サーバーをチューナーとして使える」のサンプル。なお同じ節に「Mirakurun互換サーバーのカスケードは非対応」とあるが、これはカスケード（mirakcを上流のmirakcの下にぶら下げてAPIを透過させること）の話で、チューナーのコマンドとして上流を読み込むことは明示的に許可されている。現在のチューナーPCの経路（`tuner-pc.md`）はこの形で動作している）

Windows側のpx4_drv（WinUSB版）：tsukumijima氏のpx4_drvの`winusb/`にinf・BonDriver_PX4・DriverHost_PX4があり、Windows 10／11（x64）で動作確認、PX-W3U4／Q3U4／W3PE4／Q3PE4／W3PE5／Q3PE5／MLT5PE／MLT8PE／M1UR／S1URとe-BetterのDTV02系に対応、ビルド済みはDTV-Buildsから（一次：README）。要件「対応チューナー」の表の記述と一致する。

### 3.3 B-CASカードリーダー

- **usbipd-winでWSL2に渡し、コンテナ内のpcscdが使う**（方式Aの形）：Microsoft Learnはusbipdの用途の例に「スマートカードリーダーへのアクセス」を挙げる（一次）。CCIDのリーダーは標準のWSL2カーネルのUSBで十分で、ドライバはpcscd＋libccid（ユーザー空間）なので、チューナーのようなカーネルの問題はない。Fedoraのコミュニティに、usbipdで渡したリーダーをpcscdで使用する手順の投稿がある（報告。機種名なし）。Dockerのフォーラムには、コンテナ内で`pcsc_scan`が「access denied」になった報告もある（報告）。→ **動く見込みだが未確認**。Miruneのコンテナは`/dev/bus/usb`をボリュームで渡し`device_cgroup_rules`で`c 189:*`を許可しているので、起動後に`usbipd attach`しても新しいデバイスノードを参照できる。pcscd（コンテナ内、udevなし）が抜き差しを検知できるか、再起動後の`attach`の順番（コンテナより先か後か）で復号が復旧するかが検証項目である（§9）。
  - https://learn.microsoft.com/en-us/windows/wsl/connect-usb 、https://discussion.fedoraproject.org/t/howto-smartcard-passthrough-for-ssh-in-fedora-wsl/180520 、https://forums.docker.com/t/using-gemalto-prox-du-smart-card-reader/151223
- **WindowsのWinSCardをWSL2から直接使う橋はない**。Microsoftの資料にある経路はusbipdのみで、WSLのIssue（#1521、#2568、#10581）もusbipdかカーネル設定で解決している（一次：資料に橋の記述がない、という形の確認）。
- **カードのネットワーク共有**（BonCasLink系）：Windows側をサーバー（BonCasServer、またはLinux／macOS／Windowsで動作するBonCasRelay）にし、クライアントがTCPでカードにアクセスする方式。Linuxのpcscdの下にぶら下げる形のクライアント（libpcscliteの差し替え）は見つからず、使用できるのはBonCasLinkに対応したアプリケーション側のクライアントのみである（未確認：既製のLinuxクライアントの有無）。**要件の「ネットワーク越しにカードを共有する方式は使わない」方針と合わない**ので採用しない。方式BでWindows側に復号を集約する（EDCBやBonRecTestのB25Decoder.dll）場合は、カードはWindows側にあり、Miruneには`decoded: true`の上流として認識される（要件のパターン4と同じ扱い）。
  - https://github.com/stuayu/BonCasRelay 、https://github.com/walkure/bcs-perl

### 3.4 HWエンコーダー

- **NVENC**：NVIDIAの「CUDA on WSL User Guide」は、サポートしない機能としてUnified Memoryなどを挙げるが、NVENC／NVDECには触れていない（一次：言及なし）。実績として、microsoft/WSL #6357では2021年のドライバ470系で`libnvidia-encode.so.1`が`C:\Windows\System32\lxss\lib`に配置されffmpegの`h264_nvenc`が動作した報告（報告）、rigaya/NVEnc #807（2026-10）では**WSL2（Ubuntu 26.04、カーネル6.18、RTX 4070 Ti、ドライバ617.14）で`tsreplace -e nvencc`が動き、問題はログに`cat: /proc/<pid>/io`のエラーが出るだけ**で、NVEnc 9.38で修正された（一次：Issue。作者が修正）。→ **Miruneの変換の経路そのもの（tsreplace＋NVEncC）がWSL2で動く報告がある。公式の記述はないので、実機で確かめる**。NVEncCは9.38以降を使用する（現在のイメージは9.40）。
  - Dockerからの利用：NVIDIAの同ガイドは「Docker CLIまたはDocker Desktopと最新のNVIDIA Container Toolkitで使える。`--gpus all`のみ」とする（一次）。Docker DesktopのGPUはNVIDIAのみ・WSL2バックエンドのみ（一次：Docker docs）。現在のcompose（`driver: nvidia, count: all, capabilities: [gpu]`）と`NVIDIA_DRIVER_CAPABILITIES=compute,video,utility`はそのまま使用できる見込みである。
  - **注意**：WSL2ではGPUは`/dev/dxg`として認識され、`/dev/nvidiactl`はない。Miruneの`apps/worker/src/roles/streamer/encoder-choice.ts`は、`/dev/nvidiactl`か`/dev/dxg`のどちらかがあればNVENCと判定する（§6）。
  - **NVDEC**：DeepStreamのWSL2の事例で機種により失敗の報告（報告）。Miruneの変換はNVEncCの既定（`--avhw`、失敗時は`--avsw`に切り替える仕組みが`jobs/convert.ts`にある）なので、NVDECを使用できなくても変換は成功する。再生のトランスコード（ffmpeg）はデコードをCPUで行う前提で問題ない（未確認：現在の`transcode.ts`の引数）。
  - https://docs.nvidia.com/cuda/wsl-user-guide/index.html 、https://github.com/microsoft/WSL/issues/6357 、https://github.com/rigaya/NVEnc/issues/807 、https://docs.docker.com/desktop/features/gpu/
- **QSV（Intel）・AMD**：WSL2のGPUはD3D12の準仮想化で、IntelのiHDドライバ（libmfx／oneVPL）もAMDのAMFも使用できない。Microsoftが提供しているのは**Mesaのd3d12 VA-APIドライバ**（`LIBVA_DRIVER_NAME=d3d12`。H.264／HEVCのデコードとエンコード、VP9／AV1はデコードのみ。Intel 11世代以降・AMD RX 5000以降・NVIDIA GTX 10以降）で、ffmpegの`hevc_vaapi`は動作するがQSVEncC・VCEEncCは動作しない（一次：Microsoft DevBlogs 2023-02）。コンテナでの実績は不安定（Plex・Jellyfinのフォーラムの報告）。→ **MVPの後に予定しているQSV／AMDの対応は、WindowsではWSL2の中では提供しない**。方式Cの変換ワーカー（Windows版QSVEncC／VCEEncC）なら使用できる。
  - https://devblogs.microsoft.com/commandline/d3d12-gpu-video-acceleration-in-the-windows-subsystem-for-linux-now-available/

### 3.5 録画の置き場

| 置き場 | 向き不向き | 出典 |
| --- | --- | --- |
| WSL2のext4（`ext4.vhdx`） | 既定の上限1TB（`defaultVhdSize`。WSL 0.58以前は512GB／256GB）。動的に拡大し、自動では縮小しない（`sparseVhd`は実験的で、2.5系では「データ破損の恐れ」で`--allow-unsafe`が必要だった）。拡張は`wsl --manage <distro> --resize`。→ **DB・Docker・作業領域には向くが、全録の置き場（地デジ8chで2日分2.9TB）には使わない** | https://learn.microsoft.com/en-us/windows/wsl/disk-space 、https://learn.microsoft.com/en-us/windows/wsl/wsl-config 、https://github.com/microsoft/WSL/issues/13075 |
| WindowsのNTFS（`/mnt/c`などの9P／DrvFs） | Microsoftが「OSをまたぐファイル操作は勧めない。速いのはWSLのファイルシステム」と明記（一次）。実測の報告では順次書き込みでext4の1/7程度、小さい書き込みは桁違いに遅い（報告）。全録1局17Mbpsの帯域は十分でも、HLSの断片や`statfs`・renameの多い処理が遅くなる。→ **使わない** | https://learn.microsoft.com/en-us/windows/wsl/filesystems |
| `wsl --mount`した物理ディスク（ext4） | Windows 11かStore版のWSL、管理者権限が必要。**ディスク全体**がWSLに渡り（`--partition`を指定しても）、渡している間はWindowsから参照できない。Windowsの起動ディスクと使用中のディスクは不可。USB接続のディスクやカードリーダーは非対応。マウント先は`/mnt/wsl/<name>`。**再起動で外れる**ので、起動時のタスクで`wsl --mount`を再実行する（WSLの開発者も「自動起動の項目で実現する」と回答。一次：Issue #6073） | https://learn.microsoft.com/en-us/windows/wsl/wsl2-mount-disk 、https://github.com/microsoft/WSL/issues/6073 |
| `wsl --mount --vhd` | NTFSのディスク上のVHDXをext4として渡せる（Store版）。Windowsと同じ物理ディスクを共有したいときの代案。容量はVHDXの最大サイズで決まる | 同上 |

連続書き込みの性能（17MB/秒の全録 ＋ 変換・再生の読み出し）を`wsl --mount`のディスクで実測した公開の報告は見つからなかった（未確認）。VMの中のext4は原理上ほぼネイティブで、`fio`で確認する（§9）。

→ **設計**：全録のリング（`MIRUNE_RING_ROOT`）と変換版（`MIRUNE_ARCHIVE_ROOT`）は`wsl --mount`した専用のHDD（ext4）に配置する。DB・Redis・Dockerのイメージ・作業領域はext4.vhdx（SSD上）に配置する。これは要件「ストレージ」の割り当て（DBとDockerはSSD、録画はHDD）と同じで、Windowsでも変わらない。

→ インストーラーの既定は、ディスクの中身を消したくない利用者のために、**今あるドライブ（NTFSかReFS）の上にVHDXを作り、`wsl --mount --vhd`でext4として渡す**形にした（ドライブの中身を削除しない）。専用のディスクを丸ごと渡す形（`wsl --mount`の物理ディスク）は2つ目の選択肢とし、「録画に一番向いている」と添える。VHDXは可変の大きさ（diskpartの`type=expandable`）で、最大の大きさの既定はドライブの空きの8割（Windowsのドライブでは、さらに64 GBを残す）。可変のVHDXは、配置したドライブの空きがなくなると拡大できず、ext4への書き込みが失敗する。Miruneの自動削除はext4の中の空きしか確認しないため、2割を残すのは、ほかのファイルの分である。`-Check`は、ドライブの空きがVHDXのこれから大きくなる分より少なければ「確認」を表示する。HDDかSSDかは`Get-PhysicalDisk`の`MediaType`で判別し、一覧に表示するのみで選択方法は制限しない（同じドライブのほかのファイルと読み書きを共有する点は、画面に1行で記載する）。

### 3.6 ネットワーク

- **TailscaleはWindows側に置く**。TailscaleのKBは「Windowsホストでだけ動かし、WSL2の中では動かさないことを勧める」（WSL2のMTU 1280の問題と、両方で動作させると入れ子になってWSL2の通信が失敗する）（一次）。
  - https://tailscale.com/kb/1295/install-windows-wsl2
- **`tailscale serve`** はWindowsのCLIでも使用できる（コマンドリファレンスに記載され、KBに「Windowsでは管理者のコンソールで」とある。一次）。プロキシ先は`http://127.0.0.1:<port>`のみ（一次）。利用者ヘッダ（`Tailscale-User-Login`・`Tailscale-User-Name`）はserveの仕様として記載されており、OSによる区別の記述はない（一次。**Windowsのクライアントで同じかは未確認**）。
  - https://tailscale.com/kb/1312/serve 、https://tailscale.com/kb/1242/tailscale-serve 、https://tailscale.com/kb/1080/cli
- **Windowsの127.0.0.1からWSL2の127.0.0.1:8730に届くか**：NATモード（既定）では`localhostForwarding`（既定true）で「WSL2の中でワイルドカードかローカルホストに束ねたポートが、ホストの`localhost:port`から届く」（一次）。ミラーモード（Windows 11 22H2以降、`networkingMode=mirrored`）では「ホストとWSL2が127.0.0.1で互いにつながる」（一次。ただし2026-04に一部の環境でWSL→ホストの127.0.0.1に接続できないIssueが開いている。報告）。いずれも **`tailscale serve`がWindows側で127.0.0.1:8730に接続する経路として成り立つ見込みで、未確認**（§9）。
  - https://learn.microsoft.com/en-us/windows/wsl/networking 、https://learn.microsoft.com/en-us/windows/wsl/wsl-config 、https://github.com/microsoft/WSL/issues/40343
- **composeの`${MIRUNE_HTTP_ADDRESS:-0.0.0.0}:${MIRUNE_HTTP_PORT:-8730}:3000`**は、WSL2の中では「WSL2のVMのすべてのアドレス」にバインドする。Docker EngineをWSL2のdistroの中で動作させるので、ホスト（WSL2のVM）の127.0.0.1が上の転送の対象になる。Docker Desktopの場合はまた別のdistro（`docker-desktop`）で動作するため、挙動が異なる（§3.8）。
- **チューナーPC（Linux、別マシン）からの受信**：WSL2の中のmirakc AがLANのMirakurunにcurlで接続する方向なので、NATでもミラーでも到達する。地デジ8波で約140Mbpsの受信がWSL2の仮想NIC（NAT）を通る。帯域の実測は未確認（§9）。LANからWSL2の中に**入ってくる**通信（EDCBをmirakc Bに接続するD6のような用途）は、NATでは`netsh portproxy`、ミラーではHyper-Vのファイアウォールの許可が必要である（一次）。
- **待ち受けと届く範囲**：NAT（既定）では、WSL2の中で`0.0.0.0:8730`にバインドしても、到達するのはWindows側の`localhost`のみで、LANのほかの端末には到達しない（`localhostForwarding`の対象はWindowsのループバックのみ）。LANから到達させるには、Windows側の`netsh interface portproxy`とファイアウォールの許可、またはミラーモードとHyper-Vのファイアウォールの許可が必要である。どちらも実機で確認していないため、インストーラーには組み込まない（`plain-server.md` §10.2）。ミラーモードの`hostAddressLoopback=true`は、LANのアドレスでも到達可能になるため、引き続き有効にしない。

### 3.7 常時稼働

| 課題 | 分かったこと | 設計への反映 | 出典 |
| --- | --- | --- | --- |
| WSL2のアイドル停止 | `.wslconfig`の`[wsl2] vmIdleTimeout`（既定60000ms、Windows 11のみ）と`[general] instanceIdleTimeout`（既定15000ms、-1で無効）。WSLの開発者は「サービスを動かし続けるには両方を -1に」と回答（一次） | ブートストラップが両方を -1にする | https://learn.microsoft.com/en-us/windows/wsl/wsl-config 、https://github.com/microsoft/WSL/issues/13291 |
| ログオンなしの起動 | WSLのVMは利用者が起動したときに開始する。Store版の既知の問題として「セッション0（サービス、SSH）からは起動しない」（一次：Microsoftのブログ）。タスクスケジューラの「スタートアップ時」で`wsl.exe`を起動する方法は、修正されたという声と失敗の報告が混在し、Microsoftの公式な手順はない（報告） | **「ログオンなしで動く」は保証しない**。自動ログオン（＋ロック）か「ログオン時に起動」を既定の手順にし、スタートアップ時のタスクは検証項目にする（§9） | https://devblogs.microsoft.com/commandline/the-windows-subsystem-for-linux-in-the-microsoft-store-is-now-generally-available-on-windows-10-and-11/ 、https://github.com/microsoft/WSL/issues/8835 、https://github.com/microsoft/WSL/discussions/14261 |
| Windows Updateの再起動 | アクティブ時間は最大18時間。「ログオン中は自動で再起動しない」のポリシーはあるがMicrosoft自身が「説明どおりには動かない」とし、Homeにはグループポリシーがない（レジストリの`NoAutoRebootWithLoggedOnUsers`は使用できる）（一次） | 再起動は避けられない前提で、**再起動後に全録が自動で戻る**ことを要件にする（`wsl --mount` → `usbipd attach` → distro起動 → Docker → コンテナ、の順を1本のタスクにする）。再起動は全録の切れ目として通知する（coordinatorのhost-healthが「マシンが止まった」として扱う） | https://learn.microsoft.com/en-us/windows/deployment/update/waas-restart |
| スリープ・時計 | `powercfg`でスリープと休止を無効にする。スリープ復帰後のWSL2の時計のずれは既知（MicrosoftのIssue #10006。`hwclock -s`で修正する） | スリープは無効にする。復帰の際の`hwclock -s`のタスクは保険として追加する | https://learn.microsoft.com/en-us/windows-hardware/design/device-experiences/powercfg-command-line-options 、https://github.com/microsoft/WSL/issues/10006 |
| メモリ | `.wslconfig`の`memory`は既定でWindowsの50%。`autoMemoryReclaim=gradual`はWSLの中でDockerをサービスとして動作させると不具合を起こす、とMicrosoftが注意している（一次） | `memory`を明示（最低8GB）、`autoMemoryReclaim`は`dropCache`（既定）のまま | https://devblogs.microsoft.com/commandline/windows-subsystem-for-linux-september-2023-update/ |

### 3.8 Docker DesktopとWSL2の中のDocker Engineの比較

- Docker Desktopは「サインインしたときに起動する」設定で、ログオンなしでは動作しない（一次：Docker docs。Dockerの担当者も「Desktopでは無理。Engineなら可能」と回答。一次：docker/roadmap #515）。コンテナは`docker-desktop`という別のdistroで動作し、USBの直接の受け渡しは「サポートしない」（一次：Docker FAQ）。個人利用は無償だが、商用は条件がある（一次）。
- WSL2のdistroの中にDocker Engine（docker-ce、`docker-compose-plugin`同梱）を導入し、`[boot] systemd=true`で`docker.service`をdistroの起動と同時に起動する形なら、現在のLinux版と**同じ**になる（`live-restore`、`daemon.json`、`docker`グループ、`--device`、`/dev/bus/usb`）。Microsoft自身もコンテナの案内をDocker DesktopからWSLの仕組み（`wslc`）へ移行しつつある（一次：Microsoft Learn）。
- → **Docker Engineをdistroの中に入れる**。Docker Desktopが既に導入されている利用者には、DesktopのWSL統合をMiruneのdistroに対して**切る**よう案内する（二重の`docker`コマンドの混乱を避ける）。
  - https://docs.docker.com/desktop/settings-and-maintenance/settings/ 、https://github.com/docker/roadmap/issues/515 、https://docs.docker.com/desktop/troubleshoot-and-support/faqs/general/ 、https://learn.microsoft.com/en-us/windows/wsl/tutorials/wsl-containers

## 4. 設計（方式A）

Windows側のインストーラーとアンインストーラー（画面のウィザード）、`install.sh`のWSL2への対応、Linux版のアンインストーラーの構成は`installer.md` §13、手順書は`docs/runbook/install-windows.md`に記載する。この節の設計のうち、次の点は以下のとおりとする。

- 録画用のディスクは`wsl --mount --name`でなく **`--bare`＋distroの`/etc/fstab`（ラベル）** でマウントし、マウント先は`/srv/<ラベル>`（`/mnt/wsl/…`ではない）。物理ディスクは渡す前に`Set-Disk -IsOffline`。
- 録画用のディスクの既定は、**今あるドライブの上のVHDX**（中身を削除しない）。専用のディスクを丸ごと渡すのは2つ目の選択肢（§3.5）。
- distroの稼働の維持は`.wslconfig`のみに頼らず、**起動のタスクが`sleep infinity`のセッションを保つ**（`.wslconfig`の反映の`wsl --shutdown`は、同意を得たときのみ）。タスクはS4U・最上位の特権で、画面にウィンドウを表示しない。distroが停止すれば30秒後に再起動する。
- systemdを有効にするとinteropの登録が消失するので、復元するサービスをdistroに配置する（`tailscale.exe`をdistroから呼び出すため）。
- webのポートは`.env`の`MIRUNE_HTTP_PORT`で変更できる（既定8730。WSL2では、ほかのdistroのポートが同じに見える）。
- 構成図の`tailscale serve → 127.0.0.1:8730`の8730は、このポート。`mirune-resume.ps1`（スリープ復帰の`hwclock -s`）と`templates/`は持たない（スリープは無効にする前提で、設定の断片は`lib.ps1`が保持する）。
- カードリーダーをWSL2に渡す処理は持たない（§0）。

### 4.1 構成

```mermaid
flowchart LR
  subgraph WIN[Windows 11（ホスト）]
    TS[Tailscale<br/>tailscale serve → 127.0.0.1:8730]
    TASK[タスクスケジューラ<br/>mirune-boot：wsl --mount → distro 起動]
    PS[deploy/windows/*.ps1<br/>ブートストラップ]
    subgraph WSL[WSL2 の distro（Ubuntu）・systemd]
      DOCKER[Docker Engine ＋ compose]
      INST[deploy/install/install.sh（そのまま）]
      subgraph C[コンテナ（いまと同じ）]
        A[mirakc-a] --- W[worker（nvidia）]
        W --- WEB[web] --- PG[(postgres)] --- RD[(redis)]
      end
      VHDX[(ext4.vhdx：DB・Redis・作業・HLS)]
      HDD[(/mnt/wsl/mirune-hdd：リング・変換版・バックアップ)]
    end
  end
  TPC[チューナー PC（Linux）<br/>Mirakurun / mirakc] -->|curl（いまの経路）| A
  GPU[NVIDIA GPU] -.->|/dev/dxg（準仮想化）| W
  TS --> WEB
```

- Miruneのコンテナ、compose、`install.sh`・`update.sh`・`reset.sh`、設定の生成、DBは**変えない**。変更するのは (1) Windows側のブートストラップ、(2) `install.sh`の「WSL2の上で動いている」ときの分岐、(3) workerのGPU判定（§6）、(4) インストールの手順書、の4つ。
- 配置パターンとの対応：Windows本体は**パターン2・6（チューナーPCは別のLinux機）**が既定。パターン1（一体）は取れない（Windowsにはカードリーダーを接続しないため）。パターン3（予約はチューナーPC側のEDCB）は、チューナーPCが別のWindows機なら従来どおり。パターン5（変換マシンの追加）は、追加の変換マシンがWindowsなら方式A（WSL2のworker）か、将来の方式C（Windows直）。パターン4は非推奨のまま。

### 4.2 ファイル構成（増えるもの）

```
deploy/
├─ windows/
│  ├─ bootstrap.ps1        Windows 側の下ごしらえ（§4.3）。管理者の PowerShell で 1 本
│  ├─ lib.ps1              判定と生成の関数（bootstrap.ps1 から読む。Pester で単体テスト）
│  ├─ tasks/
│  │  ├─ mirune-boot.ps1   起動時のタスクの本体：wsl --mount → wsl -d <distro> （§4.4）
│  │  └─ mirune-resume.ps1 スリープ復帰（Kernel-Power 107）で hwclock -s（保険）
│  └─ templates/
│     ├─ wslconfig.ini     .wslconfig に足す断片（vmIdleTimeout=-1 ほか。既存の値は壊さず追記）
│     └─ wsl.conf          distro の /etc/wsl.conf（[boot] systemd=true、[automount] options、[interop] appendWindowsPath=false）
├─ install/install.sh      WSL2 の検出と分岐を足す（§4.5。POSIX sh のまま）
└─ install/lib.sh          is_wsl2()、wsl_mount_root()（/mnt/wsl の下か）、gpu 判定の WSL 分岐
docs/
├─ runbook/install-windows.md   インストールの手順書（Windows 版。Linux 版 install.md の 3 章に相当する前提の入れ方を Windows の言葉で）
└─ design/windows.md            本書
```

- テーブル・ジョブ・APIは**増やさない**。workerの`workers.capabilities`に`platform: 'linux' | 'wsl2'`（`/proc/sys/fs/binfmt_misc/WSLInterop`か`uname -r`の`microsoft`で判定）を1項目追加し、設定画面「マシンと保存先」のワーカーの行に「Windows（WSL2）」と表示する。通知の文（「カードリーダーが見つからない」「置き場が見つからない」）は既存のものを使用し、原因の候補として「Windowsを再起動した後は、USBとディスクの接続が戻るまで数分かかることがあります」をWSL2のときのみ添える（`ui-wording.md`の決まりに従う。ですます調）。
- **置き場のマウントの監視**（Linuxでも有効な小さな追加）：coordinatorのhealth（1分ごと）で`MIRUNE_RING_ROOT`・各保存先の`stat().dev`が親ディレクトリと同じ（＝マウントされていない）なら「置き場が見つかりません」の通知を出し、mirakc Aのリングの書き込み先が空のディレクトリのまま動作するのを防ぐ。WSL2では`wsl --mount`が復旧しないときにこれが有効である。NFSの保存先（NAS）でも同じ監視が役に立つ。実装は`apps/worker/src/roles/coordinator/health.ts`に判定を1つ追加するのみで、DBの変更はない。

### 4.3 ブートストラップ（`deploy/windows/bootstrap.ps1`）の流れ

管理者のPowerShellで1本実行する。既にあるものはスキップし、不足するものは導入方法を提示して停止する（Linux版の「ドライバやOSの設定は変えない」の方針は、WSLの設定ファイルについては**変える**側に倒す。WSLはMiruneのために導入する前提だからである。Windows UpdateやスリープなどOS全体の設定は**案内のみ**で変更しない）。

1. **前提の確認**：Windows 11 22H2以降（`[Environment]::OSVersion`、build 22621以降）、x64、管理者、仮想化の有効（`Get-ComputerInfo`のHyperVRequirementVirtualizationFirmwareEnabled）、空き容量。
2. **WSL**：`wsl --version`でStore版（2.x以降）かを確認する。なければ`wsl --install --no-distribution`を案内して停止する（再起動が必要）。
3. **distro**：`wsl --install -d Ubuntu-24.04 --name mirune`（名前を固定し、ほかのdistroと混在させない。`--name`を使用できるWSLのバージョンは未確認で、使用できなければ`wsl --import`で名前を付ける）。既にあれば使用する。`/etc/wsl.conf`にテンプレートを書き込み、`wsl --terminate mirune`で反映する。
4. **`.wslconfig`**：`[wsl2] vmIdleTimeout=-1`、`memory=<RAM の 50%、最低 8GB>`、`[general] instanceIdleTimeout=-1`。`networkingMode`は**既定（NAT）のまま**（§3.6。ミラーモードは検証で利点が確認できたら切り替える）。既存の`.wslconfig`は項目ごとに追記・更新し、ほかの項目は変更しない。
5. **録画のディスク**（既定は今あるドライブの上のVHDX。§3.5と§4の冒頭）：`Get-Disk`で候補（Windowsが使用していない、USBでない、システムディスクでない）を一覧に表示し、利用者に選択させる。ext4でなければ`wsl --mount <disk> --bare` → distroの中で`mkfs.ext4`（**データが消える確認を2度**取る。Linux版のresetと同じ厳しさ）。`--name mirune-hdd`でマウントし、distro側の`/mnt/wsl/mirune-hdd`を`MIRUNE_RING_ROOT`・`MIRUNE_ARCHIVE_ROOT`・`MIRUNE_BACKUP_ROOT`の親として`install.sh`に渡す（Linux版と同じ「置き場所の質問」の既定値にする）。別のディスクがないときは`--vhd`（NTFS上のVHDX。SSD 1台の試用向け）を提案する。
6. **カードリーダー**：使わない（§0。復号はチューナーPCで行う）。
7. **Tailscale**：Windows版が導入されていて`tailscale status`が成功することを確認する。`tailscale serve --bg https:443 http://127.0.0.1:8730`は、Linux版と同じく（選択したときのみ。任意）**インストーラーが実行**し（`installer.md` §0）、Windowsでは管理者のコンソールで行う。
8. **Docker Engine**：distroの中で`install.sh --check`の前提（docker-ce、compose plugin、`docker`グループ、`daemon.json`の`live-restore`、NVIDIA Container Toolkit）を、Linux版の手順書3.2・3.4のとおりに導入する。WSL2ではNVIDIAのドライバは**Windows側**のもので、distroの中にLinux用のドライバを導入してはいけない（NVIDIAのガイドの注意。一次）。Container Toolkitはdistroの中に導入する。
9. **起動タスク**（§4.4）を登録し、**`wsl -d mirune -- ./deploy/install/install.sh`** に引き渡す。以降はLinux版と同じ質問と流れ（`installer.md` §2）。

### 4.4 起動と常時稼働（`deploy/windows/tasks/mirune-boot.ps1`）

- タスクスケジューラに`Mirune boot`を登録する。トリガーは**既定で「ログオン時」**（利用者の自動ログオン ＋ 画面ロックを手順書で案内）。「スタートアップ時（セッション0）」はWSLが起動しない既知の問題があるため（§3.7）、検証（§9）で成功した環境でのみ切り替えられるオプションにする。
- タスクの中身（管理者で実行）：(1) `wsl --mount <disk> --name mirune-hdd`（既にマウント済みならスキップする）→ (2) `wsl -d mirune -- true`でdistroを起動する（systemdがdocker.serviceを起動し、`restart: unless-stopped`のコンテナが復旧する）→ (3) `tailscale serve`の状態を確認する。各段の結果は`%ProgramData%\Mirune\boot.log`に記録する。
- `mirune-resume.ps1`：イベント「Kernel-Power 107（復帰）」で`wsl -d mirune -u root -- hwclock -s`を実行する。スリープは手順書で無効にするので、保険である。
- **更新**（`self-update.sh`）と**初期化**（`reset.sh`）はdistroの中でそのまま使用する。`deploy/windows/mirune-update.cmd`はdistroの`self-update.sh`を呼ぶだけで、PowerShellでラップしない。
- **Windows側のファイルの更新**は`install-windows.cmd -Update`（`release-update.md` §11）。

### 4.5 `install.sh`のWSL2への対応（POSIX shのまま）

| いまの処理 | WSL2で起きること | 直し方 |
| --- | --- | --- |
| OSの確認（`uname -s` = Linux、x86_64） | 通る | `is_wsl2()`（`/proc/sys/fs/binfmt_misc/WSLInterop`または`uname -r`に`microsoft`）を追加し、以降の分岐と表示（「Windows（WSL2）の上で動いています」）に使用する |
| 置き場所の見分け（`lsblk`のROTA・MODEL） | ext4.vhdxは`/dev/sdX`の仮想ディスクでROTAが信頼できず、`wsl --mount`のディスクは`/mnt/wsl/<name>`に現れる | WSL2では`/mnt/wsl/`の下を「HDD（録画向き）」、それ以外を「SSD（DB向き）」とみなす。`/mnt/[a-z]`（DrvFs）を置き場に選択したら**拒む**（9Pは遅い。`findmnt -T <path> -o FSTYPE`が`9p`／`drvfs`／`virtiofs`） |
| GPU：`nvidia-smi`の有無とContainer Toolkit | WSL2では`nvidia-smi`が`/usr/lib/wsl/lib`にある（PATHには`[gpu] appendLibPath`で追加される）。`docker run --gpus all ... nvidia-smi -L`は成功する見込み | そのまま。見つからないときの案内文をWSL2用（「Windows側にNVIDIAのドライバを入れる。distroの中には入れない」）に変更する |
| GPU：`/dev/dri`があればIntelとみなす | WSL2ではd3d12の`/dev/dri/card0`が**どのGPUでも**作成されるため、Intelと誤認して`intel`変種を推奨してしまう | WSL2では`intel`変種を**選べなくする**（QSVは使用できない。§3.4） |
| チューナーの検出（`/dev/dvb`、`/dev/px4video*`） | ない（標準カーネル） | そのまま「このマシンにチューナーはありません」の情報になる。USBチューナーが将来動作したら自然に検出する |
| カードリーダーの検出（`/dev/bus/usb`）と、ホストのpcscdの確認（`systemctl`） | カードリーダーは使わない。systemd=trueなので`systemctl`は動作する | `CARD_READER=no`を渡す |
| Dockerの`live-restore`、`docker`グループ | Docker Engineなら同じ | そのまま |
| tailscaleの名前（`tailscale status --json`） | distroの中にtailscaleはない（Windows側） | WSL2では`/mnt/c/Program Files/Tailscale/tailscale.exe status --json`を試す（interopが有効なとき）。取得できなければ案内のみ |
| 動作確認（`http://127.0.0.1:8730`） | distroの中からは成功する | そのまま。加えてWindows側から`curl.exe http://127.0.0.1:8730/api/health`を試し、ローカルホスト転送が有効かどうかを表示する |

### 4.6 方式B（Windows側のチューナー）を足すとしたら

PT3などを搭載したWindows機を1台で使う場合の設計の方向。**本書の範囲では作らない**（§10）。

- `tuner_hosts.kind`に`bondriver-proxy`を追加する。URLの代わりに「ホスト:ポート」と、BonDriverのチャンネル空間（space）と物理チャンネルの対応表（`channel_map`、jsonb）を保持する。検出（`probeRemoteHost`）は使用できないので、台数と受信できる放送は利用者が入力する（要件「一覧にない機種は、種類とコマンドを手で入力する」と同じ扱い）。
- mirakcの受信コマンドはcurlでなく、自前のmirakcイメージに組み込む`BonDriverProxy_Linux`のクライアント（`sample`をMirune向けに名前を変更して同梱。GPLなのでライセンスの表示が必要——未確認：ライセンスの種類）。`tunerCommand`に`kind`の分岐を追加する。優先度ヘッダは付与できないので、台数の検証は「Miruneだけが使う」を前提にし、注意の文を表示する（`remoteHostNotices`に1種類追加する）。
- 復号：Windows側のBonDriverの経路にB25が含まれない（BonDriverProxyEx自体は復号しない）ので、復号の場所（`tuner-pc-decode.md` §2。復号はチューナーのあるマシンで行う）を、作成するときに決定する。
- 切断されたときの復旧はT6（mirakcが再録画する）のまま。クライアントがTCPの切断を検知して終了することを確認する。
- 検証の前提として、Windows側のpx4_drv（WinUSB版）＋BonDriverProxyExでPX-MLT8PEを8本同時に配信できるか、PT3のBonDriver（PT3-STなど）で同じことができるかを、先に実機で確認する必要がある（§9）。

### 4.7 方式C（Windows直の変換ワーカー）を足すとしたら

配置パターン5のWindows版。`skeleton.md` §2.4の「追加の変換マシン」（`MIRUNE_ROLES=encoder`、Redisとmirakc AのAPIと共有の保存先のみに依存）をWindowsサービスにする。本書の範囲では作成しない。

- 必要な変更（§6の「移植の時に直すもの」）：`absolutePath`（`startsWith('/')`）がWindowsのパスも受け付けるようにする、`toolchain.ts`の実行ファイル名（`NVEncC64.exe`・`tsreplace.exe`）とX_OKの判定、`/dev/nvidiactl`の判定、`statfs`のWindowsの意味（未確認）、保存先のUNCパス／SMBのマウント、`MIRUNE_UID`の扱い、サービス化（`node-windows`かNSSM）。
- パターン5の未決（D7：Redisとmirakc Aを別マシンから到達できる場所に公開する）の解決が先に必要である。

## 5. 制約（Windows本体で対応できない事項）

1. **PCIeのチューナー（PT3）をWindows本体で使えない**。別のLinux機に搭載してチューナーPCにする。
2. **USBのチューナーも、当面は使えない前提**（成功例なし。検証で動作すれば対象にする）。
3. **QSV（Intel）とAMDの変換はWSL2では使えない**。Windows本体の変換はNVIDIAのみ。QSV／AMDを使用するには、方式Cの変換ワーカー（将来）かLinux機が必要である。
4. **ログオンなしの起動は保証しない**。自動ログオン＋ロックを前提にする。
5. **Windows Updateの再起動で全録が切れる**（Linuxの計画的な再起動と同じだが、時刻をMiruneが選択できない）。アクティブ時間の設定を案内し、切れ目は通知する。
6. **録画のディスクはWSL2に専有**される（Windowsから参照できない）。1台のディスクをWindowsと共有したいならVHDX（容量はVHDXのサイズまで）。インストーラーの既定はVHDX。最大の大きさは作成時に決定し、あとから拡大する操作はMiruneにない（手動では`wsl --unmount` → diskpartの`expand vdisk` → distroの中でパーティションとext4を拡大する、の手順で可能だが、Miruneを停止する手順と、拡大した分を全録に使用する設定の見直しが必要なため、作成していない）。
7. **ミラーモードやLANからの受信は既定で使わない**。EDCBをmirakc Bに接続する形（D6）は、Windows本体では追加の設定（portproxyかファイアウォール）が必要である。
8. **カードのネットワーク共有は使わない**（要件の方針どおり）。カードはチューナーPCに接続し、チューナーPCで復号する。

## 6. 妨げの一覧（リポジトリのgrep）

### 6.1 方式Aで効く事項（Linuxでも悪くならない）

| 場所 | 中身 | 扱い |
| --- | --- | --- |
| `apps/worker/src/roles/streamer/encoder-choice.ts` | `/dev/nvidiactl`のみでNVENCを判定すると、`/dev/dxg`しかないWSL2では自動判定がソフトウェアになる | `/dev/nvidiactl`**または**`/dev/dxg`があればffmpegの`-encoders`を確認する（`compose.nvidia.yml`の`MIRUNE_STREAMER_ENCODER=nvenc`の明示は残す） |
| `deploy/install/install.sh` | `/dev/dri`があればIntelのGPUとみなす | WSL2では`intel`を選択できない（§4.5。`installer.md` §13.5） |
| `deploy/install/lib.sh`（`lsblk`のROTAでSSD／HDDを判別する） | 仮想ディスクでは信頼できない | WSL2ではルートの`/mnt/wslg/distro`を`/`に読み替え、WSLgとドライブを外し、渡したディスクをHDD扱いにする。DrvFsは拒否する。mount namespaceも確認する（§4.5） |
| `deploy/install/lib.sh`の`tailscale_dnsname` | distroの中にtailscaleがない | `tailscale.exe`を試す（§4.5）。interopの登録を戻すサービスが要る |
| `deploy/install/install.sh`の案内文（手順書3.xへの参照） | Linuxの手順のみ | WSL2では最初にWindowsの手順書を案内し、GPU・カードリーダー・ディスク・Tailscale・ポートの文をWSL2用にする |
| `apps/worker/src/roles/coordinator/health.ts` | 置き場がマウントされているかの確認 | `storage-mounts.ts`で監視する（§4.2）。コンテナの中では親ディレクトリとの比較が効かないので、システム側のディスクの印と比べ、「別のディスクとしてつながっていた」置き場だけを監視する |
| `deploy/mirakc/entrypoint.sh`のpcscd | 後から接続されたリーダーを認識しない | 状態ディレクトリの`restart-pcscd`で起動し直す（coordinatorが、暗号を解けていない録画を見つけたときに置く） |
| `deploy/compose.yml`の`platform: linux/amd64` | WSL2のx64なら同じ | そのまま（ARMのWindowsは対象外） |
| 文書 | Linux前提 | Windows版の手順書`docs/runbook/install-windows.md`を参照する |

### 6.2 移植の時に直すもの（方式C＝Windows直の変換ワーカーでのみ効く）

| 場所 | 中身 |
| --- | --- |
| `packages/shared/src/env/index.ts` 16〜17行目`absolutePath`、87・92・97・126・138・174・223行目 | `z.string().startsWith('/')`で絶対パスを判定し、既定値が`/srv/mirune/...`・`/var/lib/mirune/...`。Windowsのパス（`C:\...`）を拒否する。`path.isAbsolute`に変更する |
| `apps/worker/src/adapters/toolchain.ts` 29〜37行目 | 実行ファイル名が`tsreplace`・`nvencc`・`ffmpeg`固定。Windowsは`tsreplace.exe`・`NVEncC64.exe`。`accessSync(X_OK)`はWindowsでは意味が薄い。`MIRUNE_BIN_*`の明示で回避できるが、既定の探索をOSごとに分岐させる |
| `apps/worker/src/adapters/storage.ts`、`roles/coordinator/retention.ts` 146行目、`setup.ts` 336行目 | `statfs`の`bavail`・`bsize`。Nodeの`fs.statfs`はWindowsでも動作するが、値の意味（利用者の割り当て）は未確認 |
| `apps/worker/src/adapters/process/run.ts` 88・115行目 | **既に**`process.platform === 'win32'`を分岐している（detached、killTree）。プロセスツリーのkillはWindowsでは子のみなので、`taskkill /T`相当が必要か確認する |
| `apps/worker/src/adapters/collect-logos.ts`、`bml/decode.ts` | `mirakc-arib`はLinuxのみ（mirakcのイメージから持ち込む）。Windows直の変換ワーカーでは局ロゴを収集しない（coordinatorの処理なので、変換ワーカーのみなら不要） |
| `apps/worker/src/adapters/pg-backup.ts` | `pg_dump`・`pg_restore`。coordinatorの処理で、変換ワーカーのみなら不要 |
| `deploy/compose.yml`の`user: ${MIRUNE_UID}:${MIRUNE_GID}`、`init: true` | コンテナの話で、Windows直では使用しない。サービス化の形（NSSMなど）を別途決定する |
| `deploy/install/*.sh`、`deploy/update/*.sh`、`deploy/reset/*.sh`（POSIX sh） | Windows直では動作しない。方式Cは「変換ワーカーだけ」なので、PowerShellの小さなインストーラー（Node・ツールのインストール、サービス登録）を別途作成する |
| `packages/shared/src/mirakc/config.ts`（`/var/lib/mirakc/epg`） | コンテナ内のパスで、方式A・Bでは問題ない。方式Cはmirakcを動作させないので関係ない |
| `apps/web/src/components/settings/HostEditor.tsx` 465行目ほかの`recpt1 --device /dev/px4video0`の例文 | ローカルのチューナーのコマンドの例。Windows本体ではローカルのチューナーがないので表示されない。方式Bを実装するときに例文を分割する |

`apps/`・`packages/`のアプリのコードは、外部コマンドが`adapters/`に閉じていて、パスは環境変数から取得するので、Windows直で**根本から作り直すものはない**。妨げは上の表の範囲に収まっている。これは要件「変換ワーカーはパスや外部コマンドの呼び出しをOSに依存しない書き方にしておく」が守られている結果である。

## 7. 実装の構成

- `install.sh`のWSL2の分岐、マウントの監視、`encoder-choice`の`/dev/dxg`（§6.1）。試験は`deploy/install/install-wsl.test.ts`。
- `deploy/windows/`の画面のウィザード（WPF）とアンインストーラー。`lib.ps1`の判定と生成は、PesterとPSScriptAnalyzerを`deploy/windows/tests/check.sh`（PowerShellのコンテナ）で実行する（CIには未組み込み）。
- 手順書は`docs/runbook/install-windows.md`（前提、ディスクの選択方法、自動ログオンとロック、Windows Updateのアクティブ時間、スリープの無効化、トラブルシューティング、更新・初期化・アンインストール）。
- 方式B（Windows側のチューナー）と方式C（Windows直の変換ワーカー）は、別の設計書で扱う。

## 8. 配置パターンでの確認

| パターン | Windows本体での成り立ち |
| --- | --- |
| 1. 一体 | PCIe不可。Windows本体にはカードリーダーを接続しないため、この形は取れない |
| 2. 分離（チューナーPCは配信だけ） | **既定の形**。チューナーPCはLinux。現在のcurlの経路で変更なし。カードリーダーはチューナーPCに接続し、チューナーPCで復号する |
| 3. 分離（予約はチューナーPC側） | チューナーPCのmirakc B／EDCBは従来どおり。Windows本体はmirakc A＋ 変換 ＋web＋DB。EDCBを本体のmirakc Bに接続する形（D6）はportproxyが必要 |
| 4. 既存のMirakurunを共用 | 非推奨のまま。成り立ちは2と同じ |
| 5. 変換マシンを追加 | 追加のマシンがWindowsなら、WSL2のworker（方式A）。Windows直（方式C）は将来 |
| 6. チューナーPCが複数 | 2と同じ。複数のLANのMirakurunからWSL2のmirakc Aが受信する。帯域（8波で約140Mbps）がNATを通るので実測する |

## 9. 検証項目（実機での確認）

結果の列は、Windows 11機（NVIDIAのGPU、Docker Desktopと同居）で確認した内容である。

| # | 項目 | 合格の基準 | 結果 |
| --- | --- | --- | --- |
| 1 | WSL2（Ubuntu 24.04、systemd）＋Docker Engineで、現在の`install.sh`がそのまま成功する | 前提の確認で誤った判定（Intelの誤認など）が出ない。コンテナがすべてhealthy | **一部**。Intelの誤認はない（`/dev/dri`なし）。ポートを別のdistro（Docker Desktop）のコンテナが使用していると前提の確認で停止する（distroはネットワークnamespaceを共有する）。`lsblk`はルートのvhdxを`/mnt/wslg/distro`として表示する。セッションとsystemdのmount namespaceが別で、後からマウントした置き場をdockerdが参照できない |
| 2 | NVENC：`tsreplace -e nvencc`の変換がWSL2のコンテナ内で動作し、Linuxと同じ検証（デコードエラー0、再生時間差1秒以内）を満たす。速度（46分番組で約5.5分、R10）と比較する | 変換が成功し、速度がLinuxの7割以上 | **動くが遅い**。復号済みの素材で成功する（長さ一致、映像の復号エラーなし）。bobで約3.9倍速で、Linuxの約37%にとどまり基準に達しない |
| 3 | 再生のトランスコード（ffmpegのh264_nvenc）が動作する。`encoder-choice`の判定（§6.1の修正の前後） | 再生開始3秒以内（要件） | **通った**。最初の断片まで1.2〜1.6秒。以降は約3倍速（Linuxは約12倍）。`encoder-choice`は`MIRUNE_STREAMER_ENCODER=nvenc`の明示でnvencになった（自動判定は未確認） |
| 4 | `wsl --mount`したHDD（ext4）に2局のリング（約17MB/秒）を書き込みながら変換の読み出しを行い、ドロップが発生しない。`fio`で順次書き込みと読み出しの帯域も記録する | mirakcのドロップ0、`record-started`の遅れなし | **一部**。`--name`のマウントはdistroの再作成で消失し、復元できない（`--bare`＋fstabに変更する）。fioの順次の帯域は確認済み。2局のリングは未確認（1局のみ） |
| 5 | `tailscale serve`（Windows）→ WSL2の127.0.0.1:8730の到達 | NATの既定で到達する。到達しなければミラーモードで再試行する | **一部**。Windowsの`127.0.0.1`からWSL2のweb・mirakc-aへはNATの既定で到達する。`tailscale serve`は未確認 |
| 6 | 再起動後に、起動タスクのみで全録が復旧する（`wsl --mount` → distro → Docker → mirakc-a）。ログオン時トリガーと、スタートアップ時（セッション0）トリガーの両方を試す | ログオン後3分以内に`record-started`が出る。セッション0で動作すれば「ログオンなし」を保証する | **一部**。`wsl --terminate` → 起動で、fstabのマウント・コンテナ・録画が約12秒で復旧した。セッション0（SSH、WMI）からdistroは起動した。Windowsの再起動とタスクスケジューラは未確認。アイドル停止は`.wslconfig`の反映に`wsl --shutdown`が必要で、Docker Desktopと同居する環境では難しい |
| 7 | チューナーPC（LANのMirakurun）から8波相当（約140Mbps）をWSL2のNAT越しに受信してドロップが発生しない | ドロップ0 | **未確認**（Tailscale越しの地デジ1局のみ） |
| 8 | 対象外（復号はチューナーPCで行い、Windowsにはカードリーダーを接続しない。`tuner-pc-decode.md` §6） | — | — |
| 9 | 対象外（8と同じ理由） | — | — |
| 10 | `vmIdleTimeout=-1`・`instanceIdleTimeout=-1`で、シェルを閉じて24時間放置してもVMが停止しない | 全録が24時間継続する |
| 11 | スリープ復帰後の時計のずれ（スリープは無効にする前提だが、万一のため） | `hwclock -s`のタスクで補正される |
| 12 | （対象にする条件）USBチューナー（PLEX）をusbipdで渡し、px4_drvを組み込んだカスタムカーネル（`.wslconfig`の`kernel`）でファームウェアを読み込めるか | `/dev/px4video*`が作成され、recpt1で受信できる。できなければパターン1は不可のまま |
| 13 | （方式Bの前提）Windows側のpx4_drv（WinUSB）＋BonDriverProxyExと、Linux側の`BonDriverProxy_Linux`のクライアントで、TSが標準出力に出力され、mirakcのtuner commandとして使用できる。PT3のBonDriverでも同じか | 1局のタイムシフトを録画できる |

## 10. 決定事項

- WSL2とDocker（Docker Engine）で動作させる。チューナーはネットワーク越しに取得する形（Miruneはチューナーを直接管理しない）とする（方式A）。パターン2・6の録画サーバーのOSとしてWindowsも選択できる。
- Windows側で管理しているチューナー（EDCB、BonDriverをネットワークで配信するもの）をWSL2越しに使用できるようにすること（方式B。§4.6）は後回しにする。PCIeのチューナーはWSL2に渡せないため、使用するなら方式Bが要り、確認できる環境が整うまで作成しない（§9の13）。
- ログオンなしの起動は保証しない。
- USBのチューナーは、確認するまで「使えない」と記載する。
- Windows本体の変換はNVIDIAのみ。QSV／AMDは方式Cの変換ワーカーで扱う。

## 11. 要件との関係

- 「OS」：Windows 11のWSL2の上で、チューナーを別のLinux機から取る構成（パターン2・6）を対象にする。WSL2ではPCIeのチューナーは使えず、USBのチューナーは未確認、QSV／AMDは使えない。変換はNVIDIAのみ。
- 「対応チューナー」：WindowsのチューナーからHTTPで配信するツールはない。BonDriverProxy系かEDCBのTCP送信が候補（方式B）。
- 「v2以降」8：方式はWSL2＋Docker Engine。Windows直は変換ワーカーのみの将来項目とする。
- 「非機能要件・運用」のインストーラー：WSLの設定ファイル（`.wslconfig`、`wsl.conf`）は、OSの設定を変えない方針の例外として変更する。

## 12. 出典の一覧

- Microsoft Learn：WSLの設定 https://learn.microsoft.com/en-us/windows/wsl/wsl-config 、USBの接続 https://learn.microsoft.com/en-us/windows/wsl/connect-usb 、ディスクのマウント https://learn.microsoft.com/en-us/windows/wsl/wsl2-mount-disk 、ディスク容量 https://learn.microsoft.com/en-us/windows/wsl/disk-space 、ファイルシステム https://learn.microsoft.com/en-us/windows/wsl/filesystems 、ネットワーク https://learn.microsoft.com/en-us/windows/wsl/networking 、コンテナ https://learn.microsoft.com/en-us/windows/wsl/tutorials/wsl-containers 、Windows Updateの再起動 https://learn.microsoft.com/en-us/windows/deployment/update/waas-restart 、powercfg https://learn.microsoft.com/en-us/windows-hardware/design/device-experiences/powercfg-command-line-options 、WinSCard https://learn.microsoft.com/en-us/windows/win32/api/winscard/
- Microsoft DevBlogs：d3d12のVA-API https://devblogs.microsoft.com/commandline/d3d12-gpu-video-acceleration-in-the-windows-subsystem-for-linux-now-available/ 、Store版WSLのGA https://devblogs.microsoft.com/commandline/the-windows-subsystem-for-linux-in-the-microsoft-store-is-now-generally-available-on-windows-10-and-11/ 、2023-09の更新 https://devblogs.microsoft.com/commandline/windows-subsystem-for-linux-september-2023-update/
- microsoft/WSLのIssue：#5492（PCIパススルー）、#6073（`wsl --mount`の永続化）、#6357（NVENC）、#8835（タスクスケジューラ）、#10006（スリープ後の時計）、#13075（sparse VHD）、#13291（アイドル停止）、#40343（ミラーモードの127.0.0.1）、Discussions #14261
- NVIDIA：CUDA on WSL User Guide https://docs.nvidia.com/cuda/wsl-user-guide/index.html
- Docker：GPU https://docs.docker.com/desktop/features/gpu/ 、設定 https://docs.docker.com/desktop/settings-and-maintenance/settings/ 、FAQ https://docs.docker.com/desktop/troubleshoot-and-support/faqs/general/ 、roadmap #515 https://github.com/docker/roadmap/issues/515 、料金のFAQ https://www.docker.com/pricing/faq/
- usbipd-win：https://github.com/dorssel/usbipd-win 、Wiki「WSL support」、Issue #467・#390・#530
- Tailscale：https://tailscale.com/kb/1295/install-windows-wsl2 、https://tailscale.com/kb/1312/serve 、https://tailscale.com/kb/1242/tailscale-serve 、https://tailscale.com/kb/1080/cli
- mirakc：https://github.com/mirakc/mirakc（ソース main 4ae3625）、`docs/config.md`、Docker Hub `mirakc/mirakc`、Issue #3078
- Mirakurun：https://github.com/Chinachu/Mirakurun/blob/master/CHANGELOG.md 、`package.json`、`doc/Platforms.md`
- rigaya：https://github.com/rigaya/NVEnc/issues/807 、https://github.com/rigaya/tsreplace 、https://github.com/rigaya/NVEnc 、https://github.com/rigaya/QSVEnc 、https://github.com/rigaya/VCEEnc
- Windows側のチューナー配信：https://github.com/u-n-k-n-o-w-n/BonDriverProxy 、https://github.com/u-n-k-n-o-w-n/BonDriverProxy_Linux 、xtne6f/EDCB `SendTSTCPMain.cpp`・`Readme_Mod.txt`、https://github.com/tsukumijima/KonomiTV 、DBCTRADO/TSTask `Doc/TSTask.txt`、https://github.com/tsukumijima/px4_drv 、https://github.com/rndomhack/BonRecTest
- そのほか：redis.ioのWindowsの案内、https://docs.bullmq.io/guide/redis-tm-compatibility 、https://www.memurai.com/ 、https://github.com/tsukumijima/libaribb25/releases 、https://github.com/stuayu/BonCasRelay 、https://www.gyan.dev/ffmpeg/builds/ 、https://www.enterprisedb.com/downloads/postgres-postgresql-downloads 、https://nodejs.org/dist/
- 報告（第三者）：Fedoraのusbipd＋pcscdの手順、Dockerフォーラム（pcsc_scanのaccess denied、USB/IPとDocker Desktop）、Jellyfin・Plexのフォーラム（WSL2のHWA）、ファイルシステムの速度の比較記事、NVIDIAの開発者フォーラム（DeepStreamのWSL2）

# エンコーダーのQSV（Intel）とAMDへの対応（設計）

NVIDIA（NVENC）に加え、IntelのGPU（QSV）、AMDのGPU、ソフトウェアで変換と再生を行う。**QSVとAMDは、IntelとAMDの実機で確かめていない**。実機で未確認の選択は、既定を無難な側に設定し、コードのコメントに`shortcut: 実機で未確認、<何を確かめたら直すか>`の形で残す（検索は`grep -rn "shortcut: 実機で未確認" apps`）。

本文では、資料（rigayaのQSVEnc・VCEEnc・tsreplaceのREADMEとオプションの説明、Ubuntuのパッケージ一覧）で読んだのみの事項を「資料」、実行して確認した事項を「実測」、どちらでもない事項を**未確認**と記載する。

## 0. 結論

1. **変換**：IntelはQSVEncC、AMDはVCEEncCを、NVEncCと同じ形（tsreplaceの`-e`）で使用する。3つは同じ作者の道具で、引数がほぼ共通のため、アダプタは共通の組み立てに差分を追加する形にする。ソフトウェアはffmpegのlibx265を`-e`に渡す（§2.4）。
2. **LinuxのAMDはVA-APIで動かし、AMFは入れない**。VCEEncCはLinuxで`--backend vaapi`（Mesa）を持つ。AMFはAMDの専用ドライバーの部品がコンテナの中に必要で、Ubuntuのffmpegも`h264_amf`を持たない（実測）。
3. **再生**：ffmpegのVA-API（`h264_vaapi`／`hevc_vaapi`）をIntelとAMDで共通に使用する。Ubuntu 24.04のffmpeg 6.1.1に含まれている（実測）。
4. **イメージ**：`intel`にQSVEncCとtsreplaceなど、`amd`にVCEEncCとtsreplaceなどを入れる。渡すデバイスはどちらも`/dev/dri`。インストーラーはPCIのベンダーでIntelとAMDを判別する。
5. IntelとAMDのGPUの実機での確認は、§8の項目が残っている。

## 1. 今の作りと、変えるところ

| 場所 | 内容 |
| --- | --- |
| `adapters/encoders/types.ts` | `VideoEncoder.id`は`'nvenc' \| 'qsv' \| 'amf' \| 'software'` |
| `adapters/encoders/` | `rigaya.ts`（NVEncC・QSVEncC・VCEEncCに共通の引数の組み立て`rigayaArgs`）、道具ごとの差分（`RigayaDialect`）を持つ`nvencc.ts`・`qsvencc.ts`・`vceencc.ts`、`software.ts`、`select.ts`、`probe.ts`、`render-node.ts`、`progress.ts` |
| `adapters/toolchain.ts` | 必須は`tsreplace`、`ffmpeg`、`ffprobe`。エンコーダーの道具（`nvencc`、`qsvencc`、`vceencc`）は必須にしない。ソフトウェアはtsreplaceとffmpegのみで動作する |
| `roles/coordinator/index.ts` | 使用できるエンコーダーを`workers.capabilities`に書き込む。`flavor`はイメージの環境変数`MIRUNE_WORKER_FLAVOR`から取得する |
| `roles/encoder/index.ts` | 変換のジョブを取得するたびに、`select.ts`が設定と検出の結果から1つ選択する |
| `jobs/convert.ts` | 1回目は一括、2回目は2段階。HWで読み込めなければ`avsw`。最後に、設定が有効であればソフトウェアで変換する（§5.3） |
| `adapters/ffmpeg/transcode.ts` | `StreamEncoder`は`'nvenc' \| 'vaapi' \| 'software'` |
| `roles/streamer/encoder-choice.ts` | 再生のエンコーダーを選択する（§5.2） |
| `shared/domain/worker-settings.ts` | `readyEncodeBackends`と`readyStreamBackends`が、画面で選択できるエンコーダーの一覧。マシンごとの検出の結果でも決定する（§6） |
| `shared/db/schema`の`workers.flavor` | `nvidia`、`intel`、`amd`、`cpu` |
| `deploy/worker/Dockerfile` | §4.2 |
| `deploy/install/install.sh` | §7 |

## 2. 変換（tsreplace＋エンコーダー）

### 2.1 道具

- QSVEncC 8.38、VCEEncC 9.22を、バージョンとSHA-256でDockerfileに固定する。どちらもamd64のdebがある。QSVEncCのdebはUbuntu 20.04以降で共通、VCEEncCはUbuntu 24.04以降（資料：それぞれの`Install.en.md`）。
- tsreplaceのREADMEに、QSVEncCとffmpegを`-e`に渡す例がある（資料）。VCEEncCの例はない。**未確認**：LinuxでQSVEncC・VCEEncCをtsreplaceの`-e`に渡して動作するか。

### 2.2 引数の写し方

NVEncCの引数を左に、同じ意味の引数を右に配置する。QSVEncCとVCEEncCの列は資料に基づき、**実機で1つも動かしていない**。

| 意味 | NVEncC（実測済み） | QSVEncC | VCEEncC（Linux） |
| --- | --- | --- | --- |
| 入力 | `-i - --input-format mpegts` | 同じ（READMEの例） | 同じ見込み |
| 元のフレームレート | `--fps 30000/1001` | 渡さない（説明では`--raw`のときのみ有効） | 渡さない（同左） |
| 使用する仕組み | なし | `--backend qsv`（既定の`auto`はQSVが使用できなければVA-APIに切り替わるため、明記する） | `--backend vaapi`（必須。§3.2、§13） |
| 読み方 | 既定がavhw。予備は`--avsw` | 既定のavhw。予備は`--avsw` | `--avhw`を明記。予備は`--avsw` |
| フィールド順 | `--tff` | `--tff` | `--interlace tff` |
| インターレース解除 | `--vpp-bwdif mode=bob,order=tff`（bobは`--vpp-deinterlace bob`） | 設定がbwdifでもbob（`--vpp-deinterlace bob`。OpenCLなしで動作する） | bwdifは`--vpp-bwdif mode=bob,order=tff`、bobは`--vpp-yadif mode=bob_tff`。どちらもOpenCLが必要 |
| 時刻 | `--avsync forcecfr` | 同じ | 同じ |
| コーデック | `-c hevc` | 同じ | 同じ |
| 画質 | `--qvbr 32／36／40` | `--icq`（qvbr − 10。標準で26） | `--cqp I:P:B`（I = qvbr − 8、PはI+2、BはI+4。標準で28:30:32） |
| GOP、Bフレーム | `--gop-len 90 --bframes 0` | 同じ | 同じ |
| 解像度 | `--output-res WxH` | 同じ | 同じ |
| 出力 | `--output-format mpegts -o -` | 同じ（READMEの例） | 同じ見込み |
| 追加の指定 | `profile.extraArgs` | 渡さない | 渡さない |

- **画質3段階**：プロファイルの値は`qvbr`の1つ（画面で変更できる）。エンコーダーごとに尺度が異なるため、値は1つのまま、エンコーダーごとの差分（定数）を加算して渡す。差分は、同じ番組でNVENCのqvbr 36とビットレートが揃う値を実機で計測して決定し直す。
- **59.94fps**：bobのインターレース解除と`--avsync forcecfr`で、NVEncCと同じ形にする。
- **可変フレームレートと24コマ**（`fps_mode`の`vfr`、`film24`）：どのエンコーダーも未実装で、cfr60で変換して記録に残す。3つの道具とも`--vpp-afs`、`--vpp-kfm`、`--avsync vfr`を持つため、実装するときは共通に追加できる見込み（この設計の対象外）。
- **追加の指定**（`extraArgs`）：NVEncCの生の引数で、ほかの道具では受け付けないものがある。NVENCのときのみ付与し、ほかでは付与せずに記録に残す。画面からは編集できない項目で、同梱の設定はすべて空。

### 2.3 進み具合の行

`progress.ts`はrigayaの道具の`[12.3%] 5000 frames: 580.95 fps, …`の形と、ffmpegの`frame=  409 fps= 57 …`の形を解析する。QSVEncCとVCEEncCがNVEncCと同じ形かは**未確認**。tsreplaceの一括では、ffmpegの進み具合の行の頭に色の指定（ESC[39m）や別の行の残りが付加されるため、行頭に固定せずに解析する。

### 2.4 ソフトウェア

tsreplaceの`-e`にffmpegを渡す（実測）。

```
tsreplace -i src.ts -o out.ts -e ffmpeg -y -f mpegts -i - -copyts -start_at_zero \
  -vf bwdif=mode=send_field:parity=tff:deint=all -an -c:v libx265 -preset <速さ> -crf <値> -g 90 -bf 0 -f mpegts -
```

- 画質は`crf = qvbr − 8`（qvbr 36で28）、`-preset veryfast`。暫定値で、番組を変換してビットレートと速さを計測して決定し直す。
- インターレース解除は、`bwdif`が`bwdif=mode=send_field:parity=tff:deint=all`、`bob`が`yadif=mode=send_field:parity=tff:deint=all`。
- 実測（合成のインターレースのMPEG2、8秒、480フレーム）：HEVCの59.94fpsになり、映像と音声の開始時刻は元のまま。出力のTSから数えたフレームは数枚少ない（末尾の差の理由は**未確認**）。
- 速さは**未確認**。`encode-capacity.ts`の目安（0.8倍速）を使用し、実測が得られたら置き換える。
- `cpu`と`intel`を含むすべてのイメージにtsreplaceを入れる。

### 2.5 取らなかった形：ffmpegのHWエンコーダーを`-e`に渡す

`hevc_qsv`、`hevc_vaapi`を`-e ffmpeg`で使用すれば、QSVEncCとVCEEncCを導入せずに済む。採用しない理由：NVEncCで確認した挙動（`forcecfr`で乱れの後も停止しない、avhwとavswの切り替え、進み具合の行）をffmpegで作り直すことになる。ただし、AMDのVA-APIでOpenCLのインターレース解除が動作しないときは、AMDのみこの形（CPUのbwdif→`hwupload`→`hevc_vaapi`）にする。

## 3. 再生のトランスコード（streamer、ffmpeg）

### 3.1 手元で確かめたこと（実測。Ubuntu 24.04のffmpeg 6.1.1）

- エンコーダー：`h264_qsv`、`hevc_qsv`、`h264_vaapi`、`hevc_vaapi`がある。**`h264_amf`と`hevc_amf`はない**。
- フィルター：`deinterlace_vaapi`（`rate=field`で59.94fps）、`scale_vaapi`、`vpp_qsv`（`deinterlace`、`rate=field`）、`deinterlace_qsv`がある。
- `h264_vaapi`／`hevc_vaapi`の`-rc_mode`：CQP、CBR、VBR、ICQ、QVBR、AVBR。どれが有効かはドライバーに依存する。
- ffmpegはlibvplでビルドしてある（`--enable-libvpl`）。`hevc_qsv`の初期化には、GPUの側の実装（`libmfx-gen1.2`）が必要。
- AMDのVA-APIのドライバー（`radeonsi_drv_video.so`）は`mesa-va-drivers`に含まれる。

### 3.2 使うもの

IntelもAMDもVA-APIにする。`StreamEncoder`の`'vaapi'`が、画面の「QSV」と「AMD（VCE）」の両方に対応する。

```
-vaapi_device <renderノード> -i <入力>
-vf …,format=nv12,hwupload,deinterlace_vaapi=rate=field,scale_vaapi=…
-c:v h264_vaapi（またはhevc_vaapi -tag:v hvc1） -rc_mode VBR -g 120
```

- 復号はCPUで行い、`hwupload`でGPUに転送する（MPEG-2をVA-APIで読み込めるかがGPUによって異なるため。読み込めればCPUの負荷が下がる）。
- `-rc_mode VBR`（目標はビットレートの上限の7割）、Bフレームなし。Intel（iHD）はICQかQVBRのほうが良い可能性がある（**未確認**）。
- `deinterlace_vaapi`がそのGPUで使用できない、または画質が悪いときは、CPUの`bwdif`にする（**未確認**）。
- HEVCのfMP4のIDRの区切りは、`-idr_interval`の既定（IフレームがすべてIDR）に任せる。Safariで読み込めるかは**未確認**。
- 最初の再生の待ちを解消する準備（`cudaCacheEnv`と温めの変換）は、VA-APIでは不要な見込み（**未確認**）。

## 4. Docker（Linux）とWindows（WSL2）

### 4.1 デバイスとドライバー

| | Intel | AMD |
| --- | --- | --- |
| ホストに必要なもの | カーネルのドライバー（i915かxe）とファームウェア。ホストに追加のパッケージは不要 | カーネルのドライバー（amdgpu）とファームウェア。同左 |
| コンテナに渡すもの | `/dev/dri`、`group_add`に`video`とホストの`render`のGID（`compose.intel.yml`） | 同じ（`compose.amd.yml`） |
| コンテナに導入するもの | `intel-media-va-driver-non-free`（iHD）、`libmfx-gen1.2`（12世代以降）、`libmfx1`（8〜11世代のMedia SDK）、`intel-opencl-icd`、QSVEncC、tsreplace | `mesa-va-drivers`、`mesa-opencl-icd`、VCEEncC、tsreplace |
| 対象のGPU（資料） | QSVは8世代以降。Haswell以前はVA-APIのみ | VA-APIはGCN世代以降。AMFはRX 5000／Ryzen 5000以降 |

- **`render`のGID**：インストーラーが数値のGIDを`.env`に書き込む。
- **renderノードが複数あるマシン**（内蔵GPUと外付けのGPU）：`renderD128`が目的のGPUとは限らない。インストーラーがPCIのベンダーで判別して`MIRUNE_RENDER_NODE`に書き込み、ffmpegの`-vaapi_device`に渡す。QSVEncC・VCEEncCの`--device`にはノードを渡さず、道具が選択する（番号か名前かが**未確認**）。
- **Ubuntu 24.04のドライバーの古さ**：iHDは24.1.0、`intel-opencl-icd`は23.43。Meteor Lake以降の内蔵GPUと新しいArcがこのバージョンで動作するかは**未確認**。QSVEncの導入の説明は、Ubuntu 24.04でIntelの配布元（aptのリポジトリ）を追加する手順になっている。
- **GPUを見失う件**（daemon-reload）：NVIDIAで発生するのは、ツールキットがDockerの管理外でデバイスの許可を追加するためである。`/dev/dri`はcomposeの`devices`に記述してあるため発生しない見込み（**未確認**）。`gpu-lost.ts`が判別するのはCUDAの文のみで、VA-APIとQSVの「デバイスを開けない」の文は実機で採取して追加する。

### 4.2 イメージ

| 変種 | 入れるもの | compose |
| --- | --- | --- |
| `nvidia` | NVEncC、tsreplaceなど | `compose.nvidia.yml` |
| `intel` | ffmpeg、iHD、tsreplace、QSVEncC、`libmfx-gen1.2`、`libmfx1`、`intel-opencl-icd`、`vainfo` | `compose.intel.yml` |
| `amd` | ffmpeg、tsreplace、VCEEncC、`mesa-va-drivers`、`mesa-opencl-icd`、`vainfo` | `compose.amd.yml` |
| `cpu` | ffmpeg、tsreplaceなど | なし |

4つとも、共通の部分（Node、mirakc-arib、CMの道具、アプリ）は同じ段から持ち込む。CIの`worker-image`の一覧に4つを含める。

### 4.3 LinuxのAMD：AMFは要るか

不要とする。

- VCEEncCはLinuxで`--backend <auto|amf|vaapi>`を持ち、`auto`はAMFが使用できなければVA-APIに切り替わる。VA-APIでは、対応していない指定は警告を出力して無視され、AMFのフィルターと`--ssim`などは使用できない（資料）。
- AMFを使用するには、AMDの専用ドライバーの部品（`amdgpu-install`で導入される`amf-amdgpu-pro`、`libamdenc-amdgpu-pro`など）がコンテナの中に必要である。導入の説明には、Ubuntu 24.04でAMFの初期化が失敗するときの回避まで記載されている。配布するイメージに含めてよいかも**未確認**。
- Ubuntuのffmpegは`h264_amf`を持たない（実測）ため、再生でAMFを使用するにはffmpegを独自にビルドすることになる。
- VA-APIの画質と速さがAMFより劣るかは**未確認**。

### 4.4 WSL2

- WSL2のGPUはD3D12の準仮想化で、iHDもAMFも使用できない（`docs/design/windows.md` §3.4）。使用できるのはMesaのd3d12のVA-APIドライバーのみ。QSVとAMDはWSL2では提供しない。インストーラーはWSL2で`intel`を選択できなくしている。
- QSVEncCとVCEEncCはLinuxでVA-APIを持ち（資料）、再生もVA-APIのため、d3d12のVA-APIの上でこれらが動作すれば、WSL2でもIntelとAMDのGPUを使用できる。**動くかは未確認**。
- IntelかAMDのGPUのWindowsのPCで検証するまで、選択できないままにする。検証すること：コンテナの中で`LIBVA_DRIVER_NAME=d3d12`の`vainfo`にH.264とHEVCのエンコードが表示されるか、ffmpegの`h264_vaapi`が動作するか、VCEEncC・QSVEncCの`--backend vaapi`が動作するか、インターレース解除をどこで実行できるか。

## 5. 検出、選び方、切り替え

### 5.1 検出（workerの起動時と、設定を読み直すとき）

1. 道具：`nvencc`、`qsvencc`、`vceencc`、`tsreplace`、`ffmpeg`があるか。
2. デバイス：NVIDIAは`/dev/nvidiactl`か`/dev/dxg`、IntelとAMDはレンダーノード（`render-node.ts`。`MIRUNE_RENDER_NODE`か`/dev/dri/renderD*`の最初）。
3. QSVとAMDは、道具とレンダーノードが揃っていても、起動のときに本番と同じ引数で1秒の映像を変換し、通らなければ使えないものとして扱う（`adapters/encoders/probe.ts`）。世代が古い、ドライバーがない、引数が通らない環境で、変換が失敗し続けるのを防ぐ。NVENCは試さない（GPUを見失ったときの立て直しが別にある）。
4. 結果を`workers.capabilities.encoders`に書き込む。画面とサーバーはこれを参照する。

### 5.2 選び方

- **変換の「自動」**：NVENC → QSV → AMDの順に、検出で使用できたもの。**どれも使えなければソフトウェアにはしない**。変換のジョブを取得せずに待機し、「使えるエンコーダーがありません」を通知する（`encoder_unavailable`。同じマシンは30分に1回まで）。ソフトウェアは1倍速に達しない見込みで、通知せずに切り替えると1日分を処理しきれなくなるため、画面で選択したときのみ使用する。
- **再生の「自動」**：NVENC → VA-API → ソフトウェア。NVENCがなければ、レンダーノードを渡した1秒の試しの変換（`h264_vaapi`）が成功するときはVA-API、失敗すればソフトウェアにする。画面でQSV・AMDを選択していても同じ試しで決定する。環境変数`MIRUNE_STREAMER_ENCODER`で指定することもできる（`vaapi`を含む）。
- **名前を選んだとき**：そのマシンで使用できないものは保存させず、使用できない理由を返す。
- NVIDIAとIntelの内蔵GPUの両方があるマシンは、NVIDIAのみ使用する（workerのイメージが1種類のため）。

### 5.3 失敗したときのソフトウェアへの切り替え

- 設定は`workers.software_fallback`（既定は切）。画面にスイッチを表示する。
- **変換**：HWでの試行の順（1回目は一括、2回目は2段階。HWで読み込めなければ`avsw`）は変えない。切り替えが入のとき、再試行を使い切る最後の試行（既定では3回目）を、ソフトウェアでの変換に置き換える（試行は増やさない）。番組ごとの切り替えで、workerの設定は変更しない。次の失敗では切り替えない：元の映像が壊れている、保存先がない、取り消し、GPUを見失った（待ちに戻して復旧する）。
- 切り替えた番組は記録（`metrics`の`softwareFallback`と`hardwareEncoder`）に残す。連続して3件発生したら通知する（`software_fallback`。HWが故障しているのに、遅い変換が通知なく続くのを防ぐ）。
- **再生**の切り替え（HWでの開始に失敗したら、その再生をソフトウェアで開始し直す）は未実装。起動時と1分ごとの試しの変換でエンコーダーを選択する。

## 6. 画面と設定

- 画面で選択できるのは`readyEncodeBackends`（変換）と`readyStreamBackends`（再生）にあるもので、NVENC、QSV、AMD、ソフトウェアを含む。そのうち`workers.capabilities`にないものは選択できなくし、「このマシンでは使用できません」を付記する。
- 変換のソフトウェアは「ソフトウェア（GPUを使わない）」と表示する。
- 「ソフトウェアへの切り替え」のスイッチを表示する。
- 画面の名前は「QSV」「AMD（VCE）」。LinuxのAMDの中身はVA-APIだが、利用者にとってはAMDのGPUで変換することに変わりがない。文言は`docs/design/ui-wording.md`に沿う。
- 初期設定ウィザード（`EncodingStep.tsx`）も同じ一覧を使用する。

## 7. インストーラー、compose、更新

- **見分け**（`install.sh`のGPUの検出）：NVIDIAがなければ、レンダーノードに対応するGPUのPCIのベンダー（`/sys/class/drm/renderD*/device/vendor`）でIntel（`0x8086`）とAMD（`0x1002`）を判別する。仮想マシンの仮想のGPU（virtio-gpuなど）はどちらにも分類しない。
- **聞き方**：`nvidia / intel / amd / none`。既定はNVIDIA → Intel → AMDの順。WSL2では`nvidia / none`。
- **ホストに入れるもの**：IntelとAMDでは何も導入しない（NVIDIAのツールキットに相当するものがない）。renderノードがない、`render`のグループがない、のときに理由を案内する。
- **`.env`**：`MIRUNE_WORKER_FLAVOR`に`amd`、`COMPOSE_FILE`に`compose.amd.yml`、`MIRUNE_RENDER_GID`、`MIRUNE_RENDER_NODE`（renderノードが複数のとき）。`MIRUNE_WORKER_FLAVOR`のコンテナの中の値は、Dockerfileの`ENV`で設定する（イメージの種類と不一致にならない）。
- **起動後の確かめ**：コンテナの中の`vainfo`（`--check-hw`の終了コードの規則が未確認のため）。
- **`update.sh`**：`.env`の`COMPOSE_FILE`を使用するため、変種が増えても流れは変わらない。
- **Windowsのインストーラー**（`deploy/windows`）：§4.4のとおり、QSVとAMDは扱わない。

## 8. 確かめに要る実機

| 実機 | 要る理由 |
| --- | --- |
| **Intelの内蔵GPUのマシン**（Linux。8世代以降、できれば12世代以降。N100などの小型PCでよい） | QSVEncCの引数、tsreplaceとの組み合わせ、OpenCLのインターレース解除、ICQの値、速さ、VA-APIの再生、検出の出力の形 |
| **AMDのGPUのマシン**（Linux。RadeonかRyzenの内蔵GPU） | VCEEncCのVA-API、HEVCの画質の指定、Mesaのrusticlでのインターレース解除、MPEG2のHWでの読み、Mesaのエンコードの画質と速さ、VA-APIの再生 |
| IntelかAMDのGPUのWindowsのPC（任意） | WSL2のd3d12のVA-API（§4.4） |

- どのマシンでも、放送の録画（地デジのTS。受信の乱れのあるものを含む）を持ち込んで確認する。合成の映像では、乱れの後の時刻の逆転や`avhw`の読み取りの失敗が発生しない。
- GPUのある機種での確認には、`deploy/gpu-check/`（`run.sh`、`inside.sh`、`Dockerfile`）と手順書`docs/runbook/gpu-check.md`を使用する。Dockerのみで動作し、機種に合わせて`intel`または`amd`のイメージをbuildして、`vainfo`、`--check-hw`、`--check-features`、tsreplaceの一括と2段階の変換、ffmpegのVA-API（H.264とHEVC、各レート制御、インターレース解除）を合成の映像で実行し、1つのtar.gzに集約する。ホスト名・ユーザー名・IPアドレス・MACアドレスは伏せる。道具のバージョンとSHA-256はworkerのイメージと同じで、食い違いは`deploy/install/gpu-check.test.ts`が検出する。`--image`で、Miruneのイメージも使用できる。
- 引数の組み立て、イメージのビルド、検出と選び方、インストーラーの見分け、ソフトウェアの変換と切り替えは、実機のGPUがなくても試験できる。

## 9. 作る段

現在の実装の状態は§13と§14のとおり。

## 10. 未確認事項

1. LinuxでQSVEncC・VCEEncCをtsreplaceの`-e`に渡して動作するか。進み具合の行の形。
2. `--fps`がmpegtsの入力で有効か（QSVEncC、VCEEncC）。有効なら渡す（頭に抜けのある録画の見積もりの誤差を防げる）。
3. QSVのインターレース解除をbwdif（OpenCL）にできるか。AMDのbwdif・yadifがMesaのrusticlで動作するか（環境変数`RUSTICL_ENABLE`が必要か）。動作しなければ§2.5の形にする。
4. VCEEncCのHEVCでの画質の指定（`--cqp`が有効か。有効でなければ`--vbr 0 --qvbr-quality`）。VA-APIで無視される指定はどれか。
5. NVENCのqvbr 36に相当するICQ・QPの値。3段階の差分。
6. `--check-hw`の終了コード、`--check-features`の出力の形。
7. MPEG2のHWでの読み込みが、新しいIntel（Arc、Meteor Lake以降）と新しいAMDで可能か。不可能なら当初から`avsw`にする。
8. Ubuntu 24.04のiHD 24.1.0と`intel-opencl-icd` 23.43で動作する世代。Intelの配布元を追加する必要があるか。`libmfx1`で8〜11世代が動作するか。
9. Ubuntuの`mesa-va-drivers`で、AMDのH.264とHEVCのエンコードが有効か。画質と速さ。
10. `deinterlace_vaapi`が各GPUで使用できるか、画質。`-rc_mode`でどれが有効か、Bフレームを使用できるか。VA-APIのHEVCのfMP4がSafariで読み込めるか。
11. `/dev/dri`を渡したコンテナが、daemon-reloadでGPUを見失わないか。見失ったときの文。
12. ソフトウェアの変換の速さ、`-preset`と`-crf`、末尾のフレームの差（§2.4）。放送の録画で変換後の検証を通過するか。
13. WSL2のd3d12のVA-API（§4.4）。
14. AMFの部品を配布するイメージに含めてよいか（含めないため、調査していない）。

## 11. 要件書との食い違いと、直し方の案

対応するエンコーダーと切り替えの仕様は、§5と§6のとおりとする。

## 12. 決めること

| # | 決めること | 決定 | 取らなかった案と理由 |
| --- | --- | --- | --- |
| 1 | 変換の道具 | **QSVEncCとVCEEncC**。NVEncCと引数がほぼ同じで、確認した挙動（`forcecfr`、avhw／avsw）を引き継げる | ffmpegの`hevc_qsv`／`hevc_vaapi`を`-e`に渡す：道具は減るが、乱れへの耐性を作り直すことになる。AMDでOpenCLの解除が動作しないときの予備に残す |
| 2 | LinuxのAMD | **VA-APIのみ**（VCEEncCの`--backend vaapi`、ffmpegの`*_vaapi`） | AMFも導入する：AMDの専用の部品がコンテナに必要で、Ubuntu 24.04で初期化の回避が必要な例があり、ffmpegの独自のビルドも必要になる。VA-APIの画質が不足すると判明したら見直す |
| 3 | 再生のffmpeg | **IntelもAMDもVA-API**（`h264_vaapi`／`hevc_vaapi`）。経路は1つ | Intelは`h264_qsv`、AMDはVA-API：Intelの画質の指定は改善する見込みだが、経路が2つになり、世代ごとの実装（`libmfx-gen1.2`／Media SDK）にも依存する。`h264_amf`：Ubuntuのffmpegにない |
| 4 | イメージの分け方 | **`intel`と`amd`を分ける** | 1つに統合する（`/dev/dri`用）：ファイルは減るが、AMDのマシンに`intel`の名前が付き、片方のドライバーの更新で両方を作り直す。全部入り1つ：NVIDIAの部品まで全員に配布することになる |
| 5 | Intelのドライバーの出どころ | **Ubuntu 24.04のパッケージ**。実機で動作しない世代が判明したらIntelの配布元を追加する | 当初からIntelの配布元：新しい世代に強いが、外部の配布元への依存が増え、固定したバージョンで再ビルドできなくなる |
| 6 | 画質の値の写し方 | **値は1つのまま、エンコーダーごとの差分を足す** | プロファイルにエンコーダーごとの値を持たせる：画面の項目が3倍になる。エンコーダーごとに固定の3段階：画面で変更した値が反映されなくなる |
| 7 | 変換の「自動」でHWがないとき | **ソフトウェアにしない**。変換を開始せずに通知する | ソフトウェアで開始する：1倍速に達しない見込みで、気づかないまま未変換の番組が削除される |
| 8 | ソフトウェアへの切り替えの単位 | **その番組のみ**。連続して発生したら通知 | workerごと切り替える：HWが復旧しても遅いままになる |
| 9 | WSL2でのIntelとAMD | **実機で試してから決める。それまでは選べない**（§4.4） | 提供しないと決定する：VA-APIに統一したため、検証の手間は小さい。Windowsで直接動作させる変換ワーカー：別の大きな作業 |
| 10 | 出し方 | **QSVとAMDは、実機で確かめていない状態で選択できるようにする**。未確認の選択は無難な側にする | 実機で確かめたものから選択できるようにする：実機を準備できる時期が定まらない |
| 11 | 確認の実機 | IntelとAMDのGPUのマシンで確認する（§8） | — |
| 12 | NVIDIAとIntelの内蔵GPUの両方があるマシン | **NVIDIAのみ使う** | 変換はNVENC、再生は内蔵GPU：変換と再生が競合しなくなるが、イメージとcomposeの重ね方が増える。要望が出てから |
| 13 | 要件 | QSV、AMD、ソフトウェアと、ソフトウェアへの切り替えを対象にする | — |

## 13. 実装の記録

確認した事項（実測）：

- 本物のtsreplaceとffmpeg（libx265）で、一括も2段階も成功する。
- `intel`と`amd`のイメージがbuildできる（amd64）。`qsvencc --version`は8.38、`vceencc --version`は9.22（AMF 1.5.0）。どちらも不足する共有ライブラリはない。`ffmpeg`にlibx265とVA-API・QSVのエンコーダーがある。
- GPUのない環境で`vceencc --check-hw --backend vaapi`は「VA-API unavailable.」で終了し、AMFの部品（`libamfrt64.so.1`）を検索しない。`--backend`を指定しないとAMFを検索して「Failed to load libamfrt64.so.1.」で失敗する。**LinuxのAMDは、VCEEncCに`--backend vaapi`を必ず付ける**。

`flavor`の`amd`はマイグレーション0036で追加する。

## 14. 実装の記録（QSVとAMD）

QSVとAMDの変換と再生は実装済みで、実機では未確認（§8、§10）。

未実装：

- 再生のソフトウェアへの切り替え（§5.3）。
- `gpu-lost.ts`のVA-APIとQSVの「デバイスを開けない」の文。
- 画質の差分の測定。

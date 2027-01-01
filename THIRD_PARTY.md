# 同梱するほかのソフトウェア

Miruneのコード自体はMITライセンス（`LICENSE`）で、このファイルに挙げるソフトウェアは、それぞれのライセンスに従う。GPLのソフトウェアは、Miruneとは別のプログラムとして実行する（文字起こしのサービスのみ、GPLのライブラリを同じプロセスに読み込む。「文字起こしのイメージ」の節）。npmのパッケージ（webとworkerの本番の依存）のライセンスは、`THIRD_PARTY_LICENSES.txt`（§「npmのパッケージ」）にある。

**イメージは配らない**。リポジトリを公開しても、利用者が自分のマシンでイメージをその場で組み立てる（`docs/design/installer.md` §1.2）。イメージを配る場合は、GPL・LGPLのソースの提供とライセンス文の添付が先に要る。

workerのイメージ（`deploy/worker/Dockerfile`、cpu・intel・amd・nvidiaの4変種とも）には、CMの位置を調べるための道具と、放送画質の再生でffmpegの前に通すtsreadexを入れる。いずれもMiruneとは別のプロセスとして呼ぶだけで、Mirune自体のライセンス（MIT、`LICENSE`）とは別に、それぞれのライセンスに従う。設計は`docs/design/cm-detection.md`（§4.13、§7）と`docs/design/playback.md`（§9.13）。

| 道具                                      | バージョン                                 | 出所                                        | commit                                     | ライセンス |
| ----------------------------------------- | ------------------------------------------ | ------------------------------------------- | ------------------------------------------ | ---------- |
| dtvindex                                  | 0.2                                        | <https://github.com/tobitti0/dtvindex>      | `2fdbe1ba116b2ad6a018149716454635c7dfb7b9` | GPL-3.0    |
| chapter_exe                               | （tobitti0の改造版。バージョンの表示なし） | <https://github.com/tobitti0/chapter_exe>   | `266ff66f1052a684552a0a3e962b4b796862b8ac` | GPL-3.0    |
| logoframe                                 | 1.21                                       | <https://github.com/tobitti0/logoframe>     | `8185bafc281e86d847d8084de53c7ae42acfb532` | GPL-3.0    |
| join_logo_scp（JLのスクリプト一式を含む） | 5.1.1                                      | <https://github.com/tobitti0/join_logo_scp> | `4dce4aa71efb7b55764f8dbd2277e5e45df331dd` | GPL-2.0    |
| tsreadex                                  | master-260428                              | <https://github.com/xtne6f/tsreadex>        | `a82528ccb698fcd07b4da1bb2243e63d685c34a7` | MIT        |

## ソースの入手先

- ビルドに使ったソースは、上のcommitのGitHubのアーカイブ（`https://codeload.github.com/<作者>/<リポジトリ>/tar.gz/<commit>`）で、Dockerfileで次のSHA-256を確かめてから使う。

  | アーカイブ           | SHA-256                                                            |
  | -------------------- | ------------------------------------------------------------------ |
  | dtvindex.tar.gz      | `e32aed68069d71bbaacdb0a14e0ac201bc900a638081f7a87a31e136ce5f32a5` |
  | chapter_exe.tar.gz   | `a13f040544fa79ab5a6dcf0fdcd92d42445d035040e096e835782403dee8ca53` |
  | logoframe.tar.gz     | `5c400ff0e883b286dc0204da70dc24bdbe80098d1fcb1e96d5906cf4156c81a3` |
  | join_logo_scp.tar.gz | `303fb2fcb5051fd58342d556dc899ff152073c4ef13986fdd5a20ff05bcd182b` |
  | tsreadex.tar.gz      | `258311d70e734ddb98db6746267d4c11c841691c217f31986ef75706e66846d4` |

- 同じアーカイブとライセンスの全文を、イメージの`/usr/local/share/mirune/third-party/`（`src/<リポジトリ>.tar.gz`、`LICENSE.<リポジトリ>`）に入れてある。イメージを配る人は、このディレクトリを一緒に渡せばソースを示したことになる。
- ビルドの手順はDockerfileの`cm-tools`の段（dtvindexを`make && make install`、chapter_exeとlogoframeを`WITH_AVISYNTH=no WITH_DTVINDEX=yes DTVINDEX_DIR=<dtvindexのソース>`で`make`、join_logo_scpを`make -C src`、tsreadexを`make`）。chapter_exeだけ、ビルドの前に`deploy/worker/patches/chapter_exe-aac-errors.patch`を当てる（放送の録画のAACの壊れたパケットを読み飛ばす）。直しの差分も`/usr/local/share/mirune/third-party/src/`に入れてある（chapter_exeはGPL-3.0で、この差分もGPL-3.0に従う。差分の頭に改変の表示を書き、GPL-3.0の全文を`LICENSES/GPL-3.0.txt`に置いてある）。ほかのソースは変えていない。tsreadexのライセンスの全文は`LICENSE.tsreadex`（ソースの`License.txt`）。

## イメージの中の置き場所

| もの               | 場所                                                                               |
| ------------------ | ---------------------------------------------------------------------------------- |
| 実行ファイル       | `/usr/local/bin/dtvindex`、`chapter_exe`、`logoframe`、`join_logo_scp`、`tsreadex` |
| JLのスクリプト     | `/usr/local/share/join_logo_scp/JL`（環境変数`MIRUNE_JL_DIR`）                     |
| ソースとライセンス | `/usr/local/share/mirune/third-party/`                                             |

## mirakcのイメージ（チューナーの検出と受信）

mirakcのイメージ（`deploy/mirakc/Dockerfile`）には、このマシンのチューナーの検出と受信のために次のものを入れる。Miruneとは別のプロセスとして呼ぶだけ（受信コマンド`mirune-tune`から`recisdb`。PT1〜PT3のchardev版のみ、元のmirakcのイメージにある`recpt1`を呼ぶ。依頼を受けた`scan.sh`から`isdb-scanner`）。設計は`docs/design/isdb-scanner.md`（§1）。

| もの                                           | バージョン | 出所                                         | ライセンス |
| ---------------------------------------------- | ---------- | -------------------------------------------- | ---------- |
| recisdb                                        | 1.3.2      | <https://github.com/kazuki0824/recisdb-rs>   | GPL-3.0    |
| ISDBScanner（PyInstallerの単体の実行ファイル） | 1.3.3      | <https://github.com/tsukumijima/ISDBScanner> | MIT        |

- 配布物は、リリースのものを、DockerfileでSHA-256を確かめてから入れる：recisdbは`recisdb_1.3.2-1_amd64.deb`（`d12bf7a790fa48f7f9f23c8073436d51b01da0a9aa13ad85687613bab0401699`）、ISDBScannerは`isdb-scanner`（`ef524db8b0e421017b59a3a6c7babf73a0fb904b51f2a1517c43b3321b2a7d06`。`v1.3.3`のリリース）。ISDBScannerのライセンスの全文（`License.txt`、`cafaa1fb1de63c83d858e67c84648800eed16a208fc56fa67bc30353fa061c39`）も取得して入れる。
- ライセンスの全文は、イメージの`/usr/local/share/mirune/third-party/`（`LICENSE.recisdb`＝debの`copyright`、`LICENSE.isdb-scanner`）に入れてある。recisdbはGPL-3.0なので、ソースは上の出所（リリースの`1.3.2`）で入手できる。実行ファイルは`/usr/bin/recisdb`と`/usr/local/bin/isdb-scanner`。

## 見張りのイメージ（guard）

見張りのイメージ（`deploy/storage/Dockerfile`）は、Alpine Linux（`alpine:3.21`、digestで固定）の上に、次のパッケージを入れる（Alpineのリポジトリの版）。Miruneとは別のプログラムとして、`watch.sh`から呼ぶだけ。設計は`docs/design/installer.md`（§17.4.1）。

| もの                     | 出所                                      | ライセンス    | 使い方                                              |
| ------------------------ | ----------------------------------------- | ------------- | --------------------------------------------------- |
| docker-cli（Docker CLI） | <https://github.com/docker/cli>           | Apache-2.0    | コンテナの一覧・起動・再起動（`docker.sock`を通す） |
| curl                     | <https://curl.se/>                        | curl（MIT系） | Discordの通知                                       |
| coreutils（GNU date）    | <https://www.gnu.org/software/coreutils/> | GPL-3.0以降   | コンテナの起動時刻の読み取り                        |

## 文字起こしのイメージ（mirune-asr）

文字起こしのイメージ（`deploy/asr/Dockerfile`、cpuとcudaの2変種）には、音声を文字にし、テロップを読むために次のものを入れる。依存の版は`deploy/asr/requirements*.txt`にハッシュつきで固定する。設計は`docs/design/transcript-search.md`（§6の17、§7.1、§8）。

| もの                                                                                  | バージョン                                                             | 出所                                                                  | ライセンス                                              |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------- |
| faster-whisper（Silero VADのモデルを同梱）                                            | 1.2.1                                                                  | <https://github.com/SYSTRAN/faster-whisper>                           | MIT                                                     |
| CTranslate2                                                                           | 4.9.1                                                                  | <https://github.com/OpenNMT/CTranslate2>                              | MIT                                                     |
| PyAV（FFmpegのライブラリを同梱）                                                      | 15.1.0                                                                 | <https://github.com/PyAV-Org/PyAV>                                    | BSD-3-Clause（PyAV本体）。同梱のFFmpegはGPL（下記）     |
| pykakasi                                                                              | 2.3.0                                                                  | <https://codeberg.org/miurahr/pykakasi>                               | GPL-3.0以降                                             |
| faster-whisper-large-v3-turbo（モデル。取得して使う）                                 | 版は`deploy/asr/model.lock`                                            | <https://huggingface.co/mobiuslabsgmbh/faster-whisper-large-v3-turbo> | MIT（OpenAI Whisper large-v3-turboの変換）              |
| RapidOCR（テロップの文字の検出と認識の枠組み）                                        | 3.10.0                                                                 | <https://github.com/RapidAI/RapidOCR>                                 | Apache-2.0                                              |
| onnxruntime（cpuの変種）／onnxruntime-gpu（cudaの変種）                               | 1.22.0                                                                 | <https://github.com/microsoft/onnxruntime>                            | MIT                                                     |
| OpenCV（opencv-python-headless。FFmpegのライブラリを同梱）                            | 5.1.0.95                                                               | <https://github.com/opencv/opencv-python>                             | Apache-2.0（パッケージの手順はMIT。同梱のFFmpegはLGPL） |
| PP-OCRv5 mobile（検出と認識。モデル。取得して使う）                                   | 版は`deploy/asr/ocr.lock`                                              | <https://github.com/PaddlePaddle/PaddleOCR>（RapidOCRのONNX変換）     | Apache-2.0（PaddleOCR由来）                             |
| NVIDIA cuBLAS、cuDNN、CUDA runtime、cuFFT、cuRAND、NVRTC、nvJitLink（cudaの変種のみ） | 12.4.5.8、9.1.0.70、12.4.127、11.2.1.3、10.3.5.147、12.4.127、12.4.127 | PyPIの`nvidia-*-cu12`                                                 | NVIDIAのライセンス（再配布の条件はそれに従う）          |

- pykakasi（GPL）は、ひらがなの読みを作るためだけに使う。サービス本体（`server.py`）はimportせず、別のプロセス（`yomi.py`）として呼ぶ。Mirune自体のライセンス（MIT）とは別に、GPLに従う。ライセンスの全文（`COPYING`）は、イメージの中のpykakasiの`dist-info`にある。ソースはPyPIの配布物と上の出所で入手できる。
- **PyAVが同梱するFFmpegはGPL**。PyAVのwheelが同梱するFFmpegは、x264とx265（どちらもGPL-2.0以降）を含み、`--enable-version3`でビルドしている（PyAV v15.1.0の`scripts/ffmpeg-8.0.json`が指すpyav-ffmpeg 8.0-1の`scripts/build-ffmpeg.py`。公式のビルドの手順（`.github/workflows/build-ffmpeg.yml`）は`--community`で、`--enable-libx264 --enable-libx265`を有効にする）。PyAV本体はBSD-3-Clauseだが、同梱のライブラリを含めたwheelは、GPLの条件で扱う。文字起こしのサービス本体（`server.py`）は、faster-whisperを通じてこのPyAV（GPLのFFmpegのライブラリを含む）を同じプロセスに読み込む。MiruneのコードはMITで、GPLとは両立する（MITのコードをGPLの結合物に含められる）。この結合物（文字起こしのサービス）は、GPLの条件でも扱える。文字起こしのイメージを配る場合は、GPLのソース（PyAVとpyav-ffmpegのビルドに使ったx264、x265などのソース）の提供が要る。
- OpenCVのwheelが同梱するFFmpegは、LGPLのビルドとされる（opencv-pythonの説明による。上流のビルドの手順までは確かめていない）。
- cudaの変種に入るNVIDIAの部品（cuBLAS、cuDNN、CUDA runtime、cuFFTなど）は、PyPIのメタデータのライセンスが「NVIDIA Proprietary Software」（cuBLAS、cuDNN、CUDA runtime、cuFFTで確認。cuRAND、NVRTC、nvJitLinkは**未確認**）。再配布できる部品の範囲は、NVIDIAのCUDA EULAの再配布の条件による。**cuDNNの再配布の条件は未確認**。Miruneのリポジトリには含めず、利用者が組み立てるときにPyPIから取得する。
- モデルはイメージに入れず、初めて起動したときに取得する。版とSHA-256は`deploy/asr/model.lock`と`deploy/asr/ocr.lock`に固定してある。
- OCRのモデルは、RapidOCR 3.10.0が既定で取得するものと同じONNXのファイル（ModelScopeのRapidAI/RapidOCR、タグv3.10.0）を、RapidOCRに取得させず、`ocr.lock`の版とSHA-256で取得して渡す。上流のPaddleOCRのモデルはApache-2.0。RapidOCR 3.10.0が同梱する`MODEL_LICENSES.md`は、同梱のPP-OCRv6 smallなどのみを扱い、取得して使うPP-OCRv5 mobileの個別の記載はない（上流のライセンスに従う）。
- onnxruntime-gpuはonnxruntime（CPU）と同じ名前の中身なので、cudaの変種ではonnxruntimeを入れない（`deploy/asr/requirements-cuda.in`）。
- テロップの見分けの式と重み（`telop_rules.py`、`telop_features.py`、`telop_judge.py`）はMirune自身のコードで、調整は目で付けた正解から行った。

## workerのイメージ（そのほかのプログラム）

workerのイメージ（`deploy/worker/Dockerfile`）には、CMの道具のほかに、次のものが入る。いずれもMiruneとは別のプログラムとして実行する（workerのNode.jsのプロセスは、`execa`で子プロセスとして起動し、標準入出力とファイルで受け渡す）。ライセンスは、各出典の上流のライセンス文で確かめた。

| もの                                       | バージョン                                | ライセンス                                                                                | 使い方                                                                                                                                            | 入るイメージ             | 出典                                                                                                   |
| ------------------------------------------ | ----------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------ |
| mirakc-arib                                | 0.24.5（mirakc 3.4.92のビルド手順の指定） | GPL-2.0以降（`LICENSE`、READMEの「License」）                                             | 別のプログラム（局ロゴの収集）                                                                                                                    | worker（4変種とも）      | <https://github.com/mirakc/mirakc-arib>。mirakcの公式イメージ（`mirakc/mirakc:3.4.92-debian`）から写す |
| FFmpeg（Ubuntu 24.04のパッケージ`ffmpeg`） | Ubuntu 24.04の版                          | GPL-3.0以降（ビルドは`--enable-gpl --enable-version3 --enable-libx264 --enable-libx265`） | 別のプログラム（変換、再生のための変換、映像の読み取り）。dtvindex、chapter_exe、logoframeは、このFFmpegのライブラリを動的に読み込む（どれもGPL） | worker（4変種とも）      | <https://git.launchpad.net/ubuntu/+source/ffmpeg>（`debian/rules`で確かめた）                          |
| tsreplace                                  | 0.22                                      | MIT（Readmeの「ソースコードについて」）                                                   | 別のプログラム（映像のみを置き換える変換）                                                                                                        | worker（4変種とも）      | <https://github.com/rigaya/tsreplace>                                                                  |
| NVEncC                                     | 9.40                                      | MIT（`NVEnc_license.txt`）                                                                | 別のプログラム（NVIDIAのGPUでの変換）                                                                                                             | worker（nvidia）         | <https://github.com/rigaya/NVEnc>                                                                      |
| QSVEncC                                    | 8.38                                      | MIT（`license.txt`。AviUtl Plugin SDKの部分もMIT）                                        | 別のプログラム（IntelのGPUでの変換）                                                                                                              | worker（intel）          | <https://github.com/rigaya/QSVEnc>                                                                     |
| VCEEncC                                    | 9.22                                      | MIT（`VCEEnc_license.txt`）                                                               | 別のプログラム（AMDのGPUでの変換）                                                                                                                | worker（amd）            | <https://github.com/rigaya/VCEEnc>                                                                     |
| intel-media-va-driver-non-free（Ubuntu）   | Ubuntu 24.04の版                          | MIT（Expat）。ソースのないバイナリのカーネルを含む（非フリー）                            | VA-APIのドライバー（QSVEncCが読み込む）                                                                                                           | worker（intel）          | <https://github.com/intel/media-driver>（Ubuntuのパッケージの`debian/copyright`で確かめた）            |
| Node.js                                    | `node:22-bookworm-slim`の版               | MIT（V8、ICUなどを内蔵し、それぞれのライセンスが公式の`LICENSE`にまとまる）               | workerのバンドル（`main.mjs`）を実行する                                                                                                          | worker（4変種とも）、web | <https://github.com/nodejs/node>。公式イメージの実行ファイルを写す                                     |

- 上のdeb（tsreplace、NVEncC、QSVEncC、VCEEncC）は、リリースの配布物をSHA-256で固定して取得する（Dockerfile）。debのライブラリの依存（FFmpegのライブラリを読み込むか）と、中に含むライブラリのライセンスは**未確認**。
- UbuntuのFFmpegと`intel-media-va-driver-non-free`、`libmfx-gen1.2`、Mesaなどは、Ubuntuのパッケージ。各パッケージのライセンスは、イメージの`/usr/share/doc/<パッケージ名>/copyright`にある。
- Node.jsの実行ファイルだけをworkerのイメージに写している。Node.jsの`LICENSE`（内蔵する部品のライセンスを含む）は、workerのイメージには写していない（未対応。webのイメージは公式イメージのまま）。

## mirakcのイメージ（そのほか）

mirakcのイメージ（`deploy/mirakc/Dockerfile`）は、公式のmirakcのイメージ（`mirakc/mirakc:3.4.92-debian`）の上に作る。

| もの       | バージョン                         | ライセンス                                                                   | 使い方                                                                                                                                                             | 出典                                        |
| ---------- | ---------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| mirakc本体 | 3.4.92                             | MIT またはApache-2.0（`LICENSE-MIT`、`LICENSE-APACHE`、`Cargo.toml`）        | 別のプログラム（全録、受信、番組情報）                                                                                                                             | <https://github.com/mirakc/mirakc>          |
| recpt1     | （mirakcの公式イメージに入るもの） | GPL-3.0（`COPYING`）                                                         | 別のプログラム（PT1〜PT3のchardevの受信コマンド。`mirune-tune`が呼ぶ）。mirakcの公式イメージのビルドは、stz2012のリポジトリのmasterを取得する                      | <https://github.com/stz2012/recpt1>         |
| libaribb25 | 0.2.10                             | Apache-2.0と、NOTICE。元の実装（茂木和洋氏のarib_std_b25）の条件を、下に書く | 別のプログラム（`arib-b25-stream-test`。B-CASカードでの復号）。Miruneのカード選択の小さなライブラリ（`b25-select.so`）を、`LD_PRELOAD`で同じプロセスに読み込ませる | <https://github.com/tsukumijima/libaribb25> |

- libaribb25の元の実装の作者（茂木和洋氏）の条件（READMEの「ソースコードのライセンスについて」）：ソースコードを利用したことによる特許上のトラブルとプログラムの問題について、作者は責任を負わない。この2つの条件に同意して作成された二次的著作物に対して、作者は原著作者に与えられる諸権利を行使しない。Miruneは、この参考実装の二次的著作物（tsukumijimaのlibaribb25）を、この2つの条件に同意して使用する。
- libaribb25のLICENSE、NOTICE、READMEは、mirakcのイメージの`/usr/local/share/mirune/third-party/`（`LICENSE.libaribb25`、`NOTICE.libaribb25`、`README.libaribb25.md`）に入れてある（debにはライセンスの文書が入っていないため。同じタグのファイルを、DockerfileでSHA-256を確かめて取得する）。
- recpt1とmirakcのライセンスの全文は、公式のイメージにある。mirakcのイメージの`/usr/local/share/mirune/third-party/`には、まだ写していない（recpt1のGPL-3.0のソースは上の出典で入手できる）。

## webのイメージ

webのイメージ（`deploy/web/Dockerfile`）には、次のものが入る。npmのパッケージ全体のライセンスは`THIRD_PARTY_LICENSES.txt`にまとめてある（次の節）。

| もの                                                               | バージョン     | ライセンス                                                                                                                    | 使い方                                                                                      | 出典                                                                                                                |
| ------------------------------------------------------------------ | -------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| sharp                                                              | 0.35.5         | Apache-2.0（`LICENSE`）                                                                                                       | Next.jsのstandaloneの出力に入る。サーバーのプロセスに読み込まれる（画像の最適化は使わない） | <https://github.com/lovell/sharp>                                                                                   |
| libvips（`@img/sharp-libvips-linux-x64`。glib、fribidiなどを含む） | 1.3.4          | LGPL-3.0以降（パッケージの表示）。部品ごとのライセンスはパッケージの`README.md`の表（`THIRD_PARTY_LICENSES.txt`に収めてある） | 共有ライブラリのファイルとして入り、sharpがサーバーのプロセスに読み込む                     | <https://github.com/lovell/sharp-libvips>（ソースとビルドの手順）。LGPL-3.0の全文は`THIRD_PARTY_LICENSES.txt`にある |
| Node.js                                                            | 上の表         | MIT                                                                                                                           | サーバーを実行する                                                                          | 上の表                                                                                                              |
| hls.js、aribb24.js、web-bml、React、Next.jsなど                    | `package.json` | `THIRD_PARTY_LICENSES.txt`                                                                                                    | ブラウザに配るJavaScriptと、サーバーで動く部分                                              | `package.json`                                                                                                      |

## npmのパッケージ

webのブラウザに配るJavaScriptとサーバーで動く部分、workerのバンドル（esbuildが1ファイルにまとめる）に含まれる、本番の依存のライセンス文（著作権の表示とライセンスの全文。Apache-2.0のものはNOTICEも）を、`THIRD_PARTY_LICENSES.txt`（リポジトリのroot）に集めてある。

- 作り方：`pnpm licenses:generate`（`scripts/third-party-licenses.mjs`）。インストール済みの本番の依存（`pnpm licenses list --prod`）から、各パッケージのLICENSE・NOTICE・COPYINGを集める。ネットワークは使わない。環境によって名前が変わるパッケージ（sharpとlibvips、msgpackr-extractの実行ファイル）は1つにまとめ、Next.jsのコンパイラ（`@next/swc-*`。ビルドの道具で、配らない）は含めない。
- 漏れの防止：CIの`licenses`が`pnpm licenses:check`を実行し、依存を足したのにファイルを作り直していなければ止める。
- 置き場：webのイメージの`/usr/local/share/mirune/third-party/`と、workerのイメージの同じ場所に、`LICENSE`、`THIRD_PARTY.md`、`THIRD_PARTY_LICENSES.txt`を入れる。webは設定の「ライセンス」の画面（`/settings/licenses`）で表示する。
- ライセンス文のファイルを持たないパッケージ（`client-only`、`@next/env`、`postgres`、`drizzle-orm`など）は、その旨と作者を書く。Apache-2.0のパッケージには、Apache-2.0の全文（`deploy/licenses/Apache-2.0.txt`）を添える。libvipsには、LGPL-3.0の全文（`deploy/licenses/LGPL-3.0.txt`）を添える。

## リポジトリの中のもの

- `packages/shared/src/mirakc/openapi.json`と`openapi-types.d.ts`：mirakc 3.4.92のOpenAPI（`GET /api/docs`）と、そこから作った型。mirakcは「MIT またはApache-2.0」で、帰属の表示は`packages/shared/src/mirakc/openapi.NOTICE.md`に書いてある。
- `deploy/vendor/css-3.0.2.tgz`：web-bmlが依存するcss 3.0.2（reworkcss/css）の控え。MIT（tarballの`LICENSE`、Copyright (c) 2012 TJ Holowaychuk）。webとworkerのバンドルに含まれるので、`THIRD_PARTY_LICENSES.txt`にも載る。
- `deploy/worker/patches/chapter_exe-aac-errors.patch`（GPL-3.0のコードの改変）：上流のライセンスに従う。ファイルの頭に改変の表示を書いてある。
- `packages/shared/src/domain/telop-char-fold-table.ts`と、マイグレーション`0077_telop_char_fold.sql`の対応表：OpenCC 1.4.2（<https://github.com/BYVoid/OpenCC>）の辞書（`jp2t`、`s2t`、`t2jp`）から`scripts/telop-char-fold.py`で作った字の対応。Apache-2.0で、全文は`LICENSES/Apache-2.0.txt`。OpenCCのコードと辞書のファイルは含まない。

## 使わないもの

- 透過ロゴのデータ（.lgd）を作る計算は、AviUtlの「ロゴ解析」とtobitti0/logoframeの考え方（回帰の式、背景の選び方、重なりの判定）に従うが、コードは写さず数式から書いた（`apps/worker/src/jobs/cm/logo-estimate.ts`）。.lgdの形式（MakKiの透過性ロゴフィルタの形式）は、ファイルの形として互換を保つだけで、コードは含まない。
- comskipは比較のために試しただけで、イメージに入れない。

## 字幕の字体（web）

webの画面で、字幕のARIBの記号を描くために次の字体を使用する。リポジトリには含めず、ビルドのときに版とハッシュを固定して取得する（`apps/web/scripts/caption-font/`。生成物は`apps/web/src/fonts/rounded-mplus-1m-arib.woff2`で、`.gitignore`の対象）。再生画面で字幕を表示するときだけ、ブラウザに送る。設計は`docs/design/playback.md`（§11.4）。

| もの                   | バージョン                      | 出所                                                                                                                                                                                                                                                                                                                                            | ライセンス                                                   |
| ---------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Rounded M+ 1m for ARIB | 1.3（2013-12-05、合成元の更新） | TVCaptionMod2（xtne6f）の付録として配られたもの。元の配布が終わったため、同じファイル（TTFのSHA-1 `7723ae9248dd45de610d0da314e223966700bd8d`、SHA-256 `417d40cea344a42a422af35af9460891456fb794d9f7bbafe632549c4457ebda`）を、再配布している2つのリポジトリ（AISMIRIN/captu、ouvill/NagameTV）で照らし合わせ、前者のcommit固定のURLから取得する | 自家製 Rounded M+ ライセンス（使用・複製・配布・改変は自由） |

- 取得したTTFをSHA-256で照合し、fontToolsでwoff2に包み直す（字の形・並び・表は変えない）。fontToolsとbrotliは版とハッシュで固定している（`requirements.txt`）。
- ライセンスと合成の説明の全文は`apps/web/src/fonts/rounded-mplus-1m-arib.txt`（リポジトリに残す）。
- Windows TVの字体（Windows TV 丸ゴシックなど）はMicrosoftの物なので入れない。見る端末に入っていれば、ブラウザがそれを使う。

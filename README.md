# ![Mirune — レコーダーの全録体験を、PCでも。](docs/images/readme-header.svg)

[対応チューナー](#対応チューナー)とPCで、民生レコーダーの「全録」を実現する録画システムです。録画した番組は、PC・スマホのブラウザから視聴できます。

> [!WARNING]
> **ベータ版です。開発中のため、常用は推奨しません。** v1.0.0までは、更新で設定やデータの形式、動作の環境が変更されることがあります。
>
> 更新は、全録を停止しない方式で行います。ただし、全録の機能の更新が含まれる場合は、最大で90秒ほど全録が停止することがあります。
>
> **全録は、割り当てたチューナーを24時間専有します。** 予約録画や視聴に使用するチューナーとは別に、全録用のチューナーを準備できる、余裕のある録画環境で使用してください。
>
> **録画はMiruneが管理します。** 録画した番組は、Miruneの保存先に保存され、「残す」にしていない番組は、保持期間が経過すると自動で削除されます。
>
> 変更の内容は[CHANGELOG.md](CHANGELOG.md)をご覧ください。

> [!TIP]
> セットアップでは、AI（LLMのチャットやコーディングのアシスタント）の使用をおすすめします。手順書やエラーの表示をAIに提示すると、環境に合わせた手順の確認や、問題の解決に有用です。

## 主な機能

**録画**

- **全録**：選択した局を24時間録画
- **予約録画**：番組・シリーズ・検索条件で予約
- **自動変換・自動削除**：容量の小さい映像に変換し、保持期間を過ぎた番組を自動で削除

**視聴・検索**

- **再生**：DR（放送画質）と変換済みを、続きから・倍速・字幕付きで再生
- **CMスキップ**：CMをスキップして再生
- **検索**：字幕に加えて、音声とテロップからも場面を検索（Miruneの独自機能）
- **ユーザーごとの記録**：視聴の記録や再生位置をユーザーごとに管理
- **おすすめ**：視聴の記録から好みに合う可能性の高い番組を表示
- **表示**：PC・スマホの画面、通常とイマーシブの2つの表示、PWA

**導入と運用**

- **インストーラー**：Linux、Windows（WSL2）と初期設定ウィザード
- **チューナーPC**：チューナーとカードリーダーを接続した別のマシンで受信と復号を行い、録画サーバーへ送信（Windowsの録画サーバーでは必須）
- **通知**：エラーや容量不足をDiscordに通知

## 画面

![PCの番組表とスマホのホーム](docs/images/screenshots/overview.png)

<table>
  <tr>
    <td width="33%">
      <img src="docs/images/screenshots/guide.png" alt="番組表"><br>
      <b>番組表</b>：日付をタブで切り替え、番組をジャンルごとに色分けして表示します。放送済みの番組は、ここから再生できます。
    </td>
    <td width="33%">
      <img src="docs/images/screenshots/programs.png" alt="録画一覧"><br>
      <b>録画一覧</b>：予約録画した番組と残した番組を、ジャンル・チャンネル・シリーズ・日付で分類します。
    </td>
    <td width="33%">
      <img src="docs/images/screenshots/player.png" alt="再生画面"><br>
      <b>再生</b>：番組の情報を映像の下に、同じシリーズの回を右に表示します。
    </td>
  </tr>
  <tr>
    <td width="33%">
      <img src="docs/images/screenshots/cm-player.png" alt="CMスキップのある再生画面"><br>
      <b>CMスキップ</b>：シークバーにCMの区間を色分けして表示します。CMのスキップとチャプターの移動ができます。
    </td>
    <td width="33%">
      <img src="docs/images/screenshots/reservations.png" alt="予約の一覧"><br>
      <b>予約</b>：今後の予約を日付ごとに表示します。チューナーごとの表で、予約の重複を確認できます。
    </td>
    <td width="33%">
      <img src="docs/images/screenshots/status.png" alt="全録の状態"><br>
      <b>全録の状態</b>：局ごとの全録の状態を表示します。確認が必要な局は個別に、問題のない局は集約して表示します。
    </td>
  </tr>
  <tr>
    <td width="33%">
      <img src="docs/images/screenshots/viewers.png" alt="ユーザーを選択してくださいの画面"><br>
      <b>ユーザーを選択してください</b>：Miruneを開くと、最初に視聴する人を選択します。ユーザーごとにPINを設定できます。
    </td>
    <td width="33%">
      <img src="docs/images/screenshots/recommend.png" alt="おすすめ・よく視聴する番組"><br>
      <b>おすすめ</b>：視聴の記録と「スキ」をもとに、おすすめの番組を理由とともに表示します。
    </td>
    <td width="33%">
      <img src="docs/images/screenshots/captures.png" alt="キャプチャの一覧"><br>
      <b>キャプチャ</b>：再生画面でキャプチャした場面を、日付ごとに表示します。
    </td>
  </tr>
  <tr>
    <td colspan="3" align="center">
      <img src="docs/images/screenshots/phone-home.png" alt="スマホのホーム" width="240">
      <img src="docs/images/screenshots/phone-programs.png" alt="スマホの録画一覧" width="240">
      <img src="docs/images/screenshots/phone-player.png" alt="スマホの再生画面" width="240"><br>
      <b>スマホ</b>：画面の幅に合わせて表示し、下のタブで画面を切り替えます。
    </td>
  </tr>
</table>

### 細部の工夫

<table>
  <tr>
    <td colspan="2">
      <b>独自機能：字幕・音声・テロップからの場面検索</b><br>
      録画した番組を、字幕に加えて、番組の音声を文字起こしした文と、画面のテロップからも検索できます。字幕のない番組の会話や、テロップにのみ表示される店の名前でも場面を検索でき、選択するとその場面から再生します。<br>
      <img src="docs/images/screenshots/search.png" alt="字幕・音声・テロップの場面が並んだ検索の結果" width="66%">
      <img src="docs/images/screenshots/details/scene-search.png" alt="再生画面の「場面を検索する」" width="30%">
      <ul>
        <li>字幕と音声で同じ場面が検出された場合は、正確な字幕を優先します。時刻に加えて言葉の類似度も比較するため、同じ時刻に別の人が話した言葉は結果に保持されます。</li>
        <li>音声とテロップの場面には「音声から」「テロップから」の印を表示します。</li>
        <li>同じテロップは1行に集約し、画面の隅の時刻や、映像に写った看板・服の文字は対象外とします。</li>
        <li>テロップの小さい「ッ」「ャ」の誤認識を考慮し、「グッズ」で検索すると「グツズ」も検索結果に含まれるようにしています。</li>
        <li>再生画面の「場面を検索する」では、視聴中の番組の中のみを検索し、ページを再読み込みせずにその場面へ移動します。</li>
        <li>CMの場面は表示しません。文字起こしと読み取りは、変換待ちの番組がない場合にのみ実行します。</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/images/screenshots/details/guide-hover-before.png" alt="番組表の短い番組（マウスを載せる前）">
    </td>
    <td width="50%">
      <img src="docs/images/screenshots/details/guide-hover-after.png" alt="番組表の短い番組（マウスを載せたあと）">
    </td>
  </tr>
  <tr>
    <td colspan="2">
      <b>番組表の短い番組</b>：枠に収まらない番組は、マウスポインターを重ねると枠が拡大し、番組名と説明の全体が表示されます。スマホでは1回目のタップで拡大します。
    </td>
  </tr>
  <tr>
    <td>
      <img src="docs/images/screenshots/details/resume.png" alt="続きから再生のボタン"><br>
      <b>続きから再生</b>：前回の再生位置をユーザーごとに記録し、続きからも最初からも再生できます。
    </td>
    <td>
      <img src="docs/images/screenshots/details/keys.png" alt="キーボードで移動したときの表示"><br>
      <b>キーボードの操作</b>：←→で5秒、J・Lで10秒移動します。連続で操作すると、移動量の合計を表示します。
    </td>
  </tr>
  <tr>
    <td colspan="2">
      <img src="docs/images/screenshots/details/cm-mark.png" alt="録画一覧のCM解析済みの印"><br>
      <b>CM解析済みの印</b>：CM解析が完了し、再生でCMをスキップできる番組には、録画一覧のサムネイルに「CM解析済み」の印を表示します。
    </td>
  </tr>
</table>

画面の番組・局・映像は、説明用の架空のデータです。

## 動作環境

- **OS**：Ubuntu LTS／Debian（x86_64）、またはWindows 11（WSL2）
- **CPU**：x86_64、4コア以上
- **メモリ**：8 GB以上
- **GPU**：NVIDIA（NVENCのHEVCエンコード対応。GeForce GTX 10シリーズ以降）。GPUがなくても、ソフトウェアで変換できます（時間を要します）。音声の文字起こしとテロップの読み取り（任意。インストーラーで追加します）にも、NVIDIAのGPUを推奨します
- **ストレージ**
  - SSD：OS・データベース・Docker用
  - HDD：録画用（CMR方式。SMR方式は使用しないでください）。地デジ1局あたり、DRで約180 GB/日、変換済み（標準）で約62 GB/日。選定の方法と台数・RAIDの注意事項は[手順書の3.3](docs/runbook/install.md#33-ディスク)をご覧ください
- **チューナー**：[対応チューナー](#対応チューナー)をご覧ください。録画サーバーに接続したチューナーのほか、同じLAN上のMirakurun／mirakcのチューナーも利用できます
- **カードリーダー**：B-CASカード用のICカードリーダー。チューナーと同じマシンに接続します（チューナーPCを使用する場合はチューナーPCに接続）
- **ソフトウェア**：Docker Engine 24以上、Docker Compose 2.20以上、NVIDIA Container Toolkit（GPUを使用する場合）。不足しているものは、Ubuntu LTS・Debianであればインストーラーが公式の配布元からインストールします（GPUのドライバーは事前にインストールしてください）。Tailscaleは任意で、HTTPSで接続する場合に使用します
- **ネットワーク**：チューナーが別のマシンにある場合は有線（1GbE）

4コア・8 GBの環境で、地デジ2局の全録と変換を確認しています。

### 対応チューナー

動作を確認したのは、PT3（地デジ）です。同じ方式で動作する見込みの機種と、確認した範囲は[対応チューナーの一覧](docs/tuners.md)をご覧ください。

## インストール

- Linux：[docs/runbook/install.md](docs/runbook/install.md)
- Windows：[docs/runbook/install-windows.md](docs/runbook/install-windows.md)

リリース一覧から使用するバージョンを選択して取得し、インストールします。インストール後は、ブラウザで初期設定ウィザードを実行します。画面を開いた人であれば、誰でも設定できます。

### 保存先

録画と変換済みの番組は、インストーラーで選択した保存先（ディスク全体、またはその中のフォルダー）に保存します。Miruneは保存先をDockerのコンテナにマウントして使用するため、ディスクを追加する場合も、保存先の下にマウントしてください（[インストールの手順書](docs/runbook/install.md)の5.2「置き場所と、コンテナの中の場所」）。

### 画面の開き方

LAN内のブラウザから`http://<サーバーのアドレス>:8730/`にアクセスします。ログインはありません。アクセスした人は「ユーザーを選択してください」で視聴する人を選択します（民生のレコーダーと同じ考え方です）。このMirune共通の設定の変更とユーザーの管理は、管理者のみが行います。視聴の記録などはユーザーごとに管理され、ユーザーごとにPINを設定できます。PWAとして使用する場合や、外部から接続する場合は、Tailscaleを使用します（インストーラーがtailscale serveを設定し、HTTPSで接続できます）。Miruneにアクセスできるのは、LANとTailscaleからのみです。リバースプロキシや独自ドメインでの公開には対応していません（[インストールの手順書](docs/runbook/install.md)の6）。

## ドキュメント

- [アーキテクチャ](docs/architecture.md)：構成とディレクトリ
- [対応チューナー](docs/tuners.md)
- [設計](docs/design/)
- [開発ガイド](docs/development.md)：開発環境、テスト、拡張ポイント、開発の方針

## 注意事項

- 録画した番組は、私的利用の範囲でご使用ください。
- B-CASカードとチューナーは、各自でご用意ください。Miruneには、カードの情報や放送の鍵は含まれていません。

## 使用しているソフトウェア

Miruneは、次のソフトウェアを使用しています。各ソフトウェアのライセンスに従います。バージョンは、ライブラリは各`package.json`、イメージに含めるツールは[THIRD_PARTY.md](THIRD_PARTY.md)と各`Dockerfile`に記載しています。

**録画と受信**

| ソフトウェア                                                                                     | 用途                                                                 |
| ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| [mirakc](https://github.com/mirakc/mirakc)                                                       | 全録（タイムシフト録画）、予約録画とライブ視聴の受信、番組情報の取得 |
| [recisdb](https://github.com/kazuki0824/recisdb-rs)、[recpt1](https://github.com/stz2012/recpt1) | このマシンのチューナーでの受信                                       |
| [mirakc-arib](https://github.com/mirakc/mirakc-arib)                                             | 局ロゴの収集                                                         |
| [ISDBScanner](https://github.com/tsukumijima/ISDBScanner)                                        | チューナーと受信できる局の検出                                       |
| [libaribb25](https://github.com/tsukumijima/libaribb25)                                          | B-CASカードでの復号                                                  |

**変換と再生**

| ソフトウェア                                                                                                                        | 用途                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| [tsreplace](https://github.com/rigaya/tsreplace)                                                                                    | 映像のみを置き換える変換                               |
| [NVEncC](https://github.com/rigaya/NVEnc)、[QSVEncC](https://github.com/rigaya/QSVEnc)、[VCEEncC](https://github.com/rigaya/VCEEnc) | NVIDIA・Intel・AMDのGPUでの変換                        |
| [FFmpeg](https://ffmpeg.org/)                                                                                                       | ソフトウェアでの変換、再生のための変換、映像の読み取り |
| [tsreadex](https://github.com/xtne6f/tsreadex)                                                                                      | DR（放送画質）の再生の前処理                           |
| [hls.js](https://github.com/video-dev/hls.js)                                                                                       | ブラウザでの再生                                       |
| [aribb24.js](https://github.com/monyone/aribb24.js)                                                                                 | 字幕の表示                                             |
| [web-bml](https://github.com/otya128/web-bml)                                                                                       | データ放送の表示                                       |
| [arib-mmt-tlv-ts](https://github.com/otya128/arib-mmt-tlv-ts)                                                                       | 録画の番組の構成とキーフレームの読み取り               |
| Rounded M+ 1m for ARIB                                                                                                              | 字幕の記号の字体                                       |

**CM解析**

| ソフトウェア                                                                                                                                                                                                             | 用途                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| [join_logo_scp](https://github.com/tobitti0/join_logo_scp)、[logoframe](https://github.com/tobitti0/logoframe)、[chapter_exe](https://github.com/tobitti0/chapter_exe)、[dtvindex](https://github.com/tobitti0/dtvindex) | 局のロゴと無音・場面の切り替えからのCMの検出 |

**文字起こしとテロップの読み取り**（任意）

| ソフトウェア                                                                                                                                                                                                                     | 用途                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| [faster-whisper](https://github.com/SYSTRAN/faster-whisper)、[CTranslate2](https://github.com/OpenNMT/CTranslate2)                                                                                                               | 音声の文字起こし     |
| [RapidOCR](https://github.com/RapidAI/RapidOCR)、[ONNX Runtime](https://github.com/microsoft/onnxruntime)、[OpenCV](https://github.com/opencv/opencv-python)、PP-OCRv5（[PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)） | テロップの読み取り   |
| [PyAV](https://github.com/PyAV-Org/PyAV)                                                                                                                                                                                         | 音声と映像の読み取り |
| [pykakasi](https://codeberg.org/miurahr/pykakasi)                                                                                                                                                                                | ひらがなの読みの生成 |

**画面とサーバー**

| ソフトウェア                                                                                                                                                           | 用途                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| [Next.js](https://github.com/vercel/next.js)、[React](https://github.com/facebook/react)                                                                               | 画面とAPI                                      |
| [react-image-crop](https://github.com/dominictobias/react-image-crop)                                                                                                  | ロゴの範囲の選択                               |
| [libvips](https://github.com/libvips/libvips)（[sharp](https://github.com/lovell/sharp)が同梱）                                                                        | Next.jsの画像処理                              |
| [PostgreSQL](https://www.postgresql.org/)、[Drizzle ORM](https://github.com/drizzle-team/drizzle-orm)、[postgres.js](https://github.com/porsager/postgres)             | データベース                                   |
| [Redis](https://redis.io/)、[BullMQ](https://github.com/taskforcesh/bullmq)、[ioredis](https://github.com/redis/ioredis)                                               | 変換などのジョブのキュー                       |
| [Zod](https://github.com/colinhacks/zod)                                                                                                                               | 入力と設定の検証                               |
| [openapi-fetch](https://github.com/openapi-ts/openapi-typescript)                                                                                                      | mirakcのAPIの呼び出し                          |
| [eventsource-parser](https://github.com/rexxars/eventsource-parser)                                                                                                    | mirakcのイベント（番組の終了など）の受信       |
| [date-fns](https://github.com/date-fns/date-fns)、[@date-fns/tz](https://github.com/date-fns/tz)                                                                       | 日本時間の計算                                 |
| [execa](https://github.com/sindresorhus/execa)                                                                                                                         | 外部のツールの実行                             |
| [range-parser](https://github.com/jshttp/range-parser)、[content-disposition](https://github.com/jshttp/content-disposition)、[fresh](https://github.com/jshttp/fresh) | ダウンロードの部分取得、ファイル名、更新の確認 |
| [yaml](https://github.com/eemeli/yaml)                                                                                                                                 | mirakcの設定の生成                             |
| [pino](https://github.com/pinojs/pino)                                                                                                                                 | ログ                                           |

**導入と運用**：[Docker](https://www.docker.com/)・Docker Compose、[Tailscale](https://tailscale.com/)（任意）

**開発**：[TypeScript](https://www.typescriptlang.org/)、[Vitest](https://vitest.dev/)、[Testcontainers](https://testcontainers.com/)、[ESLint](https://eslint.org/)、[Prettier](https://prettier.io/)、[esbuild](https://esbuild.github.io/)、[drizzle-kit](https://github.com/drizzle-team/drizzle-orm)

## ライセンス

[MIT License](LICENSE)

MiruneのコードはMITライセンスです。GPLのツールは、Miruneとは別のプログラムとして実行します（文字起こしのサービスのみ、下記のとおりGPLのライブラリを読み込みます）。

- workerのイメージ：join_logo_scp、logoframe、chapter_exe、dtvindex（CM解析）、mirakc-arib（局ロゴの収集）、FFmpeg（UbuntuのパッケージのGPLのビルド）
- mirakcのイメージ：recisdb、recpt1（受信）
- 文字起こしのイメージ：pykakasi、およびPyAVが同梱するFFmpegのx264とx265（GPL）。文字起こしのサービスは、PyAVのGPLのライブラリを同じプロセスに読み込む結合物で、その部分はGPLの条件でも使用できます（MITとGPLは両立します）。

webのイメージには、LGPLのlibvips（sharpが同梱）が含まれます。Miruneはイメージを配布せず、利用者が各自のマシンでビルドします。npmのパッケージのライセンスは[THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)に集約しており、Miruneの「設定」の「ライセンス」でも表示します。バージョンと入手先は[THIRD_PARTY.md](THIRD_PARTY.md)を参照してください。

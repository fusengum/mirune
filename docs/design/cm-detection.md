# CM検出の設計

CMの位置の解析と、そのためのロゴの作成、再生画面の表示の設計。比較した方法は§2、根拠となる実測値は§3にまとめる。

CM解析の鍵は録画の番号（`recordings.id`、`docs/design/program-identity.md` §4.3）とする。この文書で「記録」の鍵（`recorder`・記録の番号）と記述した箇所は、全録の記録を読むときの「どこから読むか」を指す。設定の画面と`/api/settings/`の要求は、管理者のみが使用できる（`docs/design/users.md`）。

前提となる決まり：

- 方法は**join_logo_scp＋局の透かしロゴのデータ（.lgd）**とする。
- **ロゴのデータは利用者が画面で作成する**。局ごとに録画から1フレームを抽出し、透かしロゴの位置を矩形で選択する。その矩形でロゴ解析を実行して .lgdを作成し、局に登録する（AviUtlの「ロゴ解析」と同じ流れ）。結果の確認（一致率・プレビュー）と再作成も同じ画面で行う。自動の位置検出には依存しない。
- **ロゴのデータがない局はCMを探さない**（comskipは使用しない）。
- 番宣もCMと同様にスキップする。
- 検出の対象は残す時間帯の番組（範囲は§9の4）とする。
- 「CMを自動でスキップする」は既定オフ、ユーザーごと（`users.auto_skip_cm`。`docs/design/users.md`）。「スキップ」にキーは割り当てない。
- CMの位置は、シークバー（映像に重ねるもの）にチャプターのように色付けして表示し、その区間で「スキップ」を表示する。バーを映像の下に独立させない。
- CMの区間のある番組では、30秒戻る・進むの代わりに「前のチャプター」「次のチャプター」を表示する（区切りはCMの開始と終了、番組の開始。§4.21）。
- 変換とは別のキューにする。

## 0. 結論

1. **検出はjoin_logo_scp・logoframe・chapter_exe・dtvindex（いずれもtobitti0のリポジトリ）を、録画ごとにDR（放送画質）へ当てる**。局の透かしロゴのデータ（.lgd）を持つ局のみを対象にする。実測では、自動で作成できた .lgdを使用したBS11のアニメで、CMと番宣の秒の96.9 %を検出し、検出した秒の99.4 %が正しかった（§3.3）。
2. **ロゴ解析（矩形からの .lgdづくり）はMiruneのworkerが自前で行う**。tobitti0/logoframe 1.21には、矩形を指定して .lgdを作成する機能（`-channel <名前> -logo-area x,y,w,h`）があり、計算はAviUtlの「ロゴ解析」（MakKiのlogoscan）と同じ回帰である（§3.8）。Linuxのコマンドで同じことは**一応できる**。ただし、番組全体から等間隔に600枚しか読まず、CMの絵も最初の推定に混入する。また、色差を生成せず、進み具合や途中の結果（使用できた場面の数、ロゴの絵）を返さない。実測では、日テレで位置を指定しても失敗した（§3.7）。透かしの全体を囲む矩形なら日テレでも作成できた。ただし背景の明るいバラエティでは、AviUtlと同じ計算のままでは作成できず、1回目の推定の場面の選択方法を足す（§4.3の「背景の明るい録画で追加する計算」）。画面の流れ（進み具合、確認、再作成）に合わせるため、同じ計算（矩形の外周が単色に近い場面について、各画素の観測値と背景値の回帰から不透明度と色を推定する）をMiruneに実装し、MakKiの形式の .lgd（輝度＋色差）を出力する（§4.2、§4.3）。logoframeは検出（`-logo <ファイル>`）にのみ使用する。logoframeの生成は使用しない。
3. **一致率は、作ったロゴでlogoframeを録画に当て、「ロゴが映っていると判定した時間 ÷ 録画の長さ」で出す**（logoframeの`match`と同じ定義）。解析に使用した録画と、同じ局の別の録画2本に適用する（通販の番組を除外し、ジャンルの異なる番組を優先する。解析に使用した録画以外でロゴがほぼ出ない録画（5 %未満）は判定から除外し、代わりの録画を確認する。§4.19）。CMのある番組では本編の割合（概ね7〜9割）に近づき、一致しないロゴはほぼ0 %になる（実測ではBS11は83.2 %、日テレの一致しない .lgdは0 %）。あわせて、その録画で検出したCMの区間を、シークバーと同じ表示とサムネイルで提示し、利用者が目視で確認する（§4.4）。
4. **入力はDR**。番組が終了したら、変換とは別の`cm-detect`キューで、DRが上書きされる前に読み込む。結果はDRと変換済みの両方に適用する。DRが上書きされたあとに、変換済みから調べることはしない（§4.29）。
5. **区間の時刻は放送のPTSを基準に持つ**。結果は「解析した実体の原点のPTS」（記録の冒頭の最初の映像PTS）と、そこからのミリ秒で持ち、プレーヤーに渡すときに、再生する実体（DRか変換済みか）の再生の原点のPTSとの差で補正する。変換済みの映像がDRより約0.567秒遅く始まる件は、この差で吸収する（§4.6）。
6. **安全側に倒す**：録画の中でロゴがほとんど検出されない（一致率50 %未満）か、CMとした時間が録画の4割を超えるときは、その録画の結果を使用しない。誤って番組をスキップすることが最も嫌われるため（§4.5の6）。

## 1. 前提と目標

- 対象は、**透かしロゴのデータが登録された局**の、**残す時間帯の番組**（§9の4で範囲を確認する）。ロゴのデータがない局、NHK・放送大学のようにCMのない局は検出しない。
- 目標の精度：スキップしたときに番組を見落とさないことを、CMの検出漏れをなくすことより優先する（**適合率 ≥ 0.98を優先、再現率 ≥ 0.95**）。境界は ±1秒（再生の断片2秒の半分）。迷う区間はCMにしない。
- 処理はCPUのみで行い、GPU（変換と視聴の変換）を使用しない。変換・視聴を妨げない（`nice`、`ionice -c3`、同時1本。変換の順番待ちがなく視聴がないときだけ2本まで。§4.22）。
- 検出の結果は「目安」。ずれても利用者はシークバー、キーの ← → J L、スマホのダブルタップで修正できる（`playback.md` §6.5・§11.4。CMの区間のある番組では、操作部の30秒戻る・進むは前のチャプター・次のチャプターに置き換わる。§4.21）。
- ロゴを作成する手間は、局ごとに1回（局がロゴを変更したら再作成）。全録の手頃さ（`convert-rules.md` §0.1）を崩さないよう、ロゴを作成しなくても全録・変換・再生はすべて通常どおり動作し、初期設定ウィザードでは質問しない。

## 2. 比較で検討した案

| 方法 | 手がかり | Linux | ライセンス | 局ごとの準備 | 実測の結果（CM＋番宣の秒の再現率／適合率、3本） | 速さ（CPU時間 ÷ 番組の長さ） | 扱い |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **join_logo_scp＋logoframe（ロゴあり）** | 局の透かしロゴの有無、無音＋場面の切り替わり（chapter_exe）、15秒単位の並び、提供・予告の判定 | ビルドできた（tobitti0のリポジトリ。AviSynthなしでdtvindex経由） | GPL-2.0（join_logo_scp）、GPL-3.0（logoframe・chapter_exe・dtvindex） | **局ごとの .lgd**（利用者が画面で作成する） | アニメ0.97/0.99。8本（日テレ4本・BS11 4本）の合計で0.90/0.99 | 0.03（chapter_exe）＋0.16（logoframe、生成込み） | **採用** |
| comskip（erikkaashoek/Comskip） | 黒い画面、ロゴ（録画ごとに自動で探す）、場面の切り替わり、解像度・縦横比、無音 | ビルドできた（ffmpegのライブラリ） | GPL-2.0 | なし | 0.98/0.99、0.96/0.995、0.98/0.92 | 0.08〜0.12（DR）、0.33（変換済み） | 不採用。精度は3本で安定していたが、日本向けの番組の構成（提供、予告、15秒単位）を扱うjoin_logo_scpを利用者が選択した。ロゴのない局の代わりにも使用しない |
| comskip＋15秒単位の後処理（Mirune側） | 上記に加え、無音の中の場面の切り替わりで長さを検査 | — | 後処理はMiruneのコード | なし | 0.98/0.99、0.96/0.995、0.98/0.98 | 上 ＋ffmpegの1パス（約0.05） | 不採用（同上） |
| join_logo_scp（ロゴなし） | chapter_exeの無音＋場面の切り替わりと15秒単位の並びだけ | 同上 | 同上 | なし | 0.50/0.99、0.99/0.995、0.68/0.93 | 0.03 | 番組による差が大きい。ロゴのない局の代わりにも使用しない |
| 無音＋場面の切り替わりだけ（自作の素朴な基準） | ffmpegのsilencedetectとscene | ffmpegのみ | — | なし | 0.89/0.91、0.91/0.84、0.70/0.73 | 0.05 | 単独では不足 |
| 音の指紋（chromaprint、自作の照合） | 同じ音がほかの時刻にも流れたか | ffmpeg（`-f chromaprint`） | LGPL-2.1（chromaprint） | なし（過去の録画の指紋の蓄積） | 同じ番組の中で、繰り返したCM 5本の境界を0.5秒以内で検出した。番組内のBGMの繰り返しも6か所検出した（§3.6） | 0.005 | 補助の候補（未実装） |
| Amatsukaze（rigaya/Amatsukaze） | 中身はjoin_logo_scp（README）。ロゴ解析は矩形を選んでスキャンする（README「ロゴ位置を選択」「ロゴスキャン」） | Linux（x64）対応。ロゴ解析はWebUIから実行できる（`doc/InstallLinux.md`） | 全体はGPL | 独自形式のロゴ | 試していない | — | 部品として使用しない。ロゴ解析はAmatsukazeServer（.NET）のREST（`LogoAnalyzeService.cs`）からネイティブのライブラリを呼び出す構成で、AmatsukazeCLIの`--mode`にロゴ解析はない（`drcs`、`cm`、`probe_subtitles`などのみ）。変換まで含む一式で、Miruneの変換と重複する |
| 放送の信号（EIT、PMT、音声の形式、解像度） | 番組とCMの切り替わりで変わるもの | — | — | なし | 3本とも、CMの前後で変化するものはなかった（§3.5） | — | 手がかりにしない |
| 字幕の有無 | CMの間は字幕がない、という経験則 | — | — | — | 試していない。現在はCMにも字幕が付与されるものがある | — | 手がかりにしない |

補足：

- **局の透かしロゴのデータ（.lgd）**は、Miruneが放送から収集している局ロゴの画像（`station_logos`、番組表の局名に添えるもの）とは別物。前者は映像の隅に重なる半透明の文字・図形の輝度・色差と不透明度、後者はSDTのlogoで送信される小さなPNGで、.lgdの代わりにならない。
- comskipの検証の条件（`detect_method=111`など）は §3に記録する。

## 3. 試し

### 3.1 環境と素材

- 検証に使用した環境は、4 vCPU、メモリ8 GBのLinux VM。全録と変換・視聴が動作している横で、一時コンテナ（Ubuntu 24.04、`--cpus 2 --cpu-shares 128`、`nice -n 19`、`ionice -c3`）を1本ずつ実行した。経過時間は入出力の競合で延びるため、**CPU時間で比べる**。
- ツールのバージョン（commitで固定。すべて公式のGitHubから）：comskip `a140b6ac8bc8`（0.83.001）、tobitti0/join_logo_scp `4dce4aa71efb`（本家5.1.1に追従）、tobitti0/logoframe `8185bafc281e`（1.21）、tobitti0/chapter_exe `266ff66f1052`、tobitti0/dtvindex `2fdbe1ba116b`。ffmpegはUbuntu 24.04のもの（chromaprintを含む）。
- ビルドは、dtvindexを`make && make install`、chapter_exeとlogoframeを`make WITH_AVISYNTH=no WITH_DTVINDEX=yes DTVINDEX_DIR=<dtvindexのソース>`、join_logo_scpを`make -C src`。必要なのはbuild-essentialとffmpegの開発ライブラリ（libavformat・libavcodec・libavutil・libswscale）のみ。
- 素材（DR、全録のリングからコピー）：

| 名前 | 局 | 長さ | 映像 | 内容 |
| --- | --- | --- | --- | --- |
| ntv-gaki | 日テレ（地デジ） | 30分 | 1440×1080i | バラエティ。番組ロゴは左上で不透明、局の透かしは右上で淡い |
| ntv-drama | 日テレ（地デジ） | 55分 | 1440×1080i（上下に黒帯） | ドラマ。最初のCMが24分目まで現れない |
| bs11-anime | BS11 | 30分 | 1920×1080i | アニメ。局の透かしが右上に常に表示される。OP・ED・次回予告あり |

### 3.2 正解の作り方

1. ffmpegで5秒ごとの縮小画像を80枚ずつ配置した一覧を作成し、CM・番宣のかたまりを把握する。
2. かたまりの前後を1秒ごとに切り出して配置し（`-ss <秒> -t <長さ>`、`fps=1`）、**最初にCM（または番組）の絵になった秒**を境界とする。
3. その秒nに対し、本当の境界は (n−1, n] にあるので、ffmpegのsilencedetect（−45 dB、0.08秒以上）の無音の中にある場面の切り替わり（scene ≥ 0.3）のうち、[n−1.6, n+0.4] でn−0.5に最も近いものに補正する。なければn−0.5。
4. 種類は「CM」（広告）と「番宣」（局の他番組の告知、「このあとすぐ」、次の番組のカウントダウン）。提供の表示（数秒）、番組の配信の告知の表示、次回予告は番組に含める。録画の冒頭と末尾の数秒のCMも含める。

正解の精度は ±1秒程度（1秒の粒度と、ツールごとの時刻の起点のずれ0.5秒前後）。境界の誤差の「1秒以内」は、この粒度を含んだ数字である。

### 3.3 精度

対象はCM＋番宣。再現率は正解の秒のうち検出できた割合、適合率は検出した秒のうち正しかった割合。境界は正解の各境界から最も近い検出の境界までの差。

| 番組 | 正解（秒） | 方法 | 検出（秒） | 再現率 | 適合率 | 境界 ≤1秒 | 見落とし | 誤検出 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ntv-gaki | 353.6 | comskip | 349.3 | 0.981 | 0.993 | 7/12 | なし | なし |
| | | join_logo_scp（ロゴなし） | 178.3 | 0.501 | 0.994 | 3/12 | 4区間 | なし |
| | | 無音＋場面 | 343.9 | 0.889 | 0.914 | 6/12 | 2区間 | なし |
| | | join_logo_scp（ロゴあり） | — | — | — | — | ロゴのデータを作成できず検証できない | |
| ntv-drama | 529.0 | comskip | 509.0 | 0.958 | 0.995 | 11/14 | 番宣2つ（15秒・4秒） | なし |
| | | join_logo_scp（ロゴなし） | 525.0 | 0.988 | 0.995 | 11/14 | 番宣1つ（4秒） | なし |
| | | 無音＋場面 | 569.8 | 0.905 | 0.841 | 6/14 | 3 | 3 |
| | | join_logo_scp（ロゴあり） | 525.0 | 0.988 | 0.995 | 11/14 | 番宣1つ | なし（ロゴのデータの一致率が0 %で、ロゴなしと同じ結果） |
| bs11-anime | 301.5 | comskip | 322.1 | 0.983 | 0.920 | 4/5 | なし | 次回予告の中の20.3秒、録画の頭の4.2秒（番組の冒頭） |
| | | comskip＋ 後処理（15秒単位の検査） | 301.8 | 0.983 | 0.982 | 4/5 | なし | 録画の頭の4.2秒 |
| | | join_logo_scp（ロゴあり、自動生成の .lgd） | 294.0 | 0.969 | 0.994 | 4/5 | なし | 録画の頭の1.3秒 |
| | | join_logo_scp（ロゴなし） | 218.6 | 0.680 | 0.937 | 2/5 | 1区間 | 1 |
| | | 無音＋場面 | 285.0 | 0.707 | 0.748 | 4/5 | なし | 1 |

境界の数え方：表の「境界」は、正解の区間の両端すべて（番宣とCMが隣り合うところを含む）を数えた。CMのかたまりの外側の境界のみを対象にすると、comskipはntv-gaki 7/8、ntv-drama 7/10（1.1秒までなら8/10）、bs11-anime 4/5が1秒以内。

読み取り：

- **join_logo_scpは、合ったロゴがあればアニメで最もよい**（適合率0.994、境界4/5）。ロゴがないと番組によって大きな差が出る（バラエティはCMの半分を番組と判定した）。日テレで一致するロゴを作成できるかが、この方法の要となる（§3.7、§3.8、§4.3）。
- comskipは3本とも安定していた（比較の記録として記載する）。

### 3.4 速さ（CPU時間）

| 処理 | ntv-gaki（30分） | ntv-drama（55分） | bs11-anime（30分） | メモ |
| --- | --- | --- | --- | --- |
| chapter_exe | 約76秒（経過） | 33秒 | 40秒 | |
| logoframe（.lgdの自動生成込み） | 14秒（失敗） | 6秒（失敗）、位置の指定ありで332秒（使用できない .lgd） | 285秒 | 生成を伴わない検出のみの速さは未計測 |
| join_logo_scp | 0.1秒未満 | 0.1秒未満 | 0.1秒未満 | |
| comskip（DR） | 約100秒（経過、CPUは未計測） | 269秒 | 219秒 | 比較の記録 |
| comskip（変換済み、HEVC 59.94p） | 592秒（経過508秒） | — | — | DRの約3〜4倍のCPU。HEVCの復号の負荷が高い |
| ffmpegの1パス（無音・場面・一覧画像） | — | 150秒 | 129秒 | `-lowres 2` |
| 音の指紋（chromaprint、変換済みから音声のみ） | 8秒 | 15秒 | — | |

- 検出1本の見込みは、chapter_exe（1〜2 %）＋logoframeの検出（生成込みで16 %。検出のみなら減少する見込み、未計測）。番組の長さの**1〜2割のCPU時間**と見込む。残す時間帯を1日48時間分（8局×6時間）とすると、1日にCPUで5〜10時間。
- 変換済み（HEVC）に適用すると、comskipと同じくDRの3〜5倍になる見込み（logoframe・chapter_exeでは未計測）。

### 3.5 放送の信号の手がかり

`psi_scan.py`（自作。PAT・PMT・EIT p/f・映像のsequence header・音声のADTSを時刻付きで列挙する）とffprobeで確認した。

- **EITの番組（event_id）はCMの間も変わらない**。番組の冒頭と末尾のCMは、録画が番組の区切りで分割されているため、EITでは判別できない。
- PMTの変化は録画の冒頭（1.7秒目、第2音声のESが消失する）の1回のみ。
- 映像の解像度・縦横比は3本とも変化しない。SDのCM（解像度の切り替わり）は現在の放送では確認できない。
- 主音声は3本とも最初から最後までステレオ（2ch）のまま（ffprobeで全フレームのチャンネル数を確認した）。
- 結論：**放送の信号はCMの手がかりにならない**（少なくとも実測した3本）。

### 3.6 音の指紋（同じCMの繰り返し）

ffmpegの`-f chromaprint -fp_format raw`（11025 Hz、約0.124秒ごとに32 bit）で指紋を作成し、自作の照合で検索した。

- 放送をまたぐと32 bitがそのまま一致することはほぼない。ビットの食い違いの割合で比べる必要がある（同じ音で0.02〜0.04、無関係で0.3前後）。
- ドラマの中で、同じCMが2回放送された箇所を5つ検出し、境界は正解と0.5秒以内。一方、番組の中のBGM・効果音の繰り返しも6か所検出された。繰り返しのみではCMと判定できない。
- 指紋の作成は低負荷である（音声のみを読み込むためCPU 8〜15秒）。境界の補正の補助に使用できる見込み。

### 3.7 局ロゴのデータ（.lgd）の自動生成

| 番組 | 位置の指定 | 結果 |
| --- | --- | --- |
| ntv-gaki | 自動（右上を探す） | 「永続的な輪郭が見つからない」。番組ロゴは左上、局の透かしは右上で淡い |
| ntv-gaki | 左上の番組ロゴ（20,20,240,140） | 「最初の推定の画素が少なすぎる」。不透明なロゴからは透明度を推定できない |
| ntv-gaki | 右上の局の透かし（1310,70,110,45） | 同上 |
| ntv-drama | 自動 | 「永続的な輪郭が見つからない」 |
| ntv-drama | comskipが見つけた右上の位置（1290,24,140,86） | .lgdは作成できたが、有効な画素が23で、番組との一致率0 %。join_logo_scpの結果はロゴなしと同じ |
| bs11-anime | 自動 | 成功（1740,14,144,76、一致率83.2 %）。この .lgdでのjoin_logo_scpは §3.3 |

### 3.8 ロゴ解析の手順の調べ（ソースの読み）

検証の失敗（§3.7）を受けて、矩形からロゴ解析を実行する方法をソースで調査した。コードは実行していない。

**AviUtlの「ロゴ解析」（makiuchi-d/delogo-aviutlの`logoscan/`、バージョン0.07）の手順**（`logoscan/readme.txt`、`abort.cpp`、`scanpix.cpp`）：

1. 利用者が、ロゴを含む場面のフレームの範囲を選択し（フェードしている場面は除外する）、ロゴが収まる矩形と「閾値」（既定30）を指定して「ロゴ解析」を実行する。
2. 範囲の**すべてのフレーム**について、矩形の**1画素外側の枠**の画素のY・Cb・Crを収集する。それぞれ最大と最小の差が`閾値 × 8`（AviUtlの内部の値。輝度の0〜4096は8 bitの16〜235に当たるため、既定30は8 bitで約13）以下なら「背景が単一色」とし、並べ替えた中央付近の平均を背景の値とする。単一色でないフレームは使用しない。進み具合のウィンドウに「調べたフレーム」と「使えたフレーム」の数を表示する。
3. 使用できたフレームについて、矩形の中の各画素・各色（Y・Cb・Cr）ごとに、（背景の値, 観測した値）の組を蓄積する。
4. 画素ごとに、背景を横軸にした回帰直線と、縦横を入れ替えた回帰直線を求め、傾きと切片をそれぞれ平均する（`GetAB_Y`など）。観測 = 背景 ×(1 − α) ＋ ロゴの色 × αなので、傾きA = 1 − α、切片B = α × ロゴの色。不透明度 = (1 − A) × 1000、ロゴの色 = B ÷ (1 − A)。範囲を外れる値（不透明度が0、または ±16383を超える）はその画素を0にする。
5. 結果のウィンドウでロゴの絵を確認し、名前を付けて .lgdに保存する。

**tobitti0/logoframe 1.21の自動生成**（`src/logo_generator.cpp`。冒頭に「MakKiのlogoscanの方法に従う」とある）：

- `-channel <名前>`で、局ごとの .lgdを`<-logo-dir>/<名前>-v0001.lgd`の形で世代管理し、`<名前>.latest`が使用する世代を指す（README「チャンネル別LGDの自動生成」）。`-logo-area x,y,w,h`で矩形を指定でき、自動の位置検出（右上の3分の1×4分の1から永続的な輪郭を探索する）を使用しない。範囲は`-seek`・`-frames`で制限できる。
- 計算は上の4と同じ回帰（輝度のみ。色差は0で出力する）。ただし、(1) 範囲の中から**等間隔に`-logo-samples`枚（既定600）**のみ読み込む、(2) 背景の枠は矩形の**内側の端**の画素で、最大と最小の差が`-logo-bg-threshold`（既定12、8 bit）以下を単一色とする、(3) 1回目の推定のあと、各場面で「ロゴが重なっているか」（ロゴの差分への当てはめの倍率が0.65〜1.5で、当てはめの残差がロゴなしの残差の0.88倍未満）を判定し、重なっている場面のみで推定し直す（CMの場面を除外する）、(4) 有効な画素（不透明度50〜1400）が8未満なら失敗とする。
- 作成した .lgdで検出を実行し、`match`（ロゴありと判定したフレーム ÷ 調べたフレーム）を標準エラーに出力する（`managed logo: v0001 match=83.20%`）。`-logo-match`（既定10 %）を下回ると次の世代を作成して再試行する。`-logo`で .lgdを渡す従来の用法では、`match`は出力されない。
- 検出（`logoframe_det.c`）は輝度の不透明度と値（`dp_y`、`y`）のみを使用し、色差は読み込まない。.lgdの輝度の値は、AviUtlの尺度（0〜4096が8 bitの16〜235）からlogoframeの内部の値に変換して使用する（`logoframe_det.c`の448行付近）。

**日テレで失敗した理由の見込み**（未確認）：淡い透かしでは、不透明度が小さく、回帰の傾きが1に近い。600枚のうち背景が単一色の場面は少なく、そこにCMの場面（ロゴなし、α = 0）が混入すると、1回目の推定の不透明度がさらに小さくなり、有効な画素の下限（α ≥ 0.05）に達しない。AviUtlの手順は、範囲の全フレームを使用し、利用者がロゴのある範囲を選択するため、この2つが発生しにくい。

**Linuxで同じことをする方法の結論**：

- tobitti0/logoframeの`-channel -logo-area -seek -frames -logo-samples -logo-bg-threshold`で、利用者が選択した矩形からの解析はコマンドで実行できる。ただし色差を生成しない、進み具合と途中の結果を返さない、標本の選択方法を変更できない（等間隔の枚数のみ）。
- Amatsukaze（rigaya）はLinuxでも矩形からのロゴ解析を持つが、AmatsukazeServerのWebUIの機能で、単体のコマンドとして呼び出せない（§2）。のちのバージョン（1.1.1.9）には単体の`AmatsukazeGenLogo`があるが、置き換えない（§3.9）。
- **Miruneでは、AviUtlの手順の計算（上の2〜4）にlogoframeの「重なっている場面だけで推定し直す」（上の (3)）を足したものをworkerに持つ**（§4.3）。映像の復号はffmpegに任せ、矩形の周囲のみを切り出した生の画素を読み込む。計算は数式から書き起こし、GPLのコードをコピーしない（§7）。

### 3.9 AmatsukazeGenLogoに替えない

独自の実装を削減するため、自前の推定（§4.3、`logo-estimate.ts`）をAmatsukaze 1.1.1.9の`AmatsukazeGenLogo`（`-i <録画> -o <.lgd> --logo-range x,y,w,h --aviutl-lgd`）への置き換えを検証した結果、**置き換えない**。

- **精度が上回らない**：同じ局の録画3本で、自前の推定のロゴとCMの区間は同じだった。AmatsukazeGenLogoのロゴは、1本で30秒のCMを本編に含めた。
- **時間・メモリ・ディスクの負担が大きい**：範囲の全フレームを読み込み、メモリは約1 GB（自前の推定は約100 MB）。シークできる通常のファイルしか読み込めない（名前付きパイプは`_ftelli64 failed`で停止する）ため、録画1本分（45分で約5 GB）を作業領域にコピーしてから解析する。自前の推定はIフレームのみを読み込み、読み込めないときのみ全フレームを読み込む。
- **配布の負担が増える**：GPLのライブラリ（`libAmatsukaze.so`）をworkerのイメージに含め、ソースを添付する必要がある（§7）。
- 自動のロゴ枠の検出（矩形を選択しない）は、実測では題名のテロップを検出した。利用者が矩形を選択する流れ（§4.10）は変更しない。

## 4. 作り

### 4.1 全体の流れ

```
[利用者] 設定「CMスキップ」（§9の1） → 局を選ぶ
   1 録画を選ぶ（DRが残る、終わった30分以上の番組。既定は直近）
   2 場面を選ぶ（1枚。別の場面にできる） … cm-logo-frame キュー：logo-frames（数秒）
   3 透かしロゴを矩形で囲む
   4 「ロゴを解析する」                 … cm-logo キュー：logo-scan（数分。進み具合を出す）
   5 確かめる（ロゴの絵、一致率、見つかった CM の区間） … cm-logo キュー：logo-check
   6 「このロゴを使う」 → 局の使用中のロゴになる（前のロゴは「前のロゴ」へ）

[番組が終わる] coordinator の突き合わせ
   記録が available、対象の番組（残す時間帯）、局に使用中のロゴがある → cm-detect を積む
[encoder] cm-detect：DR を取り出し → dtvindex → chapter_exe → logoframe → join_logo_scp → 区間
[coordinator] registry：cm_analyses に登録
[再生画面] 区間を再生する実体の秒に直して Player へ → シークバーに色、「スキップ」、自動でとばす
```

### 4.2 ロゴのデータ（.lgd）の形式

MakKiの透過性ロゴフィルタの形式（`delogo-aviutl/logo.h`、tobitti0/logoframeの`src/logo.h`と同じ）。logoframeは`<logo data file ver0.1`と`ver0.2`の両方を読み込む（`logoframe_det.c`の`LogoRead_file`）。Miruneはver0.1で出力する。

| 位置（バイト） | 大きさ | 中身 |
| --- | --- | --- |
| 0 | 28 | 文字列`<logo data file ver0.1>`のあと0で埋める |
| 28 | 4 | 含むロゴの数（**ビッグエンディアン**）。Miruneは常に1 |
| 32 | 32 | 名前（終端0を含む。Miruneは`mirune-<局のservice_id>-<ロゴのid>`の英数字） |
| 64 | 2×8 | `x`、`y`、`h`、`w`、`fi`、`fo`、`st`、`ed`（符号つき16 bit、**リトルエンディアン**。fi以降は0） |
| 80 | 12 × w × h | 画素ごとに`dp_y`、`y`、`dp_cb`、`cb`、`dp_cr`、`cr`（符号つき16 bit、リトルエンディアン）。行の順 |

- 不透明度`dp_*`は0〜1000（1000で不透明）。`y`は8 bitの輝度vを`(v − 16) × 4096 ÷ 219`、`cb`・`cr`は8 bitの色差cを`(c − 128) × 4096 ÷ 224`に換算したもの（AviUtlの尺度。tobitti0/logoframeの書き出しの`limited_luma_to_logo_y`と同じ換算）。
- 座標は**符号化された映像の画素**（地デジの多くは1440×1080、BSの多くは1920×1080）。表示の16:9に引き伸ばした座標ではない。画面は表示の座標から換算する（§4.10の3）。
- 書き出しと読み込みは`packages/shared/src/domain/cm-lgd.ts`（副作用なし。webとworkerで使用する）。構造体の詰め方に依存せず、`DataView`で位置を指定して書き込む。利用者がAviUtlなどで作成したロゴのデータの読み込み（ver0.2、ロゴデータパック、Amatsukazeを含む）は §4.17（`cm-logo-file.ts`）。

### 4.3 ロゴ解析の計算（logo-scan）

入力は、選択した録画のDR全体と、矩形（x, y, w, h。符号化の画素）。

1. **読む**：記録の読み手（`adapters/playback/record-reader.ts`。同じマシンならリング、別のマシンならmirakc Aの`/records/{id}/stream`）で冒頭から流し、ffmpegに渡す。`ffmpeg -nostdin -skip_frame nokey -i pipe:0 -map 0:v:0 -vf format=yuv444p,crop=w+2:h+2:x−1:y−1:exact=1 -f rawvideo pipe:1`。**Iフレームだけ**（約0.5秒に1枚、30分で約3600枚）を復号し、矩形とその1画素外側の枠のみを、色差を画素ごとに持つ形で受け取る。Iフレームのみにする理由は、復号が速く、圧縮の崩れが少なく、続くフレームより絵の変化が大きい（標本が偏らない）ためである。読み取れなければ、全フレームで読み直す（バラエティ1本はIフレームでは不足した）。rawvideoの出力には`-fps_mode passthrough`を指定する。指定しないと一定のフレームレートに合わせて間を複製し、Iフレームのみにならない。
2. **背景が単一色の場面を選ぶ**：枠の画素のY・Cb・Crそれぞれで、最大と最小の差がしきい値T（既定12、8 bit。AviUtlの既定30に当たる）以下なら使用する。背景の値は、並べ替えた中央の半分の平均（AviUtl・logoframeと同じ考え方）。使用した場面の矩形の画素は、作業領域の一時ファイルに書き込む（2回目の推定で読み直す。150×80の矩形で1枚約37 KB、3600枚で約130 MB）。
3. **1回目の推定**：画素・色ごとに十分統計（n、Σb、Σf、Σb²、Σf²、Σbf）を加算し、§3.8の4と同じく両向きの回帰の平均から不透明度αとロゴの色Lを求める。
4. **重なっている場面だけで推定し直す**：一時ファイルの各場面について、輝度で「ロゴが重なっているか」を判定し（§3.8の (3) と同じ基準）、重なっている場面のみで3を再実行する。CMの場面と、ロゴがフェードしている場面は除外される。
5. **書く**：§4.2の形式の .lgd。不透明度が範囲外の画素は0。あわせて、ロゴの絵（灰色・黒・白の背景に重ねて4倍に拡大したPNG。ffmpegで生の画素からPNGに変換する）と、数（読み込んだ場面、単一色の場面、重なっていた場面、有効な画素、平均の不透明度、CPU時間）を返す。
6. **失敗**：単一色の場面が30未満なら、しきい値を20に上げて1回のみ再実行する。それでも不足すれば「ロゴの周りが単色に近い場面が足りませんでした。」で終了する。有効な画素が8未満か、重なっていた場面が30未満なら「ロゴを読み取れませんでした。」で終了する（文言の細部はui-designer）。

**背景の明るい録画で追加する計算**：

- 背景の明るいバラエティでは、上の3（単一色の場面すべてでの1回目の推定）で不透明度がほぼ0になり、4の判定に1枚も通らなかった。白く淡い透かしは暗い背景でしか見えず、暗く平らな背景の場面の多くがCMだったためである。そこで3と4を次のように変更する。
  1. まず上の3・4のとおりに推定する。重なっていた場面が30以上、有効な画素が8以上なら、それを使用する（ここまではAviUtlと同じ）。
  2. 読み取れなければ、1回目の推定の種を「かたまり」にして再実行する。単一色の場面のうち、矩形の中の輝度が背景から平均**2.0**以上ずれた場面を候補とする。候補について、ずれ（画素の輝度 − 背景の値）の並びから平均を引いて長さ1にしたものどうしの内積（相関）を求める。相関が**0.7**を超える仲間が最も多い場面と、その仲間を種にする。ロゴは場面によらず同じ形なので、透かしの見えている場面が集まる。
  3. かたまりは背景の明るさが偏る（白い透かしなら暗い背景ばかり）。回帰の傾きが定まるよう、かたまりの背景の平均の反対側（平均が128未満なら背景の輝度**200以上**、以上なら**40以下**）の、矩形の中も平ら（背景からのずれの平均**1.0未満**）な場面を種に追加する。追加しないと、暗い背景が狭い範囲に集まった録画（ドラマ、4:3の黒い帯の上の透かし）で推定が破綻した。
  4. 2回目の推定（上の4）には、重なっていた場面に加え、1回目の推定から「ロゴが見えないはずの場面」（有効な画素の不透明度の中央値 × |ロゴの色の中央値 − 背景の値| < **1.5**、かつ矩形の中のずれの平均1.0未満）を追加する。
  5. 1〜4をIフレームで行い、読み取れなければ全フレームで1から再実行する。
- 重なりの判定（上の4）の数値は、logoframeの生成と同じ：輝度の不透明度αが0.05〜1.4、ロゴの色が−64〜320（8 bit）、ロゴの差 α(L − 背景) の絶対値が1以上の画素のみを使用し、当てはめの倍率が0.65〜1.5、当てはめの残差がロゴなしの残差の0.88倍未満。有効な画素は輝度の不透明度0.05〜1.4。
- 実測：この手順で6本（日テレ3本、BS11 3本）すべてで作成でき、一致率78.7〜84.5 %。ほかの録画に適用した一致率と区間は、ほかの番組で作成したロゴと同じだった。白くない透かし（色付き、暗い、縁取り）で「かたまり」が機能するかは未確認。
- 単体テスト（§6）には、「暗い背景の場面の多くがロゴなし（CM）」の合成と、「背景が暗い狭い範囲に集まる」合成を含める。

**実装**：上の手順は`logo-estimate.ts`の`LogoScanner`に置く（AviUtlと同じ手順は`estimateFromAll`、かたまりの再実行は`estimateFromCluster`）。細部：

- かたまりの仲間を数える組み合わせは候補の数の2乗で増える。そのため、候補が800を超えたら等間隔に選択した800の中で仲間の最も多い場面を探し、仲間かどうか（相関0.7超）は候補すべてで判定する（`seedSampleMax`）。全フレームで読み直したときにも数秒で完了する。候補が8未満ならかたまりを作成せず、候補をそのまま種にする。
- 重なりの判定のロゴの色の範囲（−64〜320）は、倍率も見る判定のときのみ適用する。AviUtlと同じ手順の最初の判定（CMの場面を含む偏った推定で、残差の比のみで選択する）で色の範囲を適用すると、色が大きく外れた推定で全画素が除外され、ロゴのある場面まで選択できなくなった（単体テストで確認した）。
- かたまりの再実行の2回目の推定は1回のみ。重なっていた場面が30未満なら1回目の推定のまま判定する。
- 読み取れない（単一色の場面が不足する・ロゴを読み取れない）ときは、どちらの理由でも全フレームで読み直す。進み具合は`stage: 'all-frames'`を付けて0 %から再開する。結果の数（`cm_logos.scan`）に`frames`（key／all）、`seed`（all／cluster）、`clusterScenes`・`anchorScenes`・`neutralScenes`を持つ。
- 単体テストに「暗い背景でしか見えない淡い白のロゴで、暗い場面の多くがCM」「背景が暗い狭い範囲に集まる（反対側を添えないと壊れることも確かめる）」「ロゴのない録画はかたまりでも読み取れない」がある（`logo-estimate.test.ts`）。

- **矩形の決まり**（`packages/shared/src/domain/cm-logo-rect.ts`、webとworkerで共有。副作用なし）：x・y・w・hは偶数に丸める（色差の間引きに合わせる）。1画素外側の枠が映像の中に収まる（x ≥ 1、y ≥ 1、x＋w ≤ 幅 − 1、y＋h ≤ 高さ − 1）。w・hは16以上、wは320以下、hは200以下（.lgdは最大約770 KB）。
- 進み具合：読み込んだバイト ÷ 記録の大きさと、使用できた場面の数（AviUtlの「調べたフレーム」「使えたフレーム」に当たる）を`job.progress`に格納する。
- 計算は`apps/worker/src/jobs/cm/logo-estimate.ts`（副作用なし。十分統計、回帰、重なりの判定、.lgdの画素への換算）。画素の読み出しと一時ファイルは`jobs/cm/logo-scan.ts`。

### 4.4 一致率と確かめ（logo-check）

logo-scanが終了したら、続けて同じ`cm-logo`キューで確認する。

1. 対象の録画：解析に使用した録画と、同じ局の別の録画2本（DRが残る、終了した20分以上の番組。できれば別の番組。新しいものから）。通販の番組を除外し、ジャンルもシリーズも異なる番組を優先する。利用者が1本を「ほかの録画で確認する」で入れ替えられる（§4.19の1）。
2. 録画ごとに、§4.5の検出の手順（2〜5）を、作成したロゴで実行する。
3. **一致率** = logoframeの`-oa`の出力（ロゴの表示の開始・終了のフレーム番号の組）から、ロゴが映っていたフレームの合計 ÷ 録画のフレーム数。logoframeの`match`と同じ定義で、`-logo`で渡したときも独自に算出できる。
4. 画面に返すもの：録画ごとの一致率、検出したCMの区間（開始の時刻と長さ）、区間ごとのサムネイル2枚（区間に入って1秒後と、区間が終わって1秒後。最大10区間）、録画全体のシークバーにCMの区間を塗った図の材料。判定（§9の3の目安）：「使えます」「確認してください」「合っていません」。解析に使用した録画以外で一致率5 %未満の録画は「ロゴが出ていない」として判定から除外し、代わりの録画を自動で確認する（上限2本）。除外後の別の録画が1本なら「確認してください」まで、0本なら使用できない。解析に使用した録画の周りが単色の場面が6割以上なら注意を表示し、「使えます」にしない（§4.19の2・3）。
5. 「このロゴを使う」を選択したら、確認に使用した録画の検出の結果は、そのまま`cm_analyses`に登録する（同じ計算を再実行しない）。DRの再生の原点は結果に含まれるため、そのまま`program_media`に書き込む。変換済みの再生の原点は、読み込むジョブを積む（§4.6）。

確認の1本は、30分の録画で数分かかる見込み（logoframeの検出の速さは未計測）。解析に使用した録画の結果を先に返し、残りの2本は完了したものから画面に追加する。

### 4.5 検出の手順（cm-detect、encoder）

ペイロード（zod、`cmDetectPayloadSchema`）：`analysisId`（`cm_analyses`の行）、`attempt`、`recordingId`（録画の番号。検出の鍵）、`recorder`、`recordId`（全録の記録を読むとき。どこから読むか。予約で録画したDRのときは、代わりに`file`。§4.27）、`programId`、`channelId`、`serviceId`、`mirakcABaseUrl`、`expectedSizeBytes`、`expectedDurationMs`、`overwriteAtMs`（上書きの見込みの時刻。UNIXミリ秒）、`logo {id, sha256, frameWidth, frameHeight}`、`converted {mediaId, path}`（変換済みがあり、その再生の原点が未取得なら。§4.6）。DBは参照しない。

| 段階 | 処理 | 失敗の扱い |
| --- | --- | --- |
| 1準備 | `GET /records/{id}`を読み直し、`recording:false`かつ`size == expectedSizeBytes`。上書きまでの見込みが30分以上（ペイロードの`overwriteAtMs`）。作業領域`work/cm-detect-<analysisId>/`の空きが`size × 1.2`。ロゴの .lgdをRedis（`mirune:cm-logo:lgd:<id>`）から読み込み、`sha256`を照合して作業領域に配置する | 上書きが近ければ`skipped`（`overwritten`）。空きがなければ「後で」 |
| 2取り出し | `GET /records/{id}/stream`を`src.ts`に保存（変換の段階2と同じ。リングを直接は読まない。ツールがファイルの読み直しとシークを使用するため） | サイズ不一致は再試行 |
| 3時刻の原点 | 冒頭の最初の映像PTS（`adapters/playback/ts-time.ts`の`readFirstVideoPts`。DRの再生が記録の冒頭を0秒にするのと同じ読み方）を読み込み、区間の原点とDRの再生の原点の両方にする。ffmpegの`-ss`で場面を切り出すとき（確認のサムネイル）のために、`format.start_time`（ffprobe）も読み込む（`jobs/cm/fetch-record.ts`）（下の5） | 読み込めなければ失敗 |
| 4索引と解析 | `dtvindex build src.ts -o src.dtvi`、`dtvindex info src.dtvi`（符号化の大きさ`dimensions`とフレーム数`frame_count`を読み込む。大きさがロゴの`frameWidth`×`frameHeight`と異なれば`skipped`（`size_mismatch`））→ `chapter_exe -v src.ts -s 8 -e 4 -o chapter.txt` → `logoframe src.ts -logo logo.lgd -oa logoframe.txt` → `join_logo_scp -inlogo logoframe.txt -inscp chapter.txt -incmd <JL>/JL_標準.txt -o cut.avs -oscp jlscp.txt` | ツールの失敗は2回まで再試行 |
| 5PTSへ | `cut.avs`のTrimのフレーム番号 × フレームの長さを、`src.ts`の**頭の最初の映像PTS**からの秒とし、番組の区間の補集合をCMの区間にする。原点（`origin_pts`）は最初の映像PTS（DRの再生の原点と同じ値）。原点を`format.start_time`（ffmpegの0秒。映像と音声の早い方）にすると、境界が録画ごとの音声の先行分（`format.start_time`と最初の映像PTSの差、0.315〜0.385秒）だけ早く出る。最初の映像PTSを原点にすると、無音の中の場面の切れ目に合わせた正解の境界との差は−0.038〜+0.033秒（日テレ3本の26か所）。join_logo_scpのフレーム番号の0は最初の映像のフレームに当たる（実測した差からの判断。dtvindex・logoframeのソースでは未確認）。秒はフレーム番号から数える。`dtvindex trim-plan … --plan plan.tsv --video-only`で映像のPTSに換算すると、録画に欠損（PTSの飛び）があるとき、欠損以降の境界が欠損の合計だけ遅れる（BS11の録画には約14.7分ごとに約3秒の欠損があり、2.9〜5.7秒遅れた）。chapter_exeの音声の時間軸が欠損を詰めている見込み（ソースは未確認）で、logoframeのフレーム番号は映像のPTSの順に一致する。欠損のある録画では、ロゴの境界と無音の境界が欠損の分ずれて join_logo_scpに入力される（影響の大きさは未確認）。区間の名前（CM・番宣・提供など）は診断のために`label`へ記録する | — |
| 6後処理 | `packages/shared/src/domain/cm-segments.ts`（副作用なし）：3秒未満の区間を破棄し、隣り合う区間を統合する。**一致率が50 %未満なら結果を使わない**（作成に失敗したロゴは30.8 %で、番組の7割をCMとした）（`skipped`、`logo_absent`。その番組にロゴが出ていないか、ロゴが変更された）。**CMの合計が録画の4割を超えたら使わない**（`implausible`）。録画の冒頭と末尾で切れた区間（前後の番組のCM）は残す | — |
| 7変換済みの原点 | `converted.path`があれば、ffprobeで`format.start_time`を読み込み、PTSに換算して返す（§4.6） | 読み込めなくても検出は成功 |
| 8登録依頼 | `registry`キューに`register-cm-segments {analysisId, attempt, recorder, recordId, logoId, outcome（done／skipped／failed）, skipReason?, originPts, playOriginPts, matchRate, segments, durationMs, converted? {mediaId, playOriginPts}, startedAtMs, finishedAtMs, error?, metrics}`を積み、作業領域を削除する | |

- ツールの呼び出しは`apps/worker/src/adapters/cm/`の薄いアダプタ（`dtvindex.ts`、`chapter-exe.ts`、`logoframe.ts`、`join-logo-scp.ts`）に集約し、引数の組み立てと出力の読み取り（`logoframe.txt`、`plan.tsv`、`jlscp.txt`）を単体テストする。ツールの場所は`MIRUNE_BIN_DTVINDEX`・`MIRUNE_BIN_CHAPTER_EXE`・`MIRUNE_BIN_LOGOFRAME`・`MIRUNE_BIN_JOIN_LOGO_SCP`・`MIRUNE_JL_DIR`の環境変数 → PATHの順（`toolchain.ts`）。4つ揃わなければ、そのworkerは`cm-detect`と`cm-logo`を処理しない（`workers.capabilities`に`cm`を記載しない）。
- JLのスクリプトは`JL_標準.txt`を使用する。局と番組名でスクリプトを選択する`JL_ANYSEL.txt`（環境変数`SERVICE_ID`と`CLI_IN_PATH`を読む。`JL/doc/起動選択データ説明.txt`）は使用しない（効果は未確認）。`JL_標準.txt`のみでは、BS11の通販のCM（15秒単位で並ばない）を1か所丸ごと見落とし、時代劇ではCMのあとの局の告知を番組とした。
- 標準エラーとログは`logs/jobs/<jobId>.log`にそのまま記録する（変換と同じ）。

**実装**：`apps/worker/src/jobs/cm/cm-detect.ts`（手順）、`fetch-record.ts`（1〜3。logo-checkと共用）、`adapters/cm/pipeline.ts`（4・5）。細部：

- 1の大きさの照合は、`expectedSizeBytes`と異なれば上書きが始まった（冒頭が削られた）ものとして`skipped`（`overwritten`）にする。記録が削除されていた（404）ときも同じ。作業領域の空きがなければ試行回数を消費せずに10分後へ延期する。ロゴのデータがRedisにない・内容が異なるときは失敗（再試行）にし、coordinatorが突き合わせのたびに再配置する。
- 4で索引を読み込んだ時点で大きさがロゴと異なれば、chapter_exe・logoframeを実行せずに`skipped`（`size_mismatch`）を返す。
- 5のtrim-planは使用しない（logo-checkも同じ。アダプタの引数と読み取りは持つ）。フレームレートは1001/30000秒に固定せず、`dtvindex info`の`frame_rate`を使用する（地デジ・BSは30000/1001なので同じ）。区間の名前（`label`）は`jlscp.txt`の構成のうち、区間に最も重なる「L」以外の名前。
- 6の「隣り合う区間を統合する」は、番組の区間を重ね合わせてから補集合を求めることで行う（CMの区間どうしが接することはない）。安全側の規則で使用しない結果も、区間と一致率は診断のために記録する。
- 7の変換済みのファイルは、`MIRUNE_ARCHIVE_ROOT`の下にあるときのみ読み込む。
- ツールの失敗はBullMQが再試行し（5分 → 25分）、最後の試行も失敗したらWorkerが`outcome: 'failed'`を登録する（通知しない）。

### 4.6 時刻の基準（DRと変換済みの0.567秒）

- **事実**（実測）：変換済みの映像の`start_time`はDRより0.5672秒（17コマ）遅い。音声の`start_time`は同じ。tsreplaceは映像のみを置き換えるため、同じ場面のPTSは同じ。comskipのように「最初の映像のフレームを0秒」とするツールの結果は、変換済みに適用すると0.45〜0.60秒遅く出た。
- **再生の時間軸はプレーヤーの実体ごとに原点が違う**：DRは記録の冒頭の最初の映像PTSを0秒とする（`playback.md` §9.3、`locate.ts`）。DRのセッション（streamer）の出力の0秒は、ffmpegが最も早いストリームを0秒にするため、流し始めた位置の音声の先頭（最初の映像より0.3〜0.4秒手前）になる。そのままでは位置の表示とCMの区間が、音声の先行分（0.2〜0.4秒）だけ手前にずれる。そのためstreamerが、DRの時間軸の決まり（映像の時間軸）に合わせてセッションの0秒を揃える：ffmpegに流す先頭の部分から、開始位置の最初の映像より前の時刻の音声・字幕のPESを除外する（同じ長さのnullパケットに置き換える。`adapters/playback/lead-trim.ts`、`feeder.ts`の`transform`）。これで出力の0秒が`originSec`の映像に揃い、データ放送の基準（流した最初の映像PTSを断片の0秒とする）も一致する。DRの時間軸を`format.start_time`に変更する案は、`play_origin_pts`・続きから再生の位置・`locate.ts`の補正をすべて変更することになるため採用しない。冒頭からのセッションの`originSec`が負になる案も、`sessionInfoSchema`とプレーヤーの位置の扱いを変更することになるため採用しない。ffmpegの`-ss`（標準入力の入力に音声の先行分を渡す）は、音声を詰め替える（`-c:a copy`）と破棄の仕方が値によって変化した（FFmpeg 9.0）ため採用しない。変換済みはファイルに`-ss`で入るため、ffmpegの入力の原点（`format.start_time`、映像と音声の早い方。変換済みでは音声の先頭）を0秒とする（ffmpegの入力の`-ss`は`start_time`からの位置として扱われる見込み）。どちらの原点も0.567秒の差とは独立に決まるため、固定の値で補正しない。実測では、変換済みの映像の開始の遅れは録画によって異なった（日テレのドラマ0.200秒＝6コマ、BS11のアニメ0.567秒＝17コマ）。
- **決め方**：
  1. 区間は`cm_analyses.origin_pts`（解析した実体の区間の原点のPTS。DRの記録の冒頭の最初の映像PTS。§4.5の3・5）と、そこからのミリ秒`segments[].startMs/endMs`で持つ。
  2. 実体ごとの再生の原点のPTSを`program_media.play_origin_pts`に持つ。DRは`register-cm-segments`の`playOriginPts`（記録の冒頭の最初の映像PTS。DRの再生が0秒とする時刻）で埋める。DRでは区間の原点も最初の映像PTSなので、`originPts`と`playOriginPts`は同じ値になる（差は0）。項目は分けて持つ。ロゴの確認（logo-check）の結果も同じ2つの原点を持ち（`cmCheckSchema`の`originPts`・`playOriginPts`）、ロゴの使用開始時に登録する。変換済みは`register-converted`がffprobeの`format.start_time`から埋める（`adapters/ffmpeg/ffprobe.ts`に`format.start_time`の読み取りを追加する）。変換済みのセッションの0秒は`-ss`の基準の`format.start_time`のままである。区間の原点がDRの最初の映像PTSでも、変換済みの原点は`format.start_time`のままである（実測の3本で、変換済みの`format.start_time`はDRの`format.start_time`と同じ値だった。変換済みの秒は区間の秒＋音声の先行分）。検出より前に変換した番組は、cm-detectの7で埋める。**ロゴを使い始めたとき**に確認の結果をそのまま登録した番組（§4.4の5）は検出を経由しないため、cm-detectの7が働かない。そのため、`registerChecksAsAnalyses`のあと、`enqueueConvertedOrigins`（coordinator）が、区間が使用できる（`done`）記録の変換済みで`play_origin_pts`が空のものに`cm-origin`キューの`converted-origin {mediaId, path}`を積む。encoderがffprobeの`format.start_time`を読み込んで`register-cm-origin`で返し、coordinatorが空のときのみ書き込む。同じ`enqueueConvertedOrigins`は片づけ（`sweepCmAnalyses`、突き合わせのたび）でも呼び出し、積み損ねた分、読み込めなかった分、空のまま登録されている分を埋める（1回に100件まで。ジョブIDは変換済みの行ごと）。
  3. 再生する実体の秒 = `startMs ÷ 1000 ＋ wrap33(origin_pts − play_origin_pts) ÷ 90000`（`packages/shared/src/domain/cm-segments.ts`の`toMediaSeconds`。折り返しは`ts-time.ts`の`ptsDiffSec`と同じ扱い）。
  4. `play_origin_pts`がない実体では差を0とし、ログに記録する（ずれは最大0.6秒程度）。**変換済みで空のとき**は、区間の秒が音声の先行分（0.3〜0.4秒）だけ早く出る（`cm-playback.integration.test.ts`）。番組の冒頭は欠けない方向で、区間は消失せず、DRの区間は影響を受けない。空であるのはcm-originが読み込むまでの数分で、読み込めれば次に開いたときから修正される。
- **移動先**：**番組の頭を欠かさないよう、「スキップ」と自動でとばすときは、区間の終わりの0.5秒手前へ移る**（CMの最後が0.5秒前後映る）。
- **移動先の実測**（日テレ3本）：区間の終わりの0.5秒手前へ移動した絵は、狙いの位置（映像の時間軸）に対して、DRの冒頭からのセッションの中の移動で+0.04秒、DRの途中から始めたセッションで−0.02〜+0.04秒、変換済みのセッションの中の移動で+0.04秒。番組の冒頭に対しては、どれも0.45〜0.54秒手前（狙いどおり）。**変換済みの途中から始めたセッションは、詰め替えが狙いのあとのキーフレームから始まる**ため、狙いより0.06〜1.47秒あとの絵になり、番組の冒頭を最大0.93秒欠く。変換済みの詰め替えでは断片がすぐ揃うため、通常の「スキップ」はプレーヤーのセッションの中の移動になる（`player-seek.ts`の`decideSessionSeek`）。途中から開始し直すのは、その位置がまだ生成されていないときや解像度を変更したときで、そのときのみ欠ける。修正する場合は、streamerが詰め替えを狙いの手前のキーフレームから開始し、そのキーフレームの秒を`originSec`として返す（未着手。`playback.md` §9.3）。hls.js・Safariでの表示のずれは未確認。
- 続きから再生（`playback.md` §10.1）も、同じ`play_origin_pts`を使用すれば厳密に揃えられる。この設計の範囲には含めない。

### 4.7 キューとワーカー

| キュー | ジョブ | 処理する役 | 同時 | 備考 |
| --- | --- | --- | --- | --- |
| **`cm-detect`**（`queueNames.cmDetect`） | `cm-detect`。ジョブIDは`cm-detect-<analysisId>-<attempt>`（`cm_analyses`の行は同じ記録・同じロゴで1つ。ロゴを変更すれば別の行。BullMQのjobIdは`:`を含められない） | encoder | マシンごとに1。変換の順番待ちがなく、視聴のための変換が動作していないときのみ`workers.cm_detect_concurrency`（既定1）まで（§4.22の9） | 優先度はDRの上書きまでの残り（積んだ時点の分。短いものから）。変換が録画データを残した番組は360分より後ろにしない（§4.22の8）。失敗は2回まで再試行し、あとは`failed`で通知しない |
| **`cm-logo`**（`queueNames.cmLogo`） | `logo-scan`（解析）、`logo-check`（確かめ）。ジョブIDは`cm-logo-<logoId>-<種類>-<attempt>`（`attempt`は`cm_logos.params.attempt`。BullMQのjobIdは`:`を含められない。番号を含めた理由は、確認の入れ替えや代わりの確認（`attempt`を進めて同じ種類を積み直す）が、前の番号の完了済みのジョブと同じIDで弾かれないようにするため） | encoder | 1（このMirune全体で1つ。`mirune:cm-logo:lock`） | 利用者が画面で待つ処理なので、`cm-detect`より先に実行する。`cm-detect`の待ち・実行とは無関係に進む（下の「ロゴ作りの順番」） |
| **`cm-logo-frame`**（`queueNames.cmLogoFrame`） | `logo-frames`（範囲を選択する台の場面、1枚）。ジョブIDは`cm-logo`と同じ形 | encoder（`cm-logo`と同じ条件のマシン） | マシンごとに2。このMirune全体の鍵は取得しない | 利用者が画面で数秒待つ処理。録画の数MBを読み込んでffmpegを1回実行するのみなので、`cm-logo`・`cm-detect`・変換の後ろに並ばず、それらと並行して実行する（§10「場面は1枚」） |
| **`cm-origin`**（`queueNames.cmOrigin`） | `converted-origin`（変換済みのファイルの再生の原点を読み込む。§4.6）。ジョブIDは`cm-origin-<変換済みの行の番号>` | encoder（ffprobeがあるマシン。CMのツールは不要） | マシンごとに1。鍵も絞りも参照しない | ffprobeを1回実行するのみ（数十ミリ秒）なので、`cm-detect`の待ちに並ばず、すぐに実行する。失敗は30秒後に1回のみ再試行する。ファイルがない・読み込めないときは何も返さず、coordinatorの片づけが積み直す |
| `registry`（既存） | `register-cm-frames`、`register-cm-scan`、`register-cm-check`、`register-cm-segments`、`register-cm-origin`（変換済みの再生の原点）、`cleanup-cm-logos`（ロゴの画像の片づけの依頼。§4.8） | coordinator | — | encoderはDBに書き込まない（`skeleton.md` §4.1） |

- **積むのはcoordinator**：突き合わせ（`skeleton.md` §4.2の`reconcile`）で、次の条件をすべて満たせば、`cm_analyses`を`queued`で作成して積む。記録が`available`になり、`decideConversion`で対象（§9の4）となり、局に使用中のロゴがあり、同じ記録・同じロゴの`cm_analyses`がないこと。DRが上書きされたら、待っているジョブを破棄する（`skipped`、`overwritten`）。
- **処理するのはencoderの役のマシン**（CPUのみ使用する）。追加の変換マシン（パターン5）でも、ツールが揃っていれば処理する。`nice -n 19`、`ionice -c3`。
- **変換と視聴を優先する**（`ConvertThrottle`と同じ仕組みに`cm`を追加する）：次のいずれかの間は、新しい`cm-detect`を開始しない（実行中のものは停止しない）。視聴のための変換が動作している、`convert-urgent`に待ちがある、`cm-logo`が動作している、変換の受け付けを停止する合図（`mirune:convert:drain`）がある。「変換を行う時間帯」の外は停止する。ただしDRの上書きまで6時間を切った番組は、時間帯の外でも実行する。`cm-logo`は時間帯に関係なく実行する（利用者が待っている）が、`convert-urgent`の待ちと停止の合図には従う。
- **場面の1枚（`cm-logo-frame`）**：急ぎの変換の待ち、停止の合図（`mirune:convert:drain`）、「中止」の合図のいずれも参照しない。数秒で完了し、待たせると画面の「場面を用意しています」が長くなるためである。また「中止」の合図は解析の停止後1時間残るため、参照すると「別の場面にする」が無言で終了する。workerを停止したときのみ10秒後へ延期する。`cm-detect`の絞りの「ロゴ作りが動いている」（このMirune全体の鍵）にも数えない。`cm-logo`に並べると、数分かかる確認・解析の後ろで待つためである。`cm-logo`に積まれた`logo-frames`は、`cm-logo`のWorkerがそのまま実行する。
- **ロゴ作りの順番**（ロゴ作りは、番組ごとの検出の待ちに関係なく行える）：
  - ロゴ作り（場面・解析・確認）は、番組ごとの検出（`cm-detect`）の待ちや実行を待たない。キューもWorkerも別で、`cm-logo`のWorkerが参照するのはこのMirune全体の鍵、急ぎの変換の待ち、停止の合図、中止の合図のみ。逆に`cm-detect`は、ロゴ作りの鍵がある間は新しく開始しない。
  - すでに実行中の`cm-detect`は停止しない。ただしロゴ作りのツールは`ionice -c2 -n7 nice -n 10`（`priority.ts`の`interactive`）で実行し、`cm-detect`（`ionice -c3 nice -n 19`）より先にCPUと読み書きを確保する。変換・視聴（nice 0）よりは下。
  - 場面の1枚は解析・確認とも別の枠（`cm-logo-frame`）で、すぐに実行される。
  - 解析・確認はこのMirune全体で1本ずつのまま。解析は録画全体を復号し、確認は録画3本に検出のツールを適用するため、CPUを多く使用する。`cm-detect`・変換と同じマシンで動作するため、2本並行するとどちらも遅くなり、利用者の待ちはほとんど短縮しない。ある局の解析・確認の実行中に別の局の解析を開始したら、その処理は順番待ちになる（15秒おきに鍵を再確認する）。画面は「順番を待っています。BS11のロゴの確認が完了すると、続けて開始されます（ロゴの解析と確認は1つずつ行います）。」のように、何の後ろで待っているかを表示する。webは、待っている処理について、次の順で理由を返す（`signals.ts`の`cmLogoProgress`の`blocker`、`cm-skip.ts`の`toLogoJobView`）。`cm-logo`で実行中のほかのロゴの処理（局の名前と解析・確認）、なければ急ぎの変換の待ち（「視聴のための変換が始まると、続けて開始されます。」）、なければ停止の合図（「更新の準備のため、停止しています。…」）。
- **止まった確かめの片づけ**（`cm-logos.ts`の`sweepStalledCmLogoChecks`を突き合わせのたびに呼び出す）：`registerCheck`・`replaceCheck`は、DBの更新と`cm-logo`への積みを同じトランザクションの中で行う。しかし積みはRedisで、DBのコミットとは別の保存先である。そのため積んだあとにコミットが失敗する（または登録の再試行が尽きる）と、DBは`checking`のまま確認の処理がない状態になりうる（積んだ処理の番号はDBに残らず、結果は古い番号として破棄される）。検出の条件：`checking`で、`updated_at`が30分（`CM_LOGO_CHECK_STALL_MS`）以上前、かつ現在の番号の`logo-check`のジョブがキューで実行されていない（待ち・遅延・実行中でない）。確認は1〜2時間かかるため時間のみでは判断せず、実行中のジョブがあれば変更しない。部分の結果の登録でも`updated_at`は進む。
  - **終わらせ方は、積み直さず、今ある結果で判定する**（`settleChecks`）。積み直しは、残りの録画、入れ替えの回（`checkRun`）、進み具合の基準（`progressBase`）、入れ替えの録画を再構成する必要がある。また原因が続けば同じ重い確認（録画3本にCMのツールを適用する）を繰り返す。現在の結果での判定は、確認した録画が少ないほど判定が控えめになる（別の録画が2本そろわなければ「確認してください」まで、1本もなければ「合っていません」）。そのため少ない結果で「使えます」になる心配がなく、冪等で、何度呼び出しても同じ。確認できた録画が1本もなければ失敗（`tool_failed`）にし、利用者は画面の「もう一度確認する」で再確認できる。
  - 登録と同じ行のロック（`FOR UPDATE`）を取得してから、状態・番号・時刻を再確認する（待つ間に結果の登録や取り消しがあれば変更しない）。
- **取り消し**：画面の「中止」で、Redisの`mirune:cm-logo:cancel:<logoId>`（期限1時間）を設定し、encoderが2秒おきに確認して停止する（変換の取り消しと同じ方式、`skeleton.md` §4.3）。
- **ロゴの受け渡し**：DBの`cm_logos.lgd`が正。coordinatorが、ロゴの使用開始時と起動時に、使用中のロゴの .lgdをRedisの`mirune:cm-logo:lgd:<id>`（期限なし）にコピーする。encoderは`sha256`で照合する。encoderがDBに接続せず、別のマシンでも同様に読み込めるようにするため。
- **画像の置き場**：候補の場面、ロゴの絵、確認のサムネイルは、既定の保存先（ペイロードの`targetStorage {id, path}`）の`cm-logos/<局のid>/<ロゴのid>/`に書き込む（変換済みのサムネイルと同じく、webはarchiveの読み取りのマウントで配信する）。自動削除はこのディレクトリを対象にしない。ロゴを削除したら、coordinatorが片づける（§4.8「画像の片づけ」）。
- CMの位置を解析する番組の実行中・待ち・判別できなかった数、ロゴの解析の進み具合、待機の理由は、設定の「処理の状況」に表示する（`settings.md` §12.4）。

**実装**：coordinatorは`roles/coordinator/cm-detect.ts`、encoderは`roles/encoder/cm-detect.ts`と`cm-detect-gate.ts`。

- 積む（`enqueueCmDetections`）：突き合わせ（`reconcileAll`の最後）のたびに、使用中のロゴのある局の、録画が終了しDRが残る（`available`か`copied`、上書きまで30分以上）番組を上書きの近い順に確認する。`decideConversion`が変換すると決定する番組（残す時間帯の番組と、時間帯の外で「残す」にした番組。§9の4）で、使用中のロゴでの行がなければ`queued`の行を作成して積む。同じ局に大きさの異なる使用中のロゴが複数あれば、使用開始の新しいものから試し、`size_mismatch`なら次の突き合わせで別のロゴを試す。ロゴの使用開始時（`request-cm-logo`の`publish`）にも、その局について同じ処理を行う（さかのぼり。§9の2）。ロゴを変更すれば新しいロゴでの行がないため、DRが残る番組は再検出される。
- 片づけ（`sweepCmAnalyses`）：待っている行のうち、DRが上書きされた（されそうな）ものは`skipped`（`overwritten`）、局がそのロゴの使用を終了したものは`skipped`（`logo_retired`）にし、ジョブを取り下げる（実行中のものは結果を待つ）。キューからジョブが消失していれば積み直す。使用中のロゴのデータがRedisになければ再配置する。
- 絞り：Workerは、どの番組にも当てはまる停止の理由（視聴の変換中、急ぎの変換の待ち、ロゴ作りが動いている、停止の合図）がある間はジョブを取得しない（5秒おきに再確認する。`ConvertThrottle`は変換のツールがないマシンでは作成されないため、別に持つ）。ジョブを取得したときにも理由を再確認し、あれば1分後へ延期する。「変換を行う時間帯」（このマシンの設定）の外では、上書きまで6時間を切った番組のみを実行し、ほかは10分後へ延期する。
- 更新のときは待たずに停止する（§10）：変換の受け付けを停止する合図（`mirune:convert:drain`）の間は、`cm-detect`も`cm-logo`も新しく開始しない（`cm-detect`はWorkerを停止し、`cm-logo`はジョブを取得した時点で15秒後へ延期する）。管理コマンド`convert drain --wait`（更新コマンドが呼び出す）は変換中のみを待ち、CMの解析の完了は待たない。実行中のCMの解析は、種類・番組名（ロゴの処理はロゴの番号）・局・段階・割合・残りの目安・マシンを「終わりを待たない」と添えて表示するのみとする。番組ごとの検出の残りの目安は、番組の長さの2割（§3.4の多いほう）から経過を引いた見込みで、「（目安）」と添える（`cli/convert-commands.ts`の`cmDetectEtaSec`）。`convert status`はCMの解析中・解析待ちの数を表示する。
  - **止まるとき**：`worker`の停止の合図（SIGTERM。Dockerの入れ替え・再起動）で、encoderは実行中のCMのツール（dtvindex、chapter_exe、logoframe、join_logo_scp、ffmpeg）にSIGTERMを送信する。2秒（`CM_KILL_GRACE_MS`。変換の10秒より短い）で終了しなければSIGKILLにする。ジョブは失敗にせず、`moveToDelayed`で10秒あとへ戻す（BullMQの`skipAttempt`。試行の回数`attemptsMade`を消費しない）。Dockerがコンテナを停止する猶予（既定10秒）のうちに終了する（試験で約2秒）。
  - **止まったジョブ（stalled）に任せない理由**：BullMQは、ロックの切れた実行中のジョブを待ちに戻すとき`stalledCounter`を1つ増やし、`maxStalledCount`（3）を超えると失敗にする（`moveStalledJobsToWait`、bullmq 6.7.1で確認した）。試行の回数は消費しないが、更新のたびに強制終了で停止すると4回目で失敗になり、`cm-detect`は突き合わせでも積み直されない（キューに失敗のジョブが残る）。待ちに戻す形なら`stalledCounter`も増えない。Dockerの猶予を超えて強制終了されたときのみ、通常どおりロックの期限（120秒）のあとで待ちに戻る。
  - **次の試行**：新しい`worker`は合図が解除されてから最初から再実行する。番組ごとの検出は、取り出した（共用の`cm-source`から引き取った）録画データを、停止のときも作業領域`work/cm-detect-<analysisId>/`に印付きで残す（§4.22の5）。そのため取り出し直さずに使用する（`reuseOwnSource`）。ロゴの解析・確認は録画を読み直す（解析はリングかAPIから直接読み込み、確認は録画ごとに取り出す）。確認は途中まで登録した録画も、同じ録画の結果を置き換えるため重複しない。
  - **画面**：ロゴを作成する画面で待っている解析・確認が中断すると、ジョブは待ちの状態で前の進み具合が残る。webはこれを「中断した」と解釈し（`cm-skip-flow.ts`の`progressView`の`interrupted`）、前の割合・残りの時間を表示しない。代わりに「更新のため一時停止中です。更新が完了すると、最初からやり直します。」（更新の合図があるとき）、「一時停止中です。まもなく最初からやり直します。」（合図がないとき）を表示する。ほかのロゴ・視聴のための変換の後ろで待っていれば、その順番待ちの文を表示する。encoderは開始時に進み具合を空にする（kindとマシンのみ）。停止したジョブが待ちに戻ったときも同様に表示される。番組の詳細の「CM解析中です。」は、中断すると「CM解析の順番待ちです。」に戻る（ジョブが実行中でなくなるため）。
- 調べ直し：`CM_METHOD_VERSION`（`cm_analyses.method_version`）より古い手順で解析済みの行（done・skipped・failed）は、突き合わせの投入（`enqueueCmDetections`）が、DRが残っていれば`attempt`を進めて`queued`に戻し、積み直す（探し直しと同じ流れ。待ち・実行中の行はそのまま。結果を登録するときに現在のバージョンになる）。DRが削除された番組は前の結果のまま使用する（変換済みの秒が音声の先行分だけ早い。番組の冒頭は欠けない方向）。再解析の間、その番組の区間は表示されない。ロゴの確認の結果（`cm_logos.checks`）には手順のバージョン（`methodVersion`、ないものは1）を持たせ、ロゴの使用開始時にそのバージョンで`cm_analyses`へコピーする。古いものは同じ流れで再解析する。
- 探し直し（管理コマンド`cm redetect --channel <局のID>`、`--all`）：`registry`に`request-cm-detect {channelId, force: true}`を積み、coordinatorが使用中のロゴでの行の番号（`attempt`）を進めて`queued`に戻し、積み直す。古い番号の結果は登録しない。

### 4.8 データモデル

```sql
-- 局の透かしロゴのデータ。局ごとに世代（version）を重ねる
CREATE TABLE cm_logos (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel_id bigint NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  version int NOT NULL,                 -- 局ごとに 1, 2, …
  status text NOT NULL,                 -- draft / scanning / checking / ready / failed / active / retired
  verdict text NULL,                    -- good / caution / poor（確かめの判定、§9 の 3）
  frame_width int NOT NULL, frame_height int NOT NULL,   -- 符号化の大きさ（1440×1080 など）
  rect_x int NULL, rect_y int NULL, rect_w int NULL, rect_h int NULL,
  source_recording_id bigint NULL REFERENCES recordings(id) ON DELETE SET NULL,   -- ロゴを作った録画（§4.28）
  source_recorder text NULL, source_record_id bigint NULL,   -- 記録の番号。読み書きしない（予約で録った録画から作ったロゴでは空）
  source_program_id bigint NULL REFERENCES programs(id) ON DELETE SET NULL,
  frames jsonb NULL,                    -- 場面 {round, items: [{index, sec, file}]（1枚）, selected}
  params jsonb NOT NULL DEFAULT '{}',   -- しきい値など
  scan jsonb NULL,                      -- 読んだ・単一色・重なった場面の数、有効な画素、CPU 時間
  checks jsonb NULL,                    -- 録画ごと [{recordingId, recorder?, recordId?, programId, matchRate, segments, thumbs}]（古い項目はrecordingIdがない。§4.28）
  lgd bytea NULL, lgd_sha256 text NULL,
  error text NULL,
  mismatch_since timestamptz NULL,      -- 合わなくなった疑い（§4.10 の 7）
  created_by bigint NULL REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz NULL, retired_at timestamptz NULL,
  UNIQUE (channel_id, version)
);
-- 使用中は局 × 符号化の大きさで 1 つ
CREATE UNIQUE INDEX cm_logos_active_unique ON cm_logos (channel_id, frame_width, frame_height) WHERE status = 'active';
-- 作業中（draft〜checking）は局ごとに 1 つ
CREATE UNIQUE INDEX cm_logos_working_unique ON cm_logos (channel_id) WHERE status IN ('draft', 'scanning', 'checking');

-- 記録（録画）ごとの CM の区間。DR と変換済みで共通
CREATE TABLE cm_analyses (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  mirakc_recorder text NOT NULL,
  mirakc_record_id bigint NOT NULL,
  program_id bigint NULL REFERENCES programs(id) ON DELETE SET NULL,
  logo_id bigint NOT NULL REFERENCES cm_logos(id) ON DELETE CASCADE,
  status text NOT NULL,                 -- queued / running / done / skipped / failed
  skip_reason text NULL,                -- overwritten / size_mismatch / logo_absent / implausible / logo_retired
  source text NOT NULL DEFAULT 'broadcast',   -- broadcast / converted（どちらに当てたか）
  method_version int NOT NULL,          -- 手順・道具・JL を改めたら上げる
  attempt int NOT NULL DEFAULT 0,       -- 探し直しの番号（古い番号の結果は登録しない）
  origin_pts bigint NULL,               -- 解析した実体の区間の原点の PTS（90kHz、33 bit。最初の映像の PTS。§4.6）
  segments jsonb NULL,                  -- [{startMs, endMs, label}] origin_pts からのミリ秒
  match_rate real NULL,                 -- 一致率（0〜1）
  metrics jsonb NULL,                   -- CPU 時間、道具ごとの時間、区間の数
  error text NULL,
  started_at timestamptz NULL, finished_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (mirakc_recorder, mirakc_record_id, logo_id)
);
ALTER TABLE program_media ADD COLUMN play_origin_pts bigint NULL;   -- 再生の原点の PTS（§4.6）
ALTER TABLE users ADD COLUMN auto_skip_cm boolean NOT NULL DEFAULT false;
```

- マイグレーションは次の番号の1本（`packages/shared/src/db/migrations/0017_cm_detection.sql`、Drizzleのスキーマは`schema/cm.ts`）。`running`は使用していない（encoderはDBに書き込まず、開始の時刻は結果と一緒に届く）。`logo_retired`は、待っている間に局がそのロゴの使用を終了したことを表す。
- 再生画面が使用する結果は、記録ごとに「局の使用中のロゴでの`done`」、なければ「最も新しいロゴでの`done`」。局がロゴの使用を終了したら（§4.10の6）、その局の結果は表示しない（行は削除しない）。使用中のロゴで解析して安全側の規則で使用しないと決定した（`logo_absent`・`implausible`）記録は、古いロゴでの`done`があっても表示しない（`cm-segments.ts`の`pickCmAnalysis`）。
- 区間は1番組で多くて20程度なので、jsonbで持つ（区間ごとに検索・編集しない。手動の修正を実装するときは §9の5）。
- 世代：使い終わったロゴ（`retired`）は局ごとに新しい5つまで残し、それより古いものは、`cm_analyses`の行ごと削除する（その記録は、使用中のロゴで再解析していなければ区間がなくなる）。`failed`と、`ready`のまま7日使用されなかったものは削除する。
- **ロゴの画像の片づけ**（`cm-logo-cleanup.ts`）：
  - 削除するのは **coordinatorだけ**（`roles/coordinator/cm-logo-cleanup.ts`の`sweepCmLogos`）。webは保存先を読み取り専用でマウントするため削除できない。`DELETE /api/settings/cm-skip/logos/:id`は行を削除したあと、`registry`に`cleanup-cm-logos`（内容なし）を積む（`signals.ts`の`signalCmLogoCleanup`）。**webはパスもidも渡さない**：削除の対象はcoordinatorが保存先とDBの行を確認して決定する。積めなくても、突き合わせ（5分ごと。`reconcileAll`の最後）のたびに同じ片づけを行うため、画像が残り続けることはない。
  - 画像：使用できる保存先（`kind = archive`）ごとに `cm-logos/<局のid>/<ロゴのid>/` を列挙し、`cm_logos`に同じ（局、ロゴ）の行がない置き場を削除する（先に列挙してから行を取得する。置き場は行の作成後にできるため、列挙された置き場の行は必ず先に存在する）。局のディレクトリが空になれば削除する。`cm-logos/`自体と保存先のほかのファイルは変更しない。
  - 世代：同じ片づけが先に、上の規則で`cm_logos`の行を削除する（`cm_analyses`は`ON DELETE CASCADE`で一緒に削除される。Redisの .lgdも削除する）。画像は同じ片づけの後半で、行がなくなった置き場として削除される。`retired`の5つは使用を終了した時刻の新しい順（同じ時刻なら番号の大きいほう）で、局ごとに数える。細部：(a) `failed`は、局のページが失敗の理由を表示する（§4.10）ため、**1日たってから**削除する（`updated_at`から）。(b) `ready`は`updated_at`から7日。(c) `active`と作業中（`draft`・`scanning`・`checking`）は削除しない。(d) `queued`・`running`の検出が残るロゴは、`sweepCmAnalyses`が待ちを取り下げるまで削除しない。
  - 安全：削除するのは、保存先と`MIRUNE_ARCHIVE_ROOT`の**両方**の下の `cm-logos/` の中のみ（`adapters/cm-logo-files.ts`）。ディレクトリ名は`parseCmLogoIdName`（`/^[1-9]\d{0,14}$/`で、安全な整数）を通過した数字のidのみで、パスはその数字と定数から組み立てる（`..`、`0`、符号、小数、空白、全角数字、桁あふれは読まない）。`cm-logos`・局のディレクトリ・ロゴのディレクトリがシンボリックリンクで外を指していれば、変更せずに拒否する。中のファイルは決まった名前の通常ファイル（`CM_LOGO_FILE_NAME`。webが配信する画像の名前と同じ決まり）のみを削除する。シンボリックリンク・ほかの名前・ディレクトリが含まれていれば、置き場を残して警告する（再帰の削除は実装しない）。試験は `adapters/cm-logo-files.test.ts`（外を指すリンク、不正な番号、置き場の外）、`packages/shared/src/domain/cm-logo-files.test.ts`、`roles/coordinator/cm-logo-cleanup.integration.test.ts`。

### 4.9 API

| 要求 | 誰が | 中身 |
| --- | --- | --- |
| `GET /api/settings/cm-skip` | 管理者 | 局ごとの状態（使用中のロゴ、作業中のロゴ、前のロゴ、直近の一致率、合わなくなった疑い）。全録する局のみ（§4.28。予約で録画したDRがある局・ロゴがすでにある局も）。`noCm`（CMのない局か。BSはサービスID、地デジとCSは局名で判定する。`packages/shared/src/domain/cm-no-cm-channel.ts`）、`failed {id, error, createdAt}`（最も新しい失敗したロゴ。作業中・確認済みのロゴがないときのみ）、`active.createdAt` |
| `GET /api/settings/cm-skip/channels/:channelId/recordings` | 管理者 | ロゴ作りに使用できる録画（DRが残る、終了した20分以上。新しい順。30分以上を優先） |
| `POST /api/settings/cm-skip/logos` `{channelId, recordingId}`（§4.28） | 管理者 | `draft`を作成し、`logo-frames`を積む。作業中のロゴが局にあれば409 |
| `POST /api/settings/cm-skip/logos/:id/frames` `{round}` | 管理者 | 別の場面（`round`で位置を変更した1枚）。下書きのときのみ |
| `GET /api/settings/cm-skip/logos/:id` | 管理者 | 状態、進み具合（`job.progress`。場面は`cm-logo-frame`のジョブ）、場面、解析の数、確認の結果 |
| `POST /api/settings/cm-skip/logos/:id/scan` `{frameIndex, rect}` | 管理者 | 矩形を検証（`cm-logo-rect.ts`）して`scanning`にし、`logo-scan`を積む（終了すれば`logo-check`が続く）。もう一度呼び出せば「範囲を選び直す」 |
| `POST /api/settings/cm-skip/logos/:id/cancel` | 管理者 | 中止。`draft`に戻す（1本を入れ替えた確認の中止は`ready`に戻す。§4.19の1） |
| `POST /api/settings/cm-skip/logos/:id/recheck` `{from, to}` | 管理者 | 確認の1本（`from`。解析に使用した録画は不可）を選択した録画（`to`）に入れ替えて再確認する。`ready`のときのみ（§4.19の1） |
| `POST /api/settings/cm-skip/logos/:id/activate` | 管理者 | `active`にし、同じ局・同じ大きさの前のロゴを`retired`にする。確認の結果を登録し、さかのぼる番組（§9の2）を積む。「前のロゴに戻す」も同じ要求 |
| `DELETE /api/settings/cm-skip/logos/:id` | 管理者 | 作業中・使い終わったロゴを削除する（使用中は409）。行を削除したあと、画像の片づけをcoordinatorに依頼する（`cleanup-cm-logos`。§4.8） |
| `POST /api/settings/cm-skip/channels/:channelId/stop` | 管理者 | 使用中のロゴを`retired`にし、その局のCMの検出を終了する |
| `GET /api/settings/cm-skip/logos/:id/files/:name` | 管理者 | 場面・ロゴの絵・サムネイル（名前は決まった形のみ。保存先の下か`realpath`で確認する） |
| `PUT /api/me/auto-skip-cm` `{autoSkipCm}` | 各ユーザー（自分の分） | 「CMを自動でスキップする」（`apps/web/src/lib/cm-playback.ts`の`getAutoSkipCm`・`setAutoSkipCm`） |
| 再生画面のページ（サーバー側） | ユーザー | `getWatchTarget`が`cm_analyses`を取得し、実体ごとの秒に換算した区間（§4.6）を`WatchTarget.cm`に格納する（追加の往復なし）。形は`{broadcast: {startSec, endSec}[], converted: {startSec, endSec}[]} | null`（DRと変換済みのそれぞれの冒頭からの秒。区間がない実体は空の配列）。未解析・解析中・結果を使用しない・局がロゴの使用を終了した・録画中ならnull。`autoSkipCm`は`getAutoSkipCm(db, userId)`で読み込む。この値を`Player`に渡す |
| 管理コマンド | — | `cm status`（局ごとのロゴ、ロゴ作りと番組ごとの検出の数・待ち・失敗）、`cm redetect --channel <局のID>`／`--all`（その局の対象の番組をDRが残る分だけ再検出する）。`cm detect <mediaId> [--source converted]`（1本の再検出）は実装していない（変換済みに適用する手順がまだない） |

設定の要求は、`/api/settings/`配下を管理者のみに通す。この確認と`Sec-Fetch-Site`の確認は、Next.jsのProxy（`apps/web/src/proxy.ts`）で一括して行う。入出力のzodは`packages/shared/src/types/cm.ts`。既存のロゴのデータの読み込み（`POST …/logos/import`、`POST …/logos/:id/check`、`GET …/logos/:id/data`）は §4.17。

### 4.10 ロゴを作る画面（流れと状態。細部は §4.15）

置き場所は §9の1（設定の「CMスキップ」`/settings/cm-skip`）。

1. **局の一覧**：全録する局ごとに1行。状態は「ロゴのデータがありません（CMの位置を調べていません）」「作成中」「使用中（11/9に作成。ロゴが映っていた割合82 %）」「ロゴが合っていない可能性があります」。ボタンは「ロゴを作る」／「作り直す」。CMのない局（NHK・放送大学・有料の映画局・通販局。サービスIDと局名から判定する）は、閉じた枠「CMのない局」に集約する（作成は禁止しない）。説明文は「局の透かしロゴ（画面の隅に出ている半透明の局名）を手がかりに、CMの位置を調べます。ロゴのデータを作った局の、残す時間帯の番組で調べます。」の趣旨。
2. **録画を選ぶ**：使用できる録画の一覧（番組名、日時、長さ）。既定は直近の30分以上の番組。説明に「背景の変化が多い番組（アニメ、バラエティなど）が向いています。ロゴが番組の間ずっと出ている番組を選んでください。」の趣旨。
3. **場面を選ぶ**（1枚。§10）：録画の途中の1か所の1枚（Iフレーム、符号化の大きさのJPEG）を大きく表示する。位置は最初が録画の40 %（番組の冒頭と末尾のCMを避ける）、「別の場面にする」で25 %、55 %、70 %、32 %、62 %、47 %、18 %、78 %、そのあとは15〜85 %を黄金比で埋める（`logo-frames.ts`の`framePosition`）。その位置から録画の6 MBのみを読み込み、最初のIフレームをJPEGにする（録画全体は読み込まない・取り出さない。取り出せなければ3 %ずつ先で2回まで再試行する）。ロゴがはっきり見えれば「この場面で範囲を選ぶ」。この場面は矩形を描く台にするのみで、解析は録画全体で行う（§4.3）。複数の場面を並べないのは、読み込む箇所が増えて待ちが長くなるためである。
4. **ロゴの範囲を選ぶ**：選択した場面を表示の比率（16:9）で大きく表示し、矩形を描画する。
   - マウス：ドラッグで描画、中をドラッグで移動、角と辺のつまみで大きさを変更する。矢印キーで2画素（Shiftで10画素）移動する。
   - タッチ（細部と理由は §4.15「矩形の描き方」）：ロゴをタップすると、その場所を拡大して範囲を配置する。2本指で拡大（8倍まで）、範囲の角と辺をドラッグして合わせ、範囲の外をなぞって表示する場所を移動する。ロゴは375pxの幅の画面で30×12px程度にしかならないため、指で描く形では合わせられない。
   - 矩形の中を4倍に拡大した見本を横（狭い画面では下）に表示する。
   - 座標は表示の画素から符号化の画素に換算する（`cm-logo-rect.ts`の`displayToCoded`。1440×1080の放送は横を0.75倍）。偶数に丸め、§4.3の決まりから外れたら「解析する」を選択できない（理由を表示する）。
   - 案内：「ロゴの全体が収まり、周りに少しだけ余白がある範囲を選んでください。番組名や時刻の表示が入らないようにしてください。」の趣旨。
5. **解析**：「ロゴを解析する」で`logo-scan`。進み具合のバー（読み込んだ割合）と「使えた場面：N枚」、見込みの残り時間、「中止」。画面を離れても処理は続き、戻れば続きから確認できる。失敗したら理由と「範囲を選び直す」「別の録画で作る」。
6. **確かめる**：ロゴの絵（灰色・黒・白の背景）、録画ごとの「ロゴが映っていた割合」と判定、その録画で検出したCMの区間（シークバーと同じ色で塗った図、区間の一覧、区間ごとのサムネイル2枚）。ボタンは「このロゴを使う」（主）、「範囲を選び直す」、「別の録画で作る」、「やめる」。判定が「合っていません」のときは「このロゴを使う」を選択できない（§9の3）。使用を開始したら局の一覧へ戻り、「使用中」になる。前のロゴは「前のロゴ」の一覧（作成日、割合）に追加され、「このロゴに戻す」で復元できる。局ごとの「CM解析をやめる」もここに配置する。
7. **合わなくなったとき**（`cm-logo-verdict.ts`の`judgeCmLogoMismatch`、coordinatorの`updateLogoMismatch`。録画の新しい順の3本で判定する。通知は`cm_logo_mismatch`、warning、ロゴごとに1回。全録の状態の画面にも注意を表示する）：cm-detectの一致率が、20分以上の番組で続けて3本50 %未満になったら、`mismatch_since`を設定する。局の一覧には「ロゴが合っていない可能性があります。局がロゴを変えた場合は、作り直してください。」を表示する（通知は §9の10）。一致率が回復すれば解除する。

状態の移り変わり（`cm_logos.status`）：

```
draft ──scan──▶ scanning ──成功──▶ checking ──▶ ready ──activate──▶ active ──次のロゴ／やめる──▶ retired
  ▲                 │ 失敗                │ 失敗                                   │ 戻す
  └──範囲を選び直す──┴──▶ failed ◀────────┘                    retired ──activate──┘
中止：scanning・checking → draft
```

- 作成できるのは管理者のみ（ほかの設定と同じ）。

### 4.11 プレーヤーの見せ方（細部は §4.16）

- **シークバーに色**：CMの区間を、シークバーにオレンジ（CMの印の色`#9A5B00`の系統。トークン`--color-bar-cm`（`#d9861a`。確認の図と共通）、再生した範囲に重なる部分は`--color-bar-cm-played`（`#f5ac3f`））で塗る。区間の両端でバーを2px切り、チャプターの区切りのように表示する。凡例は §9の6。
- **「スキップ」**：再生位置がCMの区間（終わりの1秒手前まで）に入ったら、映像の右下（シークバーの上）に「スキップ」（`aria-label`「CMをスキップ」）を表示する。選択すると区間の終わりの0.5秒手前へ移動する（§4.6）。操作部が隠れていても表示する。表示する長さは §9の7。キーは割り当てない。Tabで到達できる。
- **「CMを自動でスキップする」**（`users.auto_skip_cm`、ユーザーごと、既定オフ）：オンのとき、再生が区間の開始を越えたら終わりの0.5秒手前へ移動する。利用者が区間の中へ移動したとき・区間の中から再生を開始したとき（続きから）は自動でスキップしない（「始めから」の0秒が区間の中なら、スキップする）。通知の方法は §9の9。「戻る」を選択したら区間の開始へ戻り、その再生の間はその区間を自動でスキップしない。切り替えの置き場所は §9の8（あわせて「個人設定」にも配置する）。区間のない番組では切り替えを表示しない。
- **移動の仕組み**は現在のシークと同じ（`lib/player-seek.ts`）。DRの再生は変換しながら流すため、CMの終わりが30秒以上先なら再生成（1〜2秒）になる見込み。
- 判定は`apps/web/src/lib/player-cm.ts`（副作用なし。区間に入ったか、スキップを表示するか、自動でスキップするか、戻ったあとの抑制、バーの区間の塗りと切れ目）、描画は`components/player/CmMarks.tsx`（区間の塗り）、`components/player/CmSkip.tsx`（「スキップ」と通知）、`PlayerControls.tsx`（切り替え）、`player/PlayerSheet.tsx`（「その他」の切り替え）。
- 区間がない（未解析、解析中、結果を使用しない）ときは何も表示しない（場所も空けない）。「調べ中」の表示はしない。
- DRと変換済みの両方に表示する（§4.6で秒を補正する）。録画中の番組（始めから再生）には表示しない。
- テレビモード（v2の1）では、色ボタンの1つを「スキップ」に割り当てる案がある（`tv-mode.md`を作成するときに決定する）。

### 4.12 配置パターンごとの動き

| パターン | 動き |
| --- | --- |
| 1. 一体構成 | encoderがリングを直接読み込む（logo-scan）か、mirakc AのAPIで取り出す（cm-detect、logo-check）。ツールはworkerのイメージの中 |
| 2・3・4・6. チューナーPCが別（1台・複数） | 全録の記録は録画サーバーのmirakc Aにあるため、1と同じ。チューナーPCには何も追加しない。記録の鍵は`recorder`ごとに分かれる |
| 5. 変換マシンを追加 | 追加のマシンのencoderも、ツールが揃っていれば`cm-detect`・`cm-logo`・`cm-logo-frame`を処理する。必要なのはRedis（ロゴの .lgdもここから）、mirakc AのAPI、保存先（画像を書き込む）の3つで、変換と同じ。DBには接続しない。変換が残した録画データは、残したマシンの検出に割り当てる（取得してから判定。§4.22の7） |

全録から除外した局の録画（§4.24）は、リングを直接読み込むため、どのパターンでも録画サーバーのencoderが処理する（パターン5の追加のencoderは、後へ延期する）。

どのパターンでも、ロゴを作成する画面と再生画面はwebのみで動作し、encoderとはRedisと保存先を介して連携する。

### 4.13 置き場所（ファイル）

| 場所 | 中身 |
| --- | --- |
| `deploy/worker/Dockerfile` | 多段ビルドでdtvindex・chapter_exe・logoframe・join_logo_scpをcommitで固定してビルドし、実行ファイルとJLのディレクトリ一式を含める（3変種とも）。`THIRD_PARTY.md`にバージョンと出所。chapter_exeには`deploy/worker/patches/chapter_exe-aac-errors.patch`を適用する（AACの壊れたパケットで録画全体の処理を中止しないため） |
| `apps/worker/src/adapters/cm/` | `dtvindex.ts`、`chapter-exe.ts`、`logoframe.ts`、`join-logo-scp.ts`（引数と出力の読み取り） |
| `apps/worker/src/adapters/ffmpeg/frames.ts` | 1枚の場面のJPEG、矩形の切り出しの生の画素、生の画素からPNG |
| `apps/worker/src/jobs/cm/` | `logo-estimate.ts`、`logo-frames.ts`、`logo-scan.ts`、`logo-check.ts`、`cm-detect.ts`、`fetch-record.ts`（取り出しと原点の読み取り。logo-checkとcm-detectで共用） |
| `apps/worker/src/adapters/playback/lead-trim.ts`、`ts-time.ts`の`readStartLeadSec` | DRのセッションの冒頭から、最初の映像より前の時刻の音声・字幕のPESを除外する（出力の0秒を映像の時間軸に揃える。§4.6）。ffmpegの0秒が最初の映像の何秒手前かを読み取る |
| `apps/worker/src/roles/encoder/` | `cm-logo.ts`（Worker。`startCmLogoWorker`が解析・確認、`startCmLogoFrameWorker`が場面の1枚）・`cm-detect.ts`（Worker）・`cm-origin.ts`（変換済みの再生の原点を読み込むWorker）、`cm-detect-gate.ts`（開始してよいかの判定。`ConvertThrottle`は使用せず別に持つ。§4.7の実装） |
| `apps/worker/src/roles/coordinator/` | `cm-logos.ts`（ロゴ作りの登録、.lgdのRedisへのコピー）、`cm-detect.ts`（突き合わせでの投入と片づけ、`register-cm-segments`、合わなくなった疑いの判定、変換済みの再生の原点を読み込む処理の投入と`register-cm-origin`）、`cm-logo-cleanup.ts`（世代の片づけとロゴの画像の片づけ、§4.8） |
| `apps/worker/src/jobs/cm/shared-source.ts`、`roles/encoder/cm-source.ts`、`packages/shared/src/domain/cm-shared-source.ts` | 変換がコピーした録画データの共用（残す・引き取る・片づけ・決まり。§4.22の12） |
| `apps/worker/src/adapters/cm-logo-files.ts` | ロゴの画像の置き場の一覧と削除（`cm-logos/`の下の数字のidの置き場のみ。§4.8） |
| `packages/shared/src/queue/` | `queueNames.cmDetect`・`cmLogo`・`cmLogoFrame`・`cmOrigin`、ペイロードのzod、`redisKeys.cmLogoLgd`・`cmLogoCancel`・`cmLogoLock` |
| `packages/shared/src/domain/` | `cm-lgd.ts`（.lgdの読み書き）、`cm-logo-file.ts`（既存のロゴのデータの読み取りと変換、§4.17）、`cm-segments.ts`（後処理、`toMediaSeconds`）、`cm-logo-rect.ts`（矩形の決まり、座標の換算）、`cm-logo-verdict.ts`（一致率の判定、合わなくなった疑いの判定）、`cm-no-cm-channel.ts`（CMのない局）、`cm-logo-files.ts`（画像の名前、置き場のidの読み方、世代の片づけで削除するロゴの選択方法） |
| `packages/shared/src/db/` | マイグレーション、`schema/cm.ts` |
| `apps/web/src/app/settings/cm-skip/` | `page.tsx`（局の一覧）、`[channelId]/page.tsx`（局のページ。使用中・前のロゴ、作成の流れ） |
| `apps/web/src/components/settings/cm-skip/` | `CmSkipChannelList.tsx`（局の一覧）、`CmSkipChannelPanel.tsx`（局のページ）、`CmLogoWizard.tsx`（手順と状態）、`LogoRecordingPicker.tsx`、`LogoFramePicker.tsx`、`LogoRectPicker.tsx`（矩形、拡大、見本。範囲の枠とつまみはreact-image-crop）、`LogoScanProgress.tsx`、`LogoCheckView.tsx`（結果と区間の図）、`LogoFileImport.tsx`・`LogoPlacement.tsx`・`LogoPicture.tsx`（ロゴのデータの読み込み、§4.17）、`CmSkip.module.css` |
| `apps/web/src/lib/cm-skip-messages.ts`、`cm-skip-flow.ts`、`cm-skip-rect.ts`、`cm-skip-import.ts` | 画面の文言（`ui-wording.test.ts`の監視の対象に追加する）、画面の状態と一覧の行（副作用なし）、矩形の操作の計算（副作用なし）、読み込んだロゴの絵と場面への重ね方（副作用なし） |
| `apps/web/src/lib/cm-playback.ts`（区間を実体の秒に換算する、「CMを自動でスキップする」の読み書き）、`apps/web/src/lib/player-cm.ts`、`components/player/CmMarks.tsx`・`CmSkip.tsx`、文言は`lib/watch-messages.ts`・`settings-messages.ts` | プレーヤー |

### 4.14 画面の言葉（`ui-wording.md`の用語）

| 使う | 使わない | 備考 |
| --- | --- | --- |
| CMスキップ（設定の画面の名前。§9の1） | CM検出、CMカット、チャプター | 「チャプター」は、チャプター送りのボタン（§4.21）のみに使う |
| 前のチャプター、次のチャプター、次のチャプターはありません | チャプタースキップ、前へ、次へ | §4.21 |
| 透かしロゴ、ロゴのデータ | .lgd、ロゴファイル、局ロゴ（番組表の局ロゴの画像と紛れる） | |
| ロゴを作る、作り直す、ロゴを解析する、このロゴを使う、前のロゴに戻す、CM解析をやめる | 生成、採用、世代 | |
| ロゴが映っていた割合 | 一致率、match | 設計文書では「一致率」 |
| CMの位置を調べる | 検出する、解析する（番組に対して） | |
| CM、スキップ、CMを自動でスキップする、CMをスキップしました、戻る | 番宣、広告をスキップ | 番宣もCMと呼ぶ（決定） |
| 更新のため一時停止中です。更新が完了すると、最初からやり直します。 | 中断しました、止まっています | ロゴの解析・確認が更新で中断したとき（§4.7）。合図がなければ「一時停止中です。まもなく最初からやり直します。」 |

これらの語は`ui-wording.md` §4の用語集にもある。

### 4.15 ロゴを作る画面の細部

§4.10の流れを、B案のトークン（`tokens.css`）と設定の部品（`Settings.module.css`の`.card`・`.list`・`.button`・`.notice`・`.details`、`ConfirmDialog`）で構成する。新しい色は`--color-bar-cm`の1つのみ（§4.11。確認の図とシークバーで共通）。文言は`apps/web/src/lib/cm-skip-messages.ts`に集約し、`ui-wording.test.ts`で監視する。

#### 画面と状態

| 画面 | パス | 中身 |
| --- | --- | --- |
| 局の一覧 | `/settings/cm-skip` | 説明、局ごとの行（局名、状態の1行、ボタン1つ）。CMのない局は閉じた枠「CMのない局（n）」の中（作成はできる） |
| 局のページ | `/settings/cm-skip/<局のid>` | 「使用中のロゴ」（ロゴの絵、使用開始日、割合、「CM解析をやめる」）、「前のロゴ」（作成日、割合、「このロゴに戻す」「削除」）、「ロゴの作成」（手順の枠）。作成中のロゴは`?logo=<id>`で保持する（失敗したロゴは一覧のAPIに含まれないため） |

局の一覧の行の状態とボタン：

| 状態 | 状態の1行 | ボタン |
| --- | --- | --- |
| ロゴなし | ロゴのデータがありません（CMの位置を調べていません） | ロゴを作る（局のページの手順1を開く） |
| 作業中（draft・scanning・checking） | 作成中／作成中（ロゴを解析しています）／作成中（ほかの録画で確認しています） | 続きを見る |
| 確認待ち（ready） | 解析が完了しました。結果を確認してください。 | 結果を見る |
| 使用中 | 使用中（11/9から。ロゴが映っていた割合82 %）、緑。数と「%」のあいだは改行しない空白 | 作り直す |
| 合わなくなった疑い | 上の行に加えて、注意の色で「ロゴが合っていない可能性があります。局がロゴを変えた場合は、作り直してください。」 | 作り直す |

手順の枠は、上に5つの手順のタブ（1 録画を選ぶ、2 場面を選ぶ、3 範囲を選ぶ、4 解析、5 結果の確認。完了した手順は印、現在の手順は青。選択できない）と、その下に手順の内容とボタンの列。スマホはタブの代わりに「手順2／5　場面を選ぶ」の1行。画面の状態は、ロゴの状態（`cm_logos.status`）と、画面の中での選択し直しから決定する（`lib/cm-skip-flow.ts`の`deriveWizardView`。副作用なし、単体テスト）：

| 画面の状態 | 条件 | 中身 | ボタン（主を先に） |
| --- | --- | --- | --- |
| 録画を選ぶ | ロゴなし、または「別の録画で作る」 | 説明（§4.10の2）、録画の一覧（ラジオ。番組名、日時、長さ。30分未満は「30分未満」のラベル）。既定は先頭（30分以上の最も新しい番組）。8件を超える分は「ほかの録画を表示（n）」で展開する | この録画で作る、やめる |
| 場面を用意している | draftで場面がない、または「別の場面にする」の結果待ち | 場面を選ぶと同じ形。場面がなければ16:9の灰色の枠（左から右へ淡く光る）、前の場面があればそれを薄くして、中央に回転する印と「場面を用意しています。」（別の場面では「別の場面を用意しています。」）を重ねる。待ちは数秒なので、ボタンの配置も同じにして選択できなくする | この場面で範囲を選ぶ（選択不可）、別の場面にする（選択不可）、録画を選び直す、やめる。場面を作成できなかったときは、もう一度再生する、録画を選び直す、やめる |
| 場面を選ぶ | draftで場面がある | 案内（「この場面で、透かしロゴの範囲を選びます。ロゴが見えにくいときは「別の場面にする」で変更できます。解析は録画全体で行います。」）、1枚を16:9で大きく（幅は800px相当まで。狭い画面は幅いっぱい）、下に「録画の頭から12:34」。絵を選択しても手順3へ（キーボードでは下のボタンを使用するため、絵はTabで止まらない） | この場面で範囲を選ぶ（主）、別の場面にする（draftのときのみ）、結果に戻る（ready・failedから来たとき）、録画を選び直す（draftのとき）、やめる |
| 範囲を選ぶ | 場面を選択した、「範囲を選び直す」、または中止のあと | 下の「矩形の描き方」 | ロゴを解析する（決まりから外れれば選択不可）、場面を選び直す、やめる |
| 解析（待ち・解析中） | scanning | 選択した場面のサムネイルと範囲、進み具合のバー（読み込んだ割合）、「使えた場面：N枚（調べた場面：M枚）」、「残り約3分」、「画面を離れても解析は続きます。…」。処理がまだ始まっていなければ、何の後ろで待っているかの文（§4.7「ロゴ作りの順番」。理由が不明なら「解析の順番を待っています。」） | 中止 |
| 解析（確認中） | checking | ロゴの絵、「ほかの録画で確認しています（2本目／3本）」とバー、受信した録画の結果（下の結果と同じ形） | 中止 |
| 結果の確認 | ready | 判定の表示、ロゴの絵、録画ごとの結果、目安の説明 | このロゴを使う（「合っていません」なら選択できず、理由を表示する）、範囲を選び直す、別の録画で作る、やめる |
| 失敗 | failed、またはdraftで場面を作成できなかった | 理由の文（`cmLogoFailures`ごと） | 範囲を選び直す（場面があれば）／もう一度準備する（場面がなければ）、別の録画で作る、やめる |
| 使用中・前のロゴを見る | active・retired（`?logo=`で開いたとき） | 結果の確認と同じ（表示のみ） | このロゴに戻す（retiredのみ） |

- 「中止」は確認なし（何度選択しても同じで、範囲を選ぶ手順に戻り、描いた範囲は残る）。「やめる」は、解析の結果があるとき（ready・failed）のみ確認を表示し（題「作成中のロゴの削除」）、ロゴを削除して局の一覧に戻る。「別の録画で作る」はロゴを削除して手順1へ。
- 「このロゴを使う」が成功したら局の一覧に戻り、上に「○○のロゴを使い始めました。…」を表示する（`?activated=<局のid>`）。
- 「CM解析をやめる」と「削除」（前のロゴ）は`ConfirmDialog`で確認する（スマホは下から出る枠）。「このロゴに戻す」は確認なし（あとで再び戻せる）。
- 状態の読み直しは、場面を用意している・解析・確認中のあいだのみ。場面を用意しているあいだは1秒おき（数秒で表示されるため）、解析・確認中は2秒おき（画面が隠れているときはどれも10秒おき）。手順の内容の「出てくるもの」の動きは、場面を用意している・場面を選ぶのあいだでは繰り返さない（場面を変更するたびに再表示しない）。読み込めなかったときは「ロゴの状態を読み込めませんでした。…」を表示して継続する。

#### 判定と結果の見せ方

- 判定の表示（`.notice`）：使えます＝緑「このロゴは使えます。」、確認してください＝橙「ロゴが映っていた割合が低めです。見つかったCMの区間が合っているかを確認してから使ってください。」、合っていません＝赤「このロゴは録画と合っていません。範囲を選び直すか、別の録画で作り直してください。」。判定はサーバーの`verdict`（低いほうの割合、§9の3）。
- 録画ごと（解析に使用した録画を先頭に、「解析に使った録画」のラベル）：番組名と日時（録画の一覧から取得する。なければ録画の開始の日時）、「ロゴが映っていた割合　82 %」と判定のラベル（1本ずつ`judgeCmLogo`）、録画全体の図（高さ12px、背景は`--color-band`、CMの区間を`--color-bar-cm`で塗り、区間の両端で2px空ける）、「CMの区間：6か所（合計11分20秒）」、区間の一覧（「12:30〜14:00（1分30秒）」と、サムネイル2枚「CMに入った直後」「CMが終わった直後」）。最初の録画は区間の一覧を展開し、ほかは折りたたむ。
- 目安の説明は`CM_LOGO_VERDICT_THRESHOLDS`から組み立てる（数を画面に直書きしない）。

#### 矩形の描き方（`LogoRectPicker`）

範囲の枠とつまみはreact-image-cropを使用する（選んだ理由は下の「ライブラリの選び方」）。

- 座標の正は**符号化の画素**（偶数）。絵は表示の比率（16:9）に引き伸ばして表示する。react-image-cropは範囲を「絵の中の割合（%）」で返すため、「割合 × 符号化の幅・高さ」で換算する（横と縦で倍率が異なっても1次の換算のみ）。`lib/cm-skip-rect.ts`（副作用なし、単体テスト）の`percentToRect`。範囲は端から2画素の内側に収め、偶数に丸める。移動中（大きさが同じ）は大きさを変えずに位置のみを丸め、つまみを引いているときは4つの辺を別々に丸める（反対側の辺が丸めで揺れないように）。大きさの決まりは`checkLogoRect`で判定し、外れたら理由の文を表示して「ロゴを解析する」を選択不可にする。
- マウス：何もないところのドラッグで描画、範囲の中のドラッグで移動、角と辺の8つのつまみで大きさを変更する（つまみの見た目は10px。当たりは外側へ拡大してある）。押しただけ（4px未満の動き）では前の範囲を削除しない。描画・移動のあとは範囲にフォーカスを合わせるため、そのまま矢印キーで2画素（Shiftで10画素）移動できる。Altと矢印で幅・高さを2画素ずつ変更する。Tabでつまみにフォーカスを合わせると、矢印キーでその辺のみを移動できる（偶数に丸めるため、1画素では動かない）。react-image-cropのキー操作は画面の画素で移動するため、先に受け取って符号化の画素で移動する。範囲の`aria-label`は「ロゴの範囲」、つまみは「範囲の左上の角」などとし、大きさの文を`aria-live`で読み上げる。
- タッチ：
  - **ロゴを押す**と、その場所を枠の中央にして4倍まで拡大し（すでに4倍以上ならそのまま）、表示されている広さの3割の範囲を配置する（`rectAround`。決まりの大きさ16〜320×200に収める）。1倍のままでは、指で操作できる大きさの範囲がロゴよりずっと大きくなるため、タップの操作で拡大まで行う。範囲があるときに外をタップしても、何も起きない（合わせた範囲を、触れただけで移動しない）。
  - **2本指を広げる・狭める**と、指の中央の場所を中心に1〜8倍で拡大する。2本の中央が動けば、絵も一緒に移動する。範囲やつまみを操作している途中に2本目の指を置いたら、移動の途中の操作を取り消して拡大にする。
  - **範囲の角と辺をなぞる**と大きさが変わり、**範囲の中をなぞる**と範囲が移動する。表示するつまみは角の4つ（16px）。当たりは、角が外側へ30px・内側へ12px、辺が外側へ24px・内側へ6pxの範囲。外側へ広く取る理由は、指がロゴを隠さないようにするためと、小さな範囲でも中を操作できるようにするためである。react-image-cropは指では辺を引けなくする（辺のつまみと当たりの範囲を隠す）ため、当たりの範囲のみを再表示している。
  - **範囲の外をなぞる**と、表示する場所が移動する。指で範囲を描く操作は設けない（表示する場所の移動と競合するため）。
  - 絵の枠は`touch-action: none`。枠の上では、1倍のときもページを指でスクロールできない（未解決。1倍のときのみ縦のスクロールを通す形は、2本指の拡大が機能しなくなる端末があり得るため、実機で確認してから）。
- 拡大：「1倍」「2倍」「4倍」「8倍」の切り替え（`aria-pressed`。指やホイールで中間の倍率にしたときは、どれも押されていない）と、Ctrlを押しながらのホイール（トラックパッドでは2本指を広げる操作。カーソルの場所が中心）。ボタンは、範囲があれば範囲を、なければ現在表示している場所を、枠の中央に配置する。8倍は、375pxの幅で符号化の2画素が約4pxになる倍率。拡大は絵の幅を広げて枠の中をスクロールする形（`transform`で拡大しない。つまみと線の太さが、拡大しても変わらない）。4倍からは絵を画素のまま表示する（`image-rendering: pixelated`。ロゴの縁を画素で判別できる）。拡大しているあいだは、絵の周りに40pxの余白を取る（画面の隅にあるロゴでも、範囲の外側のつまみの当たりに指を置ける）。
- 範囲の枠の線（2px、`--color-focus`）は、範囲の外側に描画する（範囲の端の画素を線で隠さない）。範囲の外は`--color-video-overlay`で暗くする。動く点線（ライブラリの既定）は使用しない。
- 見本（題は「見本（拡大）」）：範囲を表示の比率で拡大した絵を、PCは右（幅280px）、1100px以下は下に表示する。大きさは枠の幅に合わせ、上限は表示の画素の4倍（§4.10の「4倍」は上限とした。スマホの幅では4倍が収まらないため）。同じ場面の画像を`background-size`・`background-position`で切り出す（画像を再生成しない）。範囲がなければ「範囲を選ぶと、ここに拡大して表示されます。」。
- 絵の下に「範囲の大きさ：横152・縦64」と、「ロゴを解析する」を選択できない理由を表示する。この欄は高さを確保しておく（描画中に下の段が伸縮すると、ページの下端でスクロールが詰まり、絵が指の下で移動するため。確認で分かった事項）。
- 描画前の案内（PCは上、スマホも上）：§4.10の4の案内と、操作の説明（`pointer: coarse`ならタッチの説明、そうでなければマウスの説明）。

##### ライブラリの選び方

自前のポインター操作では、スマホの幅（375×812）で次の問題がある。

- ロゴが1倍で約14×8pxにしかならず、ボタンの4倍まで拡大しても、60×40画素のロゴは約57×32pxで、44pxのつまみの当たりが重なり、角と辺を区別して操作できない。
- 拡大すると絵の中央が表示される。隅のロゴへは2本指で移動するしかなく、その操作に気づきにくい。
- 1本指はどこをなぞっても「描く」になり、表示する場所を移動しようとして範囲を描き直してしまう。
- つまみの当たりが範囲の内側にも同じだけあり、指がロゴと辺を隠す。画面の隅のロゴでは、外側に指を置く場所がない。
- スマホには矢印キーがなく、細かく修正する手段がない。

比較の結果（比較した時点のnpmの最新のバージョン）：

| ライブラリ | バージョン | ライセンス | 自由な比率の範囲とつまみ | 拡大と移動 | 判断 |
| --- | --- | --- | --- | --- | --- |
| react-image-crop | 11.1.2 | ISC | あり（角と辺、キー操作、`aria-label`を持つ。範囲を絵の中の割合で返す） | なし | **採用**。範囲が絵に付いている（拡大しても同じ画素を指す）ため、符号化の画素への換算と偶数への丸めをそのまま挟める。依存なし、約20 KB。React 19で動作する |
| Cropper.js | 2.3.1 | MIT | あり（Web Components） | あり（2本指、ホイール） | 範囲が枠の座標にあり、絵のほうを下で移動する構成。拡大・移動のたびに範囲の指す画素が変わるため、絵に付いた範囲にするには、絵の変形のたびに範囲を再配置することになる。つまみは15pxでShadow DOMの中。地デジの横の引き伸ばしも、絵の変形の行列を独自に指定する必要がある |
| react-easy-crop | 6.2.5 | MIT | なし（範囲は決まった比率で枠の中央に固定。絵のほうを移動する） | あり | 自由な比率の範囲をつまみで作成できない |
| react-advanced-cropper | 0.20.1 | MIT | あり | あり | 1年半以上、新しいバージョンが出ていない。約1.1 MB（展開後） |
| react-zoom-pan-pinch（拡大のみ。react-image-cropと組み合わせる案） | 4.2.0 | MIT | — | あり（`transform`） | `transform`で拡大するため、つまみと線も一緒に大きくなる。1本指の移動が範囲の操作と競合し、除外の設定が必要 |

拡大と表示する場所の移動は、「絵の幅を広げて枠の中をスクロールする」形とし、2本指とCtrl＋ホイールの計算（指の下の場所を動かさないための、スクロールの加算方法）は`cm-skip-rect.ts`に置く。`transform`で拡大するライブラリを追加するより、つまみの大きさが変わらず、範囲の操作との競合も独自に制御できる。

確認した事項（試験用の1440×1080の絵、右上の60×40画素のロゴ）：375×812で、タッチの種類のポインターイベントを順に送信し、「ロゴを押す → 4倍になり範囲が出る → 2本指で8倍 → 範囲の外をなぞって動かす → 角を外側から持って合わせる」の操作を行った。狙いの範囲（ロゴの4画素外側、x 1326・y 44・横68・縦48）に正確に一致し、「ロゴを解析する」を選択できるようになった。1126pxの幅で、マウスのドラッグでの描画・移動・つまみの操作、矢印キー、Ctrl＋ホイール、「8倍」を確認した。**実機（iPhoneのSafari、AndroidのChrome）の指では確かめていない**。

#### 狭い画面

- スマホ（720px以下）：設定の目次は上の横並びの項目（既存）。局の一覧の行は局名と状態を上、ボタンを下に全幅。場面は画面の幅いっぱい。矩形の絵の枠は画面の幅いっぱいで、縦を4:3に拡大する（2本の指と、範囲の外側のつまみの当たりの場所を確保する。1倍の絵は枠の中央）。見本は下。ボタンの列は縦に積み、主のボタンを上にする。確認の枠は下から表示する（`ConfirmDialog`のまま）。
- 動き（`motion.md`）：ボタン・場面・録画の行は押したときの縮み（`--press-scale`）、場面と録画の行の色の変化は`--motion-base`、手順の内容は切り替えるたびに「出てくるもの」（`--motion-slow`、少し下から）。進み具合のバーの伸びは決まりの対象外（`width`の`transition` 0.6秒、設定の初期設定と同じ）。

#### エラーの出し方

- 手順の内容の下、ボタンの列の上に`.notice`（`role="status"`、赤）で1つだけ表示し、次の操作で消去する。文は「何が起きたか」＋「できること」の2文まで（`ui-wording.md` §1）。
- 409（ほかの画面で状態が変わった）は「画面を読み込み直してください。」を添え、画面の状態を再取得する。通信の失敗は「操作を完了できませんでした。もう一度お試しください。」。
- 解析の失敗の理由（`cm_logos.error`）の文：周りが単色に近い場面が不足する「ロゴの周りが無地に近い場面が少なかったため、解析できませんでした。範囲をロゴの近くまで縮小するか、背景の変化が多い番組の録画で作成し直してください。」、ロゴを読み取れない「選択した範囲にロゴを検出できませんでした。ロゴの全体が収まるように、範囲を選択し直してください。」、録画が上書きされた「録画が削除されたため、解析できませんでした。別の録画で作成し直してください。」、大きさが異なる「録画の映像の解像度が途中で変わったため、解析できませんでした。別の録画で作成し直してください。」、ほか「解析を完了できませんでした。もう一度実行するか、別の録画で作成し直してください。」（`failureText`、`cm-skip-messages.ts`）。

#### 画面が使用するAPIの項目

局の一覧の`noCm`・`failed`・`active.createdAt`と、解析の`job.progress`の`scenes`・`uniformScenes`・`etaSec`（全フレームで読み直すときは`stage: 'all-frames'`が付き、割合が0 %から再開する）を画面が使用する（§4.9）。目安（70 %・50 %）は`CM_LOGO_VERDICT_THRESHOLDS`（`packages/shared/src/domain/cm-logo-verdict.ts`）に置く。

### 4.16 プレーヤーの細部

§4.11と §9の6〜9（帯の色、凡例なし、「スキップ」は区間の間ずっと、キーなし、自動でスキップするのは開始を越えたときのみ、通知は3秒）を、次の形で表示する。再生画面の操作バー・画質の選択・キーボード操作は`playback.md` §6.1・§6.5のとおり。区間のない番組（`cm`がnull、または再生している実体の区間が空）では、区間の塗り・「スキップ」・切り替えのいずれも表示せず、場所も空けない。

#### シークバーの区間の塗り

- 映像に重ねる操作部のバー（高さ`--size-bar`）の上に、区間を同じ高さで塗る。重ねる順は地・視聴できる範囲・読み込み済み・再生した範囲の上（区間の色が再生した範囲の青に埋もれない）。角は丸めない。
- 再生した範囲（セッションの0秒から、現在の位置まで）に重なる部分は`--color-bar-cm-played`（`#f5ac3f`、明るい橙）。未再生の部分（`--color-bar-cm`、`#d9861a`）より明るくし、青の「再生した範囲」と同じく、区間の中でもどこまで視聴したかを判別できる。
- 区間の両端の**外側**に2px（`--cm-gap`、`--ui-scale`で拡大する）の切れ目を入れ、チャプターの区切りのように表示する。切れ目はバーの線を包む要素の`mask-image`で、地も含めて切る（映像が透けて見える）。外側に配置するため、短い区間（30分の番組を幅300pxで表示したときの15秒＝約2.5px）でも塗った幅は細らない。バーの両端（0秒、全長）には切れ目を入れない。重なった切れ目はCSSの色の位置の決まり（前より手前の位置は前に揃う）で連結される。
- **つまみと区間**：つまみ（白の丸）と読み取り用の`range`は包みの外に配置し、切れ目にも区間の塗りにも隠れず、常に最前面に描画する。つまみが区間の中にあるとき、区間の塗りの明るい部分（再生した分）がつまみの中心で終わる。待っている移動（中を空けたつまみ）も同じ。
- 視聴できる範囲の外（DRで、まだ生成されていない位置）も区間を塗る（区間の位置を先に提示する。移動は現在の保留の仕組みのまま）。

#### 「スキップ」

- **出す範囲**：区間の開始から終わりの1秒手前まで。待っている移動があれば、その位置で判定する。選択すると区間の終わりの0.5秒手前へ移動する（§4.6）。スキップした区間は記憶しておく。移動の仕組みのずれで移動先が終わりの1秒より手前（DRで要求した位置より手前に着く。§4.6）になっても、同じ区間では再表示しない。区間の開始より前か、終わりから1秒より後へ出るか、利用者が自分で移動したら記憶を破棄する。
- **置き場所**：映像の右下、シークバーの上（右端は操作部の右の余白と同じ`--space-3`）。操作部が表示されているときは操作部の上（データ放送の読み込みの表示と同じ高さ）、隠れているときは映像の右下の角から`--space-3`。高さが変わるときは、操作部の表示の切り替えと同じ0.2秒で移動する。
  - **ぶつかるもの**：右下にはデータ放送の読み込みの表示（「データ放送を読み込んでいます」）がある。右下を1つの置き場所（`.corner`）に集約し、読み込みの表示を上、「スキップ」をバーに近い下に縦に積む。中央の表示（「この位置を準備しています。」など）、上の録画中の案内、ダブルタップの印（左右25 %・75 %）、一時停止の大きな印とは離れている。字幕（ARIBの字幕は映像の下の中央から右へ伸びることがある）とは重なることがある。字幕の面は移動せず、ボタンを小さく（文字と記号で幅110px前後）右端に寄せて重なりを減らす（ほかのプレーヤーの「スキップ」と同じ扱い）。データ放送の面を開いている間も同じ場所に表示する。
  - **見た目**：映像の上の暗い面（`--color-video-overlay`）に、白の72 %の1px枠、白の太字「スキップ」と右に「次へ」の記号（三角と縦の線、20px）。高さ44px（`--size-control`）、角は`--radius-control`。ポインターを載せると枠が白に、地が不透明（`--color-video-menu`）になる。読み上げは「CMをスキップ」。
- **操作部が隠れているとき**も表示する（§9の7）。操作部と異なり、隠す時計の対象にしない。Tabで到達できる（操作部が隠れていて操作部のボタンがTabから外れているときも）。キーは割り当てない。選択しても操作部の表示・再生と一時停止は変わらない（映像の面のクリックとは別の要素）。
- **スマホ**：同じ右下。375pxの幅の映像（高さ約211px）で、操作部が表示されているときは操作部（約124px）の上、隠れているときは右下の角。字幕・d・その他のボタンの列とは重ならない。iPhoneの全画面（`webkitEnterFullscreen`。ブラウザの操作部になる）では「スキップ」と区間の塗りは表示されない（自動のスキップは機能する。映像の位置の通知は全画面でも届く）。

#### 自動でとばす

- 再生が進んでいる間（移動中・待っている間・一時停止中を除く）、連続して取得した2つの位置（およそ0.25秒ごと）の間に区間の開始があり、現在の位置が「スキップ」を表示する範囲にあれば、スキップする。2つの位置の差が3秒より大きい・後ろへ戻ったときは移動とみなし、スキップしない。利用者の移動、スキップしたあとの移動、再開始（解像度・音声・再生する映像の切り替え）のあとは、次の位置からを「進んだ」とみなす（区間の中へ移動したときと、続きから区間の中で開始したときは、スキップしない）。0秒から開始するとき（「再生する」「始めから」「もう一度見る」）のみ、0秒の手前から進んだとみなし、0秒から始まる区間もスキップする。
- **知らせ**：「CMをスキップしました」と「戻る」（下線の文字のボタン）を、「スキップ」と同じ右下に3秒表示する（不透明の暗い地、`--color-video-menu`）。文は読み上げる（`role="status"`）。フォーカスが中にある間は消去しない（キーボードで「戻る」へ移動する途中で消えないように）。
- **「戻る」**：区間の開始へ移動し、その再生の間（ページを開き直すまで）はその区間を自動でスキップしない。区間は開始の位置で記憶し、2秒以内の差は同じ区間とみなす（DRと変換済みを切り替えても有効）。戻った先は区間の中なので「スキップ」が表示される（手動でスキップできる）。選択したあとのフォーカスは映像の面へ戻す。

#### 「CMを自動でスキップする」の切り替え

- **操作部の列**：30秒進むの右（区間のある番組では、30秒戻る・進むの位置にある次のチャプターの右。§4.21）に、チェックの箱（20px。オンは操作の青で塗って白のチェック）と「CMを自動でスキップする」のボタン（`aria-pressed`）。選択するとすぐ切り替わり、`PUT /api/me/auto-skip-cm`で保存する。保存できなければ元に戻し、映像の中央に「設定を保存できませんでした」を短く表示する（キーボードの印と同じ形）。
- **幅が足りないとき**は列から除外し、「その他」（下から出る枠）の最後の行に同じチェック付きのボタンを配置する。選択しても枠は閉じない（すぐ切り替わり、チェックで判別できる）。境目は画面の幅ではなく**操作部の幅**（`@container`）で決定する：900px未満（音声の選択がある番組は1060px未満。選択した音声の名前の分）。（端末の文字を大きくするとボタンの大きさはそのままで文字のみが拡大するため、境目は文字の分をem、ボタンの分をpxで記述する。文字15pxで約910px・約1030px。`layout.md` §4）これでPCの幅でも、右の欄と並ぶ1100〜1300px台のウィンドウでは「その他」のボタンが表示される（区間のある番組のみ。区間のない番組の操作部は通常どおり）。720px以下（スマホ）は元から「その他」がある。計測した幅：1440×900で操作部1046px（列に配置）、1180×800で786px（「その他」）。
- **「個人設定」**：「CMスキップ」のカードを置く。チェック「CMを自動でスキップする」と保存のボタンを持つ（ほかのカードと同じく、保存のボタンで確定する形。説明の文言は`settings-messages.ts`の`AUTO_SKIP_CM_NOTE`）。

#### テレビモード、動き

- 選択中の枠（`--focus-ring`）は「スキップ」と「戻る」にも付く。大きさはすべてトークン（`--size-control`、`--space-*`、`--ui-scale`）なので、テレビモードで`--ui-scale`を上げれば同じ比率で拡大する。テレビモードで色ボタンの1つを「スキップ」に割り当てる案は §4.11のまま（`tv-mode.md`を作成するとき）。
- 動き（`motion.md` §3）：「スキップ」と通知は「出てくるもの」（`--motion-slow`・`--ease-out`で、少し下から浮かぶ。押したときの縮みと競合しないよう`translate`で動かす）、押したときは`--press-scale`、ポインターを載せたときの色は`--motion-base`。消えるときは動かさない。シークバーの区間の塗りは動かさない。右下の置き場所が操作部の表示の切り替えで上下する動きは、操作部（`.controls`）の既存の0.2秒にそろえる（再生画面の既存の動きは変更しない、`motion.md`の前書き）。

#### 確かめ

- 単体テスト：`lib/player-cm.test.ts`（§6の`player-cm.ts`の項目と、バーの区間の塗りと切れ目）、`lib/watch-messages.test.ts`（言葉）。
- 画面の確認：架空のデータ（局・番組は作成したもの）に`cm_analyses`の架空の区間（0〜30秒、25:30〜27:30、40:00〜42:30、55:00〜56:30）を追加し、決まったHLS（60分）を返す代役のstreamerで、1440×900・1180×800・375×812で、次の点を確認した。区間の中で「スキップ」が表示され、選択すると区間の終わりの0.5秒手前へ移動すること。操作部が隠れても「スキップ」が残ること。オンにして開始を越えると「CMをスキップしました」と「戻る」が表示され、終わりの0.5秒手前へ移動すること。「戻る」で開始へ戻り、その区間ではスキップせず「スキップ」が表示されること。切り替えが保存されること。Playwrightの画面の試験（§6）は作成していない。
- 未確認：実機の録画（hls.js、Safari）での移動先のずれ（§4.6）、DRの離れた位置へ移動するときの再生成の待ち時間、ARIBの字幕との重なりの実際。

### 4.17 既存のロゴのデータの読み込み

AviUtlやAmatsukazeでロゴのデータをすでに作成している利用者は、画面で解析し直さずに、そのファイルを読み込んで使用できる。読み込んだデータも、画面で作成したロゴと同じく録画に適用して確認し（logo-check）、同じ目安（§9の3、70 %・50 %）で判定する。「合っていません」は使用できない。

#### 調べた形式（ソースの読み。出典は文書の終わり）

| 形式 | 作るソフト | 拡張子 | 1つのファイルのロゴ | ロゴごとのヘッダー | 画素 |
| --- | --- | --- | --- | --- | --- |
| ver0.1（`<logo data file ver0.1>`） | MakKiの透過性ロゴフィルタとロゴ解析プラグイン（AviUtl）。tobitti0/logoframeの自動生成、Mirune（§4.2）も同じ | .lgd（ロゴ解析の書き出し、1つ）、.ldp（ロゴデータパック、フィルタが持つロゴの一覧） | 何個でも。数はファイルのヘッダーの4バイト（ビッグエンディアン） | 48バイト：名前32バイト（終端の0を含む。AviUtlの文字列でShift_JIS）、x・y・h・w・fi・fo・st・ed（符号つき16 bit、リトルエンディアン） | LOGO_PIXEL（12バイト：dp_y、y、dp_cb、cb、dp_cr、cr） |
| ver0.2（`<logo data file ver0.2>`） | rigayaの透過性ロゴ フィルタ SIMD版（r+04で名前を255文字に拡大し、r+05で拡張子を区別した。2015-02）。AviUtl2版（r+18、2025-10）も読み込む | .lgd2（1つ）、.ldp2（ロゴデータパック） | 同じ | 512バイト：名前256バイト、同じ8つの値、auto_fade・auto_nr（各1バイト）、予備238バイト | 同じ |
| Amatsukaze | rigaya/Amatsukaze（AmatsukazeServerのロゴ解析、AmatsukazeGenLogo） | .lgd | 1つ | ver0.1のロゴ1つのあとに拡張ヘッダー540バイト：magic（0x12345）、version、w、h、logUVx、logUVy、**imgw、imgh**（解析した映像の大きさ）、imgx、imgy（32 bit、リトルエンディアン）、名前255バイト、**serviceId**（位置296）、予備。続けて浮動小数の係数（aY、bY、aU、bU、aV、bV。色差は間引いた大きさ） | ver0.1の部分はAmatsukazeが係数から換算して書き込む（`ToOutLGP`） |

- 「lgd2」は、rigayaのSIMD版がver0.2で出力するときの拡張子。SIMD版のロゴ解析は、拡張子が .lgd2ならver0.2、そうでなければver0.1で出力する（`logoscan/resultdlg.cpp`の`ExportLogoData`）。ロゴデータパックの .ldpを読み込むと、ver0.2に変換して .ldp2に名前を変更する（`delogo/filter.cpp`の`read_logo_pack`）。
- **1つのファイルに複数のロゴが入る形式**：ロゴデータパック（.ldp・.ldp2）。.lgd・.lgd2も形式上は複数を持てる（数の欄がある）が、ロゴ解析とSIMD版の書き出しは常に1つ。
- **色の深さ**：どの形式も画素は同じLOGO_PIXELで、不透明度は0〜1000、輝度は0〜4096が8 bitの16〜235、色差は±2048が16〜240（AviUtlの内部の尺度。§4.2）。10 bitなどの別の尺度の形はない。Amatsukazeの浮動小数の係数はYV12（8 bit）を0〜1にした尺度だが、同じファイルのver0.1の部分にAviUtlの尺度で格納されている。したがって変換するのはヘッダーのみで、画素の値はコピーすればよい。
- **logoframeが読む形**：`LogoRead_file`（`src/logoframe_det.c`）はver0.1とver0.2を読み込み、どちらも**最初のロゴのみ**（ver0.2は8つの値のみをコピーする）。Amatsukazeの拡張部分は読み飛ばす（ver0.1の1つ目を読み込むのみ）。Miruneは検出に`-logo`でファイルを渡すため、**選んだ1つをMiruneの形（ver0.1、ロゴ1つ。§4.2）に直して保存する**。

#### 変換と、断るもの

- 読み取りと変換は`packages/shared/src/domain/cm-logo-file.ts`（副作用なし。webの画面とAPIで同じものを使用する）。書き出しは`cm-lgd.ts`（§4.2）。
- **直すもの**：名前は`mirune-<局のservice_id>-<ロゴのid>`（元の名前は表示用に`params.import.name`へ）。x・y・w・hはそのまま（符号化の画素）。fi・fo・st・ed、ver0.2のauto_fade・auto_nr、Amatsukazeの係数は破棄する（logoframeは使用しない）。不透明度が0以下か16383を超える値は、その色の値と一緒に0にする（AviUtl・Amatsukazeの書き出しが0にする範囲）。
- **ファイルごとに断るもの**（画面の文は`fileErrorText`）：16 MBを超える（`file_too_large`）、先頭が`<logo data file ver0.1`・`ver0.2`でない（`not_logo_file`。ver0.3などの未知のバージョンもここ）、ロゴの数が0（`empty`）、100を超える（`too_many_logos`）、1つ目のロゴから読み込めない（`broken`）。途中で切れたファイルは、読み込めたロゴまでを表示して「途中で切れている」と添える（SIMD版のように不足する画素を0で埋めて読み込むことはしない）。大きさが0以下のロゴがあれば、続くロゴの位置を特定できないため、そこで読み込みを終了する。
- **ロゴごとに断るもの**：横640・縦360を超える（`too_large`。.lgdは最大約2.7 MB。自分で作成するときの範囲の上限320×200より広くとる）、輝度の不透明度が0.05以上の画素が8未満（`no_logo`。解析の「有効な画素」と同じ下限）。
- **映像の大きさ**（候補の場面を受信し、その局の録画の大きさが判明してから。`checkImportedLogoFit`）：
  - ロゴの位置と大きさが映像の中に収まらない（x < 0、y < 0、x＋w > 幅、y＋h > 高さ）ものは拒否する（`outside`）。1920×1080の局（BS）のロゴを1440×1080の局（地デジ）に適用したときなど。
  - Amatsukazeのデータは解析した映像の大きさ（imgw×imgh）が判明しているため、局の録画と異なれば拒否する（`other_resolution`。SD・720×480で作成したものなど）。
  - **ver0.1・ver0.2には映像の大きさが入っていない**。SDの映像で作成したロゴが、HDの映像の中に収まる位置にあるときは判別できない。そのときは、場面に重ねた位置で利用者が気づけるようにし、確認の一致率（「合っていません」は使用できない）で防ぐ。高さ1088の映像（SIMD版のreadmeの例にある「1440x1088」）で作成したロゴは、上から数えた位置が1080の映像と同じなので、収まれば使用できる。
- 名前はUTF-8として正しければUTF-8、そうでなければShift_JISとして読み込み、制御文字を除去して64文字までにする（表示のみ）。
- **元のファイルは保存しない**。変換したデータ（`cm_logos.lgd`）と、元のファイルの情報（ファイルの名前、種類、ファイルの中のロゴの名前と順番、ロゴの数、Amatsukazeの映像の大きさとサービスID、ファイルのsha256）を`cm_logos.params.import`に記録する。理由：logoframeが読み込むのは変換後のデータのみで、元のファイルから後で得るものがない。ロゴデータパックにはほかの局のロゴも含まれており、不要なデータをこのMiruneのDBに残さない。同じファイルを読み直したかはsha256で判別できる。

#### 画面の流れ

ロゴを作成する手順の最初に「用意のしかた」の選択を配置する（局のページの「ロゴを作る」「作り直す」で開いたとき。手順のタブは表示しない）。

| 画面 | 中身 | ボタン（主を先に） |
| --- | --- | --- |
| 用意のしかた | ラジオ2つ：「録画から作る」（録画の場面で範囲を選び、録画全体を解析して作る）、「ロゴのデータを読み込む」（AviUtlのロゴ解析やAmatsukazeなど、ほかのソフトで作ったファイルを読み込み、この局の録画に当てて使えるかを確認する）。既定は「録画から作る」 | 次へ、やめる |
| 1 ファイルを選ぶ | 説明（ファイルそのものは保存しないこと）。ドラッグ＆ドロップの枠と「ファイルを選ぶ」（スマホは「ファイルを選ぶ」のみ。`pointer: coarse`でドロップの文を隠す）、「ファイルの大きさは16 MBまでです。」。選択前は閉じた枠「対応している形式」。選択したら画面の中で読み取り、形式・ファイル名（Amatsukazeは作成時の映像の大きさ）、ロゴが複数ならラジオの一覧（名前、大きさ。使用できないロゴは理由を添えて選択不可）、選択したロゴの絵（灰色・黒・白の背景、§4.15と同じ配置）と大きさ・位置 | 次へ（使用できるロゴを選択するまで選択不可）、録画から作る、やめる |
| 2 録画を選ぶ | 録画の一覧（§4.15と同じ部品。説明は「ロゴのデータを重ねて表示し、使えるかを確認する録画を選んでください。…」） | この録画で確認する、ファイルを選び直す、やめる |
| （場面を用意している） | §4.15と同じ。下書きを作成し、候補の場面を要求する（このときファイルを送信し、サーバーが読み直して変換する） | 録画を選び直す、別のファイルを選ぶ、やめる |
| 3 位置の確認 | 場面（符号化の大きさのJPEG）の画素にロゴのデータを重ねてcanvasに描画し、表示の比率（16:9）で表示する。ロゴの位置を点線で囲む。「ロゴのデータを重ねる」のチェックで重ねない絵と比較する。場面が複数あれば「場面3／12」と「別の場面」。ロゴの周辺の拡大を右（1100px以下は下）に。説明は「位置が合っていれば、映っている透かしロゴにぴったり重なってロゴが濃く見えます。ずれていれば、ロゴが二重に見えます。」。映像に収まらなければ理由を赤で表示する | 録画に当てて確認する（収まらなければ選択不可）、（場面が1枚なら）ほかの場面、録画を選び直す、別のファイルを選ぶ、やめる |
| 4 録画で確認 | §4.15の「確認中」と同じ（題は「録画で確認しています」） | 中止（位置の確認に戻る） |
| 5 結果の確認 | §4.15と同じ。ロゴの絵はデータから描画し、「読み込んだファイル：SAMPLE.lgd2（透過性ロゴのSIMD版のデータ（.lgd2））」を添える。解析に使用した録画のラベルは「選んだ録画」。「合っていません」の判定の表示は「このロゴのデータは録画と合っていません。この局の録画で作ったデータを選ぶか、録画からロゴを作ってください。」 | このロゴを使う（「合っていません」は選択不可）、別のファイルを選ぶ、やめる |
| 失敗 | 題「確認を完了できませんでした」と理由（`failureText(reason, 'check')`） | もう一度確認する（場面があり、収まるとき）、別のファイルを選ぶ、やめる |

- 手順のタブは「ファイルを選ぶ／録画を選ぶ／位置の確認／録画で確認／結果の確認」（スマホは「手順3／5　位置の確認」）。題は「ロゴのデータの読み込み」。
- 選択したファイルは画面の中（メモリ）にのみ保持する。下書きの作成後に「録画を選び直す」を選択すると、ファイルが残っていれば録画の手順へ、再読み込みしたあと（ページを開き直した）ならファイルの手順へ戻る。
- 使用中のロゴの絵（局のページ）と結果の確認のロゴの絵は、ロゴのデータ（`GET …/logos/:id/data`）から画面で描画する（読み込んだロゴには解析で作成するPNGがないため）。描画方法は`apps/web/src/lib/cm-skip-import.ts`（副作用なし）：Y・Cb・Crごとに 背景 ×(1 − α) ＋ ロゴの色 × α、画面の画素とのあいだはBT.709の狭い範囲で換算する。
- 狭い画面・動き・エラーの出し方は §4.15と同じ。ファイルの読み取りの失敗は、ドロップの枠の下に赤の`.notice`で表示する。

#### API（§4.9に追加）

| 要求 | 誰が | 中身 |
| --- | --- | --- |
| `POST /api/settings/cm-skip/logos/import`（multipart/form-data：`file`、`channelId`、`recordingId`、`index`） | 管理者 | ファイルを読み直し（画面の読み取りは信用しない）、選択したロゴをMiruneの形にして`draft`を作成し（`rect_*`にロゴの位置、`lgd`・`lgd_sha256`、`params.import`）、候補の場面を要求する。作業中のロゴが局にあれば409、読み込めなければ400（`error: bad_file`／`bad_logo`、`reason`に理由）、16 MBを超えれば413（`Content-Length`と受け取ったファイルの大きさの両方で判定する） |
| `POST /api/settings/cm-skip/logos/:id/check` | 管理者 | 読み込んだロゴで確認を開始する（`draft`・`ready`・`failed`から。「もう一度確認する」も同じ）。場面を受信して大きさが判明しており、映像に収まるときのみ（収まらなければ400、`problem`に理由）。`checking`にし、`request-cm-logo {step: 'check'}`を積む |
| `GET /api/settings/cm-skip/logos/:id/data` | 管理者 | ロゴのデータ（Miruneの形）。画面がロゴの絵と場面の上の位置を描画するのに使用する |

- `GET /api/settings/cm-skip/logos/:id`の`logo`に`imported`（`params.import`。録画から作成したロゴはnull）を持つ。
- 読み込んだロゴへの`POST …/scan`（解析）は409（解析すると読み込んだデータを上書きするため）。

#### キューと状態

- `params.import`と`cm_logos`の列で持つ。状態は録画から作成するロゴと同じ表（§4.10）を使用し、`scanning`を経由しない：`draft`（場面を待つ・位置の確認）──check──▶ `checking` ──▶ `ready`／`failed` ──activate──▶ `active`。中止で`draft`へ戻る。
- coordinatorの`request-cm-logo`の`step: 'check'`で行う（`requestImportCheck`）。行が`checking`で .lgdがあれば、.lgdをencoderの読み込むRedis（`mirune:cm-logo:lgd:<id>`）に配置し、`attempt`を進める。続けて確認に使用する録画（`chooseCheckTargets`。選択した録画と同じ局の別の録画2本）を選択して`logo-check`を積む。ペイロードは解析のあとの確認と同じなので、encoderの処理は共通。結果の登録（`register-cm-check`）と判定も同じ。
- 使用できる録画がなければ`failed`（`record_gone`）にする。

#### 安全

- 書き込みは管理者のみ（管理者のみ。`Sec-Fetch-Site`の確認はProxyで一括）。ロゴのデータと元のファイルの情報は、管理者が参照できる（ほかのロゴの絵と同じ）。
- 読み取りは位置と長さを確認してから行い、ファイルの外を読まない。大きさ・数の上限により、破損したファイルや悪意のあるファイルで大きな領域を確保しない（ロゴは最大640×360×12バイト、ファイルは16 MBまで）。
- 名前とファイルの名前は表示にのみ使用し、パスを除去し、制御文字を除去して長さを切り詰める。画面ではテキストとして表示する（HTMLにしない）。

#### 確かめ

- 単体テスト：`cm-logo-file.test.ts`（ver0.1・ver0.2・ロゴデータパック・Amatsukazeの見本をテストの中で合成。名前のShift_JIS、切れた・空の・多すぎる・大きすぎる・形の異なるファイル、使用できないロゴ、映像に収まるか、変換して書き直したものをlogoframeの読むver0.1として読み直せるか）、`cm-skip-import.test.ts`（重ね方）、`cm-skip-flow.test.ts`・`cm-skip-messages.test.ts`（手順と文言）。実際の局のロゴのデータはリポジトリに含めない（局のロゴは商標のため）。
- 結合テスト：webの`cm-skip.integration.test.ts`（読み込み、作業中の扱い、解析を断る、場面のあとの確かめ、収まらないロゴ）、coordinatorの`cm-logos.integration.test.ts`（`check`でRedisにデータを置き`logo-check`を積む、使える録画がないときの失敗）。
- 画面の確認：架空のデータ（局・番組・ロゴの形は作成したもの）と、合成した場面12枚・見本のファイル（.lgd2、3つ入りの .ldp2、720×480で作成したAmatsukazeの .lgd）で、PC（1440×900）とスマホ（375×812）で表示を確認した。
- 未確認：AviUtl・SIMD版・Amatsukazeで実際に作成したファイルでの読み込みと一致率（見本は合成のみ）。

### 4.18 録画一覧と番組の詳細の印

CMスキップできる番組に、録画一覧の行と番組の詳細で印を表示する。番組表のセルには表示しない。

- **印を出す番組**：再生画面に区間が渡る記録（`lib/cm-playback.ts`の`usableCmAnalysis`。`pickCmAnalysis`で選択した結果に原点があり、区間が1つ以上読み込める。録画中は除く）。再生画面と同じ関数を使用し、印と再生の食い違いをなくす。DRが削除されて変換済みのみになった番組も、以前に解析した区間があれば表示する（再生にも区間が渡るため）。
- **録画一覧の行**（`ProgramRow`。ホームの「続きから見る」などの同じ行も）：実体（変換済み・DR）ごとに`cmSkip`を持ち、印「CM解析済み」を画質の印のあとに表示する（通常の行ではサムネイルの右下に重ねる。`ui-wording.md` §2）。録画が分割された番組は、録画ごとの判定を番組で集約し、**どれかの録画で区間が渡れば出す**（記録ごとに解析があるため。`lib/program-row.ts`の`summarizeRow`。`split-recordings.md` §6.2）。`loadProgramItems`の番組の一覧の分を、1回の問い合わせ（`lib/cm-marks.ts`の`loadCmSkipMedia`：再生できる実体 × 同じ記録の`cm_analyses` × `cm_logos`、局の使用中のロゴの有無は副問い合わせ）で取得する。番組ごとに問い合わせを追加しない。
- **番組の詳細**（`GuideDetail`。番組表・録画一覧・検索の詳細のカード）：区間が渡れば題の行に印「CM解析済み」。区間がまだなく、使用中のロゴでの解析が`queued`で、DRが残る（`available`・`copied`）なら、案内を1行表示する：ジョブが実行中なら「CMの位置を調べています。」、ほかは「CMの位置を調べる順番を待っています。」。実行中かどうかは、選択した番組1本についてのみBullMQのジョブの状態を確認する（`signals.ts`の`cmDetectRunning`。DBに`running`を書き込まないため。Redisが応答しなければ0.5秒で打ち切って「順番を待っています」）。ロゴのない局、対象外の番組、使用しない結果（`logo_absent`・`implausible`）、失敗、DRが上書きされて解析できない番組には何も表示しない。
- **色**：印（`Badge`）の系統で、枠をシークバーのCMの区間の色（`--color-bar-cm`）、文字を同じ系統の濃い色（`--color-cm-text`、白の背景で読める濃さ）。「残す」（緑の枠）・「DR」（橙の背景）と判別できる。
- **画面の言葉**：`ui-wording.md` §4の「CMスキップ」の行にある。
- **確かめ**：単体テスト`lib/cm-marks.test.ts`（判定）、結合テスト`lib/cm-playback.integration.test.ts`（再生画面と印が揃うこと、待ちと解析中の区別）。

### 4.19 ロゴの確かめを強くする

確認は、次の3つを防ぐように行う。(1) 通販の番組のようにロゴを出さない録画を確認に使用して、合うロゴを「合っていません」にすること。確認の録画は通販の番組を除外し、解析に使用した番組と別のジャンル・番組を優先する。確認の画面で1本を「ほかの録画で確認する」と入れ替えられる。(2) ロゴがほぼ出ない録画1本で判定が決まること。解析に使用した録画以外で、ロゴがほぼ出ない録画は判定から除外し、代わりの録画を自動で確認する（上限あり）。最も低い一致率で判定する決まりは、ロゴが出る録画どうしの中でのみ適用する。(3) 背景が単色の場面ばかりの録画（4:3の黒い帯が典型）で作ったロゴを「使えます」にすること。単色の割合で注意を表示する。

根拠となる実測：BS11のロゴを4:3の時代劇（黒い帯の上に透かし）から作成すると、解析に使用した録画78.5 %、16:9の中国の時代劇18.4 %、通販の番組0.0 %（区間0）だった。背景が常に真っ黒だと、ロゴの形と透け具合を正しく算出できない。解析の数は`scenes 4931, uniformScenes 3631, overlapScenes 3546, meanOpacity 0.249`（成功した日テレは`scenes 7193, uniformScenes 1406, overlapScenes 1166, meanOpacity 0.174`）。通販の番組でBS11がロゴを出していないことは、一致率0 %からの見込みである（場面の絵では未確認）。

#### 1. 確かめの録画の選び方

- **通販の番組を外す**：ジャンル（`programs.genres`）のどれかが大分類0x2（情報／ワイドショー）・中分類0x4（ショッピング・通販）の番組は、確認に使用しない（自動でも、「ほかの録画で確認する」の候補でも）。BS11の通販番組の一致率は0.0 %だった。日テレにも同じジャンルの番組がある。
- **並べ方**（`packages/shared/src/domain/cm-check-targets.ts`の`rankCheckCandidates`。coordinatorとwebで同じ）：候補（同じ局、DRが残る、終了した20分以上、上書きまで30分以上、新しい順に60本まで）を、解析に使用した番組と選択済みの番組を基準に、次の順位に分類する。(a) 主なジャンル（最初に並ぶ大分類）もシリーズも異なる、(b) シリーズが異なる、(c) そのほか（同じ番組の別の回）。順位の中では新しいものから1本ずつ選択する。シリーズは`programs.series_id`、なければ番組名で判別する（連続ドラマは回ごとに名前が異なるため）。ジャンルが不明な番組は (b) の順位。時代劇（ドラマ）から作成したロゴなら、アニメや情報番組を先に確認し、同じドラマの枠どうし（どちらも黒い帯の可能性がある）を後にする。
- **入れ替え**（「ほかの録画で確認する」）：結果の確認（`ready`）で、解析に使用した録画以外の1本ごとにボタンを表示する。選択すると代わりの録画の一覧（上の順。解析に使用した録画・確認済みの録画・入れ替えで除外した録画を除く）を展開する。選択して「この録画で確認する」を選ぶと、その1本を結果から除外して`cm_logos.params.checkExcluded`に記録し（以後は自動でも選択しない。50本まで）、確認中（`checking`）にして選択した1本のみを確認する。代わりの自動の確認はしない（利用者が選択した1本のみ）。確認中の「中止」は、下書きに戻さず、残りの結果で再判定して結果の確認に戻る。作業中のロゴがほかにある局では入れ替えない（409）。

#### 2. 判定（ロゴが出ていない録画を外す）

`packages/shared/src/domain/cm-logo-verdict.ts`の`judgeCmLogoChecks`（副作用なし）。録画1本の扱いは`cmCheckRole`。

| 決まり | 値 | 根拠 |
| --- | --- | --- |
| ロゴが出ていないとみなす一致率（解析に使った録画以外） | **5 %未満** | 合わないロゴ・ロゴのない録画は、観測したすべてで0.0 %（別の局のロゴ2本、ロゴのない矩形、通販番組）。一致の悪いロゴでも18.4 %（中国の時代劇）、作成に失敗したロゴで30.8 %、一致するロゴは78.7〜91.1 %。0 %近くの検出の揺れより上で、一致の悪いロゴの18.4 %よりずっと下に設定する（30分の録画で90秒）。18.4 %の録画は除外せずに「合っていません」のまま |
| 解析に使った録画 | 外さない | 合わないロゴ（別の局・ロゴのない矩形）は解析に使用した録画でも0 %近くになり、除外しなければ「合っていません」になる |
| 「使えます」に要る、ロゴが出ていた別の録画 | **2本** | §4.4の1で確認する本数（解析に使用した録画と別の録画2本）と同じ |
| これに満たなければ判断できない | **1本** | 解析に使用した録画は、その録画で推定したロゴなので一致しやすい（自身に適用した一致率）。黒い帯の上で作成したロゴも自身の録画では78.5 %だった。別の録画が1本もなければ、使用可否を判定しない |
| 自動で代わりを確かめる上限（1回の確かめで） | **2本**（最大で解析に使った録画＋4本） | 1本の確認は、60分のBSの番組でCPU 5〜9分（logoframe 8.4〜15 %、chapter_exe 1〜2 %、§3.4・§8）。2本で約20分まで。通販を初めから除外するため、ジャンルの異なる新しい録画が3本続けてロゴなしになることは少ない見込み。超えたら利用者が選択する |

- **判定**：確認できなかった録画（`error`あり）とロゴが出ていない録画を除外し、残り（解析に使用した録画を含む）の一致率の低いほうに §9の3の目安（70 %・50 %）を適用する。除外後の別の録画が2本なら目安どおり、1本なら「確認してください」まで（`few_others`）、0本なら「合っていません」と同じく使用できない（`no_others`。判定の表示の文は「判断できませんでした」）。確認できた録画が1本もなければ、通常どおり失敗（`record_gone`）。別の録画がない（局に録画が少ない）ときは使用できない（「ほかの録画で確認する」か、録画が増えてから再作成する）。
- **本当に合わないロゴ**：別の局のロゴ・ロゴのない矩形は、解析に使用した録画でも0 %近くになり（実測で0.0 %）、除外しないため「合っていません」。別の録画をすべて除外しても、`no_others`で使用できない。解析に使用した録画のみで一致するロゴ（黒い帯の上で作成したロゴなど）が、ほかの録画をすべて「ロゴなし」にして「使えます」になることはない。
- **代わりの録画を自動で確かめる**（coordinatorの`register-cm-check`の最後の1本で。`wantsCheckReplacement`）：次の条件をすべて満たすとき、上の順で次の1本を選択し、番号（`params.attempt`）を進めてその1本のみの`logo-check`を積む（`params.checkRun.replacements`を1つ進める）。ロゴが出ていない・確認できなかった別の録画があり、ロゴが出ていた別の録画が2本に満たず、現在の低いほうが50 %以上であること（すでに「合っていません」なら、追加しても低いほうは上がらないため確認しない）。選択できなければ、現在の録画で判定する。上の実測のBS11は、18.4 %で「合っていません」が確定しているため代わりを確認しない。
- **ロゴが映っていた割合**（局の一覧の「使用中（…ロゴが映っていた割合82 %）」）も、除外後の低いほう（`judgeCmLogoChecks`の`lowest`）。

#### 3. 解析の前・後の注意（背景が単色の場面ばかり）

- **解析のあと**：解析の数から「周りが単色の場面の割合」＝`uniformScenes ÷ scenes`を算出する（`uniformShareOf`）。**60 %以上**なら、結果の確認と確認中の画面に注意（橙の`.notice`）「ロゴの周りが無地の場面が多い録画（74 %）で作ったため、ロゴのデータを正しく作れていない可能性があります。画面の左右に黒い帯のない、背景の変わる番組の録画で作り直してください。」を表示し、判定を「使えます」にしない（「確認してください」まで。`uniform_background`）。

| 録画（解析に使った） | 周りが単色の場面 | 結果 |
| --- | --- | --- |
| 日テレ | 1,406／7,193＝20 % | 「使えます」 |
| 5本（日テレ3本、BS11のアニメ2本） | 5〜38 %（場面の数はIフレームの間隔から見積もり） | 作成でき、ほかの録画でも一致した |
| BS11の時代劇A（4:3、黒い帯の上） | 4,266／約4,950＝約86 %（見積もり） | 自身の録画では78.7 %。ほかの録画には適用していない |
| BS11の時代劇B（4:3、黒い帯の上） | 3,631／4,931＝74 % | 自身の録画では78.5 %、中国の時代劇で18.4 % |

  - 60 %は、成功した録画の最大（38 %）と、作成に失敗した録画（74 %）のあいだ。暗い場面の多い番組（背景は暗くても場面ごとに明るさが変わる）を注意の対象にしすぎないよう、上限寄りに設定した。
  - **失敗にしない理由**：作成に失敗した確かな例は1本のみで、単色の割合は間接の手がかりである（本当の原因は、ロゴが重なった場面の背景の明るさがほとんど変化せず、回帰の傾き＝透け具合が定まらないこと）。ほかの録画での確認（上の2で、ロゴが出ていない録画を除外したうえで）が直接の検証で、上の実測のロゴも18.4 %で「合っていません」になった。失敗にすると、時代劇Aのように使用できるかもしれないロゴを、利用者が試せなくなる。ただし確認の録画も黒い帯の番組ばかりだと一致して見えるため、「使えます」にはしない。
  - 背景の明るさの広がり（ロゴが重なった場面の背景の輝度の四分位の幅など）のほうが原因に近い手がかりの見込み。`cm_logos.scan`には出力していない（比較するなら、`LogoScanner`の2回目の推定に使用した場面から算出できる。未確認）。
- **場面の1枚（範囲を選ぶとき）**：場面の画像（符号化の大きさのJPEG）をcanvasで読み込み、範囲の1画素外側の枠の輝度（BT.709）を並べ替える。上下5 %を除いた幅が**12以下**（解析の「周りが単色」と同じ8 bitのしきい値。JPEGのにじみでロゴの縁の数画素が外れるため、端を除く）なら、短い注意「範囲の周りが無地です。左右の黒い帯の上などでは、ロゴを正しく作れないことがあります。」を表示する。表示先は範囲の大きさの下の欄（「ロゴを解析する」を選択できない理由の欄。高さを確保してある）である（`lib/cm-skip-rect.ts`の`isRectBorderUniform`、`LogoRectPicker.tsx`の`useRectBorderUniform`）。解析は停止しない（空や暗い場面でも1枚では無地になるため）。選択できない理由があるときは、そちらを表示する。

#### 4. 作り（ファイル・データ・API）

- **データ**：`cm_logos.params`に`checkRun {mode: initial／recheck, replacements, target?}`（現在の確認の回。解析のあと・読み込んだロゴの確認の開始時に`initial`で再設定する）と`checkExcluded [{recordingId, recorder?, recordId?}]`（入れ替えで除外した録画。§4.28まではrecorder・recordIdのみ）を持つ（zodは`packages/shared/src/queue/cm-payloads.ts`の`cmCheckRunSchema`・`cmCheckExcludedSchema`）。`cm_logos.checks`には、ロゴが出ていない録画も結果に残し、判定は毎回`judgeCmLogoChecks`で再算出する。使用開始時に確認の結果を`cm_analyses`に登録する（§4.4の5）のも同じで、ロゴが出ていない録画は安全側の規則（一致率50 %未満）で`skipped`（`logo_absent`）になる。
- **ペイロード**：`logo-check`に`progressBase`（確認済みの録画の数。encoderの`job.progress`の「録画n本目／m本」に加算する）。`request-cm-logo`の`step`に`recheck`（入れ替える録画は`params.checkRun.target`）。encoderは`progressBase`を加算するのみ。
- **coordinator**（`roles/coordinator/cm-logos.ts`）：`chooseCheckTargets`に`includeSource`・`others`・`exclude`を持ち、`rankCheckCandidates`で並べ替える。`registerCheck`は最後の1本で`judgeCmLogoChecks`を適用する。代わりを確認するなら`replaceCheck`（トランザクションの中で番号を進めて積む。積めなければ登録ごと取り消し、registryの再試行で再実行する）、確認しないなら`settleChecks`。`requestRecheck`は入れ替えた1本の`logo-check`を積む。録画が使用できなくなっていれば、確認できなかった1本（`record_gone`）として結果に追加して結果の確認に戻す。
- **web**：`POST /api/settings/cm-skip/logos/:id/recheck` `{from: {recordingId}, to: {recordingId}}`（録画の番号で指定する。§4.28。管理者のみ。`lib/cm-skip.ts`の`startRecheck`。`from`が解析に使用した録画・結果にない録画なら400 `bad_target`、`to`が候補にない（使用できない）なら409 `no_recording`、状態が異なる・作業中のロゴがほかにあれば409。成功すれば中止の合図を解除して`request-cm-logo {step: 'recheck'}`を積み、202）。`GET …/logos/:id`の`logo`に`judgement`（`judgeCmLogoChecks`の結果）、`uniformShare`、`recheck`（入れ替えた確認の途中か）、`recheckCandidates`（結果の確認のときのみ）、`checkRecordings`（確認した録画の番組名と日時。代わりの録画は、ロゴを作成する録画の一覧にないことがあるため）、`checkReplacements`を返す。`cancelLogo`は入れ替えた確認の中止を結果の確認に戻す。
- **画面**（B案の既存の部品のみ。新しい色なし）：判定の表示の文は`verdictBandText`（判定を下げた理由で選択する）。録画ごとの結果で、ロゴが出ていない録画は割合と「この録画にはロゴが出ていないようです。判定には使っていません。」（判定のラベル・区間の図は表示しない）。解析に使用した録画以外の各録画の下に「ほかの録画で確認する」（`.button`）を配置する。選択すると`.swap`の枠に録画の一覧（`LogoRecordingPicker`、8件を超える分は折りたたむ）と「この録画で確認する」（主）「閉じる」を表示する。確認中に代わりを確認しているときは「ロゴが出ていない録画があったため、代わりにほかの録画で確認しています。」。目安の説明（`thresholdNote`）に「解析に使った録画以外でロゴがほとんど表示されていない録画（5 %未満）は、判定に使いません。」がある。
- **確かめ**：単体テスト`cm-logo.test.ts`（`judgeCmLogoChecks`・`cmCheckRole`・`wantsCheckReplacement`・`uniformShareOf`。上の実測のBS11の数を含む）、`cm-check-targets.test.ts`（通販を外す、並べ方）、`cm-skip-rect.test.ts`（合成の黒い帯で`isRectBorderUniform`）、`cm-skip-messages.test.ts`・`cm-skip-flow.test.ts`（文言、録画1本の扱い）。結合テスト：coordinatorの`cm-logos.integration.test.ts`（通販を外して選ぶ、外した録画を選ばない、代わりを1本ずつ上限まで、外したあとに残らなければ使えない、低いほうが目安を下回れば代わりを確かめない、単色ばかりは「確認してください」まで、入れ替えた1本の確かめ、入れ替える録画が使えないとき）、webの`cm-skip.integration.test.ts`（判定の中身と候補、入れ替えと中止、作業中のロゴがあるとき）、encoderの`logo-check.integration.test.ts`（`progressBase`）。
- **未確認**：実機の動作（代わりの録画の自動の確認、入れ替え）。BS11が通販番組でロゴを出していないこと（場面の絵では確認していない）。5 %・60 %の目安が、ほかの局（テレ朝・TBS・フジ・テレ東、CS）や、ロゴを番組の途中で長く消す番組で有効か。黒い帯の上で作成したロゴが、確認の録画も黒い帯の番組ばかりのときにどう見えるか（「確認してください」までにしたが、区間の目視の確認に依存する）。

### 4.20 番組ごとの検出から通販の番組を外す

通販の番組は局の透かしロゴを出さないことが多い。解析しても区間が出ないうえ、一致率が0 %近くになって「合わなくなった疑い」（§4.10の7）を誤って付けるおそれがある。確認の録画（§4.19の1）と同じ判定（`isShoppingProgram`。ジャンルのどれかが大分類0x2・中分類0x4）で、番組ごとの検出からも除外する。

- **積まない**：`enqueueCmDetections`は、対象の番組（`decideConversion`）でも通販の番組は積まない。
- **積んである待ち**：`sweepCmAnalyses`は、通販の番組の`queued`の行を、ジョブを取り下げて行ごと削除する（対象ではないため。実行中のものは結果を待つ）。削除するため、番組の詳細の「調べる順番を待っています」も表示されなくなる。skipの理由は持たない。
- **合わなくなった疑い**：`updateLogoMismatch`は、以前に解析した通販の番組の行が残っていても、一致率を数えない。
- **確かめ**：結合テスト`cm-detect.integration.test.ts`（積まない、前の待ちを消す、疑いに数えない）。
- **ジャンルの選択との関係**：通販は、CM解析するジャンル（§4.23）の設定によらず除外する。除外の判定は同じ関数（`isCmDetectionTarget`）に集約した。

### 4.21 チャプター送り

CMスキップできる番組（再生画面に区間が渡る番組。§4.16の区間の塗り・「スキップ」と同じ条件）では、操作部に「前のチャプター」「次のチャプター」を表示する。区間のない番組では表示せず、場所も空けない。計算は`apps/web/src/lib/player-chapters.ts`（副作用なし。単体テストは`player-chapters.test.ts`）、描画は`PlayerControls.tsx`、移動は`Player.tsx`（`seekTo`。保留・再生成もほかの移動と同じ）。区間の時刻はplayer-cm.tsと同じく受け取った秒を使用し、原点の計算（§4.6）は変更しない。

**置き場所**：**区間のある番組では30秒戻る・進むを出さず、その場所に前のチャプター・次のチャプターを置く**（30秒の移動より「スキップ」のほうが使われるため）。区間のない番組は30秒戻る・進む。キーの割り当て（← → の5秒、J Lの10秒。`playback.md` §6.5）とスマホのダブルタップの10秒は同じ。前のチャプターはレコーダーと同じ（現在のチャプターの開始から3秒以上経過していればその開始、開始の近くなら1つ前のチャプターの開始）。PCのキーボードには割り当てない（「スキップ」と同じ。テレビモードのリモコンはv2で決定する）。

#### 区切り

- **区切りは3種類**：番組の開始（0秒）、CMの区間の開始、CMの区間の終わり（番組の続き）。区間は秒の順に並べ、録画の長さで切る。
- **区間どうしが近いとき**：区間の間（番組の部分）が5秒（`CHAPTER_MIN_SEC`）より短ければ、2つの区間を1つのCMとみなし、間の2つの区切りを作成しない（検出がCMを分割して返したときに、1秒の「番組」で止まらない）。区間の塗りと「スキップ」は通常どおり区間ごと。
- **録画の頭（録画が分かれた番組）**：線（`split-recordings.md`）では、2つ目以降の録画の開始も区切り（種類`partStart`）に追加する。CMの区間がなくても、録画が2つ以上あればチャプター送りを表示する。近い区切りと重なったときは録画の開始を残す。
- **録画の頭**：CMが0秒の近く（5秒より前）から始まれば、0秒をCMの開始とし、別の区切りは作成しない。
- **録画の終わり**：終わりの5秒（`CHAPTER_END_MARGIN_SEC`）以内の区切りは使用しない（移動してもすぐ終わる）。
- **近すぎる区切り**（短いCMの開始と終わりなど、5秒より近い2つ）は1つに統合する。0秒は残し、それ以外は番組の続き（CMの終わり）を残す。
- 5秒は前のチャプターの3秒より長くしてある（区切りの開始で「前」を選択したら、確実に1つ前へ移動するように）。

#### 移り先

- **CMの終わりへ移るときは、終わりの0.5秒手前**（「スキップ」と同じ`CM_SKIP_LEAD_SEC`。番組の頭を欠かさないため。§4.6）。CMの開始と番組の開始へは、その位置へ移動する。CMの終わりへ移動したときは、「スキップ」と同じく、その区間をスキップしたと記憶し（`skippedSegmentFor`）、移動の仕組みのずれで手前に着いても「スキップ」を再表示しない。
- **着いたとみなす幅**：区切りの2秒（`CHAPTER_ARRIVE_SEC`）手前からを、その区切りのチャプターとみなす。0.5秒手前に移動したあとや、DRで要求した位置より手前に着いたあと（§4.6、最大1.3秒ほど）に続けて「次」を選択しても、同じ区切りへ移動し直さない。待っている移動があれば、その位置から数える（30秒の移動と同じ）。
- **前のチャプター**：現在のチャプターの開始から3秒（`CHAPTER_RESTART_SEC`）以上経過していればその開始、3秒より前なら1つ前のチャプターの開始。最初のチャプターでは番組の開始（0秒）。「前」を選択して先へ進むことはない。
- **最後のチャプターで「次」**：移動しない。ボタンは`aria-disabled`にして薄くし（白の72 %をさらに半分）、ポインターを載せると「次のチャプターはありません」。`disabled`にしない理由は、キーボードで選択していたときにフォーカスが外れないようにするためである。前のチャプターは常に選択できる。

#### 「CMを自動でスキップする」がオンのとき

- **CMの頭を区切りにしない**。「次」はCMの開始で止まらず、そのCMの終わり（0.5秒手前）へ移動する。「前」もCMの開始へは戻らず、番組の部分の開始へ移動する（オンのときのチャプターは番組の部分のみ）。CMの開始へ移動してすぐ自動でスキップする形（2回移動する）にしない理由は、DRでは移動のたびに再生成（1〜2秒）が起こりうるためである。
- 利用者が自分で選択して移動したため、「CMをスキップしました」の通知は表示しない。番組の開始が0秒からのCMのときは、番組の開始はCMの終わり。
- オフのときは、CMの開始で止まり、「スキップ」が表示される（区間の中へ移動したため、§4.11どおり自動ではスキップしない）。
- 再生が区間の開始を越えたときに自動でスキップする動作（§4.16）は同じ。

#### 操作部の並び

- **並び**：再生・**前のチャプター**・**次のチャプター**・CMを自動でスキップする｜再生する映像・解像度・音声・字幕・d・速度・消音と音量・全画面（PCの幅）。720px以下は 再生・**前のチャプター**・**次のチャプター**｜字幕・d・その他・全画面（`playback.md` §11.4の並びと同じ）。30秒戻る・進むの2つをチャプター送りの2つに置き換えるため、列の長さは区間のない番組と同じ。
- 「CMを自動でスキップする」を列から除外する境目は §4.16のまま（操作部の幅900px未満、音声の選択がある番組は1060px未満）。速度・音声・音量のつまみは除外しない。字幕とdは「その他」に移さない。
- 400px以下（ボタン40px）で7つ × 40px＋間4px × 6＝304px。伸縮する隙間の両側の間が2つ数えられ、320pxの幅で4pxはみ出すため、その隙間の間は1つにする。

#### 見た目と読み上げ

- **アイコン**（`PlayerIcons.tsx`の`PrevChapterIcon`・`NextChapterIcon`）：縦の線と三角2つ（|◀◀、▶▶|。レコーダーのリモコンの記号）。ほかの絵記号と同じ24の枠・塗り（`currentColor`）・大きさ（`--size-icon`）。「スキップ」の記号（三角1つと縦の線）と判別できるよう、三角を2つにした。
- **読み上げ**：`aria-label`「前のチャプター」「次のチャプター」、`title`も同じ（キーがないため括弧のキーは付けない）。最後のチャプターの「次」は`aria-disabled="true"`、`title`「次のチャプターはありません」。
- 操作部が隠れているときはTabの対象から除外する（ほかのボタンと同じ）。テレビモードでは`--ui-scale`で同じ比率に拡大する。十字キーの割り当て（色ボタンなど）はv2の`tv-mode.md`で決定する。

#### 確かめ

- 単体テスト：`lib/player-chapters.test.ts`（区切り、近い区間・頭・終わり、移り先、前のチャプターの3秒、自動でとばすとき、最後のチャプター）。
- 画面の確認：§4.16と同じ架空のデータ（区間0〜30秒、25:30〜27:30、40:00〜42:30、55:00〜56:30）と代役のstreamerで、区間のある番組とない番組で、1440×900・375×812の動作を確認した。10:00で「次」→25:30（「スキップ」が表示される）、続けて「次」→27:29.5（「スキップ」は表示されない）、すぐ「前」→25:30、26:40で「前」→25:30、56:30より後は「次」が選択できず移動しない。オンのときは10:00で「次」→27:29.5（通知なし）、すぐ「前」→0:29.5、区間の開始を越えたときは通常どおりスキップする。区間のある番組に30秒戻る・進むが表示されないこと、区間のない番組に通常どおり表示されることも確認した。
- 未確認：実機（hls.js、Safari、DRの離れた位置への再生成）での連続した操作の感触、テレビモードの割り当て。

### 4.22 録画データの共用と、空いているときの2本

番組ごとの検出は経過時間が長く（60分の番組で約21分＝番組の長さの約35 %、CPUは約11 %）、経過の多くは録画を作業領域へコピーする読み書きとツールの読み込みである。リングと作業領域が同じHDDでは、検出と重なる時間帯の変換の倍速が4.9から2.2〜3.6に低下した。検出1本の間、CPUは半分ほど空いている。そのため次のとおりとする。

1. **変換と読み出しの共用**：変換でコピーした`src.ts`を変換のあとも削除せずに残し、その番組の検出がそのまま使用する。解析が終わったら削除する。
2. **空いているときだけ2本**：変換の順番待ちがなく、視聴のための変換が動作していないときのみ、同じマシンで検出を2本まで同時に実行できる。ほかのときは1本。マシンごとの上限を設定で変更できる。
3. 検出はリングを直接読まない。変換が直接読みのとき（`docs/design/convert-direct.md`）は、`keepSourceForCm`があり、残せる見込みのときだけ、流し込みと同時に同じバイトを`src.ts`へ書く（コピーしながら変換）。残す条件・場所・上限・片づけは、この節のとおり。

数と理由は以下のとおり。

#### 1. 残す録画データ

- **持ち主**：ファイルのあるマシンのencoder。作成するのは変換、引き取って使用し、使用後に削除するのは検出、どちらも使用しなかったものを削除するのはそのマシンのencoderの片づけ。coordinatorはファイルを操作しない（別のマシンのファイルの可能性がある）。Redisの記録を削除して「要らない」と伝えるのみ。
- **置き場と名前**：`<MIRUNE_WORK_DIR>/cm-source/<recorder>-<recordId>/src.ts`と印`source.json`（`recorder`、`recordId`、`sizeBytes`、`startTimeMs`（記録の`startTime`）、`keptAtMs`、`worker`、`minFreePercent`）。変換の作業領域`work/<mediaId>/`と同じファイルシステムなので、移動は`rename`のみ（書き直さない）。
- **記録**：Redisの`mirune:cm-source:<recorder>:<recordId>`（JSON：`worker`、`recorder`、`recordId`、`sizeBytes`、`startTimeMs`、`keptAtMs`。期限6時間）。DBには書き込まない。encoderはDBに接続せず（`skeleton.md` §4.1）、ファイルはマシンに属するもので、行にすると片づけを2か所で持つことになるためである。処理の状況の画面にも表示しない（利用者が知る必要がない）。
- **残す条件**（すべて満たすとき。満たさなければ通常どおり作業領域ごと削除する）：
  - 変換のペイロードに`keepSourceForCm {minFreePercent}`がある。coordinatorが`enqueueConvert`で、局に使用中のロゴ（`.lgd`あり）があり、通販の番組でないときに付与する（`cmSourceWanted`）。検出の対象は変換と同じ`decideConversion`なので、変換する番組は対象。`minFreePercent`は自動削除のしきい値（`storage.free_threshold_percent`）。
  - このマシンで番組ごとの検出が動作する（CMのツールが揃っている）。動作しないマシンで残しても、ほかのマシンがコピーし直すだけになる。
  - 残している本数が4本未満、残したあとの作業領域の空きが「この録画の2.5倍（次の変換1本分、`WORK_SPACE_FACTOR`）」以上かつ「全体の（自動削除のしきい値＋5ポイント）%」以上。
- **残す時点**：変換の段階7（配置）のあと、段階8（登録依頼）の前（段階「keep-source」）。結果に`cmSource {worker, recorder, recordId, sizeBytes}`を含めて登録を依頼する。変換の失敗・取り消しでは残さない。workerの停止による中断は通常どおり作業領域を残して次の試行が使用する（共用には回さない）。

#### 2. 使う前の確かめ

検出は記録を読み直し（`GET /records/{id}`、`recording:false`）、次がすべて一致するときのみ使用する：印の`recorder`・`recordId`がペイロードと同じ、記録の大きさ＝ペイロードの`expectedSizeBytes`＝印の`sizeBytes`＝`src.ts`の大きさ、記録の`startTime`＝印の`startTimeMs`（mirakcの記録の再構築で同じidが別の録画になった場合に備える。`cmSourceMatches`）。1つでも異なれば破棄して取り出し直す。使用するときは置き場のディレクトリを検出の作業領域`work/cm-detect-<analysisId>/`へ`rename`で引き取り、Redisの記録を削除する。確認してから`rename`するまでの間に、同じマシンの変換の準備が空きを作るために同じ置き場を削除することがある（`evictCmSources`）。そのときの`rename`のENOENTは失敗にせず「引き取れなかった」として、取り出しへ進む（試行を消費しない）（引き取ったあとは片づけの対象から外れ、ほかのマシンも待たない）。

#### 3. 上限と消す順番

- **1台に4本**（`CM_SOURCE_MAX_COUNT`）。60分の番組で約7 GBなので約28 GB。変換は番組の長さの約1/5、検出は約1/3の経過時間で、変換が先に進んで残すものが蓄積する。4本なら検出が1本ずつでも約1.5時間で使い切る。あふれた分は残さず、変換と重ならない時間に検出がコピーし直す（競合は起きにくい）。
- **消す順番**：期限切れ → 印のないもの（移動の途中で停止した。10分経過してから）→ 持ち主の記録が削除されたもの（10分経過してから）→ 録画の新しいもの（上書きが遠く、検出の順番も最も後になるもの）。上限で残せないときは新しく残さない（直前に変換を終えたものが最も新しい）。
- **空きが足りないとき**：変換の準備（段階1）と検出の取り出しで作業領域の空きが不足すれば、残しているものを上の順で、必要な分だけ削除してから再確認する（`evictCmSources`）。残すのは手間を省くためで、変換や取り出しを待たせない。

#### 4. 時間で消す

残してから**6時間**（`CM_SOURCE_TTL_MS`）。上の量は時間帯の中で使い切る見込みで、視聴やロゴ作り（確認で1〜2時間）で検出が停止する時間を見込んでも足りる。期限を過ぎたら削除し、検出は取り出し直す（通常と同じ手間）。上書きまでの残りとは連動させない（上書きが近づけば、coordinatorが待ちを`skipped`にして記録を削除する。下の5）。

#### 5. 片づけ

| 場面 | 扱い |
| --- | --- |
| workerの再起動 | ファイル・印・Redisの記録は残る。起動したencoderの片づけ（起動の直後と1分ごと、`startCmSourceSweeper`）が期限・記録を確認して、残すか削除する。移動の途中で停止した印のないディレクトリは10分で削除する |
| 変換の失敗・取り消し | 残さない（通常どおり作業領域ごと削除する）。直接読みで完成したコピーは、取り出しの印を置き、GPUの見失い・停止・写す形への切り替えのあとの試行が使い回す（`convert-direct.md` §3.3） |
| 検出の成功・使わない結果（skipped）・最後の試行の失敗 | 作業領域ごと削除する |
| 検出の再試行が残る失敗（ツールの失敗）・取り出しが終わったあとにworkerが停止したとき | 引き取った（取り出した）録画データを作業領域に印付きで残し、次の試行が使用する（`reuseOwnSource`）。取り出しの途中で停止したときは、印がなく、次の試行が取り出し直す。次の試行が別のマシンへ割り当てられたなどで残ったものは、このマシンで実行していない行の作業領域として6時間で削除する |
| 検出の待ちの取り下げ（DRの上書き、ロゴをやめた、通販の待ちを消した） | coordinatorが突き合わせのたびに（`releaseCmSources`）、待っている検出（queued）のない記録のRedisの記録を削除し、持ち主の片づけがファイルを削除する。残してから10分は削除しない（検出の行の作成前の可能性がある） |
| ロゴが替わった | 録画データは記録ごとでロゴに依存しないため、新しいロゴの行がそのまま使用する（前のロゴの行が`skipped`になっても、新しいロゴの行が`queued`なら残る） |
| 検出の対象から外れた（通販、CMを探すのをやめた） | 上の取り下げと同じ（待っている検出がなくなれば削除される） |
| DRの上書き | 上書きが近づけばcoordinatorが待ちを`skipped`にし、記録が削除される。検出が使用する前に記録が削除されていたら（404）、通常どおり`overwritten`で、引き取ったものも削除する |

#### 6. 作業領域の空きと、自動削除・変換の判定

- 変換に必要な空きは`size × WORK_SPACE_FACTOR（2.5）`のまま。検出は、残したものを使用するときは作業領域に追加するものがツールの出力のみなので判定しない。取り出すときは`size × CM_WORK_SPACE_FACTOR（1.2）`のまま。どちらも不足すれば、残したものを削除してから再確認する（上の3）。
- 自動削除（retention）は保存先のファイルシステムの空きを`statfs`で確認する。作業領域が保存先と同じファイルシステムにあると（1台のHDDの構成など）、残したものが空きを減らし、自動削除が変換済みの番組を早く削除するおそれがある。そこで、残すときと片づけのたびに、作業領域の空きが（自動削除のしきい値＋5ポイント）%を下回らないようにする（下回れば新しいものから削除する）。しきい値は変換のペイロードで渡して印にコピーする。自動削除の側は変更しない（coordinatorは別のマシンの作業領域を参照できない）。作業領域が別のファイルシステム（SSD）でも同じ下限を適用する（余計に控えめになるのみ）。

#### 7. マシンが分かれているとき

- 一体構成・チューナーPCが別（パターン1〜4、6）：変換と検出は録画サーバーのworkerで動作するため、そのまま使用する。
- 変換マシンを追加したとき（パターン5）：**残したマシンに寄せる**。`cm-detect`キューは1つのまま、取得してから判定する（マシンごとのキューにすると、待ちの数え方・更新の待ち・処理の状況がキューの数だけ増え、マシンの追加・離脱でキューが残る）：
  - 次の条件をすべて満たせば、2分あとへ延期する（試行回数を消費しない）。取得したマシンに録画データがなく、Redisの記録が別のマシンのもので、残してから60分以内（`CM_SOURCE_AFFINITY_MS`）、そのマシンが検出を受け付けている（`mirune:worker:<名前>:cm-detect`、受け付けている数、期限30秒が1以上）こと。持ち主が空けば取得する。**受け付けている数**は`cmDetectAccepting`：停止の理由（更新の合図、視聴のための変換、急ぎの変換の待ち、ロゴ作り）があるか、変換を行う時間帯の外なら0、そうでなければ同時に解析してよい数（`cmDetectSlots`）。解析中の数は差し引かない。持ち主の解析の完了を待つのがこの寄せ方の目的で、解析中も受け付けているとみなすためである（差し引くと、持ち主が1本解析しているだけで、ほかのマシンがすぐコピーし直す）。時間帯の外の持ち主は上書きの近い番組のほかは何も取得しないため、0にして、ほかのマシンを最大60分待たせないようにする。
  - それ以外は取得したマシンが取り出し、Redisの記録を削除する（持ち主の片づけが削除する）。60分は、持ち主が長い番組の解析を終えるのを待つ程度。それより長く待つと、取得したマシンが空いたままになる。
  - 上書きまで6時間を切った番組は寄せない（DRを失うと解析できない）。

#### 8. 順番

- **変換を待つ**：coordinatorは、同じ記録の変換の行が未完了（`queued`〜`verifying`）のとき、ペイロードに`convertMediaId`を含める。encoderは取得したときに、その変換のジョブ（`convert-<mediaId>`、`convert`・`convert-urgent`のどちらか）が待ち・実行中なら5分あとへ延期する。上書きまで6時間を切ったら待たない。積んでから12時間（`CM_DETECT_CONVERT_WAIT_MAX_MS`）で待機を打ち切る（時間帯の外で変換が停止している、など）。変換が失敗・取り消しになったら、次に取得したとき（5分以内）に自分で取り出す。
- **前に出す**：変換が録画データを残したら、coordinatorが`register-converted`のあとに（`onCmSourceKept`）その局の検出を積み（まだ行がなければ）、その記録の待っている検出を前に移動する（変換を待って後に回っていれば`promote`し、優先度を下のとおりにする）。
- **優先度**（`cmDetectPriority`）：録画データのある検出は`min(上書きまでの分, 360)`。上書きまで6時間を切った番組（優先度360未満）の後ろ、ほかの番組の前。DRを失う番組を優先し（失うと解析できない）、その次に残したもの（長く残さない）。積むときと前に出すときに、Redisの記録の有無で決定する。

#### 9. 2本の条件

- **判定**は`cm-detect-gate.ts`の`cmDetectSlots`（副作用なし）：停止の理由（更新の合図、視聴のための変換、急ぎの変換の待ち、ロゴ作り）があれば0、変換（`convert`）の順番待ち（waiting＋prioritized、このMirune全体）があれば1、なければマシンの上限。「視聴のための変換が動いていない」は既存の停止の理由（`workerTranscodes`）がそのまま該当する。
- **崩れたとき**は2本目の取得をやめるのみで、実行中のものは停止しない。Workerは1つのまま、`worker.concurrency`を5秒ごとに変更する（変換の同時数と同じ構成。Workerを2つにすると、絞りと停止の方法を2つ持つことになる）。数を減らす前に取得した分は、取得した時点で手元の実行中の数を確認して1分あとへ延期する。
- 2本目のツールの優先度も1本目と同じ（`ionice -c3 nice -n 19`）。
- encoderは受け付けている数（`cmDetectAccepting`。停止の理由と時間帯の外は0、ほかは同時に解析してよい数）を`mirune:worker:<名前>:cm-detect`に書き込む（上の7と、処理の状況の待機の理由に使用する。webは時間帯の中で空いているマシンの分のみ合計するため、0が時間帯の外を意味しても数え間違えない）。

#### 10. 上限の設定

- **置き場**：`workers.cm_detect_concurrency`（1〜4、既定1）。設定「変換」のマシンのカードに「CM解析を同時に行う番組数」として表示する（CMのツールのあるマシンのみ。初期設定ウィザードでは表示しない、§1）。encoderには`workerSettings`のhashで渡す（`cmDetectConcurrency`。古いhashにはないため既定の1）。採用しない案：環境変数（利用者が画面で変更できない）、「マシンと保存先」（表示のみの画面で、同時に変換する数が「変換」にあるのと揃わない）。
- **既定1**。2本にすると、45分で番組の長さの合計186分を解析し、1本のときの約1.4倍になる。一方で、全録と作業領域が同じHDDの使用率が98 %になり、読み書きの待ちで停止する時間が23〜44 %に達する（CPUは29〜70 %空いている）。録画を守るため既定は1本とする。ディスクとコアに余裕のあるマシンでは、利用者が設定で2〜4に上げる。上限4はコアの多いマシンのため。
- **画面の言葉**：題「CMの位置を同時に調べる数」、注記「変換の順番待ちがなく、視聴のための変換を行っていないときのみ、この数まで同時にCMの位置を調べます。それ以外のときは1本ずつ調べます。調べている番組は、条件が変わっても最後まで調べます。」。処理の状況の待機の理由は、「CMの位置を同時に調べる数（2本）に達しているため、残りの番組は待機しています。」（数はencoderが書き込む現在の数の合計）と、変換を待っている間の「変換中・変換待ちの番組は、変換が完了してからCMの位置を調べます。」がある（`processing-status-messages.ts`）。

#### 11. 更新のコマンド

- `convert drain --wait`は検出の完了を待たない（§4.7の実装「更新のときは待たずに停止する」）。`worker`が停止するとき、実行中の検出はツールを停止して待ちに戻り、取り出した（引き取った）録画データは作業領域`work/cm-detect-<analysisId>/`に印付きで残る。残した録画データ（`cm-source/`）も実行中の処理ではないため待たない。ファイル・印・Redisの記録はworkerの入れ替えのあとも残り（作業領域はボリューム、Redisは別のコンテナ）、新しいworkerがそのまま使用する。期限の6時間は入れ替えの待ちの上限60分より長い。検出の作業領域の片づけは、このマシンで実行していない行のもので、ディレクトリの更新から6時間を過ぎたもののみを削除する。
- 合図の間は変換も検出も開始しないため、新しく残すものも引き取るものもない。片づけ（期限・上限）は合図の間も動作する。

#### 12. 作り（ファイル・キュー・データ）

| 場所 | 中身 |
| --- | --- |
| `packages/shared/src/domain/cm-shared-source.ts` | 数（期限6時間、4本、余裕5ポイント、猶予10分、寄せる60分、優先度360、変換を待つ12時間、同時の既定1・上限4）、印と記録のzod、`cmSourceMatches`、`cmSourceKeepRefusal`、`pickCmSourcesToEvict`（副作用なし） |
| `apps/worker/src/jobs/cm/shared-source.ts` | 残す・引き取る・前の試行のものを再利用する・空ける・片づけ（ファイルとRedisの記録） |
| `apps/worker/src/roles/encoder/cm-source.ts` | 片づけを1分ごとに実行する |
| `apps/worker/src/jobs/convert.ts` | 段階「keep-source」、準備で空きが不足するときに残したものを削除する |
| `apps/worker/src/jobs/cm/fetch-record.ts`、`cm-detect.ts` | 取り出す前に前の試行のもの・残したものを使用する、取り出したら印、再試行のために残す |
| `apps/worker/src/roles/encoder/cm-detect.ts`、`cm-detect-gate.ts` | 同時の数（`cmDetectSlots`、`worker.concurrency`）、受け付けている数（`cmDetectAccepting`）、変換を待つ・別のマシンに寄せる延期、現在の数をRedisへ |
| `apps/worker/src/roles/coordinator/convert-jobs.ts` | `cmSourceWanted`（`keepSourceForCm`） |
| `apps/worker/src/roles/coordinator/cm-detect.ts`、`coordinator.ts` | ペイロードの`convertMediaId`、優先度、`onCmSourceKept`（`register-converted`のあと）、`releaseCmSources`（突き合わせのたび） |
| キュー・キー | ジョブとキューは増やさない。`convert`のペイロードに`keepSourceForCm`、`register-converted`の結果に`cmSource`、`cm-detect`のペイロードに`convertMediaId`。Redisに`mirune:cm-source:<recorder>:<recordId>`と`mirune:worker:<名前>:cm-detect`（`workerKeys`） |
| DB | `workers.cm_detect_concurrency`（0018・0019・0021）。ほかのテーブルは増やさない |
| web | `settings-encoding.ts`・`EncodeWorkerForm.tsx`（設定）、`cm-queue.ts`・`processing-status-messages.ts`（待機の理由） |

#### 13. 確かめ

- 単体テスト：`cm-shared-source.test.ts`（同じ録画か、残すか、消す順番）、`jobs/cm/shared-source.test.ts`（本物のファイルで、残す・引き取る・合わなければ消す・引き取る前に消されたら取り出しへ・上限・前の試行のもの・片づけ・空ける）、`cm-detect-gate.test.ts`（同時の数、受け付けている数）、`convert.test.ts`（残す・残さない・失敗では残さない）、`processing-status-messages.test.ts`（待機の理由）。
- 結合テスト：`jobs/cm/cm-detect.integration.test.ts`（残したものを使うと取り出さない、合わなければ取り出し直す、道具の失敗で残して次の試行が使う、取り出したら印とほかのマシンの記録を消す）、`roles/encoder/cm-detect.integration.test.ts`（本物のRedis：2本・1本・止める、時間帯の外は受け付けている数が0、既定、変換を待つ、上書きが近ければ待たない、別のマシンに寄せる・寄せない）、`packages/shared/src/db/migration-0021.integration.test.ts`（値が2の行を1にし、ほかは変えない）、`roles/coordinator/cm-detect.integration.test.ts`（`convertMediaId`、優先度、前に出す、要らない記録を消す、`cmSourceWanted`）。
- 未確認：実機での効果（検出の経過・変換の倍速・CPU）。2本のときのlogoframeのメモリ（メモリ8 GBの環境）。

### 4.23 CM解析するジャンルの選択

ニュースのようなCM解析が要らない番組で処理の資源を使わないよう、CM解析する番組をジャンルで選択できる。局ごとの選択もある（下の「局ごとの「CM解析する」」）。既定は「よく見るジャンルのみ」（ドラマ、アニメ・特撮、バラエティ、映画）。通販（大分類0x2・中分類0x4）は、ジャンルの設定によらず除外する（§4.20）。除外したジャンルの順番待ちは取り消し、行ごと削除する。解析済みの番組の結果は残す。

#### 1. 設定

- **キー**：`cm.genres`（このMiruneでひとつ。`settings`の行）。値はARIBの大分類（`content_nibble_level_1`）の番号の配列。選択できる番号は0x0〜0xBと0xF（0xC〜0xEは予備・拡張で、番組の分類ではない）。空の配列も許可する（どの番組もCM解析しない）。
- **既定**：`[3, 5, 6, 7]`（ドラマ、バラエティ、映画、アニメ・特撮）。`settingDefinitions`の既定値で、`seed`（マイグレーションの実行時に呼び出す）が、行がなければ追加する。行がなくても既定を読み込め、既存の環境も更新のときの`seed`で行が作成されるため、マイグレーションはない。
- **読み方**：`readCmGenres(db)`（`packages/shared/src/db/settings.ts`）。選択できない番号を破棄し、重複を除いて昇順にする。行の値の形が異なれば（手動で書き換えられたとき）既定に戻す。DBを読み込めなかったときは例外を投げる（読み込めないことで片づけが誤って待ちを削除しないよう、既定にはしない）。
- **表示の名前**：番組表・番組ごとのルールと同じ大分類の名前（`genreMajorName`）：ニュース・報道、スポーツ、情報・ワイドショー、ドラマ、音楽、バラエティ、映画、アニメ・特撮、ドキュメンタリー・教養、劇場・公演、趣味・教育、福祉、その他。

#### 局ごとの「CM解析する」

「CMスキップ」の局の一覧で、ロゴのある局に「CM解析する」のオン・オフを配置する。**既定はオン**。`channels.cm_detection`（マイグレーション0045）。オフにしても**ロゴは消さない**（オンに戻せば、そのロゴで再解析する）。

- **オフの局の扱い**：`enqueueCmDetections`は積まない（`force`でも）。`sweepCmAnalyses`は、順番待ち（`queued`）の行をジョブごと取り下げて**行ごと消す**（ジャンルの選択を解除したときと同じ。実行中のものは結果を待つ）。**調べ終えた結果は残す**。変換が録画データを残す判定（`cmSourceWanted`）でも、オフの局は残さない。番組の詳細の「CM解析の順番待ちです」も表示しない（`cm-marks.ts`）。
- **画面とAPI**：局の行にチェック「CM解析する」（切り替えるとすぐ保存。オフのときは「オフにすると、この局のCM解析の順番待ちは取り消されます。解析し終えた結果は残ります。」）。`PUT /api/settings/cm-skip/channels/:channelId/detection`（`{ enabled }`。保存のあと`signalReconcile()`を送信し、片づけは突き合わせが行う）。
- **変換しないルールとの関係**：「変換しない」のルール（`convert-rules.md` §1.2の4）に該当する番組は、`decideConversion`が変換しないため、CM解析も積まない。すでに積んだ待ちは、現在の片づけでは取り下げない（次の世代で`sweepCmAnalyses`に`decideConversion`を組み込む余地がある。変換待ちの取り下げは`requeueChangedDecisions`が行う）。

#### 2. 判定

`packages/shared/src/domain/cm-genres.ts`の`isCmDetectionTarget(genres, selected)`：**通販の番組でなく**（`isShoppingProgram`）、**番組の大分類のどれか1つでも選んだジャンルに入っていれば**対象。

- **複数のジャンルを持つ番組**：どれか1つでも選択していれば解析する（例：ニュース・報道とスポーツの番組で、スポーツを選択していれば解析する）。
- **ジャンルのない番組**：「その他」（0xF）と同様に扱う。放送のジャンルの情報がない番組は種類を判別できないため、既定で除外する「その他」に合わせる。「その他」を選択すれば解析する。
- **選べない大分類（0xC〜0xE）のジャンル**：「その他」として数える（番組の分類として意味がないため）。
- **中分類は見ない**（通販の判定のみ中分類を使用する）。

#### 3. 使う場所

| 場所 | 判定 |
| --- | --- |
| `enqueueCmDetections`（番組ごとの検出を積む） | 対象でなければ積まない。前の手順で解析済みの番組の再解析（`method_version`、`cm redetect --force`）も、対象でなければ実行しない（結果は前のまま残す） |
| `sweepCmAnalyses`（待ちの片づけ） | 待っている行（`queued`）が対象でなければ、ジョブを取り下げて行ごと削除する（§4.20の通販と同じ）。ジョブが実行中のもの（active）は結果を待つ。DRが上書きされたもの・ロゴの使用を終了した局の待ちは、通常どおり`skipped`にする。skipの理由は持たない。解析済みの行（`done`・`skipped`・`failed`）は変更しない |
| `cmSourceWanted`（変換が録画データを残すか。§4.22） | 対象でなければ残すよう依頼しない。待ちの行が削除されれば、`releaseCmSources`が残した録画データの記録を、猶予（`CM_SOURCE_ORPHAN_GRACE_MS`）のあとに削除する。すでに残してある録画データも同じ経路で片づく |
| web：`getProgramCmMark`（番組の詳細の案内） | 順番待ち（`waiting`）の案内は、対象でない番組には表示しない。片づけが完了する前の間も表示しない。解析中（`detecting`）と、区間が渡る「CMスキップ」の印は、ジャンルによらず表示する（実際に実行中・結果がある） |

使用しない場所：`rankCheckCandidates`（確認の録画の選択方法）、ロゴ作り（場面の取り出しと解析）、`updateLogoMismatch`（合わなくなった疑いの一致率。通販のみ数えない）。ロゴの確認は、ジャンルの設定の影響を受けない（確認に使用する録画は、ロゴが映る見込みのある録画を選択するため）。

#### 4. 反映の流れ

設定の画面で保存すると、`PUT /api/settings/cm-skip/genres`が値を正規化して書き込み、突き合わせの合図（`signalReconcile`、2秒遅れ）を送信する。突き合わせが`syncCmDetections`（片づけてから積む）を呼び出すため、除外したジャンルの待ちが取り消され、追加したジャンルの番組（DRが残るもの）が積まれる（さかのぼりは§9の2のとおりDRが残る対象の番組のみ）。合図が届かなくても、5分ごとの突き合わせが同じ処理を行う。

#### 5. 処理の状況

「CMスキップ」の区画の待ちの数（`cm-status.ts`の`detect.waiting`）は、`queued`の行を数える。除外したジャンルの待ちは保存のあと数秒で行ごと削除されるため、**ジャンルで外した番組を別に数えない・理由にも出さない**。位置を判別できなかった番組（失敗の一覧）は、除外したジャンルの番組が行を持たないため、ここにも表示されない。

#### 6. 画面

設定「CMスキップ」の画面の、局ごとのロゴのデータの下に、区画「CM解析するジャンル」を配置する（`CmGenresForm`）。

- 大分類13個のチェックボックス（広い画面は複数列、スマホは1列）。注記は「選んだジャンルの番組のみCM解析します。ショッピング・通販の番組は解析しません。ジャンルの情報がない番組は「その他」として扱います。」
- ボタンは「保存」（変更がないときは選択不可）、「よく見るジャンルのみ」（既定の4つにそろえる）、「すべて選ぶ」。
- 保存したあとの通知：除外したジャンルがあれば「保存しました。外したジャンルのCM解析の順番待ちは、取り消されます。」、なければ「保存しました。」。何も選択していないときは、「ジャンルを選んでいないため、どの番組もCM解析しません。」を表示する。
- 画面の上の説明文（`CM_SKIP_LEAD`）は「ロゴのデータを作った局の、残す時間帯の番組のうち、選んだジャンルの番組をCM解析します。」とする。

#### 7. 作り

| 層 | ファイル |
| --- | --- |
| shared | `domain/cm-genres.ts`（選択肢・既定・判定）、`domain/settings.ts`（`cm.genres`）、`db/settings.ts`（`readCmGenres`） |
| worker（coordinator） | `cm-detect.ts`（`enqueueCmDetections`・`sweepCmAnalyses`）、`convert-jobs.ts`（`cmSourceWanted`） |
| web | `lib/settings-cm-genres.ts`、`app/api/settings/cm-skip/genres/route.ts`、`components/settings/cm-skip/CmGenresForm.tsx`、`app/settings/cm-skip/page.tsx`、`lib/cm-marks.ts`、`lib/cm-skip-messages.ts` |

#### 8. 確かめ

- 単体テスト：`cm-genres.test.ts`（既定の4つ、13の大分類それぞれ、複数のジャンル、ジャンルなし、予備・拡張、通販、空、設定の値の検査）。
- 結合テスト：`cm-detect.integration.test.ts`（既定の4つのみ積む、選び直し、複数のジャンル、ジャンルなし、通販はすべて選んでも積まない、空、値が壊れていれば既定、外したジャンルの待ちを行ごと削除し解析済みは残し動いているものは待つ、調べ直さない、変換が録画データを残さない、待ちが消えれば残した録画データも要らなくなる）、`cm-playback.integration.test.ts`（番組の詳細の案内）、`settings-cm-genres.integration.test.ts`（保存のAPI：既定、整えて保存、空、不正な入力は400で何も書かない、合図）。
- 未確認：実機での効果（解析の本数・CPU）。

### 4.24 全録から外した局の録画

全録から除外した局の録画（放送画質が`detached`。`retention.md` §7）も、期限（`program_media.expires_at`。リングを削除する時期）まで、CMの位置を解析する。records APIで読めない録画なので、対象の選択と録画の読み手が次のように扱う。解析済みの結果は、行に残るためそのまま読み込める（鍵は`recorder`と記録の番号で、除外しても変わらない）。予約録画のCM解析は§4.27。

- **対象**：`enqueueCmDetections`は、`detached`で、リングのファイル（`path`、`data_path`）があり、期限まで30分以上あるものを追加する。「上書きまでの残り」は、`estimated_overwrite_at`（除外した時点で止まった古い値）の代わりに`expires_at`で計測する（優先度、積む・取り下げる判定）。並べ順も期限が近い順。局にロゴがある、変換と同じ`decideConversion`の対象、通販でない、ジャンルが該当する、の決まりは同じ。
- **ペイロード**：`cmDetectPayloadSchema`に`ring: { tsFile, dataFile }`がある。あれば、records APIは使用せず、`MIRUNE_RING_ROOT`の下のファイルを`locateRecord`と`streamRing`で作業領域にコピーする（`jobs/cm/fetch-record.ts`の`ring`。変換の読み方と同じ）。置き場の外、ファイルがない、記録がdata-fileにない、記録の大きさが不明なときは`record_gone`で、`skipped / overwritten`として終了する。`overwriteAtMs`は`expires_at`。
- **変換が残した録画データ**：除外した局のリングからの変換（`retention.md` §7.6）も、全録の記録と同じ鍵（`recorder`・記録の番号）で、コピーした録画データを残す（§4.22）。検出は、残っていればそれを使用し、コピーし直さない（`startTimeMs`は、どちらも0で揃える）。
- **片づけ**：`sweepCmAnalyses`は、`detached`を消えたとみなさない。取り下げるのは、削除されて`overwritten`になった、`deleted_at`が設定された、期限まで30分を切った、のいずれかのとき。
- **外す前に取り下げた行**：除外前の突き合わせで`skipped / overwritten`（`error`が空。片づけが書き込んだもの）にした行は、`detached`になっていれば、番号（attempt）を進めて再解析する。リングを読み込んで記録がなかった行（`error`がある）は繰り返さない。
- **ロゴ作りの確かめ**：`chooseCheckTargets`と`sourceOf`（`cm-logos.ts`）も`detached`を対象にする。`CmRecordSource`に`detached`を追加し、ringは移動先のファイルとする。読み込めなければAPIで読まずに失敗にする（`logo-check.ts`が`fetchRecord`の`ring`でコピーする）。画面の録画の選択（`apps/web/src/lib/cm-skip.ts`）は変更しない（`available`のみ）。
- **画面**：番組の印と「順番待ち」の判定（`apps/web/src/lib/cm-marks.ts`の`DETECTABLE_BROADCAST`）に`detached`がある。
- **配置パターン**：リングを読み込めるのは録画サーバーのencoderのみ。`cm-detect`は共用のキューなので、リングを参照できないencoder（パターン5の追加のencoder）は、`ring`のあるジョブを取得しても後へ延期し（60秒、失敗にも試行回数にも数えない）、参照できるencoderに任せる。1・2・3・4・6は、リングが録画サーバーにあり、録画サーバーのencoderが処理する。ロゴ作り（`cm-logo`）の確認も、リングを参照できないencoderが除外した局の録画に当たると失敗する（「別の録画で作る」で回避できる）。専用のキューを分割する案は、必要になるまで見送る（変換の`convert-ring`は、競合で失敗が増えるため分けてある）。
- **確かめ**：結合テスト`cm-detect.integration.test.ts`（外した局の対象・ペイロード・並べ順、片づけが取り下げない、調べ直し）、単体テスト`fetch-record.test.ts`（リングの読み方）、`convert.test.ts`（リングからの変換が録画データを残す）、`cm-marks.test.ts`。未確認：実機の動作。

### 4.25 録画が読めなくなって止まったロゴの確かめを、自動でやり直す

確認の途中で録画を読み込めなくなる（局を全録から除外した、チューナーを変更した、上書きされたなど）と、本数が足りないまま確認が終わり、利用者が「CMスキップ」から再確認するまで進まない。そのため、この場合は自動で再実行する。

**途中で止まったとみなす条件**（`missingChecksAfterLoss`、副作用なし。`cm-logo-verdict.ts`）。すべて満たすとき：
1. 結果の別の録画（解析に使用した録画以外）に、`error`が`record_gone`の録画がある。ほかの失敗（`tool_failed`など）とロゴが出ていないだけの録画は対象にしない（読み直しても同じ結果になるため。ロゴが出ていない録画の代わりは、§4.19の2が自動で確認する）。
2. ロゴが出ていた別の録画が、「使えます」に必要な数（2本。`othersForGood`）に満たない。
3. 現在の低いほうの一致率が目安（50 %）以上。すでに「合っていません」なら、録画を追加しても低いほうは上がらないため、再実行しない（§4.19の2の`wantsCheckReplacement`と同じ考え方）。

不足する本数は、`othersForGood`からロゴが出ていた別の録画の数を引いた数（1〜2本）。解析に使用した録画を読み込めなくなったときは選択し直せない（ロゴはその録画で作成したため）ので、対象にしない。

**やり直し**（coordinator、`retryLostCmLogoChecks`。突き合わせのたびに、`sweepStalledCmLogoChecks`のあとで呼び出す）：
- **対象のロゴ**：状態が`ready`で`activated_at`が空、`params.checkRun.mode`が`initial`、`params.checkExcluded`が空、`params.checkRetries`が上限未満のもの。**使用中のロゴ（`active`）には触れない**。**利用者が自分で確かめの録画を入れ替えたロゴ**（`mode`が`recheck`、または`checkExcluded`がある）も変更しない（利用者が選択した結果を、自動で作り替えない）。判定が「使えます」のロゴは、本数が足りている（2）ため変更しない。
- **選び直し**：読み込めなくなった別の録画を結果から除外する。残りの結果と読み込めなくなった録画を除いて、不足する本数だけ`chooseCheckTargets`（§4.19の1の並べ方。DRが残る録画と、削除する時期まで30分以上ある除外した局の録画`detached`の両方）で選択する。残した結果は削除せず、選択した録画のみの`logo-check`を積む（`progressBase`は残した本数）。`attempt`を進め、`status`を`checking`、`verdict`を空に戻す（画面は現在の「確かめ中」の表示になる）。行のロックを取得して条件を再確認し、DBの更新とキューへの積みを同じトランザクションで行う（積めなければ取り消し、次の突き合わせで再実行する）。
- **上限**：ロゴ1つにつき**2回**（`CM_LOGO_CHECK_RULES.maxRetries`、`params.checkRetries`）。ロゴを再作成する（解析のあとの確認）・読み込み直すと0に戻る。2回で不足すれば、現在の結果のまま（判定「確認してください」。画面の案内は現在と同じで、「ほかの録画で確認する」か「別の録画で作る」）。選択できる録画が1本もないときも、毎回再確認しないよう回数を使い切った扱いにする。
- **やり直しの確かめの終わり**：登録（`register-cm-check`）は従来と同じ。再実行した確認でロゴが出ていない録画があれば、`checkRun.replacements`が残っている分だけ代わりを自動で確認する（追加した分は上限に数える）。

**2回とする理由**：読み込めなくなる原因（除外、上書き）は一時的なことが多く、選択し直せば多くは1回で足りる。一方、確認1本がBSで5〜9分のCPUなので、読み込めない録画が続いても重い確認を繰り返さないためである。確認できた録画が1本もなく`failed`になったロゴは、利用者へのエラーの案内（確かめ直すボタン）が表示されるため、自動で再実行しない。

**確かめ**：単体`cm-logo.test.ts`（`missingChecksAfterLoss`）、結合`cm-logos.integration.test.ts`（選び直して確かめ中に戻す、外した局の録画から選ぶ、2回の上限、選べるものがないとき、使用中・利用者が入れ替えたロゴ・足りているロゴに触れない）。**未確認**：実機の動作。

### 4.26 「残す」でコピーした放送画質からも調べる

DR（放送画質）を「残す」でコピーした番組は、全録の記録がなくなっていても（上書き、全録から除外した、局を全録に戻して新しいリングになった）、保存先のコピーから解析する。

**どちらを先に読むか**：記録（全録の中のもの）が存在すれば**記録を先に読み**、記録を読み込めないときのみコピーを読み込む。理由は次の2つ。(1) 変換がコピーした録画データの共用（§4.22）は記録の`startTime`で判別するため、記録を読む経路を変えないほうが記録を読む場合の動作と食い違わない。(2) コピーは保存先のディスクにあるため、記録を読めるうちは保存先に余計な読み込みの負荷をかけない。コピーに切り替えるのは、次のとき（`fetchRecord`の`archive`）：
1. records APIが404（上書きされた、全録から除外した、局を全録に戻して新しいリングになった）。
2. 記録が書き込み中、または記録の大きさが放送画質の行の値（コピーした大きさ）と異なる（冒頭が削られた）。
3. 記録を取り出している間に、APIがHTTPエラーを返した（取り出しの途中で上書きされた）。
読み込めるコピーは、**MIRUNE_ARCHIVE_ROOTの下の通常ファイル**（`resolveExistingFileInside`。外・シンボリックリンクの先が外・存在しないものは読まない）で、**大きさが放送画質の行の値と同じ**もののみ。読み込めなければ`record_gone`にして、`cm_analyses`を`skipped / overwritten`、`error`を`CM_COPY_UNREADABLE_ERROR`（「記録が上書きされていて、残したコピーも読めない」）で終了する。コピーを読むときの`startTime`は0（記録がないため、共用の録画データは見つからない）。

**保存先の目印**（`installer.md` §17）：検出のencoderは、ジョブを取得する前に`archive`と`ring`の目印を確認し、ディスクが外れているあいだは開始せずに後へ延期する（既存の仕組み。コピーは`archive`の下にあるため、これで足りる）。読み手はそのうえで、パスが保存先のルートの下にあることを確認する。

**ペイロード**：`cmDetectPayloadSchema`と、確認の録画（`cmRecordSourceSchema`）に`archive: { path }`がある（`copied`の放送画質の`path`）。coordinatorは、`status`が`copied`で`path`がある放送画質にのみ付与する。

**対象選び**（`enqueueCmDetections`、`sweepCmAnalyses`）：
- `copied`の放送画質は、**上書きの見込み（`estimated_overwrite_at`）を見ない**。コピーは上書きされず、行に残っているのは古い見込みで、これを参照すると「上書きされる」と誤って取り下げていた。コピーのファイルがある間（`deleted_at`が空で`path`がある）はいつでも積む。積む順番は、見込みのあるものの後ろ（優先度は最後）。
- 待ちの片づけも同じで、`copied`の行はコピーが削除される（`deleted_at`が設定される、状態が変わる、`path`が空になる）まで取り下げない。

**調べ直し**（§4.24の「外す前に取り下げた行」と同じ考え方）：`copied`の放送画質について、`skipped / overwritten`で終了した行は、`error`の内容によらず（`error`が空、または「記録が上書きされていた」などの文）、突き合わせのたびに**コピーのファイルを元に1回調べ直す**（`attempt`を進めて`queued`に戻す）。`error`が`CM_COPY_UNREADABLE_ERROR`の行（コピーも読み込めなかった）は繰り返さない。検出が`record_gone`で終了するとき、`archive`を付与して積んだ検出は`error`を必ずこの文にするため、読み込めない行が毎回再解析されることはない（コピーの置き場を修正したあとは、`cm redetect`で強制する）。

**ロゴの確かめ**（`chooseCheckTargets`、`sourceOf`）：確認ではコピーも使用する。確認に使用する録画の候補に、`copied`でコピーのある放送画質を追加し（上書きの見込みは参照しない）、`archive`を付与する。解析に使用した録画（ロゴの元）が`copied`のときも使用できる。録画ごとに`fetchRecord`で取り出すため、同じ読み方（記録が先、読めなければコピー）になる。**使えないところ**：ロゴの解析（`logo-scan`、フレームの切り出し）は、記録かリングを直接読む構成で、コピーを読み込めない。解析に使用する録画は、記録かリングを読み込めるもののみ。

**変換が残した録画データ**（§4.22）：変更しない。記録が存在する間は通常どおり記録の鍵で共用される。コピーを読むときは記録がないため、共用は使用できない（そもそも変換も記録がなければ録画データを残さない）。予約で録画した番組（ファイルが元）の変換は録画データを残さないため、対象外。

**「処理の状況」**：最近7日間に位置を判別できなかった番組の一覧（`loadCmStatus`）は、**コピーがあって、まだ調べ直していない`overwritten`の行を数えない**（再解析すれば結果が付く。コピーが削除されれば数えるようになる）。コピーも読み込めなかった行は、専用の理由「残したDR（放送画質）のコピーを読めませんでした」で数える。コピーがあるのに「DR（放送画質）が上書きされました」は表示しない。

**確かめ**：単体`fetch-record.test.ts`（記録が生きていれば記録、404・大きさ違いでコピー、保存先の外・ない・大きさ違いのコピーは読まない、archiveがなければ今までどおり）、結合`cm-detect.integration.test.ts`（worker。上書きされた記録をコピーから調べる、保存先の外は読まない）、`coordinator/cm-detect.integration.test.ts`（archiveを添える、上書きの見込みが古くても積む、片づけが取り下げない、調べ直す・繰り返さない）、`cm-logos.integration.test.ts`（確かめの対象にコピーを入れる）、web `cm-status.integration.test.ts`（一覧に数えない）。**未確認**：実機の動作。

### 4.27 予約で録ったDRも調べる（`program-identity.md` §4.3）

CM解析の鍵は録画の番号（`recordings.id`）なので、全録の記録を持たない録画も、同じ流れで解析できる。局に使用中のロゴがあれば、**予約で録ったDR**（`program_media`が`kind = 'broadcast'`、`status = 'recorded'`。保存先にDRのファイルがある）も対象にする。区間は全録の録画と同じ`cm_analyses`（鍵は`unique(recording_id, logo_id)`）に格納される。再生画面・録画一覧・番組の詳細の「CMスキップ」の印は、録画の番号でDRと変換済みに同じ区間を渡す（`cm-playback.ts`、`cm-marks.ts`）。

- **対象**（`enqueueCmDetections`）：全録の記録の番号は条件にせず、`recorded`でファイル（`path`）がある放送画質も対象にする。録画が終了している（`recorded_to`が過去）こと、局に使用中のロゴがあること、通販でない・ジャンルが該当すること（§4.20、§4.23）は同じ。**残す時間帯は見ない**：予約は時間帯に関わらず変換するため（`reservation.md` §3.4）、`decideConversion`には`kept: true`を渡す。録画済みの予約の番組も、DRが残っていれば次の突き合わせで対象になる（さかのぼり）。DRが削除されて変換済みのみの番組は解析しない（変換済みに適用する検出は、この設計の範囲外）。
- **期限**：予約で録画したDRは上書きされない。削除されるのは、変換済みの作成後の自動削除（`expires_at`）か手動の削除なので、見込みの時刻は持たない（`overwriteAtMs`はnull、優先度は全録の記録の後ろ）。待ちの片づけ（`sweepCmAnalyses`）は、DRの行の`deleted_at`が設定される・状態が`recorded`でなくなる・`path`が空になる、のいずれかのとき取り下げる（`skipped / overwritten`）。`expires_at`が過ぎていても、DRがある間は解析する（変換済みがないうちは、自動削除はDRを削除しない）。
- **読み方**（worker）：ペイロード`cmDetectPayloadSchema`に`file: { path }`があり、`recorder`・`recordId`は省略できる（`file`か記録のどちらか1つ。zodで検証する）。録画データの取り出しは、`jobs/cm/fetch-record.ts`の`fetchReservedFile`に置く（外部のコマンドではなくファイル操作）。`MIRUNE_ARCHIVE_ROOT`の下の通常ファイルで、大きさが放送画質の行の値と同じもののみを読み込む（`resolveExistingFileInside`。外・存在しない・大きさ違いは`record_gone`で`skipped / overwritten`）。**作業領域に写してから読む**：dtvindexが索引を元のファイルの隣に出力するため、保存先のDRは直接読まない（保存先に余計な書き込みをしない）。作業領域の空き（`size × 1.2`）が不足すれば、全録の記録と同じく10分後に延期する。
- **変換が残す録画データ（§4.22）は使わない**：予約で録画したDRはファイルがそのまま残るため、変換は録画データを残さず（`keepSourceForCm`を付与しない）、検出もそれを探さない。変換の完了を待たせる`convertMediaId`も付与しない。検出は、作業領域に残す再試行の仕組みも使用せず（コピーに印がない）、再試行のたびにコピーし直す。
- **変換済み**：同じ録画に変換済みがあり、再生の原点が空なら、通常どおり`converted`を付与して原点を読み込む。区間の原点とDRの再生の原点は検出が登録し、DRの行（`recording_id`で取得する）に格納される。
- **結果の登録**：`register-cm-segments`の`recorder`・`recordId`も省略できる。登録は`analysisId`と`attempt`、行の録画の番号で取得するため、全録の記録の番号は使用しない。`cm_analyses.mirakc_recorder`・`mirakc_record_id`はnullのまま格納される（古い一意の決まりはnullを別々に数えるため衝突しない）。
- **画面**：録画一覧と番組の詳細の「CM解析の順番待ち」の判定（`cm-marks.ts`の`DETECTABLE_BROADCAST`）には`recorded`を含む。
- **配置パターン**：`file`の検出はMIRUNE_ARCHIVE_ROOTを参照できるencoderが処理する。追加のencoderは、変換と同じく保存先をNFSで共有している前提で読み込める（保存先の目印の確認は、ジョブを取得する前に既存の仕組みが行う）。
- **確かめ**：結合`coordinator/cm-detect.integration.test.ts`（予約で録ったDRが対象になる・ファイルを添える・全録の記録の番号を付けない・期限が過ぎても積む・時間帯に関わらず積む・通販とジャンル外は積まない・結果の登録で区間とDRの再生の原点が入る・片づけは変換を待たせず、DRが消えたら取り下げる・DRが消えて変換済みのみは調べない）、worker `jobs/cm/cm-detect.integration.test.ts`（ファイルを写して調べる、置き場の外と大きさ違いは読まない）、web `cm-playback.integration.test.ts`（記録の番号のない録画の区間が、再生画面に渡り、印が出る。順番待ちの案内）。**未確認**：実機の動作。

### 4.28 予約で録ったDRからもロゴを作る、ロゴの元の録画を録画の番号で指す（`program-identity.md` §9）

ロゴは、予約で録画したDRからも作成できる（全録していない局のロゴは、予約で録画した番組からしか作成できない）。ロゴの元の録画と確認の結果は、録画の番号（`recordings.id`）で指す。

- **データ**（マイグレーション0033）：`cm_logos.source_recording_id → recordings`（`on delete set null`）を持ち、`source_recorder`・`source_record_id`はnull可（予約で録画した録画から作成したロゴでは空）。既存の行は、記録の番号から録画を取得して埋める。**引けない行**は`program-identity.md` §6.1の決まり（該当する録画のない行は削除する）にならう。ただし**使用中（`active`）・使い終わった（`retired`）ロゴは消さず、録画の番号を空のまま残す**：ロゴのデータ（`lgd`）があれば、元の録画がなくてもCMの検出と前のロゴへの切り替えに使用できるため（ロゴを削除するとCM解析の結果が`cascade`で削除される）。作業中・確認済み・失敗のロゴは、元の録画がなければ解析も再確認もできないため削除する。`checks`の各項目には`recordingId`を持たせる（記録の番号から取得し、取得できない項目はそのまま）。更新の間に古いworkerが書き込む行は、`repairProgramIdentity`が埋める（`source_recording_id`と、`checks`の項目の`recordingId`）。
- **録画の指し方**（`packages/shared/src/queue/cm-payloads.ts`）：`cmRecordRefSchema {recordingId?, recorder?, recordId?}`と`sameCmRecord`（両方に録画の番号があれば番号で、なければ記録の番号で比較する）。確認の項目（`cmCheckSchema`）、`params.checkRun.target`、`params.checkExcluded`の形はこれで、**古い項目（記録の番号だけ）も読める**。新しく書き込む項目は録画の番号を持ち、全録の記録のときは記録の番号も添える。読む側（`getLogo`、`startRecheck`、coordinator）は、録画の番号があればそれで、なければ記録の番号で取得する。`getLogo`は、録画の番号のない項目に、記録の番号から取得した録画の番号を追加して返す（画面は録画の番号のみで動作する）。
- **読む元**（`cmRecordSourceSchema`）：`file: { path }`があり、`recorder`・`recordId`は省略できる（予約で録画したDR（`recorded`）のとき。`recordingId`が必要）。coordinatorの`sourceOf`は、録画の番号（古いロゴは記録の番号）から放送画質の行を取得する。`recorded`でファイルがあれば`file`を、ほかは通常どおり記録・リング・コピーを渡す。
- **worker**：場面（`logo-frames`）と解析（`logo-scan`）は、ffmpegに流し込むのみで索引を作成しないため、保存先のファイルを**写さずに直接読む**（`jobs/cm/common.ts`の`openSource`。`createStoredRecordReader`）。保存先（`MIRUNE_ARCHIVE_ROOT`）の下の通常ファイルで、大きさが放送画質の行の値と同じもののみを読み込み、外・存在しない・大きさ違いは`record_gone`にする。確認（`logo-check`）は、検出と同じく**`fetchReservedFile`で作業領域に写して**読む（dtvindexが索引を元のファイルの隣に出力するため。§4.27）。確認の項目の画像の名前と登録の依頼の番号には、記録の番号があればそれ、なければ録画の番号を使用する。
- **確かめに使う録画の候補**（`chooseCheckTargets`、webの`listRecheckCandidates`）：予約で録画したDR（`recorded`でファイルがある）も候補にする。上書きされないため、上書きまでの余裕は判定しない。除外（解析に使用した録画、確認済みの録画、入れ替えで除外した録画）は`sameCmRecord`で比較する。
- **ロゴを作る録画の選び**（`listLogoRecordings`）：全録の記録（`available`）に加えて、予約で録画したDR（`recorded`でファイルがあり、削除されていない）も、終了した20分以上のものを同じ順で表示する。API・画面では録画を録画の番号（`recordingId`）で指定する（`POST /api/settings/cm-skip/logos`、`…/logos/import`、`…/logos/:id/recheck`）。ロゴの行には、更新の間に動作する古いworkerのために、全録の記録のときのみ記録の番号も書き込む。
- **局の一覧**：全録していない局でも、予約で録画したDRがある局と、ロゴがすでにある局は、ロゴを作成する局の一覧に表示し、ロゴを作成できる（`logoChannelCondition`）。
- **画面の言葉**：局の一覧が空のときは「ロゴを作れる局がありません。「全録の設定」で全録する局を選ぶか、予約で番組を録ると、ここに表示されます。」、局のページが開けないときは「この局のロゴのデータは作れません。」、ロゴを作る録画がないときは「全録の番組も、予約で録った番組も、…ここに表示されます。」。録画の一覧の表示は変更しない（予約で録画した番組も同じ行）。
- **確かめ**：マイグレーション`migration-0033.integration.test.ts`（元の録画の番号が埋まる、確かめの項目に録画の番号が入る、引けない行は消え、使用中・使い終わったロゴは残る、記録の番号の列がnull可）、`recordings.integration.test.ts`（`repairProgramIdentity`がロゴを埋める）、結合`coordinator/cm-logos.integration.test.ts`（予約で録ったDRから、場面・解析・確かめ・入れ替え・使い始めまで。全録の録画から作るロゴは今までどおり。古い項目の確かめ）、worker `jobs/cm/logo-check.integration.test.ts`・`common.test.ts`（ファイルを読む、保存先の外・ない・大きさ違いは読まない）、web `cm-skip.integration.test.ts`（録画の選びに予約で録ったDRが入る、下書きの鍵、全録していない局の一覧、確かめの候補と入れ替え、録画の番号のない古い項目）。**未確認**：実機の動作。
- **古い列**：ロゴの元の録画は`source_recording_id`のみで指し、`cm_logos.source_recorder`・`source_record_id`は読み書きしない。`source_recording_id`は`on delete set null`の外部キーなので、not nullにしない（使用中・使い終わったロゴで、元の録画が削除されて空になった行が残りうるため）。`checks`・`params`の中の古い項目は列ではないため、読み方（`sameCmRecord`の記録の番号の比較）を持てばそのまま読み込める。

### 4.29 変換済みからの検出（作らない）

検出の入力はDRのみ（§0の4）で、DRが上書きされた番組は解析しない（`skipped`（`overwritten`）。`cm redetect`もDRが残っている番組のみ）。

**変換済みからの解析は作らない。** HEVCの復号で時間がかかり（logoframeがDRの2.3〜5.8倍）、今の決まりで効く番組も少ないためである。代わりに、DRでの精度を上げる（§4.30）。以下は調査で確認した事項と、作る場合に必要になる決まりである。

**結論**：

1. **できる**。Miruneの変換済みはtsreplaceの出力のMPEG-TS（映像はHEVCの59.94fps、ほかは放送のまま。fMP4は配信のHLSのみ）で、dtvindex・chapter_exe・logoframe・join_logo_scpは、今のパイプライン（§4.5の4・5）のまま、引数も変えずに最後まで読む。包み直しと再エンコードは要らない。区間は`frameRangesToMs`がdtvindexの`frame_rate`（60000/1001）で換算するので、実時間になる。
2. **join_logo_scpは29.97fps固定**（`changeFrameRate`は未使用）で、59.94fpsのフレーム番号を渡すと中の秒が2倍になる。それでも15・30・60秒のCMが30・60・120秒の並びとして扱われ、使える結果が出た。フレーム番号を29.97fps相当に直してから渡す変種は、オープニングなどを誤ってCMにする番組が増えたため採らない。
3. **大きさ**：変換が解像度を変えていなければ（今のプロファイルはすべてそう）、局の .lgdがそのまま当たる。大きさの違う変換済みは、今の照合のまま`size_mismatch`にする。.lgdを縮めて当てる方法は、1280×720でロゴを1フレームも検出しなかった。
4. **精度**：7本（テレ東5本、BS11 2本）で、5本はDRと同じかDRより良かった（DRが見落としたCM・番宣を見つけた番組が2本）。2本で番組をCMにした（102秒と269秒。後者はCMが4割を超え、今の安全側の規則で使わない）。**変換済みはロゴの一致率がDRより下がり（0.5〜13.7ポイント）、誤った2本は大きく下がった番組**（67.6 %、54.9 %）。変換で淡い透かしが崩れるためと見ている。
5. **重さ**：logoframeはDRの2.3〜5.8倍、全体で番組の長さの0.2〜0.6倍（経過時間）。§9の2の (c) の見込みの「3〜5倍」と同じ程度。作業領域への取り出し（30分で3.6 GB）は要らない。
6. **効く番組の数**：実測では、変換済みしかなく結果のない番組330本のうち、310本はCM解析するジャンルに当たらない番組（ニュース・情報・スポーツが大半）で、今の決まりのまま解析し直せるのは5本（`overwritten` 2本、`failed` 3本）。本数が増えるのは、ロゴを後から作った局と、CM解析するジャンルを後から足したときのさかのぼり。

**作る場合に必要になる決まり**：

- **DRを先に使う**。DRが読めるうちは変換済みに当てない（一致率はDRのほうが高い）。変換済みに当てるのは、DRが読めずに`overwritten`で終えた行と、さかのぼり（ロゴを使い始めたとき・CM解析するジャンルを足したときに、変換済みしかない番組も積むこと）のみ。
- **一致率の下限は、変換済みでは70 %にする**（DRは50 %のまま。§4.5の6）。7本では、誤った2本（67.6 %、54.9 %）を外し、ほかの5本（71.6〜82.0 %）は使える。7本で決めた値なので、試しを増やして見直す。CMが4割を超えたら使わない規則はDRと同じ。
- 対象の変換済み：`ready`、符号化の大きさがロゴと同じ、フレームレートが30000/1001か60000/1001。24コマ・可変フレームレート（`fps_mode`の`film24`・`vfr`。いまは未実装でcfr60で変換している）になったら、join_logo_scpに渡すフレーム番号の扱いを調べ直すまで対象外にする。
- 読み方：変換済みのファイル（`program_media.path`。`MIRUNE_ARCHIVE_ROOT`の下の通常ファイルのみ、§4.26と同じ確かめ）を、作業領域にシンボリックリンクで置いて読ませる。索引（`.dtvi`）は作業領域に書き、保存先には書かない。写さない。
- 時刻：`cm_analyses.source`を`converted`、`origin_pts`を変換済みの最初の映像PTS（`readFirstVideoPts`。DRと同じ読み方）にする。再生の秒への直し方（§4.6の3）は変えない。変換済みの再生の原点（`play_origin_pts`）は今と同じ`format.start_time`。
- `cm_analyses`は録画とロゴで1行のまま。変換済みで調べ直すときは、同じ行の`source`を書き換えて`attempt`を進める。`method_version`は上げない（道具と手順は同じ）。
- 混み方：1本あたりDRの約3倍重いので、`cm-detect`の中で最後の優先度にし、変換の順番待ちがなく視聴がないときのみ1本（§4.22の9の条件）。


**未確認**：

- 画質の`high`（QVBR 32）・`long`（QVBR 40）の変換済みでの一致率（試したのはすべて`standard`）。
- 大きさの違う変換済みに、その大きさで作ったロゴを当てたとき（`cm_logos`は局と大きさの組で持てる）。
- 欠けのあるDR（BS11）の結果を、変換済みの再生に当てたときのずれ。DRのフレーム数から求めた長さが、変換済み（欠けをコマで埋める）より5.7〜7.1秒、乱れた録画で51.7秒短かった。実測の境界は欠けより前で、ずれは出なかった。区間を変換済みから求めれば、変換済みの再生とは合う。
- CPU時間（経過時間のみ測った）。

### 4.30 DRの見落としと、精度を上げる案

DRの解析の見落としは次の形で起きる。

**見落としの形**：DRは、番組をCMにすることはなく（7本で0秒）、CMの塊のすぐ隣の15秒単位の構成を番組にする。

1. **CMの中でロゴの終わりがあいまい**（テレ東、15秒）：logoframeがロゴの終わりの候補を幅広く出し（20秒以上）、遅いほうを取った。join_logo_scpはその構成を「一部にロゴがある」番組とした。
2. **局のロゴが出る番宣**（BS11、30秒）：番宣の一部に局のロゴが出ていて、join_logo_scpは予告（`Trailer(add)`）として残した。BS11は自局の番宣にロゴを出すため、ロゴを手がかりにする限り、番組と分けにくい。

**join_logo_scpの設定では直らない**：`JL_標準.txt`の値を変えた20通り余りと`JL_フラグ指定.txt`（`JL_ANYSEL.txt`の既定）を当てたが、2つとも直る設定はなく、1つを直す設定はロゴの出ている予告もCMにした。`JL_標準.txt`のまま変えない。

**BS11の欠け**：欠けのあとの境界は、変換済みから求めた境界と0.7秒以内で合い、§4.5の5の換算（フレーム番号 × フレームの長さ）でよい。

**精度を上げる方法**：join_logo_scpの構成を使う後処理をMirune側に足す（`cm-segments.ts`）。join_logo_scpの構成（`jlscp.txt`）のうち、**CMの区間に接していて、長さが15秒単位（15・30・60秒、誤差は1秒）で、ロゴの出ている時間が長さの8割未満**の構成をCMに足す。上の2つ（ロゴ11/15秒、6/30秒）は当たり、番組だった予告（30/30秒）・提供（10秒）・予告（19秒）は当たらない。

- `cm-detect`の結果（`cm_analyses.metrics`）に、`metrics.frameRate`（`[分子, 分母]`）と`metrics.structure`（`[始めのフレーム, 終わりのフレーム（含む）, ロゴの秒, 名前]`の配列）を残す。`done`と、結果を使わない`skipped`（`logo_absent`・`implausible`）に残る（結合テスト`cm-detect.integration.test.ts`）。
- 後処理は未実装。ほかの番組でこの規則に当たる構成を集めて絵で判定し、番組をCMにするものがないことを確かめてから、`cm-segments.ts`に入れて`CM_METHOD_VERSION`を上げて調べ直す（§4.7の「調べ直し」）。

ほかの方法：音の指紋（§3.6。ほかの録画でCM・番宣と判定した区間の音をためて照合する）は、局のロゴが出る番宣も拾えるが、シリーズのオープニング・エンディングも毎週同じ音なので歯止めが要り、作る量が多いため採らない。

## 5. 作る順番

構成は§4のとおり（ツールとアダプタは§4.13、ロゴ解析は§4.3・§4.4、画面は§4.15・§4.16、番組ごとの検出は§4.5・§4.7）。未実装の拡張は、区間の手動の修正（§9の5）、局ごとのJLスクリプト（`JL_ANYSEL.txt`）、1局に複数のロゴ（logoframeの`-logo1`〜）、音の指紋、テレビモードの色ボタン、ダウンロードへのチャプターの添付。

## 6. 試験の方法

- **単体テスト**（Vitest。放送のTSをfixtureに入れない）：
  - `lgd.ts`：書き込んで読み直すと同じ。ヘッダーの80バイトの並び（文字列、ビッグエンディアンの数、リトルエンディアンの座標）をバイト列で固定して比較する。logoframeの`LogoRead_file`が読むver0.1の形であること。
  - `logo-estimate.ts`：合成した場面（ランダムな単色の背景に、指定したαとロゴの色を重ね、雑音を加える。一部の場面はロゴなし＝CM）から、αと色を許容差の中で復元できる。単一色の判定、2回目の推定でロゴなしの場面が除外されること、淡いロゴ（α = 0.1）でも復元できること。暗い背景の場面の多くがロゴなし（CM）でも「かたまり」で復元できること、背景が狭い範囲に集まっても反対側の平らな場面を追加すれば破綻しないこと（§4.3）。
  - `cm-logo-rect.ts`：偶数への丸め、枠の外へのはみ出し、表示から符号化の座標への換算（1440×1080と1920×1080）。
  - `cm-segments.ts`：補集合、3秒未満の除外、安全側の規則（一致率50 %、4割）、`toMediaSeconds`（0.567秒の差、33 bitの折り返し）。
  - アダプタ：引数の組み立てと、手動で作成した出力（`logoframe.txt`、`plan.tsv`、`jlscp.txt`、logoframeの標準エラー）の読み取り。
  - `player-cm.ts`：区間に入ったときの「スキップ」、越えたときのみの自動のスキップ、区間の中への移動では自動でスキップしないこと、「戻る」のあとの抑制。
- **結合テスト**（workerのイメージの中。CIのイメージのビルドのあと）：ffmpegで合成したTSで、logo-scan → logo-check → cm-detectを通す。合成は、`testsrc2`の番組の部分に半透明のロゴの絵を重ね、ロゴのない15秒・30秒の「CM」を挟み、境界に無音を入れる（MPEG-2・1440×1080）。区間が合成の境界から ±0.5秒に入ること、作成したロゴの一致率が本編の割合 ±5ポイントに入ることを確認する。DBとRedisはtestcontainers（`skeleton.md` §1.2）。
  - **実装**：DBとRedisは使用しない（`jobs/cm/cm-e2e.integration.test.ts`。登録の流れはcoordinatorの結合テストで別に確認する）。番組 0〜60秒・105〜165秒・180〜270秒、CM 60〜75秒（`testsrc`）・75〜105秒（`smptehdbars`）・165〜180秒（`rgbtestsrc`）、境界の前後0.4秒は無音。番組の部分は、明るさと色が時間で変化する背景に`testsrc2`（960×540）を重ね、右上に白の35 %の「L」の形。`MIRUNE_CM_E2E=1`のときのみ実行される。`mirune-worker`のイメージのツールで確認した値は次のとおり。解析はIフレームのみ・AviUtlと同じ手順で読み取れ（単色458／重なり428場面、平均の不透明度0.348）、確認と検出の一致率77.8 %（本編の割合77.8 %）、区間は60.03〜105.07秒・165.10〜180.11秒（境界の差0.03〜0.11秒）。番組の最後の部分を30秒にした最初の合成では、join_logo_scpが終わりの30秒を「Nologo」として区間に含めた（録画の終わりの短い番組の扱い。実際の録画で発生するかは未確認）。
- **画面**：Playwrightで、区間を返す再生画面（APIを差し替え）のシークバーの色、「スキップ」の表示の切り替え、自動のスキップと「戻る」。ロゴの画面は、矩形の描画（マウスとタッチの操作の再現）と状態の遷移。
- **実機**：§3.2の正解の作成方法で、局ごとに2本以上の精度（適合率 ≥ 0.98、再現率 ≥ 0.95、境界 ±1秒）。全録と変換が動作している中での1日の処理量と、変換・視聴への影響（変換の倍速の低下）。

## 7. ライセンスと配布

- join_logo_scpはGPL-2.0、logoframe・chapter_exe・dtvindexはGPL-3.0。Miruneは別のプロセスとして呼び出すのみなので、MiruneのコードにGPLは及ばない見込みである。ただし、**GPLのバイナリを入れたイメージを配るなら、そのソース（または入手の申し出）を一緒に示す義務がある**。イメージの中にバージョンと出所の一覧（`THIRD_PARTY.md`）を配置し、ビルドに使用したcommitを記載する。
- ロゴ解析の計算（§4.3）は、AviUtlの「ロゴ解析」とtobitti0/logoframeの考え方（回帰の式、背景の選び方、重なりの判定の基準）に従うが、コードはコピーせず数式から実装する。MakKiのdelogo-aviutlのリポジトリにはライセンスの表示がなく、readmeに「フリーソフトウェア」とあるのみ（未確認）。tobitti0/logoframeの`logo_generator.cpp`はGPL-3.0。
- .lgdの形式（MakKiの形式）は、ファイルの形として互換を保つのみで、コードは含まない。
- comskipは使用しないため、イメージに含めない。
- Mirune自体のライセンスはMIT（`LICENSE`）。

## 8. 未確認事項

- テレ朝・TBS・フジ・テレ東、CS、深夜アニメの枠、スポーツ中継（CMの入り方が不規則）、映画（長い番組でCMが少ない）、5.1chの番組での精度。番組の途中でロゴを消す番組（オープニング、L字の放送など）での一致率。確認した範囲は次のとおり。日テレ4本で、淡い透かしでもロゴを作成でき、一致率80.6〜91.1 %、CM（番宣を除く）の再現率0.97〜1.00。日テレの海外ドラマ・バラエティ・早朝のニュースで、CM＋番宣の再現率0.966〜0.996、適合率0.995〜0.998、境界は冒頭の1.5秒を除いて1秒以内。BS11の深夜アニメ2本は再現率0.97・1.00、適合率0.99。BS11の時代劇は0.84／0.98、情報番組は0.43／0.97（15秒単位でない通販のCM）。海外ドラマの枠の、CMの前後の配信サービスの告知（局の透かしが出たまま、1本で約230秒）は検出できない。
- CPU時間と処理量：番組の長さに対し、logo-scanがIフレームで1.6〜2.2 %（全フレームで14 %）、logoframeの検出のみで8.4〜15 %、chapter_exeで0.8〜2.0 %。検出1本で9〜17 %（1日48時間分でCPU 5〜8時間）。Iフレームで足りたのは6本のうち5本で、バラエティ1本は全フレームが必要だった（§4.3）。経過時間は60分の番組で約21分（約35 %）で、「変換を行う時間帯」に収まるかは未確認。同じHDDでは変換の取り出しと競合する（§4.22）。共用と2本の同時実行の実機での効果と、2本のときのlogoframeのメモリは未確認。
- 一致率の目安（§9の3）：一致するロゴは78.7〜91.2 %（CMと番宣が9〜21 %の番組）、別の局のロゴとロゴのない矩形は0.0 %、作成に失敗したロゴは30.8 %。CMの少ない番組・ロゴを長く消す番組は未確認。
- `JL_ANYSEL.txt`で局ごとのスクリプトを選択したときの効果。`JL_標準.txt`のままでは、BS11の通販のCMと時代劇の告知で誤る（§4.5）。
- 区間の終わりへの移動のずれ（§4.6）の、hls.js・Safariでの値。
- 自動でスキップしたときの、DRの再生（変換しながら流す）での待ち時間。
- BS11の録画の約14.7分ごとの約3秒の欠損（PTSの飛び）の原因。chapter_exeが録画の欠損を詰めて数えているか（§4.5の5）。欠損のある録画で、欠損以降の境界がどうなるか。logoframeの`-seek -frames`で範囲を制限すると一致率が0 %になる理由。「かたまり」の計算が白くない透かし（色付き、暗い、縁取り）で機能するか。
- 区間の境界が正解より1コマ（約0.03秒）早い傾向の理由と、dtvindex・logoframeのソースでのフレーム番号の0の決め方。
- 録画の冒頭の壊れたAACのパケットに対するchapter_exeのパッチ（§4.13）を入れたイメージでの、番組ごとの検出。FFmpeg 6.1では、壊れたフレームがあるとAVERROR_PATCHWELCOMEが返り、パッチのないchapter_exeは録画全体の処理を中止する。
- ロゴの画像の片づけ（§4.8）の、実機の保存先の権限と書き込みのマウント。
- 局がロゴを季節や記念で変更したときの扱い（1局に複数のロゴを同時に適用するか）。
- MakKiのdelogo-aviutlのライセンス（§7）。
- 確認の決まり（§4.19）：代わりの録画の自動の確認と入れ替えの実機の動作。BS11が通販番組でロゴを出していないこと。ロゴが出ていないとみなす5 %、無地の注意の60 %が、ほかの局やロゴを長く消す番組で有効か。背景の明るさの広がりのほうが良い手がかりか。
- 既存のロゴのデータの読み込み（§4.17）：AviUtl・SIMD版・Amatsukazeで実際に作成したファイルでの一致率。AviUtlで映像を拡大・縮小してから解析したロゴ（位置は映像に収まるが大きさが合わない）が、確認で「合っていません」になるか。

## 9. 判断が必要な事項（おすすめつき）

次のとおりとする。

番号の項目のほかの決まり：区間の時刻は放送のPTSで持ち、実体ごとの原点で補正する（§4.6）。DRと変換済みの両方に適用する。録画は直近の30分以上を既定にして選択し直せる。場面は1枚（§4.10）。解析は録画全体のIフレーム。ロゴを変更したら、DRが残る対象の番組を自動で再検出する（さかのぼりの範囲は下の2）。一致率50 %未満・CMが4割超の録画は結果を使用しない。CMのない局は一覧で折りたたむ。ロゴを作成できるのは管理者のみ。ダウンロードにチャプターは付与しない（TSファイルにチャプターを格納する場所がないため）。

1. **ロゴを作る画面の置き場所と名前**：設定の「CMスキップ」（`/settings/cm-skip`）とする。普段使用しない設定で、局の表はすでに列が多いため、局の表には置かない。
2. **ロゴを入れる前の番組**：DRが残っている対象の番組のみさかのぼって調べる（最大で約2日分。上書きの近いものから）。すぐに効果が確認でき、負荷は2日分で済む。変換済みに適用するとCPUが3〜5倍になるため、変換済みのみの番組は調べない（§4.29）。
3. **一致率の目安**：解析した録画と別の録画2本のうち低い方で、**70 %以上「使えます」、50〜70 %「確認してください」、50 %未満「合っていません」**。一致するロゴは8本で78.7〜91.1 %、別の局のロゴ・ロゴのない矩形は0.0 %、作成に失敗したロゴは30.8 %（番組の7割をCMとした）。「合っていません」のロゴは使用できない（合わないロゴで番組をスキップする誤りを防ぐ）。最も低い一致率で判定する決まりは、ロゴが出ている録画どうしの中でのみ適用する。解析に使用した録画以外で一致率5 %未満の録画は判定から除外し、除外後の別の録画が2本で目安どおり、1本で「確認してください」まで、0本で使用できない（§4.19の2）。
4. **対象の番組の範囲**：残す時間帯の番組に加え、残す時間帯の外で利用者が「残す」にした番組（変換する番組）も含める。残した番組は視聴する見込みが高いためである。
5. **検出の結果の手直し**：区間の手動の修正は持たない（修正はロゴの再作成と再検出のみ）。
6. **シークバーの見せ方**：CMの印の色の系統で区間を塗り、凡例は表示しない（映像に重ねたバーの下に場所がなく、区間で表示される「スキップ」が意味を伝える）。
7. **「スキップ」の出し方**：区間の間ずっと表示する。CMの途中で選択したくなったときにも選択できる。
8. **「CMを自動でスキップする」の切り替えの置き場所**：操作部の列にチェック付きのボタン（幅が足りる画面のみ。狭い画面は「その他」の中）と、「個人設定」。
9. **自動でとばしたときの知らせ方**：「CMをスキップしました」と「戻る」を3秒表示する。誤ってスキップしたときにすぐ戻れるためである。
10. **ロゴが合わなくなったときの知らせ方**：CMスキップの画面と全録の状態に表示し、Discordにも1回通知する（warning）。合わなくなるとCMの印が無言で消える（安全側の規則で結果を使用しない）ため、気づける形にする。

## 10. 決定事項（記録）

詳細は各節のとおり。

- 方法は**join_logo_scp＋局の透かしロゴのデータ**とする（日本向けの番組の構成を扱うため）。comskipは使用しない。
- **ロゴのデータは利用者が画面で作る**。自動の位置検出には依存しない。結果の確認と再作成も同じ画面で行う。局がロゴを変更したら再作成する。
- **ロゴのデータがない局は探さない**。局ごとの「CM解析する」のオン・オフがある（§4.23）。
- 番宣はCMと同様にスキップする（同じ色・「スキップ」・自動のスキップ）。
- 対象は残す時間帯の番組と、「残す」にした番組（§9の4）。過去の番組のうち、DRが削除されて変換済みのみのものは検出しない（§4.29）。通販の番組は除外する（§4.20）。CM解析するジャンルを選べる（§4.23）。
- 「スキップ」にキーは割り当てない。「CMを自動でスキップする」は既定オフ、ユーザーごと。
- 一致率の目安は70 %・50 %（§9の3）。録画ごとに結果を使用しない一致率（§0の6、§4.5の6）と、合わなくなった疑いの一致率（§4.10の7）も50 %。
- **場面は1枚**：範囲を選ぶ場面は、録画の途中の1か所（40 %から）の1枚とし、「別の場面にする」で位置を変更する。場面を出す処理は別のキュー（`cm-logo-frame`）で、解析・確認・番組ごとの検出と並行して実行する（§4.7、§4.10の3、§4.15）。実測（合成の3.1 GiBのTS、1440×1080 MPEG-2 17 Mbps）では、1枚を表示するまで64〜114 ms、読み込みは6.5〜7.4 MiB。
- **ロゴ作りは別枠**：番組ごとの検出の待ち・実行に関係なく進む。解析・確認はこのMirune全体で1本ずつとする（§4.7「ロゴ作りの順番」）。
- 区間の原点は最初の映像PTSとする（§4.5の5、§4.6）。
- **更新のときはCMの解析を待たない**：`convert drain --wait`は変換のみを待つ。CMの解析は`worker`の停止時にツールを停止して待ちに戻し、新しい`worker`が最初から再実行する（§4.7、§4.22の11）。失われるのは時間のみである。
- ロゴの確認は、通販の番組を除外し、ロゴがほぼ出ない録画を判定から外し、単色の場面ばかりの録画で作ったロゴに注意を表示する（§4.19）。
- CMスキップできる番組には、録画一覧の行と番組の詳細に印を表示し、番組表のセルには表示しない（§4.18）。プレーヤーにはチャプター送りを表示する（§4.21）。
- 録画データは変換と共用し、空いているときは2本まで並行できる。同時に解析する番組数の既定は1本（§4.22）。

## 11. 要件書と食い違う点

MVPの範囲の要件より広げている点は次のとおり。残す時間帯の外で「残す」にした番組も対象にする（§9の4）。視聴のための変換中と急ぎの変換の待ちがある間は、CM検出も新しく開始せず、「変換を行う時間帯」に従う。設定に「CMスキップ」の画面があり、「CMを自動でスキップする」はユーザーごとの設定（`users.auto_skip_cm`）である。

## 出典

- tobitti0/join_logo_scp：<https://github.com/tobitti0/join_logo_scp>（GPL-2.0、commit `4dce4aa71efb`。`readme.txt`のオプション、`JL/doc/起動選択データ説明.txt`）
- tobitti0/logoframe：<https://github.com/tobitti0/logoframe>（GPL-3.0、commit `8185bafc281e`。README「チャンネル別LGDの自動生成」、`src/logo_generator.cpp`、`src/logoframe.c`、`src/logoframe_det.c`（`LogoRead_file`。ver0.1・ver0.2の最初のロゴを読む）、`src/logo.h`（`LOGO_HEADER_V02`）、`readme.txt`の`-oa`）
- tobitti0/chapter_exe：https://github.com/tobitti0/chapter_exe
- tobitti0/dtvindex：<https://github.com/tobitti0/dtvindex>（README「共通フレーム番号」「trim-chapters」、`docs/trim-plan.md`）
- makiuchi-d/delogo-aviutl：<https://github.com/makiuchi-d/delogo-aviutl>（commit `e8fdb24`。`logo.h`（ver0.1のファイルの形。§4.17）、`logoscan/readme.txt`（ロゴ解析プラグイン、バージョン0.07）、`logoscan/abort.cpp`、`logoscan/scanpix.cpp`、`logoscan/filter.cpp`の閾値の既定値）
- rigaya/Amatsukaze：<https://github.com/rigaya/Amatsukaze>（README「ロゴ位置を選択」「ロゴスキャン」「チャプター・CM解析」、`doc/InstallLinux.md`、`Amatsukaze/AmatsukazeCLI.hpp`の`--mode`、`AmatsukazeServer/Server/Rest/LogoAnalyzeService.cs`。閲覧して確認した。§4.17のロゴのデータの形は commit `bf0b9c14b42b`の`Amatsukaze/AMTLogo.h`・`AMTLogo.cpp`（`LogoHeader`、`WriteBaseLogo`、`WriteExtendedLogo`、`Load`、`ToOutLGP`）、`include/logo.h`、`Amatsukaze/LogoScan.cpp`（`imgw`・`imgh`は解析した映像の幅と高さ））
- rigaya/delogo（透過性ロゴ フィルタ SIMD版）：<https://github.com/rigaya/delogo>（commit `e93b42e5f079`。`readme.md`の更新情報（r+04、r+05、r+18）、`delogo/logo.h`（ver0.2の`LOGO_HEADER`）、`delogo/filter.cpp`（`read_logo_pack`、`get_logo_file_header_ver`、`convert_logo_header_v1_to_v2`）、`delogo/optdlg.cpp`（.lgd・.lgd2の読み書き）、`logoscan/resultdlg.cpp`（`ExportLogoData`。拡張子でver0.1とver0.2を書き分ける））
- rigaya/NVEnc：`NVEncC_Options.ja.md`の`--vpp-delogo`（「.lgd」「.ldp」「.ldp2」に対応）
- comskip：<https://github.com/erikkaashoek/Comskip>（比較の記録）
- JoinLogoScpTrialSetのLinux版：<https://github.com/tobitti0/JoinLogoScpTrialSetLinux>（ライセンスの表示なし）
- chromaprint：ffmpegのchromaprint muxer（`-f chromaprint`）

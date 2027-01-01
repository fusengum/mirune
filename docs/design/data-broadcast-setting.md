# 変換済みの番組にデータ放送を残すか（設定）

変換済みの番組にデータ放送を残すかを、設定で選択できるようにする。細かい設定は設けず、一律とする。

## 1. 背景

tsreplaceの出力は、映像以外のストリームを放送のまま残す。61分のバラエティの実測では、変換済み2.60 GBのうち映像が約45 %、データ放送（PMTのstream_type 0x0D、データカルーセル）が約44 %だった。

## 2. 仕様

- 設定は`convert.keep_data_broadcast`（真偽値、既定true）。このMiruneで1つ。局・番組・ジャンルごとの設定は設けない。管理者だけが変更できる（`/api/settings/data-broadcast`。`/api/settings/`の下の守りに含まれる）。画面は設定の「変換」の「データ放送を残す」。
- 対象は、設定を変更したあとに積む変換。積んだ変換のペイロードに、オフのときだけ`keepDataBroadcast: false`を載せる（coordinatorが`enqueueConvert`で設定を読む。workerはDBにつながない）。項目がないペイロード（古い仕事）は「残す」。すでに積まれて待っている変換は、積んだ時点の値のまま。変換済みの番組は作り直さない。
- DR（放送画質。DRのコピー、「残す」のコピー）は設定によらず手を加えない。

## 3. どこで除くか

`jobs/convert.ts`の「検証」の直後、サムネイルの前に、段`strip-data-broadcast`を1つ置く（一括・2段階・流し込みのどの経路も、出力`out.ts`ができたあとは同じ）。処理は`jobs/strip-data-broadcast.ts`にある。

1. 検証に使った出力の検査（`TsInspection.streamTypes`）から、stream_typeが0x0B・0x0C・0x0DのPIDを選ぶ（`dataBroadcastPids`）。字幕・文字スーパー（0x06）は選ばない。
2. tsreadexの`-x`（除くPIDを`/`区切りの10進で）で、出力を一時のファイルへ書き直し、成功したら置き換える（`adapters/tsreadex.ts`の`excludePidsInPlace`）。失敗したら元のファイルは変わらず、変換は失敗として再試行される。
3. tsreadexが見つからないときは、除かずに残し、警告を出す。

検証は元とPMTのPIDの集合を比べるので、除くのは検証のあと。`-x`はパケットを捨てるだけで、PMTは書き換えない（ほかのパケットは元のまま通る）。したがって除いたあともPMTにはデータ放送のESが載ったままで、パケットがない。

## 4. 再生の画面

データ放送のボタンは、セッションの`dataBroadcast`（`streamer/starter.ts`の`sampleProgramMaps`）で出し分ける。PMTだけで決めると、除いた番組にもボタンが出て、何も表示されない。そこで`sampleProgramMaps`は、PMTにデータ放送のESがあっても、読んだどの位置にもそのPIDのパケットがなければ`dataBroadcast`を偽にする（`adapters/playback/pmt.ts`の`hasDataBroadcastPackets`）。データカルーセルは常に流れているので、残した番組では読んだ位置に必ずパケットがある。

## 5. 実機で確かめること

- オフにして変換した番組で、容量が減ること、映像・音声・字幕が再生できること、データ放送のボタンが出ないこと。
- オンの番組（既存の変換済みを含む）で、データ放送のボタンが今までどおり出ること。
- tsreadexの`-x`のあとのPCRとPTSの連続（再生の頭出しとシーク）。

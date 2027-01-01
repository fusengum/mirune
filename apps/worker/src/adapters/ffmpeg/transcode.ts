/**
 * 再生のためのトランスコードのffmpegの呼び出し。映像をH.264またはHEVCにする。
 *
 * 引数はここに閉じ込める。実測で動いた引数を元にしている：
 * `-hwaccel cuda -hwaccel_output_format cuda` → bwdif_cuda → scale_cuda → h264_nvenc。
 * 音声は、放送画質でも変換済みでも、AACに変換し直す（audioArgs）。
 * 出力の形（HLSのfMP4か、ライブのMPEG-TSか）は入力と変換から切り離してあり、ライブ視聴も同じ変換を使う。
 * 呼び出す外部コマンドはffmpeg。
 *
 * @see docs/design/encoders.md §3
 * @module
 */
import {
  type Resolution,
  type StreamCodec,
  streamQualityOf,
  scaledSize,
} from '@mirune/shared/domain';
import {
  type AudioSelection,
  CAPTIONS_FILE,
  DEFAULT_AUDIO,
  INIT_FILE,
  MASTER_PLAYLIST_FILE,
  PLAYLIST_FILE,
} from '@mirune/shared/playback';
import type { RunOptions } from '../process/run';

/**
 * 変換に使うエンコーダー。nvencはGPU（NVDECで復号、NVENCで符号化）、vaapiはIntelとAMDのGPU（VA-APIで符号化。復号はCPU）、
 * softwareはCPU（libx264）
 */
export type StreamEncoder = 'nvenc' | 'vaapi' | 'software';

/** VA-APIで使うレンダーノードの既定。GPUが複数あるマシンは、呼び出し側がインストーラーが書いたノードを渡す */
export const DEFAULT_VAAPI_DEVICE = '/dev/dri/renderD128';

/** 入力の中身。broadcastは放送のMPEG-2（インターレース）、convertedは変換済みのHEVC（59.94p） */
export type StreamContent = 'broadcast' | 'converted';

/** トランスコードの入力 */
export type TranscodeInput =
  /** 標準入力から読む（feederが流す） */
  | { kind: 'pipe' }
  /** ファイルから読む。seekSecが0より大きければそこから（フレームの精度で） */
  | { kind: 'file'; path: string; seekSec: number };

/** トランスコードの指定 */
export interface TranscodeSpec {
  /** 変換に使うエンコーダー */
  encoder: StreamEncoder;
  /** VA-APIのレンダーノード（encoderがvaapiのとき）。なければDEFAULT_VAAPI_DEVICE */
  vaapiDevice?: string;
  /** 送る映像のコーデック。HEVCを再生できる端末にはHEVC（ビットレートが小さい）、できなければH.264 */
  codec: StreamCodec;
  /** 送る映像の解像度 */
  resolution: Resolution;
  /** 元の映像の高さ（ピクセル）。resolutionが元の解像度なら縮小しない */
  sourceHeight: number;
  /** 入力の中身 */
  content: StreamContent;
  /** 入力 */
  input: TranscodeInput;
  /** 送る音声。なければ主音声 */
  audio?: AudioChoice;
  /** 送る音声のチャンネル数（番組の主音声が5.1chなら6）。なければ2 */
  audioChannels?: 2 | 6;
  /** 音声のフィルターを作り直さない（KEEP_AUDIO_FILTERS_ARGS） */
  keepAudioFilters?: boolean;
  /** 字幕のTS（第2出力）も書く。PMTに字幕のESがあるときのみtrueにする（ないとffmpegが止まる） */
  captions?: boolean;
}

/**
 * 音声の選び方に、PMTから決めたESのPIDを添えたもの。PIDが分かれば`-map 0:i:0x113?`のようにPIDで選ぶ
 * （ffmpegの`0:a:N`のNは見つけた順で、始める位置によって変わりうるため）。分からなければ順番で選ぶ
 */
export type AudioChoice = AudioSelection & { pid?: number };

/** 音声の引数。入力の前（復号器の指定）、-map、符号化の3か所に分かれる */
export interface AudioArgs {
  /** 入力の前に置く引数（復号器の指定） */
  input: string[];
  /** `-map`の引数 */
  map: string[];
  /** 符号化の引数 */
  codec: string[];
}

/**
 * 変換し直す音声のフィルター。受信の欠けで抜けた区間を、無音で埋める（async=1。0.1秒を超えるずれを、標本の足し引きで直す）。
 * 映像は、抜けた区間をffmpegが同じフレームの繰り返しで埋める（時間の長さが保たれる）のに、音声はそのままだと時刻が飛ぶだけで
 * 中身は隙間なく続く。隙間を飛ばして鳴らす端末では、欠けの長さだけ音が映像より早くなり、欠けのたびに積み重なる
 */
export const AUDIO_GAP_FILTER = 'aresample=async=1';

/**
 * 変換し直した音声の引数を作る。48kHzで、2chは192kbps、6ch（5.1）は384kbps
 *
 * @param channels チャンネル数
 * @returns ffmpegの引数
 */
const reencodedAudio = (channels: 2 | 6): string[] => [
  ...['-c:a', 'aac', '-b:a', channels === 6 ? '384k' : '192k'],
  ...['-ar', '48000', '-ac', String(channels)],
  ...['-af', AUDIO_GAP_FILTER],
];

/**
 * 音声の形式が途中で変わっても、音声のフィルターを作り直さない（入力の前に置く）。受信の欠けで壊れたAACのフレームは、
 * デコーダーが19chのような並びのない形式で出し、作り直したフィルターがそれを2ch・6chにできずにffmpegが止まる。
 * これを付けると壊れたフレームは通るが、正しい形式の切り替え（ステレオ↔5.1ch）で止まるので、常には付けない。
 * どちらで止まったかはisAudioFormatFailureで見分け、プレーヤーが止まった位置から付け外しを替えて作り直す
 */
export const KEEP_AUDIO_FILTERS_ARGS: readonly string[] = ['-reinit_filter:a', '0'];

/**
 * ffmpegが音声の形式の変化を扱えずに止まったかを、標準エラーの末尾から判定する。フィルターを作り直せなかった
 * （壊れたフレーム）か、作り直さない指定で形式が変わった（正しい切り替え）かのどちらか
 *
 * @param stderr ffmpegの標準エラー（末尾）
 * @returns 音声の形式の変化で止まったならtrue
 */
export const isAudioFormatFailure = (stderr: string): boolean =>
  /\[af#[^\]]*\] Error reinitializing filters/.test(stderr) ||
  stderr.includes('Changing audio frame properties on the fly is not supported');

/**
 * 音声の選び方をffmpegの引数にする。`-map 0:a:<index>`でESを選び、AAC（48kHz）に変換し直す（コピーしない）。
 *   - チャンネル数（2か6）を渡す。出力の形はセッションの始めに決めた数のまま変えない：6のときは途中のステレオ
 *     （CMなど）も6chに上げ、2のときは途中の5.1chをステレオに混ぜる。fMP4の初期化ファイルに書いた音声の設定は
 *     途中で変えられないため
 *   - 二か国語（dual mono）の主／副を選んだときは、AACの復号器に`-dual_mono_mode`を渡して片方だけを取り出し、
 *     ステレオ（192kbps）にする。チャンネル数より優先する
 * コピーしない理由は2つ：
 *   - 放送の音声は、PESの境とADTSのフレームの境が揃わない局があり、読み始めや受信の欠けの直後はフレームの途中から
 *     始まる。コピーすると、途中のバイト列を同期語と見誤った偽のフレームがそのまま出て、初期化ファイルの音声の設定が
 *     偽物になる（ブラウザが再生を始められない）か、壊れたフレームでブラウザの復号が止まる。変換し直せば、壊れた
 *     フレームは復号の段で捨てられ、設定は符号化器が書く
 *   - 受信の欠けで抜けた区間を無音で埋められない（AUDIO_GAP_FILTER）。変換済みのファイルも、音声は放送のままで
 *     欠けが残っている
 *
 * @param selection 音声の選び方。省略すると主音声
 * @param audioChannels 送る音声のチャンネル数。省略すると2
 * @param keepFilters 音声のフィルターを作り直さないか
 * @returns 入力の前・`-map`・符号化の引数
 */
export function audioArgs(
  selection: AudioChoice = DEFAULT_AUDIO,
  audioChannels: 2 | 6 = 2,
  keepFilters = false,
): AudioArgs {
  const channels = selection.dualMono !== undefined ? 2 : audioChannels;
  const target =
    selection.pid === undefined
      ? `0:a:${selection.index}?`
      : `0:i:0x${selection.pid.toString(16)}?`;
  return {
    input: [
      ...(selection.dualMono === undefined ? [] : ['-dual_mono_mode', selection.dualMono]),
      ...(keepFilters ? KEEP_AUDIO_FILTERS_ARGS : []),
    ],
    map: ['-map', target],
    codec: reencodedAudio(channels),
  };
}

/**
 * 字幕だけのTSを書く第2出力。ARIB字幕のPESをそのまま（`-c copy`）MPEG-TSに入れる。
 *   - `-mpegts_copyts 1 -muxdelay 0 -muxpreload 0`：mpegtsの独自の加算（既定で約1.4秒）を止め、ffmpegの内部の時刻を
 *     そのままPTSに書く。入力側のずらし（-ss、入力の開始時刻）はfMP4と共通なので、PTS/90000がセグメントの時間軸になる
 *   - `-flush_packets 1`：これがないと書き込みのバッファ（32KB）が溜まるまでファイルが0バイトのまま（約100KB/分なので
 *     20秒ほど）。セグメントと同じ歩調で伸ばす
 * 字幕のESがない入力に付けると`-map 0:s:0`が合わずにffmpegが止まるので、PMTで確かめてから付ける。
 *
 * @returns ffmpegの引数（第2出力として、出力ファイルの前に置く）
 */
export function captionOutputArgs(): string[] {
  return [
    ...['-map', '0:s:0', '-c:s', 'copy'],
    ...['-f', 'mpegts', '-mpegts_copyts', '1', '-muxdelay', '0', '-muxpreload', '0'],
    ...['-flush_packets', '1', CAPTIONS_FILE],
  ];
}

/** キーフレームの間隔（フレーム数）。59.94pで2.002秒。セグメントはこの1つ分になる */
export const GOP_FRAMES = 120;
/**
 * HLSのセグメントの目標の長さ（秒）。2.002秒のセグメントになる。再生開始は最初のセグメントを受け取るまで待つので、短くするほど
 * 最初のセグメントの変換が早く終わり、受け取る量も小さい（4秒のセグメントの半分）。`-hls_init_time`はffmpeg 9.0でも
 * この出力（`-hls_list_size 0`）では効かなかったので、全体を短くする
 */
export const STREAM_SEGMENT_SECONDS = 2;

/**
 * 映像のフィルターを組む。地デジ・BS・CSの放送はインターレース解除（全フレーム、上のフィールドが先）、低い解像度は縮小
 *
 * @param spec エンコーダー、解像度、入力の中身、元の映像の高さ
 * @returns `-vf`に渡すフィルターグラフ。フィルターがなければ空文字列
 */
export function videoFilter(
  spec: Pick<TranscodeSpec, 'encoder' | 'resolution' | 'content' | 'sourceHeight'>,
): string {
  const gpu = spec.encoder === 'nvenc';
  const size = scaledSize(spec.resolution, spec.sourceHeight);
  const filters: string[] = [];
  if (spec.encoder === 'vaapi') {
    // shortcut: 実機で未確認、復号はCPU（MPEG-2をVA-APIで読めるかがGPUで分かれるため）。
    // 8-bitのnv12にしてGPUに上げ、解除と縮小をGPUで行う。GPUで復号できると分かればhwaccelを付けてhwuploadを外す。
    // deinterlace_vaapiはautoを付けない（付けるとプログレッシブのフラグの付いたフレームが倍にならず、フレームレートが乱れる）
    filters.push('format=nv12', 'hwupload');
    if (spec.content === 'broadcast') filters.push('deinterlace_vaapi=rate=field');
    if (size !== null) {
      filters.push(`scale_vaapi=w=${size.width}:h=${size.height}:format=nv12`, 'setsar=1');
    }
    return filters.join(',');
  }
  if (spec.content === 'broadcast') {
    filters.push(`${gpu ? 'bwdif_cuda' : 'bwdif'}=mode=send_field:parity=tff:deint=all`);
  }
  if (size !== null) {
    filters.push(
      gpu ? `scale_cuda=${size.width}:${size.height}` : `scale=${size.width}:${size.height}`,
      // 縮小のあとは正方形の画素にする（元は1440×1080で画素が横長）
      'setsar=1',
    );
  }
  return filters.join(',');
}

function inputArgs(spec: TranscodeSpec, audio: AudioArgs): string[] {
  const hw = [
    ...(spec.encoder === 'vaapi'
      ? ['-vaapi_device', spec.vaapiDevice ?? DEFAULT_VAAPI_DEVICE]
      : []),
    ...(spec.encoder === 'nvenc' ? ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'] : []),
    ...audio.input,
  ];
  // 標準入力は放送のTSなので、入力の解析を短くする（既定は5MB・5秒分まで読む。映像は0.5秒ごとのキーフレームと
  // PMTがあれば足りる）。解析の時間は、再生の開始までの時間に足される（ffmpegInput）
  if (spec.input.kind === 'pipe') {
    return [...hw, ...['-probesize', '2000000', '-analyzeduration', '1000000'], '-i', 'pipe:0'];
  }
  const seek = spec.input.seekSec > 0 ? ['-ss', spec.input.seekSec.toFixed(3)] : [];
  return [...hw, ...seek, '-merge_pmt_versions', '1', '-i', spec.input.path];
}

/**
 * エンコーダーの引数を作る。品質とビットレートの上限はsharedのSTREAM_QUALITY（コーデックと解像度ごと）から取る。
 * HEVCはfMP4でSafariが読めるように`hvc1`のタグを付け、NVENCではIDRで区切る（セグメントの切れ目で単独に始められる）。
 *
 * @param encoder 変換に使うエンコーダー
 * @param codec 送る映像のコーデック
 * @param resolution 送る映像の解像度
 * @returns ffmpegの引数
 * @throws その解像度へのトランスコードが未実装のとき
 */
function videoEncoderArgs(
  encoder: StreamEncoder,
  codec: StreamCodec,
  resolution: Resolution,
): string[] {
  const q = streamQualityOf(codec, resolution);
  if (q === null) {
    throw new Error(`${resolution}へのトランスコードは未実装`);
  }
  const maxrate = `${q.maxrateKbps}k`;
  const bufsize = `${q.bufsizeKbps}k`;
  if (encoder === 'vaapi') {
    // shortcut: 実機で未確認、IntelとAMD（Mesa）のどちらでも通るVBR（目標はビットレートの上限の7割）にする。
    // 品質指定（ICQ・QVBR）はドライバーしだいなので使わない。Bフレームは、MesaのAMDで使えない世代があるので0にする。
    // 実機で通る品質指定とBフレームが分かれば、STREAM_QUALITYのqualityとbframesを使う形にする
    const common = [
      ...['-rc_mode', 'VBR', '-b:v', `${Math.round(q.maxrateKbps * 0.7)}k`],
      ...['-maxrate', maxrate, '-bufsize', bufsize, '-g', String(GOP_FRAMES), '-bf', '0'],
    ];
    return codec === 'hevc'
      ? [...['-c:v', 'hevc_vaapi', '-profile:v', 'main'], ...common, ...['-tag:v', 'hvc1']]
      : [...['-c:v', 'h264_vaapi', '-profile:v', 'high'], ...common];
  }
  if (encoder === 'nvenc') {
    const common = [
      ...['-preset', 'p4', '-tune', 'hq'],
      ...['-rc', 'vbr', '-cq', String(q.quality), '-b:v', '0'],
      ...[
        '-maxrate',
        maxrate,
        '-bufsize',
        bufsize,
        '-g',
        String(GOP_FRAMES),
        '-bf',
        String(q.bframes),
      ],
    ];
    return codec === 'hevc'
      ? [
          ...['-c:v', 'hevc_nvenc', '-profile:v', 'main'],
          ...common,
          ...['-forced-idr', '1', '-tag:v', 'hvc1'],
        ]
      : [...['-c:v', 'h264_nvenc', '-profile:v', 'high'], ...common];
  }
  if (codec === 'hevc') {
    const params = [
      `vbv-maxrate=${q.maxrateKbps}`,
      `vbv-bufsize=${q.bufsizeKbps}`,
      `keyint=${GOP_FRAMES}`,
      `min-keyint=${GOP_FRAMES}`,
      'scenecut=0',
      'open-gop=0',
      `bframes=${q.bframes}`,
      'log-level=error',
    ].join(':');
    return [
      ...['-c:v', 'libx265', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'],
      ...['-crf', String(q.quality), '-x265-params', params, '-tag:v', 'hvc1'],
    ];
  }
  return [
    ...['-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-pix_fmt', 'yuv420p'],
    ...['-crf', String(q.quality), '-maxrate', maxrate, '-bufsize', bufsize],
    ...['-g', String(GOP_FRAMES), '-bf', String(q.bframes), '-sc_threshold', '0'],
  ];
}

/**
 * 入力から映像の変換までの引数を作る（出力の形を除く）
 *
 * @param spec トランスコードの指定
 * @returns ffmpegの引数
 */
export function transcodeArgs(spec: TranscodeSpec): string[] {
  const filter = videoFilter(spec);
  const audio = audioArgs(spec.audio, spec.audioChannels, spec.keepAudioFilters);
  return [
    // infoにして、入力の解析が終わった行（Input #0）とエンコーダーが開いた行（Output #0）の時刻を開始の内訳に使う
    ...['-nostdin', '-y', '-hide_banner', '-nostats', '-v', 'info'],
    ...inputArgs(spec, audio),
    ...['-map', '0:v:0', ...audio.map],
    ...(filter === '' ? [] : ['-vf', filter]),
    ...videoEncoderArgs(spec.encoder, spec.codec, spec.resolution),
    ...audio.codec,
  ];
}

/**
 * CUDAのフィルターとNVENCを1回通す、ウォームアップの引数。JITキャッシュ（CUDA_CACHE_PATH）を作り、
 * 最初の再生がコンパイルを待たないようにする。再生と同じbwdif_cudaとscale_cuda、h264_nvencを通す
 *
 * @returns ffmpegの引数
 */
export function warmUpArgs(): string[] {
  return [
    ...['-nostdin', '-y', '-hide_banner', '-v', 'error'],
    ...['-init_hw_device', 'cuda=warm', '-filter_hw_device', 'warm'],
    ...['-f', 'lavfi', '-i', 'testsrc2=size=1440x1080:rate=30000/1001:duration=1'],
    ...[
      '-vf',
      'format=nv12,hwupload_cuda,bwdif_cuda=mode=send_field:parity=tff:deint=all,scale_cuda=1280:720',
    ],
    ...['-c:v', 'h264_nvenc', '-f', 'null', '-'],
  ];
}

/**
 * CUDAのJITキャッシュを指す環境変数を作る（ffmpegに渡す）。大きさは既定の256MBより広げる
 *
 * @param dir キャッシュのディレクトリ
 * @returns 環境変数
 */
export const cudaCacheEnv = (dir: string): Record<string, string> => ({
  CUDA_CACHE_PATH: dir,
  CUDA_CACHE_MAXSIZE: String(1024 * 1024 * 1024),
});

/**
 * HLS（fMP4）の出力の引数を作る。再生画面向け。書き出しが終わるまでプレイリストが伸び、終わるとENDLISTが付く
 *
 * @returns ffmpegの引数
 */
export function hlsOutputArgs(): string[] {
  return [
    ...['-f', 'hls', '-hls_segment_type', 'fmp4'],
    ...['-hls_time', String(STREAM_SEGMENT_SECONDS), '-hls_list_size', '0'],
    ...['-hls_playlist_type', 'event'],
    ...['-hls_flags', 'independent_segments+temp_file'],
    ...['-hls_fmp4_init_filename', INIT_FILE],
    // マスターのプレイリスト（CODECSつき）。iOS 27は、これがないとセグメントを取り込まない
    ...['-master_pl_name', MASTER_PLAYLIST_FILE],
    ...['-hls_segment_filename', 'seg_%05d.m4s', PLAYLIST_FILE],
  ];
}

/**
 * MPEG-TSの出力の引数を作る。ライブ視聴（mpegts.js）向け。入力の先頭を待たずに出し始めるための引数は`LIVE_INPUT_ARGS`
 * （入力の前に置く。最初の出力が早くなる）
 *
 * @returns ffmpegの引数
 */
export function mpegtsLiveOutputArgs(): string[] {
  return ['-f', 'mpegts', 'pipe:1'];
}

/** ライブの入力を待たずに立ち上げる引数（入力の前に置く） */
export const LIVE_INPUT_ARGS = [
  ...['-fflags', 'nobuffer'],
  ...['-analyzeduration', '500000', '-probesize', '1000000'],
] as const;

/** {@link hlsTranscodeInvocation}の入力 */
export interface HlsTranscodeInvocationInput extends TranscodeSpec {
  /** ffmpegの実行ファイル */
  ffmpeg: string;
  /** セッションのディレクトリ。ここにプレイリストとセグメントを書く */
  outDir: string;
}

/**
 * トランスコードしてHLS（fMP4）を書くffmpegの呼び出しを組み立てる。
 *
 * @param input 入力
 * @returns ffmpegの実行ファイル、引数、作業領域
 */
export function hlsTranscodeInvocation(
  input: HlsTranscodeInvocationInput,
): Pick<RunOptions, 'command' | 'args' | 'cwd'> {
  return {
    command: input.ffmpeg,
    cwd: input.outDir,
    args: [
      ...transcodeArgs(input),
      ...hlsOutputArgs(),
      ...(input.captions === true ? captionOutputArgs() : []),
    ],
  };
}

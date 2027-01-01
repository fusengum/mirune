/**
 * 変換済みの番組の再生用に、fMP4のHLSを作るffmpegの呼び出し。
 *
 * 映像はそのままコピー（`-c:v copy`）し、音声はAACに変換し直す（受信の欠けを無音で埋めるため。transcode.tsのaudioArgs）。
 * 字幕はセグメントに載せず、第2出力の字幕だけのTSに抜く。データ放送はworkerが別に取り出す。
 * 音声の選び方（副音声、二か国語の主／副）はtranscode.tsと共通。SafariがHEVCのfMP4を読むには`hvc1`のタグが要る。
 * ffmpegは6.1以降が要る（`-hls_segment_options`）。呼び出す外部コマンドはffmpeg。
 *
 * @see docs/design/playback.md §11
 * @module
 */
import { MASTER_PLAYLIST_FILE, PLAYLIST_FILE, sectionInitFile } from '@mirune/shared/playback';
import type { RunOptions } from '../process/run';
import { type AudioChoice, audioArgs, captionOutputArgs } from './transcode';

/** {@link hlsInvocation}の入力 */
export interface HlsInvocationInput {
  /** ffmpegの実行ファイル */
  ffmpeg: string;
  /** 変換済みのファイル（保存先の下であることは呼び出し側が確かめる） */
  input: string;
  /** セッションのディレクトリ。ここにプレイリストとセグメントを書く */
  outDir: string;
  /** 途中からコピーするとき、その位置（秒）。キーフレームまで戻って始まる（変換済みは約1.5秒間隔） */
  seekSec?: number;
  /** 送る音声（PMTから決めたPID付き）。なければ主音声 */
  audio?: AudioChoice;
  /** 送る音声のチャンネル数（番組の主音声が5.1chなら6）。なければ2 */
  audioChannels?: 2 | 6;
  /** 字幕のTS（第2出力）も書く。PMTに字幕のESがあるときのみ */
  captions?: boolean;
  /** 音声のフィルターを作り直さない（transcode.tsのKEEP_AUDIO_FILTERS_ARGS） */
  keepAudioFilters?: boolean;
  /**
   * 映像の形式が途中で変わる番組を、区間ごとに作るときの、この区間（docs/design/convert-direct.md §7.6）。
   * 入力は、つないだファイルの中の区間のバイト範囲（`subfile`。範囲の先頭から形式を調べるので、区間のinitが
   * その区間の形式になり、区間の頭も欠けない。seekSecは区間の頭からの位置）。
   * indexは実行の番号（0が最初）、startNumberはセグメントの番号の始まり、lastは最後の区間か。最初の実行は`index.m3u8`と`master.m3u8`・`init.mp4`を書き、続きは`part_N.m3u8`・`init_N.mp4`に書く
   * （つなぎ合わせたプレイリストはworkerが`index.m3u8`に書く）。最後より前の実行は、終わりのマーカー（ENDLIST）を付けない
   */
  section?: {
    /** 実行の番号（0が最初） */
    index: number;
    /** セグメントの番号の始まり */
    startNumber: number;
    /** 最後の区間か */
    last: boolean;
    /** 区間の先頭のバイト位置（つないだファイルの中） */
    startByte: number;
    /** 区間の終わりのバイト位置（つないだファイルの中） */
    endByte: number;
  };
}

/**
 * 目標のセグメントの長さ（秒）。キーフレームの間隔（変換済みは約1.5秒）より短くはならない。最初のセグメントを受け取るまで
 * 再生が始まらないので、短くしている（変換済みは約6.8Mbpsで、6秒のセグメントは約5MB）
 */
export const SEGMENT_SECONDS = 3;

/** コピーする映像に添えるビットレートの目安（マスターのプレイリストのBANDWIDTHに使われる） */
export const COPY_VIDEO_BITRATE_HINT = '8000k';

/**
 * 変換済みのファイルからfMP4のHLSを作るffmpegの呼び出しを組み立てる。
 *
 * @param input 入力
 * @returns ffmpegの実行ファイル、引数、作業領域（出力のファイル名は作業領域からの相対）
 */
export function hlsInvocation({
  ffmpeg,
  input,
  outDir,
  seekSec = 0,
  audio,
  audioChannels,
  captions = false,
  keepAudioFilters = false,
  section,
}: HlsInvocationInput): Pick<RunOptions, 'command' | 'args' | 'cwd'> {
  const sound = audioArgs(audio, audioChannels, keepAudioFilters);
  return {
    command: ffmpeg,
    // 出力のファイル名はcwdからの相対。プレイリストには名前だけが載る
    cwd: outDir,
    args: [
      '-v',
      'error',
      '-nostdin',
      '-y',
      ...sound.input,
      // 途中からは、映像（コピー）がキーフレームまで戻って始まる。音声（変換し直す）も同じ位置から始める：
      // 付けないと、音声だけ指定の位置まで削られ、頭に音声のない区間（最大でキーフレームの間隔）ができる
      ...(seekSec > 0 ? ['-ss', seekSec.toFixed(3), '-noaccurate_seek'] : []),
      // PMTが途中で変わる録画（マルチ編成の切り替え）は、バージョンをまたいで1本の映像・音声として読む
      '-merge_pmt_versions',
      '1',
      '-i',
      section === undefined
        ? input
        : `subfile,,start,${section.startByte},end,${section.endByte},,:${input}`,
      '-map',
      '0:v:0',
      ...sound.map,
      '-c:v',
      'copy',
      // コピーする映像にはビットレートの情報がなく、ffmpegはマスターのプレイリストに変種の行（CODECS）を
      // 書かないことがある（音声の情報もないとき）。目安の値を添えて、必ず書かせる（映像の中身は変わらない）
      // shortcut: 変換済みの上限の目安で固定。BANDWIDTHを正しくするなら、ファイルの大きさと長さから決める
      '-b:v',
      COPY_VIDEO_BITRATE_HINT,
      ...sound.codec,
      '-tag:v',
      'hvc1',
      '-f',
      'hls',
      '-hls_segment_type',
      'fmp4',
      // 音声と映像の始まりの差をtfdtに載せる。既定の空のedit listはChromeが無視し、約0.5秒ずれる
      '-hls_segment_options',
      'movflags=+frag_discont',
      '-hls_time',
      String(SEGMENT_SECONDS),
      '-hls_list_size',
      '0',
      // 書き出しが終わるまではプレイリストが伸びる。終わるとENDLISTが付く
      '-hls_playlist_type',
      'event',
      '-hls_flags',
      section?.last === false
        ? 'independent_segments+temp_file+omit_endlist'
        : 'independent_segments+temp_file',
      '-hls_fmp4_init_filename',
      sectionInitFile(section?.index ?? 0),
      // マスターのプレイリスト（CODECSつき）。iOS 27は、これがないとセグメントを取り込まない
      ...(section === undefined || section.index === 0
        ? ['-master_pl_name', MASTER_PLAYLIST_FILE]
        : []),
      '-start_number',
      String(section?.startNumber ?? 0),
      '-hls_segment_filename',
      'seg_%05d.m4s',
      section === undefined || section.index === 0 ? PLAYLIST_FILE : `part_${section.index}.m3u8`,
      // 字幕は最初の区間だけ（2つ目以降の区間の字幕は未対応）
      ...(captions && (section === undefined || section.index === 0) ? captionOutputArgs() : []),
    ],
  };
}

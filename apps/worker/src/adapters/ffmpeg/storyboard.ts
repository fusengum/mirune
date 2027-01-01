/**
 * ストーリーボード（シークバーのサムネイルの画像）の作成。
 *
 * ffmpegにキーフレームだけを読ませ（`-skip_frame nokey`）、一定の間隔に近いサムネイルを選んで縮め、
 * 100枚ずつ1枚の画像（スプライト）に並べる。番組全体は復号しない。
 * 呼び出す外部コマンドはffmpegとffprobe。出力は作業用のディレクトリに`sb-<n>.jpg`として書く
 * （保存先への移動と索引の書き出しは呼び出し側。途中の失敗で保存先に半端なファイルを残さないため）。
 *
 * @see docs/design/storyboard.md §2
 * @module
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  STORYBOARD_COLS,
  STORYBOARD_ROWS,
  STORYBOARD_TILE_WIDTH,
  STORYBOARD_VERSION,
  type StoryboardMeta,
  storyboardCounts,
  storyboardInterval,
} from '@mirune/shared/playback';
import { findLowPriorityTools, lowPriority, type LowPriorityTools } from '../cm/priority';
import { readHead } from '../captions/extract';
import { PTS_HZ, readFirstVideoPts, ptsDiffSec } from '../playback/ts-time';
import { runChecked } from '../process/run';
import { ffprobe } from './ffprobe';
import { jpegSize } from './frames';

/** {@link generateStoryboard}の入力 */
export interface StoryboardInput {
  /** ffmpegの実行ファイル */
  ffmpeg: string;
  /** ffprobeの実行ファイル */
  ffprobe: string;
  /** 読むファイル（保存先の下であることは呼び出し側が確かめる） */
  file: string;
  /** 変換済みは再生の0秒がファイルの0秒、DRは最初の映像の時刻（docs/design/playback.md §9.3）。ずれの求め方が違う */
  kind: 'converted' | 'broadcast';
  /** 画像の出力先（空のディレクトリ） */
  outDir: string;
  /** 中断のシグナル */
  signal?: AbortSignal;
  /** 省略するとioniceとniceをPATHから探す */
  priority?: LowPriorityTools;
}

/** {@link generateStoryboard}の結果 */
export interface StoryboardOutput {
  /** 索引に書くメタデータ */
  meta: StoryboardMeta;
  /** 書いた画像（`outDir`の下の絶対パス。画像の番号の順） */
  sheetFiles: string[];
  /** かかった時間（ミリ秒） */
  elapsedMs: number;
}

/**
 * 画像の名前を求める（作業用のディレクトリの中）
 *
 * @param n 画像の番号（0から）
 * @returns ファイル名（`sb-<n>.jpg`）
 */
export const sheetOutputName = (n: number): string => `sb-${String(n)}.jpg`;

/**
 * サムネイルの選び方：n枚目のサムネイルは、n×間隔の時刻以後（0.5秒の余裕を見る）の最初のキーフレーム。表示の比率（`dar`）のまま縮めて並べる。
 * fpsフィルターの`round=near`は、近い枠の中の最後のフレームを取るため、キーフレームだけの流れでは間隔の半分も遅れるので使わない。
 * shortcut: キーフレームの間隔がサムネイルの間隔より長いと、枠が飛んで以後のサムネイルが1枚ずつ早くずれる（放送のDRと変換済みでは起きない。
 * 起きたらindexごとの時刻を索引に持たせる）
 *
 * @param file 入力のファイル
 * @param intervalSec サムネイルの間隔（秒）
 * @param outDir 画像の出力先のディレクトリ
 * @returns ffmpegの引数
 */
export function storyboardArgs(file: string, intervalSec: number, outDir: string): string[] {
  const filter = [
    `select='gte(t,selected_n*${String(intervalSec)}-0.5)'`,
    `scale=${String(STORYBOARD_TILE_WIDTH)}:trunc(${String(STORYBOARD_TILE_WIDTH)}/dar/2)*2`,
    'setsar=1',
    `tile=${String(STORYBOARD_COLS)}x${String(STORYBOARD_ROWS)}`,
  ].join(',');
  return [
    ...['-v', 'error', '-nostdin', '-skip_frame', 'nokey', '-i', file],
    ...['-map', '0:v:0', '-an', '-sn', '-dn', '-vf', filter],
    // 選んだフレームの時刻のまま、フレームの複製・間引きをせずに書く
    ...['-fps_mode', 'passthrough', '-q:v', '5', '-start_number', '0'],
    join(outDir, 'sb-%d.jpg'),
  ];
}

/**
 * DRの再生の0秒（最初の映像）と、ffmpegの時刻の0秒（流れの頭。音声が先に始まる）の差を求める
 *
 * @param file 入力のファイル
 * @param kind 入力の種類
 * @param startTimeSec ffprobeが読んだ`format.start_time`（秒）。読めなければnull
 * @returns 差（秒）。変換済み、読めないとき、10秒を超えるときは0
 */
async function shiftOf(file: string, kind: StoryboardInput['kind'], startTimeSec: number | null) {
  if (kind === 'converted' || startTimeSec === null) return 0;
  const videoPts = readFirstVideoPts(await readHead(file));
  if (videoPts === null) return 0;
  const shift = ptsDiffSec(videoPts, Math.round(startTimeSec * PTS_HZ));
  return Math.abs(shift) <= 10 ? shift : 0;
}

/**
 * ストーリーボードを作る。
 *
 * @param input 入力
 * @returns メタデータと、書いた画像のパス
 * @throws 長さを読めないとき、映像の流れがないとき、画像が足りないとき、画像の大きさを読めないとき。ffmpegの失敗もそのまま投げる
 */
export async function generateStoryboard(input: StoryboardInput): Promise<StoryboardOutput> {
  const startedAt = Date.now();
  const probe = await ffprobe(input.ffprobe, input.file);
  const intervalSec = storyboardInterval(probe.durationSec ?? 0);
  const counts = storyboardCounts(probe.durationSec ?? 0, intervalSec);
  if (counts === null) throw new Error('長さを読めない');
  if (probe.video === null) throw new Error('映像の流れがない');

  const wrapped = lowPriority(
    input.priority ?? findLowPriorityTools(),
    input.ffmpeg,
    storyboardArgs(input.file, intervalSec, input.outDir),
  );
  await runChecked({
    command: wrapped.command,
    args: wrapped.args,
    // 2時間の番組でも数分で終わる。止まったままの場合の上限
    timeoutMs: 60 * 60_000,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });

  // 必要な枚数の画像ができていること（端数のサムネイルが1枚余分に出て、画像が1つ多いことはある。余りは使わない）
  const sheetFiles = Array.from({ length: counts.sheets }, (_, n) =>
    join(input.outDir, sheetOutputName(n)),
  );
  for (const path of sheetFiles) {
    if ((await stat(path).catch(() => null)) === null) throw new Error('画像が足りない');
  }
  // tileは最後の画像も、行と列を埋めた大きさで書く。1枚目の大きさから、サムネイルの高さが分かる
  const size = jpegSize(await readFile(sheetFiles[0] ?? ''));
  if (size === null) throw new Error('画像の大きさを読めない');

  return {
    meta: {
      version: STORYBOARD_VERSION,
      intervalSec,
      tileWidth: STORYBOARD_TILE_WIDTH,
      tileHeight: Math.round(size.height / STORYBOARD_ROWS),
      cols: STORYBOARD_COLS,
      rows: STORYBOARD_ROWS,
      count: counts.count,
      sheets: counts.sheets,
      shiftSec: await shiftOf(input.file, input.kind, probe.startTimeSec),
    },
    sheetFiles,
    elapsedMs: Date.now() - startedAt,
  };
}

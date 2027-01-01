/**
 * HLS（fMP4）の最初のセグメントから、映像の最初のフレームが音声の頭より何秒遅れて出るかを読む。
 *
 * 変換済みのリマックス（`-c:v copy`）では、ffmpegは音声を読み始めの位置から、映像を次のキーフレームから出すので、
 * 映像が音声より最大で約1.7秒（キーフレームの間隔＋約0.2秒）遅れて始まる。hls.jsは早いほう（音声）の頭を0秒とするが、
 * Safariのそのままの再生は映像の頭を0秒とする。プレーヤーはSafariのときだけこの秒を足して、位置と字幕の時刻を合わせる。
 * トラックの表示の始まりは (tfdt + 最初のサンプルのcomposition offset − edit listのmedia_time) ÷ timescale
 * （ffprobeのstart_timeと同じ値）。想定と違う形はnull（補正しない）。
 * 外部のコマンドは呼び出さない（セッションのディレクトリのファイルを読むのみ）。
 *
 * @see docs/design/playback.md §13.3
 * @module
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { INIT_FILE, PLAYLIST_FILE } from '@mirune/shared/playback';
import { type Box, child, children, readBoxes, readU32, typeOf } from './fmp4-tail';

/** 初期化ファイルから読んだ、1本のトラックの情報 */
interface TrackInfo {
  handler: string;
  timescale: number;
  /** edit listの、表示を始めるメディアの時刻（timescale単位） */
  mediaTime: number;
  /** edit listの頭の空の区間（秒） */
  emptySec: number;
}

/**
 * 8バイトの符号なし整数を読む
 *
 * @param buf 読み出し元
 * @param at 読み始める位置
 * @returns 値
 */
const readU64 = (buf: Uint8Array, at: number): number =>
  readU32(buf, at) * 0x1_0000_0000 + readU32(buf, at + 4);

/**
 * version 0は4バイト、1は8バイトの値を持つボックスの、作成・更新の時刻のあとのtimescaleを読む（mvhd・mdhd）
 *
 * @param buf 読み出し元
 * @param box mvhdまたはmdhd
 * @returns timescale
 */
function timescaleOf(buf: Uint8Array, box: Box): number {
  const body = box.start + box.header;
  return readU32(buf, body + ((buf[body] ?? 0) === 1 ? 20 : 12));
}

/**
 * elstを読む。頭の空の区間（media_time −1）が1つまでと、そのあとの区間1つだけを扱う
 *
 * @param buf 読み出し元
 * @param elst elstのボックス。なければnull
 * @param movieTimescale ムービー全体のtimescale
 * @returns 表示を始めるメディアの時刻と頭の空の区間。扱えない形はnull
 */
function readEdit(
  buf: Uint8Array,
  elst: Box | null,
  movieTimescale: number,
): Pick<TrackInfo, 'mediaTime' | 'emptySec'> | null {
  if (elst === null) return { mediaTime: 0, emptySec: 0 };
  const body = elst.start + elst.header;
  const wide = (buf[body] ?? 0) === 1;
  const count = readU32(buf, body + 4);
  const entries: { duration: number; mediaTime: number }[] = [];
  for (let i = 0, at = body + 8; i < count; i += 1, at += wide ? 20 : 12) {
    if (at + (wide ? 20 : 12) > elst.start + elst.size) return null;
    const duration = wide ? readU64(buf, at) : readU32(buf, at);
    // media_timeは符号つき。8バイトのときは上位の符号だけ見る（−1か、2^31未満の値のみ現れる）
    const mediaTime = wide
      ? (readU32(buf, at + 8) | 0) < 0
        ? -1
        : readU64(buf, at + 8)
      : readU32(buf, at + 4) | 0;
    entries.push({ duration, mediaTime });
  }
  const [first, second] = entries;
  if (first === undefined) return { mediaTime: 0, emptySec: 0 };
  if (first.mediaTime >= 0 && entries.length === 1)
    return { mediaTime: first.mediaTime, emptySec: 0 };
  if (
    first.mediaTime === -1 &&
    second !== undefined &&
    second.mediaTime >= 0 &&
    entries.length === 2
  ) {
    return movieTimescale > 0
      ? { mediaTime: second.mediaTime, emptySec: first.duration / movieTimescale }
      : null;
  }
  return null;
}

/**
 * 初期化ファイルから、track_IDごとの種類・timescale・edit listを読む
 *
 * @param init 初期化ファイル（init.mp4）の中身
 * @returns track_IDごとのトラックの情報。読めない形はnull
 */
export function readTracks(init: Uint8Array): Map<number, TrackInfo> | null {
  const moov = readBoxes(init, 0, init.length)?.find((b) => b.type === 'moov');
  if (moov === undefined) return null;
  const mvhd = child(init, moov, 'mvhd');
  const movieTimescale = mvhd === null ? 0 : timescaleOf(init, mvhd);
  const tracks = new Map<number, TrackInfo>();
  for (const trak of children(init, moov) ?? []) {
    if (trak.type !== 'trak') continue;
    const tkhd = child(init, trak, 'tkhd');
    const mdia = child(init, trak, 'mdia');
    const mdhd = mdia === null ? null : child(init, mdia, 'mdhd');
    const hdlr = mdia === null ? null : child(init, mdia, 'hdlr');
    if (tkhd === null || mdhd === null || hdlr === null) return null;
    const edts = child(init, trak, 'edts');
    const edit = readEdit(init, edts === null ? null : child(init, edts, 'elst'), movieTimescale);
    if (edit === null) return null;
    // tkhd：version 1はcreation/modificationが8バイトずつ
    const version = init[tkhd.start + tkhd.header] ?? 0;
    const id = readU32(init, tkhd.start + tkhd.header + (version === 1 ? 20 : 12));
    tracks.set(id, {
      // hdlr：version/flags(4) pre_defined(4) handler_type(4)
      handler: typeOf(init, hdlr.start + hdlr.header + 8),
      timescale: timescaleOf(init, mdhd),
      ...edit,
    });
  }
  return tracks;
}

/**
 * trunの最初のサンプルのcomposition offsetを読む
 *
 * @param buf 読み出し元
 * @param trun trunのボックス
 * @returns composition offset（なければ0）。サンプルがなければnull
 */
function firstCompositionOffset(buf: Uint8Array, trun: Box): number | null {
  const body = trun.start + trun.header;
  const signed = (buf[body] ?? 0) === 1;
  const flags = readU32(buf, body) & 0xffffff;
  if (readU32(buf, body + 4) === 0) return null;
  if ((flags & 0x800) === 0) return 0;
  let at = body + 8;
  if ((flags & 0x1) !== 0) at += 4;
  if ((flags & 0x4) !== 0) at += 4;
  if ((flags & 0x100) !== 0) at += 4;
  if ((flags & 0x200) !== 0) at += 4;
  if ((flags & 0x400) !== 0) at += 4;
  return signed ? readU32(buf, at) | 0 : readU32(buf, at);
}

/**
 * セグメントの中の、トラックごとの表示の始まりを求める
 *
 * @param segment セグメントの中身
 * @param tracks {@link readTracks}の結果
 * @returns track_IDごとの表示の始まり（秒）。読めない形はnull
 */
export function trackStartSeconds(
  segment: Uint8Array,
  tracks: Map<number, TrackInfo>,
): Map<number, number> | null {
  const moof = readBoxes(segment, 0, segment.length)?.find((b) => b.type === 'moof');
  if (moof === undefined) return null;
  const starts = new Map<number, number>();
  for (const traf of children(segment, moof) ?? []) {
    if (traf.type !== 'traf') continue;
    const tfhd = child(segment, traf, 'tfhd');
    const tfdt = child(segment, traf, 'tfdt');
    const trun = child(segment, traf, 'trun');
    if (tfhd === null || tfdt === null || trun === null) return null;
    const track = tracks.get(readU32(segment, tfhd.start + tfhd.header + 4));
    if (track === undefined || track.timescale <= 0) return null;
    const body = tfdt.start + tfdt.header;
    const decodeTime =
      (segment[body] ?? 0) === 1 ? readU64(segment, body + 4) : readU32(segment, body + 4);
    const offset = firstCompositionOffset(segment, trun);
    if (offset === null) continue;
    starts.set(
      readU32(segment, tfhd.start + tfhd.header + 4),
      (decodeTime + offset - track.mediaTime) / track.timescale + track.emptySec,
    );
  }
  return starts;
}

/**
 * 映像の最初のフレームが、音声の頭より何秒遅れて出るかを求める
 *
 * @param init 初期化ファイルの中身
 * @param segment 最初のセグメントの中身
 * @returns 遅れ（秒。映像が先なら0）。映像か音声がない、読めない形ならnull
 */
export function videoLeadSeconds(init: Uint8Array, segment: Uint8Array): number | null {
  const tracks = readTracks(init);
  if (tracks === null) return null;
  const starts = trackStartSeconds(segment, tracks);
  if (starts === null) return null;
  const startOf = (handler: string) => {
    const values = [...tracks]
      .filter(([id, t]) => t.handler === handler && starts.has(id))
      .map(([id]) => starts.get(id) ?? 0);
    return values.length === 0 ? null : Math.min(...values);
  };
  const video = startOf('vide');
  const audio = startOf('soun');
  return video === null || audio === null ? null : Math.max(0, video - audio);
}

/**
 * セッションのディレクトリの、プレイリストの最初のセグメントを読んで、映像の遅れを求める
 *
 * @param dir セッションのディレクトリ
 * @returns 映像の遅れ（秒）。読めなければnull
 */
export async function readVideoLeadSec(dir: string): Promise<number | null> {
  try {
    const playlist = await readFile(join(dir, PLAYLIST_FILE), 'utf8');
    const lines = playlist.split('\n').map((l) => l.trim());
    const map = /^#EXT-X-MAP:.*URI="([^"]+)"/.exec(
      lines.find((l) => l.startsWith('#EXT-X-MAP')) ?? '',
    );
    const first = lines.find((l) => l !== '' && !l.startsWith('#'));
    if (first === undefined) return null;
    const [init, segment] = await Promise.all([
      readFile(join(dir, map?.[1] ?? INIT_FILE)),
      readFile(join(dir, first)),
    ]);
    return videoLeadSeconds(init, segment);
  } catch {
    return null;
  }
}

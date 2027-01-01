/**
 * HLS（fMP4）の最後のセグメントから、末尾の音声サンプルを1つ落とす。
 *
 * 放送の記録は番組の切れ目でパケットの境で切れるので、最後のAACフレームはほぼ必ず途中で切れている
 * （変換済みのファイルも、tsreplaceは音声をそのまま写すので同じ）。ffmpegは入力の終わりで、パーサーに残った
 * 途中のフレームをそのまま1サンプルとして書き出す（`-c:a copy`。`aac_adtstoasc`はヘッダーしか見ない）。
 * ブラウザの復号器はこのサンプルで止まり（ChromeはPIPELINE_ERROR_DECODE）、番組の最後まで見ると
 * 「再生を続けられませんでした」になる。`-fflags +discardcorrupt`では防げない（フレームはPESの境をまたぐので、
 * 切れたPESを捨てても前のPESの末尾に途中のフレームが残る）。
 *
 * そこで、ffmpegが書き終えたあとに最後のセグメントを読み、音声のトラックの最後のサンプルを落として書き直す。
 * 欠けていないフレームだったとしても、失うのは1フレーム（48kHzで約21ミリ秒）だけ。
 * ボックスの読み書きはffmpegのhls（movflags dash＋default_base_moof）が書く形に合わせてあり、
 * 合わない形（64ビットの大きさ、base-data-offset、音声のサンプルが1つだけなど）は何もしない（null）。
 * 外部のコマンドは呼び出さない（セッションのディレクトリのファイルを書き直すのみ）。
 *
 * @see docs/design/playback.md §9.2
 * @module
 */
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { INIT_FILE, PLAYLIST_FILE } from '@mirune/shared/playback';

/** MP4のボックスの位置 */
export interface Box {
  /** ボックスの種類（4文字。`moof`など） */
  type: string;
  /** バッファの先頭からの、ボックスの先頭の位置 */
  start: number;
  /** ボックス全体の大きさ（ヘッダーを含む） */
  size: number;
  /** ヘッダーの長さ（8。64ビットの大きさは扱わない） */
  header: number;
}

/** ボックスのヘッダーの長さ（バイト） */
const BOX_HEADER = 8;

/**
 * 4バイトの符号なし整数（ビッグエンディアン）を読む
 *
 * @param buf 読み出し元
 * @param at 読み始める位置
 * @returns 値
 */
export const readU32 = (buf: Uint8Array, at: number): number =>
  (buf[at] ?? 0) * 0x1000000 +
  ((buf[at + 1] ?? 0) << 16) +
  ((buf[at + 2] ?? 0) << 8) +
  (buf[at + 3] ?? 0);

/**
 * 4バイトの符号つき整数（ビッグエンディアン）を読む
 *
 * @param buf 読み出し元
 * @param at 読み始める位置
 * @returns 値
 */
export const readI32 = (buf: Uint8Array, at: number): number => readU32(buf, at) | 0;

/**
 * 4バイトの符号なし整数（ビッグエンディアン）を書く
 *
 * @param buf 書き込み先
 * @param at 書き始める位置
 * @param value 値
 */
function writeU32(buf: Uint8Array, at: number, value: number): void {
  buf[at] = (value >>> 24) & 0xff;
  buf[at + 1] = (value >>> 16) & 0xff;
  buf[at + 2] = (value >>> 8) & 0xff;
  buf[at + 3] = value & 0xff;
}

/**
 * 4バイトの符号つき整数（ビッグエンディアン）を書く
 *
 * @param buf 書き込み先
 * @param at 書き始める位置
 * @param value 値
 */
const writeI32 = (buf: Uint8Array, at: number, value: number): void => {
  writeU32(buf, at, value >>> 0);
};

/**
 * 4バイトを文字として読む（ボックスの種類など）
 *
 * @param buf 読み出し元
 * @param at 読み始める位置
 * @returns 4文字の文字列
 */
export const typeOf = (buf: Uint8Array, at: number): string =>
  String.fromCharCode(buf[at] ?? 0, buf[at + 1] ?? 0, buf[at + 2] ?? 0, buf[at + 3] ?? 0);

/**
 * [start, end) に並ぶボックスを読む
 *
 * @param buf 読み出し元
 * @param start 読み始める位置
 * @param end 読み終わる位置（含まない）
 * @returns ボックスの一覧。大きさが0（末尾まで）や1（64ビット）、範囲からはみ出すボックスがあればnull
 */
export function readBoxes(buf: Uint8Array, start: number, end: number): Box[] | null {
  const boxes: Box[] = [];
  let at = start;
  while (at + BOX_HEADER <= end) {
    const size = readU32(buf, at);
    if (size < BOX_HEADER || at + size > end) return null;
    boxes.push({ type: typeOf(buf, at + 4), start: at, size, header: BOX_HEADER });
    at += size;
  }
  return at === end ? boxes : null;
}

/**
 * ボックスの直下のボックスを読む
 *
 * @param buf 読み出し元
 * @param box 親のボックス
 * @returns 子のボックスの一覧。読めなければnull
 */
export const children = (buf: Uint8Array, box: Box): Box[] | null =>
  readBoxes(buf, box.start + box.header, box.start + box.size);

/**
 * ボックスの直下から、種類が合う最初のボックスを探す
 *
 * @param buf 読み出し元
 * @param box 親のボックス
 * @param type ボックスの種類
 * @returns 見つかったボックス。なければnull
 */
export const child = (buf: Uint8Array, box: Box, type: string): Box | null =>
  children(buf, box)?.find((b) => b.type === type) ?? null;

/**
 * 初期化ファイル（moov）から、音声のトラック（hdlrがsoun）のtrack_IDを集める
 *
 * @param init 初期化ファイル（init.mp4）の中身
 * @returns 音声のtrack_IDの集合
 */
export function audioTrackIds(init: Uint8Array): Set<number> {
  const ids = new Set<number>();
  const moov = readBoxes(init, 0, init.length)?.find((b) => b.type === 'moov');
  if (moov === undefined) return ids;
  for (const trak of children(init, moov) ?? []) {
    if (trak.type !== 'trak') continue;
    const tkhd = child(init, trak, 'tkhd');
    const mdia = child(init, trak, 'mdia');
    const hdlr = mdia === null ? null : child(init, mdia, 'hdlr');
    if (tkhd === null || hdlr === null) continue;
    // hdlr：version/flags(4) pre_defined(4) handler_type(4)
    if (typeOf(init, hdlr.start + hdlr.header + 8) !== 'soun') continue;
    // tkhd：version 1はcreation/modificationが8バイトずつ
    const version = init[tkhd.start + tkhd.header] ?? 0;
    ids.add(readU32(init, tkhd.start + tkhd.header + (version === 1 ? 20 : 12)));
  }
  return ids;
}

/**
 * tfhdの読み取り結果。
 * flags：0x1 base-data-offset、0x2 sample-description-index、0x8/0x10/0x20既定値、0x020000 default-base-is-moof
 */
interface TrackFragmentHeader {
  trackId: number;
  baseIsMoof: boolean;
  hasBaseDataOffset: boolean;
  defaultDuration: number | null;
  defaultSize: number | null;
}

/**
 * tfhdを読む
 *
 * @param buf 読み出し元
 * @param tfhd tfhdのボックス
 * @returns tfhdの内容
 */
function readTfhd(buf: Uint8Array, tfhd: Box): TrackFragmentHeader {
  const body = tfhd.start + tfhd.header;
  const flags = readU32(buf, body) & 0xffffff;
  let at = body + 8;
  const hasBaseDataOffset = (flags & 0x1) !== 0;
  if (hasBaseDataOffset) at += 8;
  if ((flags & 0x2) !== 0) at += 4;
  let defaultDuration: number | null = null;
  if ((flags & 0x8) !== 0) {
    defaultDuration = readU32(buf, at);
    at += 4;
  }
  let defaultSize: number | null = null;
  if ((flags & 0x10) !== 0) defaultSize = readU32(buf, at);
  return {
    trackId: readU32(buf, body + 4),
    baseIsMoof: (flags & 0x020000) !== 0,
    hasBaseDataOffset,
    defaultDuration,
    defaultSize,
  };
}

/**
 * trunの読み取り結果。
 * flags：0x1 data_offset、0x4 first_sample_flags、0x100 duration、0x200 size、0x400 flags、0x800 cto
 */
interface TrackRun {
  box: Box;
  sampleCount: number;
  /** data_offsetの位置（なければnull） */
  dataOffsetAt: number | null;
  dataOffset: number;
  /** サンプルの表の先頭 */
  entriesAt: number;
  entrySize: number;
  sizeInEntry: number | null;
  durationInEntry: number | null;
}

/**
 * trunを読む
 *
 * @param buf 読み出し元
 * @param trun trunのボックス
 * @returns trunの内容
 */
function readTrun(buf: Uint8Array, trun: Box): TrackRun {
  const body = trun.start + trun.header;
  const flags = readU32(buf, body) & 0xffffff;
  let at = body + 8;
  let dataOffsetAt: number | null = null;
  let dataOffset = 0;
  if ((flags & 0x1) !== 0) {
    dataOffsetAt = at;
    dataOffset = readI32(buf, at);
    at += 4;
  }
  if ((flags & 0x4) !== 0) at += 4;
  let entrySize = 0;
  let durationInEntry: number | null = null;
  let sizeInEntry: number | null = null;
  if ((flags & 0x100) !== 0) {
    durationInEntry = entrySize;
    entrySize += 4;
  }
  if ((flags & 0x200) !== 0) {
    sizeInEntry = entrySize;
    entrySize += 4;
  }
  if ((flags & 0x400) !== 0) entrySize += 4;
  if ((flags & 0x800) !== 0) entrySize += 4;
  return {
    box: trun,
    sampleCount: readU32(buf, body + 4),
    dataOffsetAt,
    dataOffset,
    entriesAt: at,
    entrySize,
    sizeInEntry,
    durationInEntry,
  };
}

/** 1つのtraf（トラックごとのフラグメント）と、その中のtrun */
interface Fragment {
  traf: Box;
  header: TrackFragmentHeader;
  runs: TrackRun[];
}

/** 最後に落とすサンプルと、書き直しに要る位置 */
interface Removal {
  /** 落とすサンプルのあるtrun */
  run: TrackRun;
  traf: Box;
  /** mdatの中での、サンプルの先頭と長さ */
  sampleStart: number;
  sampleSize: number;
  /** サンプルの長さ（タイムスケール単位）。sidxの長さを直すのに使う。分からなければnull */
  sampleDuration: number | null;
}

/**
 * 音声のtrafの最後のtrunから、落とすサンプルを決める
 *
 * @param buf セグメントの中身
 * @param moof moofのボックス
 * @param fragment 音声のtraf
 * @param mdat mdatのボックス
 * @returns 落とすサンプルと、書き直しに要る位置。形が合わなければnull
 */
function planRemoval(buf: Uint8Array, moof: Box, fragment: Fragment, mdat: Box): Removal | null {
  const { header } = fragment;
  const run = fragment.runs.at(-1);
  if (run === undefined || run.sampleCount < 2) return null;
  // ffmpegはdefault-base-is-moofで書く。base-data-offset（ファイルの絶対位置）は、直すと位置がずれるので扱わない
  if (!header.baseIsMoof || header.hasBaseDataOffset || run.dataOffsetAt === null) return null;
  // このtrunの前のtrunも同じmdatを使う（複数のtrunはffmpegのhlsにはないが、位置の計算だけはしておく）
  let dataStart = moof.start + run.dataOffset;
  let total = 0;
  let lastSize: number | null = null;
  for (let i = 0; i < run.sampleCount; i += 1) {
    const size =
      run.sizeInEntry === null
        ? header.defaultSize
        : readU32(buf, run.entriesAt + i * run.entrySize + run.sizeInEntry);
    if (size === null) return null;
    if (i === run.sampleCount - 1) lastSize = size;
    else total += size;
  }
  if (lastSize === null) return null;
  dataStart += total;
  const mdatBody = mdat.start + mdat.header;
  if (dataStart < mdatBody || dataStart + lastSize > mdat.start + mdat.size) return null;
  const lastIndex = run.sampleCount - 1;
  const sampleDuration =
    run.durationInEntry === null
      ? header.defaultDuration
      : readU32(buf, run.entriesAt + lastIndex * run.entrySize + run.durationInEntry);
  return {
    run,
    traf: fragment.traf,
    sampleStart: dataStart,
    sampleSize: lastSize,
    sampleDuration,
  };
}

/** {@link dropLastAudioSample}の結果 */
export type DropResult =
  | { kind: 'trimmed'; segment: Uint8Array }
  /** 音声のtrafがない（音声が映像より先に終わり、最後のセグメントに音声がない）。前のセグメントを見る */
  | { kind: 'no_audio' }
  /** 想定と違う形（壊れたボックス、サンプルが1つ以下、base-data-offsetなど）。何も書き換えない */
  | { kind: 'unsupported' };

/**
 * セグメント（styp, sidx…, moof, mdat）から、音声のトラックの最後のサンプルを1つ落としたセグメントを作る。
 * moofが複数あれば最後のmoofとその次のmdatを見る
 *
 * @param segment セグメントの中身
 * @param audioTracks 音声のtrack_IDの集合（{@link audioTrackIds}）
 * @returns 落としたセグメント、音声がない、または想定と違う形のいずれか
 */
export function dropLastAudioSample(
  segment: Uint8Array,
  audioTracks: ReadonlySet<number>,
): DropResult {
  const unsupported: DropResult = { kind: 'unsupported' };
  const top = readBoxes(segment, 0, segment.length);
  if (top === null) return unsupported;
  const moofIndex = top.findLastIndex((b) => b.type === 'moof');
  if (moofIndex < 0) return unsupported;
  const moof = top[moofIndex];
  const mdat = top.slice(moofIndex + 1).find((b) => b.type === 'mdat');
  if (moof === undefined || mdat === undefined) return unsupported;

  const fragments: Fragment[] = [];
  for (const traf of children(segment, moof) ?? []) {
    if (traf.type !== 'traf') continue;
    const tfhd = child(segment, traf, 'tfhd');
    if (tfhd === null) return unsupported;
    const runs = (children(segment, traf) ?? [])
      .filter((b) => b.type === 'trun')
      .map((b) => readTrun(segment, b));
    fragments.push({ traf, header: readTfhd(segment, tfhd), runs });
  }
  const audio = fragments.find((f) => audioTracks.has(f.header.trackId));
  if (audio === undefined || audio.runs.every((run) => run.sampleCount === 0)) {
    return { kind: 'no_audio' };
  }
  const removal = planRemoval(segment, moof, audio, mdat);
  if (removal === null) return unsupported;

  const { run, sampleStart, sampleSize, sampleDuration } = removal;
  const entrySize = run.entrySize;
  const out = new Uint8Array(segment.length - entrySize - sampleSize);
  // 1. moofの手前（styp、sidx）はそのまま。sidxの参照の大きさと長さを直す
  out.set(segment.subarray(0, moof.start), 0);
  for (const box of top.slice(0, moofIndex)) {
    if (box.type !== 'sidx') continue;
    fixSidx(out, box, entrySize + sampleSize, audioTracks, sampleDuration);
  }
  // 2. moof：落とす表の1行を抜き、ボックスの大きさとdata_offsetを直す
  const removedEntryAt = run.entriesAt + (run.sampleCount - 1) * entrySize;
  out.set(segment.subarray(moof.start, removedEntryAt), moof.start);
  out.set(segment.subarray(removedEntryAt + entrySize, mdat.start), removedEntryAt);
  const shrink = (box: Box) => {
    writeU32(out, box.start, box.size - entrySize);
  };
  shrink(moof);
  shrink(removal.traf);
  shrink(run.box);
  writeU32(out, run.box.start + run.box.header + 4, run.sampleCount - 1);
  for (const fragment of fragments) {
    for (const other of fragment.runs) {
      if (other.dataOffsetAt === null) continue;
      // moofが縮んだ分だけ、どのtrunもmdatの中身に近づく。落としたサンプルより後ろのデータはその分も近づく
      const dataStart = moof.start + other.dataOffset;
      const shift = entrySize + (dataStart > sampleStart ? sampleSize : 0);
      const at =
        other.dataOffsetAt > removedEntryAt ? other.dataOffsetAt - entrySize : other.dataOffsetAt;
      writeI32(out, at, other.dataOffset - shift);
    }
  }
  // 3. mdat：サンプルのバイト列を抜く
  const mdatOut = mdat.start - entrySize;
  out.set(segment.subarray(mdat.start, sampleStart), mdatOut);
  out.set(segment.subarray(sampleStart + sampleSize), mdatOut + (sampleStart - mdat.start));
  writeU32(out, mdatOut, mdat.size - sampleSize);
  return { kind: 'trimmed', segment: out };
}

/**
 * sidxの最後の参照から、referenced_sizeを縮める。参照しているのが音声のトラックなら、subsegment_durationも縮める。
 * ffmpegのhlsはトラックごとに参照1つのsidxを書く
 *
 * @param out 書き直すセグメント
 * @param sidx sidxのボックス
 * @param removedBytes 縮めるバイト数（moofの表の1行と、落としたサンプルの大きさ）
 * @param audioTracks 音声のtrack_IDの集合
 * @param sampleDuration 落としたサンプルの長さ（timescale単位）。分からなければnull
 */
function fixSidx(
  out: Uint8Array,
  sidx: Box,
  removedBytes: number,
  audioTracks: ReadonlySet<number>,
  sampleDuration: number | null,
): void {
  const body = sidx.start + sidx.header;
  const version = out[body] ?? 0;
  const referenceId = readU32(out, body + 4);
  // version/flags(4) reference_ID(4) timescale(4) earliest_presentation_time first_offset（v0は4+4、v1は8+8）
  // reserved(2) reference_count(2)
  const countAt = body + 12 + (version === 1 ? 16 : 8) + 2;
  const count = ((out[countAt] ?? 0) << 8) | (out[countAt + 1] ?? 0);
  if (count === 0) return;
  const last = countAt + 2 + (count - 1) * 12;
  const sizeField = readU32(out, last);
  const referencedSize = sizeField & 0x7fffffff;
  if (referencedSize < removedBytes) return;
  writeU32(out, last, (sizeField & 0x80000000) | (referencedSize - removedBytes));
  if (sampleDuration !== null && audioTracks.has(referenceId)) {
    const duration = readU32(out, last + 4);
    if (duration >= sampleDuration) writeU32(out, last + 4, duration - sampleDuration);
  }
}

/** {@link trimLastSegmentAudio}の結果 */
export interface TrimResult {
  /** 書き直したセグメントのファイル名 */
  segment: string;
  /** 落としたサンプルの大きさ（バイト） */
  sampleBytes: number;
}

/** 音声のないセグメントを後ろからさかのぼって見る数（音声が映像より先に終わると、最後のセグメントに音声がないことがある） */
const TRAILING_SEGMENTS_TO_CHECK = 3;

/**
 * セッションのディレクトリで、プレイリストが閉じていれば（ENDLIST）、音声のある最後のセグメントから末尾の音声サンプルを
 * 落として書き直す（一時ファイルに書いてから置き換えるので、webが書きかけを配ることはない）
 *
 * @param dir セッションのディレクトリ
 * @returns 書き直した結果。直すものがなければnull。読めない・形が合わないときもnullで、セグメントはそのまま
 */
export async function trimLastSegmentAudio(dir: string): Promise<TrimResult | null> {
  const playlist = await readFile(join(dir, PLAYLIST_FILE), 'utf8');
  if (!playlist.includes('#EXT-X-ENDLIST')) return null;
  const segments = [...playlist.matchAll(/^(seg_\d{5}\.m4s)$/gm)]
    .map((m) => m[1])
    .filter((name): name is string => name !== undefined);
  const audioTracks = audioTrackIds(await readFile(join(dir, INIT_FILE)));
  for (const name of segments.slice(-TRAILING_SEGMENTS_TO_CHECK).reverse()) {
    const segment = await readFile(join(dir, name));
    const result = dropLastAudioSample(segment, audioTracks);
    if (result.kind === 'no_audio') continue;
    if (result.kind === 'unsupported') return null;
    const temp = join(dir, `${name}.trim`);
    await writeFile(temp, result.segment);
    await rename(temp, join(dir, name));
    return { segment: name, sampleBytes: segment.length - result.segment.length };
  }
  return null;
}

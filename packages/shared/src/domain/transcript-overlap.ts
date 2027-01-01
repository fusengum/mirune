/**
 * 字幕と文字起こしの重なりの決まり。副作用なし。
 *
 * 字幕に出た言葉と同じ区間は入れない。読み（ひらがな）はasrの`/v1/yomi`が作り、この関数に渡す。
 *
 * @see docs/design/transcript-search.md §6
 * @see docs/design/transcript-search.md §7.3
 * @module
 */

/** 字幕の行が出ているとみなす最長の長さ（次の行までのほうが短ければそちら） */
export const CAPTION_SHOW_MAX_MS = 10_000;
/** 区間の前後に、この長さまで離れた字幕を比べる */
export const OVERLAP_MARGIN_MS = 3_000;
/** 区間の読みの2-gramのうち、字幕にもある割合がこれ以上なら捨てる */
export const OVERLAP_RATIO = 0.5;
/** 記号と空白を除いて、これより短い区間は入れない */
export const MIN_SEGMENT_CHARS = 4;

/** 字幕の行。startMsは字幕の原点から、yomiは文の読み */
export interface OverlapCaption {
  /** 字幕の行が出始める時刻。字幕の原点からのミリ秒 */
  startMs: number;
  /** 文の読み（ひらがな） */
  yomi: string;
}

/** 起こした区間。startMs・endMsは音声の原点から。yomiは文の読み */
export interface OverlapSegment {
  /** 区間の頭。音声の原点からのミリ秒 */
  startMs: number;
  /** 区間の終わり。音声の原点からのミリ秒 */
  endMs: number;
  /** 起こした文字 */
  text: string;
  /** 文の読み（ひらがな） */
  yomi: string;
}

/** 90kHzのPTSは33ビットで折り返す */
const PTS_MODULO = 2 ** 33;

/**
 * 原点の差を、折り返しを考えた符号つきのミリ秒で出す（`toPts`の原点の時刻 − `fromPts`の原点の時刻）。
 * 音声の時刻を字幕の時刻に直す足し算の値は、originDiffMs(字幕の原点, 音声の原点)。
 *
 * @param fromPts 差の基準にする原点のPTS（90kHz）
 * @param toPts もう一方の原点のPTS（90kHz）
 * @returns 原点の時刻の差（ミリ秒。符号つき）
 */
export function originDiffMs(fromPts: number, toPts: number): number {
  const m = (((toPts - fromPts) % PTS_MODULO) + PTS_MODULO) % PTS_MODULO;
  return (m >= PTS_MODULO / 2 ? m - PTS_MODULO : m) / 90;
}

/**
 * PCMの頭からのミリ秒を、行の時刻（読んだファイルの最初の映像PTSからのミリ秒）に直す足し算の値。
 * PCMの頭は第1音声の最初のPTSなので、映像の頭との差を足す。
 *
 * @param audioStartPts 第1音声の最初のPTS（90kHz）
 * @param videoOriginPts 最初の映像のPTS（90kHz）
 * @returns 足し算の値（ミリ秒）
 */
export const audioStartOffsetMs = (audioStartPts: number, videoOriginPts: number): number =>
  originDiffMs(videoOriginPts, audioStartPts);

const stripSymbols = (text: string): string[] => Array.from(text.replace(/[^\p{L}\p{N}]/gu, ''));

/**
 * 記号と空白を除いた文字の数を数える。
 *
 * @param text 数える文字列
 * @returns 文字の数
 */
export const countSignificantChars = (text: string): number => stripSymbols(text).length;

/**
 * 読みの2-gram（重複なしの集合）を作る。記号と空白は除いてから作る。
 *
 * @param yomi 文の読み
 * @returns 2-gramの集合
 */
export function bigrams(yomi: string): Set<string> {
  const chars = stripSymbols(yomi);
  const set = new Set<string>();
  for (let i = 0; i + 1 < chars.length; i++) set.add(`${chars[i]}${chars[i + 1]}`);
  return set;
}

/** {@link dropCaptionOverlaps}の結果 */
export interface OverlapResult {
  /** 入れる区間 */
  kept: OverlapSegment[];
  /** 字幕と重なって捨てた区間の数 */
  dropped: number;
  /** 4文字未満で入れなかった区間の数 */
  tooShort: number;
}

/**
 * 字幕と重なる区間を捨てる。
 * - 字幕の行は、次の行の始まりまで（最長10秒）出ているとみなす。最後の行は10秒
 * - 区間の前後3秒に重なる字幕の行を集め、区間の読みの2-gramのうち、集めた字幕の読みの2-gramにもある割合が0.5以上なら捨てる
 * - 記号と空白を除いて4文字未満の区間は、字幕と重ならなくても入れない
 *
 * @param segments 起こした区間
 * @param captions 字幕の行。字幕がなければ空の配列を渡す
 * @param diffMs 音声の時刻を字幕の時刻にする足し算の値（{@link originDiffMs}）
 * @returns 入れる区間と、捨てた数
 */
export function dropCaptionOverlaps(
  segments: readonly OverlapSegment[],
  captions: readonly OverlapCaption[],
  diffMs: number,
): OverlapResult {
  const sorted = [...captions].sort((a, b) => a.startMs - b.startMs);
  const shown = sorted.map((c, i) => {
    const next = sorted[i + 1]?.startMs ?? Number.POSITIVE_INFINITY;
    return {
      start: c.startMs,
      end: c.startMs + Math.min(CAPTION_SHOW_MAX_MS, next - c.startMs),
      grams: bigrams(c.yomi),
    };
  });
  const kept: OverlapSegment[] = [];
  let dropped = 0;
  let tooShort = 0;
  for (const seg of segments) {
    if (countSignificantChars(seg.text) < MIN_SEGMENT_CHARS) {
      tooShort++;
      continue;
    }
    const from = seg.startMs + diffMs - OVERLAP_MARGIN_MS;
    const to = seg.endMs + diffMs + OVERLAP_MARGIN_MS;
    const own = bigrams(seg.yomi);
    const near = new Set<string>();
    for (const c of shown) {
      if (c.end > from && c.start < to) for (const g of c.grams) near.add(g);
    }
    let shared = 0;
    for (const g of own) if (near.has(g)) shared++;
    if (own.size > 0 && shared / own.size >= OVERLAP_RATIO) dropped++;
    else kept.push(seg);
  }
  return { kept, dropped, tooShort };
}

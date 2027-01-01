/**
 * 再生画面のチャプター送り（副作用なし）。
 *
 * - チャプターの区切りは、番組の頭（0秒）と、CMの区間の頭と終わり。録画が分かれた番組は、2つ目以降の録画の頭（partStart）も区切り。
 *   区間はplayer-cm.tsと同じく、再生している実体の頭からの秒（区間の時刻の計算はしない。渡ってきた区間を使う）
 * - 区間どうしの間（番組の部分）が短いときは、2つの区間を1つのCMとみなす。録画の終わりに近い区切りは使わない。
 *   近すぎる区切りは1つにまとめる（番組の頭と、番組の続き＝CMの終わりを残す）
 * - 移る位置：CMの終わりへ移るときは、「スキップ」と同じく終わりの0.5秒手前（番組の頭を欠かさない）
 * - 「CMを自動でとばす」がオンのときは、CMの頭を区切りにしない（CMの頭で止まらず、番組の続きへ移る）
 * - 前のチャプター：いまのチャプターの頭から3秒以上たっていれば、その頭へ。頭の近くなら1つ前のチャプターの頭へ
 *   （レコーダーと同じ）。最初のチャプターでは番組の頭へ
 * - 次のチャプター：次の区切りへ。最後のチャプターではnull（ボタンを押せなくする）
 *
 * @see docs/design/cm-detection.md §4.21
 * @module
 */
import { CM_SKIP_LEAD_SEC, type CmRange, skipTargetSec } from './player-cm';

/** 区切りどうし（区間どうしの間、短いCM、番組の頭とCMの頭）がこれより近ければ、1つにまとめる */
export const CHAPTER_MIN_SEC = 5;
/** 録画の終わりのこの秒数以内の区切りは使わない（移ってもすぐ終わる） */
export const CHAPTER_END_MARGIN_SEC = 5;
/** 前のチャプター：いまのチャプターの頭からこの秒数以上たっていれば、その頭に戻る */
export const CHAPTER_RESTART_SEC = 3;
/**
 * 区切りのこの秒数手前まで来ていれば、その区切りに着いたとみなす。CMの終わりへは0.5秒手前に移り、
 * 移る仕組みのずれで頼んだ位置より手前に着くこともあるため（docs/design/cm-detection.md §4.6。DRで最大1.3秒ほど）。
 * 続けて「次」を押したとき、同じ区切りへ移り直さない
 */
export const CHAPTER_ARRIVE_SEC = 2;

/** チャプターの区切りの種類。番組の頭、2つ目以降の録画の頭、CMの頭、CMの終わり */
export type ChapterKind = 'programStart' | 'partStart' | 'cmStart' | 'cmEnd';

/** チャプターの区切り1つ（再生している実体の頭からの秒） */
export interface ChapterPoint {
  /** 区切りの位置（秒） */
  sec: number;
  kind: ChapterKind;
}

/** 区切りを決めるときの設定 */
export interface ChapterOptions {
  /** 「CMを自動でとばす」がオンか。オンならCMの頭を区切りにしない */
  skipCmStarts: boolean;
  /**
   * 2つ目以降の録画の頭（秒。録画が分かれた番組。docs/design/split-recordings.md §6.2）。区切りになる。
   * CMの区間がなくても、あればチャプター送りを出す。なければ指定しない
   */
  partStarts?: readonly number[];
}

/**
 * 区間を並べ、録画の長さで切り、間の短い区間どうしを1つにする
 *
 * @param segments CMの区間
 * @param totalSec 録画の長さ（秒）
 * @returns 整えた区間（頭の順）
 */
function mergeSegments(segments: readonly CmRange[], totalSec: number): CmRange[] {
  const sorted = segments
    .map((segment) => ({
      startSec: Math.max(0, segment.startSec),
      endSec: Math.min(totalSec, segment.endSec),
    }))
    .filter(
      (segment) =>
        Number.isFinite(segment.startSec) &&
        Number.isFinite(segment.endSec) &&
        segment.endSec > segment.startSec,
    )
    .sort((a, b) => a.startSec - b.startSec);
  const merged: CmRange[] = [];
  for (const segment of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && segment.startSec - last.endSec < CHAPTER_MIN_SEC) {
      last.endSec = Math.max(last.endSec, segment.endSec);
    } else {
      merged.push({ ...segment });
    }
  }
  return merged;
}

/**
 * チャプターの区切り（秒の順）。区間がない、録画の長さが分からないときは空（チャプター送りを出さない）。
 * 番組の頭（0秒）は、CMが0秒の近くから始まるときはCMの頭として扱う（自動でとばすときは区切りにしない）
 *
 * @param segments CMの区間
 * @param totalSec 録画の長さ（秒）
 * @param options 自動でとばすか、2つ目以降の録画の頭
 * @returns チャプターの区切り（秒の順）
 */
export function chapterPoints(
  segments: readonly CmRange[],
  totalSec: number,
  options: ChapterOptions,
): ChapterPoint[] {
  const partStarts = options.partStarts ?? [];
  if (!(totalSec > 0) || (segments.length === 0 && partStarts.length === 0)) return [];
  const merged = mergeSegments(segments, totalSec);
  if (merged.length === 0 && partStarts.length === 0) return [];
  const startsWithCm = (merged[0]?.startSec ?? Infinity) < CHAPTER_MIN_SEC;
  const candidates: ChapterPoint[] = [{ sec: 0, kind: startsWithCm ? 'cmStart' : 'programStart' }];
  merged.forEach((segment, index) => {
    if (!(index === 0 && startsWithCm)) candidates.push({ sec: segment.startSec, kind: 'cmStart' });
    candidates.push({ sec: segment.endSec, kind: 'cmEnd' });
  });
  for (const sec of partStarts) candidates.push({ sec, kind: 'partStart' });
  candidates.sort((a, b) => a.sec - b.sec);
  const lastUsable = totalSec - CHAPTER_END_MARGIN_SEC;
  const points: ChapterPoint[] = [];
  for (const point of candidates) {
    // 0秒の区切りは録画が短くても残す（番組の頭）
    if (point.sec > 0 && point.sec > lastUsable) continue;
    if (options.skipCmStarts && point.kind === 'cmStart') continue;
    const last = points.at(-1);
    if (last !== undefined && point.sec - last.sec < CHAPTER_MIN_SEC) {
      // 近すぎる区切りは1つに：0秒は残す。それ以外は番組の続き（CMの終わり）を残す
      // 録画の頭は録画がない区間の先なので、近い区切りより優先して残す
      if (last.sec > 0 && (point.kind === 'cmEnd' || point.kind === 'partStart')) {
        points[points.length - 1] = point;
      }
      continue;
    }
    points.push(point);
  }
  return points;
}

/**
 * 区切りへ移るときの位置。CMの終わりは0.5秒手前（「スキップ」と同じ）
 *
 * @param point 移る先の区切り
 * @returns 移る位置（秒）
 */
export function chapterTargetSec(point: ChapterPoint): number {
  return point.kind === 'cmEnd' ? Math.max(0, point.sec - CM_SKIP_LEAD_SEC) : point.sec;
}

/**
 * いまのチャプターの番号（区切りの2秒手前からを、その区切りのチャプターとみなす）。最初の区切りより前は-1
 *
 * @param points チャプターの区切り
 * @param positionSec 再生位置（秒）
 * @returns チャプターの番号
 */
export function chapterIndexAt(points: readonly ChapterPoint[], positionSec: number): number {
  let index = -1;
  points.forEach((point, i) => {
    if (point.sec - CHAPTER_ARRIVE_SEC <= positionSec) index = i;
  });
  return index;
}

/**
 * 次のチャプターへ移る位置。最後のチャプターではnull
 *
 * @param points チャプターの区切り
 * @param positionSec 再生位置（秒）
 * @returns 移る位置（秒）。移れないときはnull
 */
export function nextChapterSec(
  points: readonly ChapterPoint[],
  positionSec: number,
): number | null {
  if (!Number.isFinite(positionSec)) return null;
  const next = points[chapterIndexAt(points, positionSec) + 1];
  return next === undefined ? null : chapterTargetSec(next);
}

/**
 * 前のチャプターへ移る位置。いまのチャプターの頭から3秒以上たっていればその頭、頭の近くなら1つ前の頭。
 * 最初のチャプター（とその前）では最初の区切り。区切りがなければnull
 *
 * @param points チャプターの区切り
 * @param positionSec 再生位置（秒）
 * @returns 移る位置（秒）。区切りがなければnull
 */
export function previousChapterSec(
  points: readonly ChapterPoint[],
  positionSec: number,
): number | null {
  const first = points[0];
  if (first === undefined || !Number.isFinite(positionSec)) return null;
  const index = chapterIndexAt(points, positionSec);
  const current = points[index];
  if (current !== undefined && positionSec - current.sec >= CHAPTER_RESTART_SEC) {
    return chapterTargetSec(current);
  }
  const previous = points[index - 1];
  if (previous !== undefined) return chapterTargetSec(previous);
  // 最初のチャプターの中か、その前（自動でとばすときの、頭のCMの中）。前へ押して先へ進まないよう、
  // 最初の区切りが先にあれば録画の頭へ
  const firstTarget = chapterTargetSec(first);
  return firstTarget <= positionSec ? firstTarget : 0;
}

/**
 * チャプター送りでCMの終わり（0.5秒手前）へ移ったときの、とばした区間の番号。なければnull。
 * 「スキップ」と同じく記録しておき、移る仕組みのずれで手前に着いても、その区間で「スキップ」を出し直さない
 *
 * @param segments CMの区間
 * @param targetSec 移った位置（秒）
 * @returns とばした区間の番号。なければnull
 */
export function skippedSegmentFor(segments: readonly CmRange[], targetSec: number): number | null {
  const index = segments.findIndex(
    (segment) => segment.endSec > targetSec && skipTargetSec(segment) === targetSec,
  );
  return index < 0 ? null : index;
}

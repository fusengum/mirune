/**
 * 変換でコピーした録画データ（src.ts）を、同じ番組のCMの位置を調べる処理（cm-detect）が使い回す決まり。
 * 副作用なし。ファイルの操作はworkerのjobs/cm/shared-source.ts。
 *
 * @see docs/design/cm-detection.md §4.22
 * @module
 */
import { z } from 'zod';

/** 残してから、使われないまま消すまでの時間 */
export const CM_SOURCE_TTL_MS = 6 * 3_600_000;
/** 1台のマシンに残す本数の上限（60分の番組で約7GB） */
export const CM_SOURCE_MAX_COUNT = 4;
/** 作業領域の空きを、自動削除のしきい値よりこれだけ（ポイント）多く残す */
export const CM_SOURCE_FREE_MARGIN_PERCENT = 5;
/** マーカーのないディレクトリ（移す途中で止まった）と、持ち主の記録が消えたものを消すまでの猶予 */
export const CM_SOURCE_ORPHAN_GRACE_MS = 10 * 60_000;
/** 別のマシンが録画データを持っているとき、そのマシンに任せる期間（残してから） */
export const CM_SOURCE_AFFINITY_MS = 60 * 60_000;
/** 録画データを残した検出の優先度の上限（分。上書きまで6時間を切った番組の後ろ、ほかの検出の前） */
export const CM_DETECT_SHARED_PRIORITY = 360;
/** 同じ番組の変換を待つのをやめるまでの時間（検出を積んでから） */
export const CM_DETECT_CONVERT_WAIT_MAX_MS = 12 * 3_600_000;

/** マシンごとの、CMの位置を同時に調べる数（workers.cm_detect_concurrency）の既定 */
export const CM_DETECT_CONCURRENCY_DEFAULT = 1;
/** マシンごとの、CMの位置を同時に調べる数の上限 */
export const CM_DETECT_CONCURRENCY_MAX = 4;

/** 残した録画データのマーカー（source.json）。ファイルと同じディレクトリに置く */
export const cmSourceMarkerSchema = z.object({
  /** 録画の番号（recordings.id）。残した録画データのキー */
  recordingId: z.number().int().positive(),
  /** 記録の番号（どこから読んだか）。中身が同じ録画かの確かめに使う */
  recorder: z.string().min(1),
  /** 記録の中の番号（mirakcのrecord id） */
  recordId: z.number().int().positive(),
  /** 残した録画データの大きさ（バイト） */
  sizeBytes: z.number().int().positive(),
  /** 記録の録画の始まり（mirakcのstartTime、UNIXミリ秒）。記録の立て直しで同じidが別の録画になった場合に見分ける */
  startTimeMs: z.number().int(),
  /** 残した時刻（UNIXミリ秒） */
  keptAtMs: z.number().int(),
  /** 残したマシン（workers.name） */
  worker: z.string().min(1),
  /** 自動削除のしきい値（%）。作業領域の空きをこれ＋CM_SOURCE_FREE_MARGIN_PERCENTより減らさない */
  minFreePercent: z.number().min(0).max(100),
});
/** 残した録画データのマーカー */
export type CmSourceMarker = z.infer<typeof cmSourceMarkerSchema>;

/** Redisの記録（redisKeys.cmSource）。どのマシンが持っているか */
export const cmSourceRecordSchema = z.object({
  /** 持っているマシン（workers.name） */
  worker: z.string().min(1),
  /** 録画の番号（recordings.id） */
  recordingId: z.number().int().positive(),
  /** 記録の番号（どこから読んだか） */
  recorder: z.string().min(1),
  /** 記録の中の番号（mirakcのrecord id） */
  recordId: z.number().int().positive(),
  /** 残した録画データの大きさ（バイト） */
  sizeBytes: z.number().int().positive(),
  /** 記録の録画の始まり（UNIXミリ秒） */
  startTimeMs: z.number().int(),
  /** 残した時刻（UNIXミリ秒） */
  keptAtMs: z.number().int(),
});
export type CmSourceRecord = z.infer<typeof cmSourceRecordSchema>;

/**
 * マーカーが、いま調べる記録と同じ録画を指しているか（docs/design/cm-detection.md §4.22）。
 *
 * @param marker 残した録画データのマーカー
 * @param record いま調べる記録の情報
 * @returns 同じ録画ならtrue
 */
export function cmSourceMatches(
  marker: CmSourceMarker,
  record: {
    /** 録画の番号 */
    recordingId: number;
    /** 記録の番号 */
    recorder: string;
    /** 記録の中の番号 */
    recordId: number;
    /** 今の記録の大きさ（GET /records/{id}） */
    sizeBytes: number;
    /** 記録の録画の始まり（UNIXミリ秒） */
    startTimeMs: number;
    /** 積んだときの大きさ。0なら見ない */
    expectedSizeBytes: number;
    /** src.tsの大きさ */
    fileBytes: number;
  },
): boolean {
  return (
    marker.recordingId === record.recordingId &&
    marker.recorder === record.recorder &&
    marker.recordId === record.recordId &&
    marker.startTimeMs === record.startTimeMs &&
    marker.sizeBytes === record.sizeBytes &&
    marker.sizeBytes === record.fileBytes &&
    (record.expectedSizeBytes <= 0 || marker.sizeBytes === record.expectedSizeBytes)
  );
}

/**
 * 作業領域の空きの下限を求める。全体の（自動削除のしきい値＋余裕）%にする。
 *
 * @param totalBytes 作業領域の全体の大きさ（バイト）
 * @param minFreePercent 自動削除のしきい値（%）
 * @returns 空きの下限（バイト）
 */
export const cmSourceFreeFloor = (totalBytes: number, minFreePercent: number): number =>
  Math.ceil((totalBytes * Math.min(100, minFreePercent + CM_SOURCE_FREE_MARGIN_PERCENT)) / 100);

/** 録画データを残せない理由。count：本数の上限、space：空きが足りない */
export type CmSourceKeepRefusal = 'count' | 'space';

/**
 * 変換が終わった録画データを残してよいか。残すと消えなくなる分の空きで判定する（すでにファイルがあるので、
 * 残すかどうかで変わるのは、消したときに空く分）。
 *
 * @param input 残している本数と、作業領域の空き
 * @returns 残せない理由。残してよければnull
 */
export function cmSourceKeepRefusal(input: {
  /** いま残している本数 */
  count: number;
  /** 残した場合の作業領域の空き（バイト） */
  freeBytes: number;
  /** 作業領域の全体の大きさ（バイト） */
  totalBytes: number;
  /** 残す録画データの大きさ（バイト） */
  sizeBytes: number;
  /** 自動削除のしきい値（%） */
  minFreePercent: number;
  /** 次の変換1本が要る倍率（WORK_SPACE_FACTOR） */
  workSpaceFactor: number;
}): CmSourceKeepRefusal | null {
  if (input.count >= CM_SOURCE_MAX_COUNT) return 'count';
  const floor = Math.max(
    Math.ceil(input.sizeBytes * input.workSpaceFactor),
    cmSourceFreeFloor(input.totalBytes, input.minFreePercent),
  );
  return input.freeBytes >= floor ? null : 'space';
}

/** 作業領域に残っている録画データのディレクトリ1つ */
export interface CmSourceEntry {
  /** ディレクトリの名前 */
  key: string;
  /** マーカー。読めなければnull（移す途中で止まった） */
  marker: CmSourceMarker | null;
  /** ディレクトリの更新時刻（UNIXミリ秒。マーカーがないときの経過に使う） */
  mtimeMs: number;
  /** ディレクトリの中の大きさ（バイト） */
  bytes: number;
  /** Redisの記録の持ち主（なければnull） */
  owner: string | null;
}

/**
 * 録画データを消す理由。expired：期限切れ、orphan：マーカーがない、released：持ち主の記録が消えた、
 * count：本数が多い、space：空きが足りない
 */
export type CmSourceEvictReason = 'expired' | 'orphan' | 'released' | 'count' | 'space';

/**
 * 片づけで消す録画データを決める（docs/design/cm-detection.md §4.22）。
 * 順番：期限切れ・マーカーのないもの・持ち主の記録が消えたもの（coordinatorが要らないとした、
 * ほかのマシンがコピーし直した）を消し、残りが本数の上限を超えるか、
 * 空きが下限（needBytesがあればそれも足す）に
 * 届かなければ、録画の新しいもの（上書きが遠く、検出の順番も最も後）から消す。
 *
 * @param input 残っている録画データと、作業領域の空き
 * @returns 消すディレクトリの名前と理由
 */
export function pickCmSourcesToEvict(input: {
  /** 残っている録画データ */
  entries: readonly CmSourceEntry[];
  /** 現在時刻（UNIXミリ秒） */
  nowMs: number;
  /** 片づけるマシン（workers.name） */
  worker: string;
  /** 作業領域の空き（バイト） */
  freeBytes: number;
  /** 作業領域の全体の大きさ（バイト） */
  totalBytes: number;
  /** 空けたい大きさ（変換・検出の準備で空きが足りないとき）。なければ0 */
  needBytes?: number;
}): { key: string; reason: CmSourceEvictReason }[] {
  const evict: { key: string; reason: CmSourceEvictReason }[] = [];
  const rest: (CmSourceEntry & { marker: CmSourceMarker })[] = [];
  for (const entry of input.entries) {
    const { marker } = entry;
    if (marker === null) {
      if (input.nowMs - entry.mtimeMs >= CM_SOURCE_ORPHAN_GRACE_MS) {
        evict.push({ key: entry.key, reason: 'orphan' });
      }
      continue;
    }
    if (input.nowMs - marker.keptAtMs >= CM_SOURCE_TTL_MS) {
      evict.push({ key: entry.key, reason: 'expired' });
      continue;
    }
    if (
      entry.owner !== input.worker &&
      input.nowMs - marker.keptAtMs >= CM_SOURCE_ORPHAN_GRACE_MS
    ) {
      evict.push({ key: entry.key, reason: 'released' });
      continue;
    }
    rest.push({ ...entry, marker });
  }
  let free =
    input.freeBytes +
    evict.reduce(
      (sum, e) => sum + (input.entries.find((entry) => entry.key === e.key)?.bytes ?? 0),
      0,
    );
  const minFreePercent = Math.max(0, ...rest.map((entry) => entry.marker.minFreePercent));
  const floor = cmSourceFreeFloor(input.totalBytes, minFreePercent) + (input.needBytes ?? 0);
  const newestFirst = [...rest].sort(
    (a, b) => b.marker.startTimeMs - a.marker.startTimeMs || b.marker.keptAtMs - a.marker.keptAtMs,
  );
  let count = rest.length;
  for (const entry of newestFirst) {
    if (count > CM_SOURCE_MAX_COUNT) {
      evict.push({ key: entry.key, reason: 'count' });
    } else if (free < floor) {
      evict.push({ key: entry.key, reason: 'space' });
    } else {
      break;
    }
    count -= 1;
    free += entry.bytes;
  }
  return evict;
}

/**
 * 全録の記録が読めず、「残す」でコピーしたファイルも読めなかったときの、cm_analyses.errorの文。
 * 調べ直す片づけは、この文のある行を繰り返さない。「処理の状況」の文もこれで見分ける。
 *
 * @see docs/design/cm-detection.md §4.26
 */
export const CM_COPY_UNREADABLE_ERROR = '記録が上書きされていて、残したコピーも読めない';

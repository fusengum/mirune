/**
 * 録画一覧の行の表示を、番組全体でまとめる。副作用なし。
 * 録画が分かれた番組も、ふつうの1行にする。表示は録画ごとの値を次のようにまとめる：
 * - 画質：最初の変換済みの録画のもの（録画の開始が早い順の先頭）
 * - 消えるまでの目安：変換済みの録画ごとの期限のうち、最も早いもの
 * - 「CMスキップ」：どれかの録画で区間が渡れば出す
 * - 長さ：録画が2つ以上なら番組の長さ。1つならその録画の長さ
 *
 * @see docs/design/split-recordings.md §7.3
 * @module
 */
import { earliestExpiry } from './keep-expiry';
import { isRecordingBroadcast } from './media-states';
import type { ProgramListItem } from './programs';
import { episodeTarget } from './series-episodes';

/** 録画一覧の行の表示 */
export interface RowSummary {
  /** 行を押して開く実体（最初の録画の変換済み、なければDR）。再生できる実体がなければnull */
  target: { mediaId: number; hasThumbnail: boolean } | null;
  /** 変換済みの映像がなく、DR（放送画質）のみで再生できる */
  drOnly: boolean;
  /** DR（放送画質）が録画中（全録の録画中、録画中の予約）。「録画中」を出し、「DRのみ」は出さない */
  recording: boolean;
  /** 画質。最初の変換済みの録画のもの。なければnull */
  quality: string | null;
  /** 消えるまでの目安。変換済みの録画ごとの期限のうち最も早いもの。なければnull */
  expiresAt: Date | null;
  /** 「CMスキップ」を出すか */
  cmSkip: boolean;
  /** 録画の始まりが番組の始まりより遅い（上書きで頭が切り詰められた録画、途中から録った録画）。「番組の頭が欠けています」を出す */
  headMissing: boolean;
  /** 長さ（ミリ秒） */
  durationMs: number;
}

/** 録画の始まりが番組の始まりよりこれ以上遅ければ、頭が欠けているとする（全録のisPartialRecordと同じ幅） */
const HEAD_MISSING_MARGIN_MS = 60_000;

/**
 * 番組の頭が欠けているか。いちばん早い録画（変換済みとDRのどれか）の始まりが、番組の始まりより遅いとき。
 * 録画が分かれた番組の2つ目以降の録画が遅く始まるのは、頭の欠けではない
 *
 * @param item 録画一覧の番組
 * @returns 頭が欠けているときはtrue
 */
function headMissing(
  item: Pick<ProgramListItem, 'media' | 'broadcast'> & Partial<Pick<ProgramListItem, 'startAt'>>,
): boolean {
  if (item.startAt === undefined) return false;
  const starts = [...item.media, ...item.broadcast]
    .map((p) => p.recordedFrom?.getTime())
    .filter((t): t is number => t !== undefined);
  if (starts.length === 0) return false;
  return Math.min(...starts) > item.startAt.getTime() + HEAD_MISSING_MARGIN_MS;
}

/**
 * 録画ごとの値を、番組全体の1行の表示にまとめる
 *
 * @param item 録画一覧の番組
 * @returns 行の表示
 */
export function summarizeRow(
  item: Pick<ProgramListItem, 'media' | 'broadcast' | 'durationMs'> &
    Partial<Pick<ProgramListItem, 'startAt'>>,
): RowSummary {
  const drOnly = item.media.length === 0;
  const parts = drOnly ? item.broadcast : item.media;
  return {
    target: episodeTarget(item),
    drOnly,
    recording: item.broadcast.some((b) => isRecordingBroadcast(b.status)),
    quality: item.media[0]?.quality ?? null,
    expiresAt: earliestExpiry(item.media.map((m) => m.expiresAt)),
    cmSkip: item.media.some((m) => m.cmSkip) || item.broadcast.some((b) => b.cmSkip),
    headMissing: headMissing(item),
    durationMs: parts.length > 1 ? item.durationMs : (parts[0]?.durationMs ?? item.durationMs),
  };
}

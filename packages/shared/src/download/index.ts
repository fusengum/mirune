/**
 * TSファイルのダウンロードの決まり。
 *
 * webとstreamer（worker）が同じ決まりで扱うための型と、副作用のない関数（Rangeの解釈、ファイル名の組み立て）を置く。
 *
 * @see docs/design/download-backup.md §1
 * @module
 */
import { create as createContentDisposition } from 'content-disposition';
import { parse as parseRangeHeader } from 'range-parser';
import { z } from 'zod';
import { jstDateKey } from '../domain/jst';

/* ---------- Range ---------- */

type RangeRead = { start: number; end: number } | 'ignore' | 'unsatisfiable';

/**
 * bytesの1つの範囲だけを読む
 *
 * @param header Rangeヘッダーの値
 * @param size ファイル全体の大きさ（バイト）
 * @returns 読めた範囲。複数・単位違い・壊れた指定は`ignore`（全体を返す）、範囲外は`unsatisfiable`
 */
function readRange(header: string, size: number): RangeRead {
  const parsed = parseRangeHeader(size, header.trim());
  if (parsed.type !== 'bytes' || (parsed.code & 1) !== 0 || parsed.ranges.length > 1)
    return 'ignore';
  return parsed.ranges[0] ?? 'unsatisfiable';
}

/**
 * Rangeヘッダーの`bytes=a-b`、`bytes=a-`、`bytes=-n`の1つだけを読む
 *
 * @param header Rangeヘッダーの値
 * @param size ファイル全体の大きさ（バイト）
 * @returns 範囲（両端を含むバイトの位置）。複数や壊れた指定、範囲外はnull
 */
export function parseRange(header: string, size: number): { start: number; end: number } | null {
  const range = readRange(header, size);
  return typeof range === 'string' ? null : range;
}

/** 返す範囲とHTTPのステータス。416のときは範囲を持たない */
export type RangeDecision =
  /** 全体を返す（Rangeなし、またはIf-Rangeが合わないため無視する） */
  | { status: 200; start: number; end: number }
  | { status: 206; start: number; end: number }
  | { status: 416 };

/**
 * 要求のRangeとIf-Rangeから、返す範囲を決める
 *
 * - Rangeがなければ全体（200）
 * - If-Rangeが付いていて、いまのETagと一致しなければ、Rangeを無視して全体（200）。ダウンロードを再開しようとした
 *   ブラウザに、中身が変わったファイルの続きを渡さないため（RFC 9110 13.1.5）
 * - 読めないRange（複数、壊れた指定）は無視して全体（200）。範囲が大きさを超えるときは416
 *
 * 大きさが0のものは範囲を持てないので416にする（呼び出し側が先に除外する）。
 *
 * @param input 要求のRange・If-Rangeの値（なければnull）、いまのETag、ファイル全体の大きさ（バイト）
 * @returns 返す範囲とステータス
 */
export function decideRange(input: {
  range: string | null;
  ifRange: string | null;
  etag: string;
  size: number;
}): RangeDecision {
  const { range, ifRange, etag, size } = input;
  if (size <= 0) return { status: 416 };
  const whole: RangeDecision = { status: 200, start: 0, end: size - 1 };
  if (range === null) return whole;
  if (ifRange !== null && ifRange.trim() !== etag) return whole;
  // 読めない書き方（bytes= 以外、複数の範囲、壊れた指定）は、仕様どおり無視して全体を返す
  const read = readRange(range, size);
  if (read === 'ignore') return whole;
  return read === 'unsatisfiable' ? { status: 416 } : { status: 206, ...read };
}

/* ---------- ファイル名 ---------- */

/** ファイル名に使えない文字を、見た目の近い全角に置き換える（消さずに読めるまま残す） */
const REPLACEMENTS: Record<string, string> = {
  '/': '／',
  '\\': '＼',
  ':': '：',
  '*': '＊',
  '?': '？',
  '"': '”',
  '<': '＜',
  '>': '＞',
  '|': '｜',
};

/**
 * ファイル名の1つの部分を整える
 *
 * 使えない文字を全角に置き換え、制御文字を除去し、空白をまとめ、先頭の「.」と末尾の「.」・空白を除去する。
 *
 * @param text 局名・番組名などの元の文字列
 * @returns ファイル名に使える文字列。空になることもある
 */
export function sanitizeFileNamePart(text: string): string {
  const replaced = Array.from(text.normalize('NFC'))
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      // 制御文字（改行・タブを含む）と、書式を乱す文字（双方向制御、ゼロ幅）は空白にする
      if (code < 0x20 || code === 0x7f || (code >= 0x80 && code < 0xa0)) return ' ';
      if (code >= 0x200b && code <= 0x200f) return '';
      if (code >= 0x202a && code <= 0x202e) return '';
      if (code >= 0x2066 && code <= 0x2069) return '';
      if (code === 0xfeff) return '';
      return REPLACEMENTS[ch] ?? ch;
    })
    .join('');
  return replaced
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '');
}

const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

/**
 * UTF-8でmaxBytesを超えないように、文字の途中で切らずに短くする
 *
 * @param text 元の文字列
 * @param maxBytes UTF-8のバイト数の上限
 * @returns 上限に収まる先頭の部分
 */
export function truncateUtf8(text: string, maxBytes: number): string {
  let out = '';
  let bytes = 0;
  for (const ch of Array.from(text)) {
    const next = utf8Length(ch);
    if (bytes + next > maxBytes) break;
    out += ch;
    bytes += next;
  }
  return out;
}

/**
 * 日本時間の日付を`YYYYMMDD`にする
 *
 * @param date 日時
 * @returns 日本時間の日付（例：`20261107`）
 */
export function jstDateStamp(date: Date): string {
  return jstDateKey(date).replaceAll('-', '');
}

/** ファイル名全体の上限（UTF-8のバイト数）。多くのファイルシステムの255バイトに、余裕を残す */
export const FILE_NAME_MAX_BYTES = 200;

/**
 * ダウンロードするファイルの名前を作る
 *
 * 形は`放送日_局_番組名.ts`で、放送日は日本時間の`YYYYMMDD`。局名・番組名は使えない文字を置き換え、長ければ
 * 番組名を切って全体を{@link FILE_NAME_MAX_BYTES}に収める。空になった局名は「局不明」、番組名は「無題」にする。
 *
 * @param input 番組の開始日時・局名・番組名と、拡張子・接尾辞
 * @returns ファイル名
 * @example
 * downloadFileName({ startAt, channelName: 'NHK総合', programName: 'ニュース7' })
 * // → '20261107_NHK総合_ニュース7.ts'
 */
export function downloadFileName(input: {
  startAt: Date;
  channelName: string;
  programName: string;
  /** 拡張子（既定は.ts）。キャプチャは.jpg */
  ext?: string;
  /** 番組名のあとに付ける部分（キャプチャの場面の時刻「_12m05s」） */
  suffix?: string;
}): string {
  const ext = `${input.suffix ?? ''}${input.ext ?? '.ts'}`;
  const date = jstDateStamp(input.startAt);
  const channel = truncateUtf8(sanitizeFileNamePart(input.channelName), 40) || '局不明';
  const prefix = `${date}_${channel}_`;
  const name = sanitizeFileNamePart(input.programName) || '無題';
  const room = FILE_NAME_MAX_BYTES - utf8Length(prefix) - utf8Length(ext);
  // 切ったあとに末尾の空白や「.」が残らないように、もう一度整える
  const cut = sanitizeFileNamePart(truncateUtf8(name, Math.max(room, 8))) || '無題';
  return `${prefix}${cut}${ext}`;
}

/**
 * ダウンロードの応答のContent-Disposition（attachment）を作る
 *
 * ASCII以外はfilename*（RFC 5987）で渡し、filenameにはASCIIの代わりの名前を付ける。
 *
 * @param fileName ファイル名（{@link downloadFileName}の結果）
 * @returns ヘッダーの値
 */
export const contentDisposition = (fileName: string): string => createContentDisposition(fileName);

/**
 * ダウンロードのETag（強い検証子）を作る。再開のときのIf-Rangeの照合に使う
 *
 * @param mediaId 実体（program_media）のid
 * @param sizeBytes ファイルの大きさ（バイト）
 * @returns ヘッダーの値（引用符を含む）
 */
export const downloadEtag = (mediaId: number, sizeBytes: number): string =>
  `"mirune-${mediaId}-${sizeBytes}"`;

/** ダウンロードの応答のContent-Type（MPEG-2 TS） */
export const DOWNLOAD_CONTENT_TYPE = 'video/mp2t';

/* ---------- web → streamer ---------- */

const absolutePath = z.string().min(1).max(4096).startsWith('/');
const header = z.string().min(1).max(512).nullable();

const downloadCommon = {
  /** ダウンロードする実体（program_media）のid。ログとETagに使う */
  mediaId: z.number().int().positive(),
  /** ダウンロードした利用者のid。ログに残す（個人を特定する値はこれのみ） */
  userId: z.number().int().positive(),
  /**
   * GETは本体を流す。HEADは事前の確認で、大きさと同時数の空きを確かめてJSON（downloadProbeSchema）で答え、
   * 本体を流さず、席も取らない（HTTPのHEAD応答は本体を持たないので、POSTの応答には使えない）
   */
  method: z.enum(['GET', 'HEAD']),
  range: header,
  ifRange: header,
};

/**
 * webからstreamerへの、DR（放送画質）のダウンロードの依頼
 *
 * 再生の依頼（startSessionRequestSchema）と同じ決まりで、ファイルの場所はDBの値だけを渡す。`source`で読む元を区分する：
 * `broadcast`は全録の記録、`broadcast_copy`は「残す」でコピーしたDR、`broadcast_detached`は全録から外した局のリング。
 */
export const downloadRequestSchema = z.discriminatedUnion('source', [
  z.object({
    ...downloadCommon,
    source: z.literal('broadcast'),
    recorder: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    recordId: z.number().int().positive(),
    ring: z.object({ tsFile: absolutePath, dataFile: absolutePath }).optional(),
  }),
  z.object({
    ...downloadCommon,
    source: z.literal('broadcast_copy'),
    path: absolutePath,
    durationSec: z.number().positive(),
  }),
  z.object({
    ...downloadCommon,
    source: z.literal('broadcast_detached'),
    recordId: z.number().int().positive(),
    ring: z.object({ tsFile: absolutePath, dataFile: absolutePath }),
    sizeBytes: z.number().int().positive(),
    durationSec: z.number().positive(),
  }),
]);
export type DownloadRequest = z.infer<typeof downloadRequestSchema>;

/** 事前の確認（method = HEAD）へのstreamerの答え。statusは、GETしたときに返すHTTPのステータス */
export const downloadProbeSchema = z.object({
  status: z.union([z.literal(200), z.literal(206), z.literal(416)]),
  /** 記録全体の大きさ（バイト） */
  size: z.number().int().positive(),
  /** 返す範囲 [start, end]（416のときはない） */
  start: z.number().int().nonnegative().optional(),
  end: z.number().int().nonnegative().optional(),
  etag: z.string(),
});
export type DownloadProbe = z.infer<typeof downloadProbeSchema>;

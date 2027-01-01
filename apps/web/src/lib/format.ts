/**
 * 画面に出す文字列。表示はすべて日本時間（録画サーバーのTZと同じ）。内部の言葉は出さない。
 *
 * @module
 */
import { displayText, formatBytes } from '@mirune/shared/domain';

export { formatBytes };

const TIME_ZONE = 'Asia/Tokyo';

const parts = new Intl.DateTimeFormat('ja-JP', {
  timeZone: TIME_ZONE,
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function pick(date: Date): Record<string, string> {
  return Object.fromEntries(parts.formatToParts(date).map((p) => [p.type, p.value]));
}

/**
 * 開始の日時を、`11/5（木）21:00`の形にする。
 *
 * @param date 日時
 * @returns 日本時間の文字列
 */
export function formatStart(date: Date): string {
  const p = pick(date);
  return `${p.month}/${p.day}（${p.weekday}）${p.hour}:${p.minute}`;
}

/**
 * 日付を、`11/5（木）`の形にする。
 *
 * @param date 日時
 * @returns 日本時間の文字列
 */
export function formatMonthDay(date: Date): string {
  const p = pick(date);
  return `${p.month}/${p.day}（${p.weekday}）`;
}

/**
 * 時刻を、`21:00`の形にする。
 *
 * @param date 日時
 * @returns 日本時間の文字列
 */
export function formatClock(date: Date): string {
  const p = pick(date);
  return `${p.hour}:${p.minute}`;
}

/**
 * 長さを、`60分`、`1時間54分`、`2時間`の形にする。1分に満たなければ`1分`にする。
 *
 * @param durationMs 長さ（ミリ秒）
 * @returns 長さの文字列
 */
export function formatDuration(durationMs: number): string {
  const minutes = Math.max(1, Math.round(durationMs / 60_000));
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}時間` : `${hours}時間${rest}分`;
}

const DAY_MS = 86_400_000;

/**
 * 消えるまでの目安の文を作る。残した番組は消えない。
 * `あと13日で削除`（端数は切り上げ）、1日を切れば`1日以内に削除`、期限が過ぎていれば`まもなく削除`にする。
 *
 * @param expiresAt 自動削除の期限。なければnull
 * @param kept 残した番組か
 * @param now 現在の時刻
 * @returns 目安の文。残していなくて期限もなければnull
 */
export function formatExpiry(expiresAt: Date | null, kept: boolean, now: Date): string | null {
  // 狭い列で折り返すときは「ため」のあとで折る（U+200B。録画一覧の行は文字の途中で折らない）
  if (kept) return '残しているため\u200b削除されません';
  if (expiresAt === null) return null;
  const remaining = expiresAt.getTime() - now.getTime();
  if (remaining <= 0) return 'まもなく削除';
  const days = Math.ceil(remaining / DAY_MS);
  return days <= 1 ? '1日以内に削除' : `あと${days}日で削除`;
}

/** 日時と局名のあいだに入れる全角の空白 */
const GAP = '\u3000';

/**
 * `11/5（木）21:00（60分）`に全角の空白で局名を続けた文字列を作る。長さは分からなければ省く。
 *
 * @param info 開始の日時、長さ（ミリ秒。不明ならnull）、局名
 * @returns 番組の日時と局名の文字列
 */
export function programMeta(info: {
  startAt: Date;
  durationMs: number | null;
  channelName: string;
}): string {
  const length = info.durationMs === null ? '' : `（${formatDuration(info.durationMs)}）`;
  return `${formatStart(info.startAt)}${length}${GAP}${displayText(info.channelName)}`;
}

/** 変換の画質の名前（画面に出す言葉） */
export const qualityLabels = { high: '高画質', standard: '標準', long: '長時間' } as const;

/**
 * 変換の画質の名前を返す。
 *
 * @param quality 画質の値
 * @returns 画面に出す名前。知らない値・nullならnull
 */
export function qualityLabel(quality: string | null): string | null {
  return quality !== null && quality in qualityLabels
    ? qualityLabels[quality as keyof typeof qualityLabels]
    : null;
}

/**
 * 大きさを、`約1.4 TB`の形にする。
 *
 * @param bytes 大きさ（バイト）
 * @returns 大きさの文字列
 */
export const approxBytes = (bytes: number): string => `約${formatBytes(bytes)}`;

/**
 * 空きの割合を求める。
 *
 * @param totalBytes 全体の大きさ（バイト）
 * @param usedBytes 使用中の大きさ（バイト）
 * @returns 空きの割合（%、0〜100）。全体が0以下ならnull
 */
export function freePercentOf(totalBytes: number, usedBytes: number): number | null {
  if (!(totalBytes > 0)) return null;
  return Math.max(0, Math.min(100, ((totalBytes - usedBytes) / totalBytes) * 100));
}

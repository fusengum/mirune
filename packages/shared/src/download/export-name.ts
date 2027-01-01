/**
 * 録画の書き出し先でのファイル名とフォルダー名の組み立て。置き換えの決まりはダウンロードと共通。
 *
 * @see docs/design/export.md §4
 * @module
 */
import type { ExportLayout } from '../domain/export';
import { inJst } from '../domain/jst';
import { FILE_NAME_MAX_BYTES, sanitizeFileNamePart, truncateUtf8 } from './index';

/** 拡張子と「 [DR]」、`-thumb.jpg`、重なりの番号「 (99)」の分として空けるバイト数 */
const SUFFIX_RESERVE_BYTES = ' [DR]'.length + '-thumb.jpg'.length + ' (99)'.length;
/** 局名の上限（UTF-8のバイト数） */
const CHANNEL_MAX_BYTES = 40;
/** Windowsで作成できない名前 */
const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;

const bytes = (text: string): number => new TextEncoder().encode(text).length;

/**
 * 名前の1つの部分を整えて、上限に収める
 *
 * @param text 元の文字列
 * @param maxBytes UTF-8のバイト数の上限
 * @param empty 空になったときの名前
 * @returns 整えた名前
 */
const part = (text: string, maxBytes: number, empty: string): string =>
  sanitizeFileNamePart(truncateUtf8(sanitizeFileNamePart(text), maxBytes)) || empty;

/**
 * フォルダー名を整える。Windowsの予約名は先頭に`_`を付ける
 *
 * @param text 元の文字列
 * @param maxBytes UTF-8のバイト数の上限
 * @param empty 空になったときの名前
 * @returns 整えたフォルダー名
 */
function folder(text: string, maxBytes: number, empty: string): string {
  const name = part(text, maxBytes - 1, empty);
  return WINDOWS_RESERVED.test(name) ? `_${name}` : name;
}

/**
 * 書き出し先からの相対パスを作る。同じ名前がすでにあるときの番号は{@link withDuplicateNumber}で付ける。
 *
 * @param input フォルダーの形、シリーズ名（なければnull）、局名、番組名、番組の開始時刻、DR（放送画質）か
 * @returns `/`区切りの相対パス
 */
export function exportRelPath(input: {
  layout: ExportLayout;
  seriesName: string | null;
  channelName: string;
  programName: string;
  startAt: Date;
  broadcast: boolean;
}): string {
  const at = inJst(input.startAt);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}-${pad(at.getMinutes())}`;
  const channel = part(input.channelName, CHANNEL_MAX_BYTES, '局不明');
  const series =
    input.seriesName === null
      ? '単発の番組'
      : folder(input.seriesName, FILE_NAME_MAX_BYTES, '無題');
  const prefix = input.layout === 'channel' ? `${stamp} ` : `${stamp} ${channel} `;
  const name = part(
    input.programName,
    FILE_NAME_MAX_BYTES - bytes(prefix) - SUFFIX_RESERVE_BYTES,
    '無題',
  );
  const file = `${prefix}${name}${input.broadcast ? ' [DR]' : ''}.ts`;
  if (input.layout === 'flat') return file;
  if (input.layout === 'series') return `${series}/${file}`;
  return `${folder(input.channelName, CHANNEL_MAX_BYTES, '局不明')}/${series}/${file}`;
}

/**
 * 同じ名前のファイルがあるときの名前。拡張子の前に番号を付ける。
 *
 * @param relPath {@link exportRelPath}の結果
 * @param n 番号。1なら元のまま
 * @returns 番号を付けた相対パス
 */
export function withDuplicateNumber(relPath: string, n: number): string {
  return n <= 1 ? relPath : relPath.replace(/(\.[^./]*)$/, ` (${n})$1`);
}

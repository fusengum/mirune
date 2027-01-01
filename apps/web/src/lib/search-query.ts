/**
 * 検索語の扱い（副作用のない関数のみ）。
 *
 * 検索は`programs.search_text`（番組名・説明・詳しい内容をNFKC・小文字にしたもの。トリガーが作る）への部分一致なので、
 * 検索語も同じNFKC・小文字にそろえる。「ＮＨＫ」と「nhk」、全角の数字と半角の数字は同じものとして探せる。
 *
 * @module
 */
import { foldKana, parseExtended } from '@mirune/shared/domain';

/** 検索語の数の上限 */
export const MAX_TERMS = 5;
/** 検索語1つの長さの上限（文字数） */
export const MAX_TERM_LENGTH = 64;
/** 入力全体の長さの上限（文字数）。これより後ろは読まない */
export const MAX_QUERY_LENGTH = 200;

/**
 * 検索の比べ方にそろえる。NFKCにして小文字にする。
 *
 * @param text - 元の文字列
 * @returns そろえた文字列
 */
export function normalizeForSearch(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

/**
 * 入力を、空白（全角を含む）で区切った検索語にする。すべての語を含む番組が当たる（AND）。
 * 語はNFKC・小文字にそろえ、重複を省き、多すぎる語と長すぎる語は切る。
 *
 * @param raw - 入力（URLの問い合わせの値。配列なら先頭）
 * @returns 検索語
 */
export function parseSearchTerms(raw: string | string[] | undefined): string[] {
  const text = (Array.isArray(raw) ? raw[0] : raw) ?? '';
  const terms: string[] = [];
  for (const word of normalizeForSearch(text.slice(0, MAX_QUERY_LENGTH)).split(/\s+/u)) {
    const term = Array.from(word).slice(0, MAX_TERM_LENGTH).join('');
    if (term !== '' && !terms.includes(term)) terms.push(term);
    if (terms.length >= MAX_TERMS) break;
  }
  return terms;
}

/**
 * LIKEの特殊文字（`\`、`%`、`_`）を文字として扱う部分一致のパターンにする。
 *
 * @param term - 検索語
 * @returns LIKEのパターン
 */
export function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/gu, (c) => `\\${c}`)}%`;
}

/** 文字列の範囲 */
export interface TextRange {
  /** 範囲の最初の位置（UTF-16の位置） */
  start: number;
  /** 範囲の終わりの位置（含まない） */
  end: number;
}

/**
 * `text`（元の文字列）の中で、検索語に当たる範囲を返す。比べるときはNFKC・小文字にそろえるが、
 * 範囲は元の文字列の位置で返す（画面で元の文字を強調するため）。重なる範囲は1つにまとめる。
 * 小さいかなと大きいかなを同じとみなす（テロップの行。検索のSQLと同じ決まり）のは`fold`がtrueのとき。
 *
 * @param text - 元の文字列
 * @param terms - 検索語
 * @param fold - 小さいかなと大きいかなを同じとみなすか
 * @returns 当たった範囲。位置の順
 */
export function findMatchRanges(text: string, terms: readonly string[], fold = false): TextRange[] {
  if (terms.length === 0 || text === '') return [];
  // 1文字ずつ正規化し、正規化後の各文字が元のどこから来たかを持つ
  let normalized = '';
  const origin: { start: number; end: number }[] = [];
  let index = 0;
  for (const char of text) {
    const piece = fold ? foldKana(normalizeForSearch(char)) : normalizeForSearch(char);
    const span = { start: index, end: index + char.length };
    origin.push(...Array.from({ length: piece.length }, () => span));
    normalized += piece;
    index += char.length;
  }

  const found: TextRange[] = [];
  for (const rawTerm of terms) {
    const term = fold ? foldKana(rawTerm) : rawTerm;
    let from = 0;
    for (;;) {
      const at = normalized.indexOf(term, from);
      if (at < 0) break;
      const first = origin[at];
      const last = origin[at + term.length - 1];
      if (first !== undefined && last !== undefined)
        found.push({ start: first.start, end: last.end });
      from = at + Math.max(1, term.length);
    }
  }
  found.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextRange[] = [];
  for (const range of found) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/** 抜き出した文の1部分 */
export interface SnippetPart {
  text: string;
  /** 当たった語として強調するか */
  mark: boolean;
}

/**
 * 当たった場所のまわりを抜き出して、当たった語を強調する部分に分ける。当たりがなければnull。
 * 改行は空白にして1行にし、前後が切れたら「…」を付ける。
 *
 * @param text - 元の文字列
 * @param terms - 検索語
 * @param options - 抜き出し方。`before`は最初の当たりの前に残す文字数（既定24）、`max`は抜き出す文字数の上限（既定120）
 * @returns 強調の単位に分けた文。当たりがなければnull
 */
export function makeSnippet(
  text: string,
  terms: readonly string[],
  options: { before?: number; max?: number } = {},
): SnippetPart[] | null {
  const ranges = findMatchRanges(text, terms);
  const first = ranges[0];
  if (first === undefined) return null;
  const before = options.before ?? 24;
  const max = options.max ?? 120;

  let start = Math.max(0, first.start - before);
  // 代理対の途中で切らない
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(text.charAt(start))) start -= 1;
  const end = Math.min(text.length, start + max);
  const parts: SnippetPart[] = [];
  let cursor = start;
  const push = (from: number, to: number, mark: boolean) => {
    if (to <= from) return;
    parts.push({ text: text.slice(from, to).replace(/\s+/gu, ' '), mark });
  };
  for (const range of ranges) {
    if (range.start >= end) break;
    push(cursor, Math.min(range.start, end), false);
    push(Math.max(range.start, cursor), Math.min(range.end, end), true);
    cursor = Math.min(range.end, end);
  }
  push(cursor, end, false);

  if (start > 0) parts.unshift({ text: '…', mark: false });
  if (end < text.length) parts.push({ text: '…', mark: false });
  return parts;
}

/**
 * 詳しい内容（拡張形式）を、検索と抜き出しの対象になる1つの文章にする（見出しと本文を改行でつなぐ）。
 *
 * @param extended - 保存してある詳しい内容
 * @returns 1つの文章
 */
export function extendedText(extended: unknown): string {
  return parseExtended(extended)
    .map((section) =>
      section.heading === '' ? section.body : `${section.heading} ${section.body}`,
    )
    .join('\n');
}

/** 検索語が当たった項目：番組名・説明・詳しい内容 */
export type MatchField = 'name' | 'description' | 'extended';

/** 当たった項目の表示名（画面の「〜に一致」） */
export const matchFieldLabels: Record<MatchField, string> = {
  name: '番組名に一致',
  description: '説明に一致',
  extended: '詳しい内容に一致',
};

/**
 * 検索語が見つかった項目（番組名・説明・詳しい内容）を調べる。画面の「〜に一致」の表示に使う。
 *
 * @param input - 番組名・説明・詳しい内容
 * @param terms - 検索語
 * @returns 当たった項目
 */
export function matchedFields(
  input: { name: string; description: string | null; extended: unknown },
  terms: readonly string[],
): MatchField[] {
  const fields: MatchField[] = [];
  if (findMatchRanges(input.name, terms).length > 0) fields.push('name');
  if (findMatchRanges(input.description ?? '', terms).length > 0) fields.push('description');
  if (findMatchRanges(extendedText(input.extended), terms).length > 0) fields.push('extended');
  return fields;
}

/**
 * 文を、範囲（`findMatchRanges`の結果）で強調する部分に分ける。範囲がなければ文全体の1つ。
 *
 * @param text - 元の文字列
 * @param ranges - 強調する範囲。位置の順で重ならないもの
 * @returns 強調の単位に分けた文
 */
export function markParts(text: string, ranges: readonly TextRange[]): SnippetPart[] {
  const parts: SnippetPart[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) parts.push({ text: text.slice(cursor, range.start), mark: false });
    parts.push({ text: text.slice(range.start, range.end), mark: true });
    cursor = range.end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), mark: false });
  return parts;
}

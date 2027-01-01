/**
 * 字幕の単位（PESのペイロード）を、字幕文ごとの文字にする。
 *
 * 副作用のない部品。aribb24.jsの呼び方は、同じパッケージのts2assと同じ
 * （demuxIndependentPES → demuxDatagroup → tokenize → parse → regioner）。
 *
 * - 組（AとB）ごとの第1言語の字幕文のみ。字幕管理データは言語の一覧を読むだけ
 * - 画面の2行に分かれた語を探せるよう、改行と位置の指定は省いてつなぐ。色・大きさ・点滅は捨てる
 * - 外字（DRCS）は捨てる。ルビ（小さい文字の領域）は入れない
 * - 1つの字幕文が読めなければ、その文を捨てて続ける（failedに数える）
 *
 * @see docs/design/caption-search.md §2.4
 * @module
 */
import {
  ARIBB24JapaneseInitialParserState,
  ARIBB24JapaneseJIS8Tokenizer,
  ARIBB24Parser,
  demuxDatagroup,
  demuxIndependentPES,
  regionerForARIBB24ParsedToken,
  type ARIBB24CaptionManagement,
} from 'aribb24.js';
import type { CaptionUnit } from '@mirune/shared/playback';

/** 1つの字幕文の長さの上限（文字数。超えたら切る） */
export const MAX_LINE_CHARS = 500;
/** 送り直しとみなす間（同じ文が、この秒数以内にもう一度来たら1つにまとめる） */
const RESEND_WITHIN_SEC = 10;

/** 字幕文ごとの行 */
export interface CaptionText {
  /** 字幕文のPTS（秒。33ビットの折り返しは戻さない） */
  pts: number;
  /** 字幕の文 */
  text: string;
}

/** {@link captionTexts}の集計 */
export interface CaptionTextStats {
  /** 読んだ字幕文の数 */
  statements: number;
  /** そのうち、組Bの字幕文の数 */
  groupB: number;
  /** 文字にできなかった字幕文の数 */
  failed: number;
  /** 空になった（文字がない、外字やルビのみ）字幕文の数 */
  empty: number;
  /** 送り直しとしてまとめた数 */
  merged: number;
  /** 上限で切った字幕文の数 */
  truncated: number;
  /** 字幕文の中でルビとして外した領域の数 */
  rubyRegions: number;
}

const tokenizerOption = { usePUA: false } as const;

/**
 * 字幕文1つの文字を取り出す（ルビと外字を除く）
 *
 * @param statement 字幕文
 * @param language 言語のコード（ISO 639）
 * @param stats ルビの領域の数を足す集計
 * @returns 字幕文の文字
 */
function statementText(
  statement: Parameters<ARIBB24JapaneseJIS8Tokenizer['tokenize']>[0],
  language: string,
  stats: CaptionTextStats,
): string {
  const tokenizer = new ARIBB24JapaneseJIS8Tokenizer(tokenizerOption);
  const parser = new ARIBB24Parser(ARIBB24JapaneseInitialParserState);
  const tokens = parser.parse(tokenizer.tokenize(statement));
  const info = { association: 'ARIB', language } as const;
  const all = regionerForARIBB24ParsedToken(tokens, info, 'PRESERVE');
  const regions = regionerForARIBB24ParsedToken(tokens, info, 'IGNORE');
  stats.rubyRegions += all.length - regions.length;
  let out = '';
  for (const region of regions) {
    for (const span of region.spans) {
      for (const token of span.text) {
        if (token.tag === 'Character') out += token.character;
        else if (token.tag === 'Script') {
          if (token.sup.tag === 'Character') out += token.sup.character;
          if (token.sub.tag === 'Character') out += token.sub.character;
        }
      }
    }
  }
  return out;
}

/**
 * 時刻順の字幕の単位から、字幕文ごとの行を作る
 *
 * @param units 時刻順の字幕の単位（字幕管理データを含む）
 * @returns 字幕文ごとの行と、集計
 */
export function captionTexts(units: Iterable<CaptionUnit>): {
  lines: CaptionText[];
  stats: CaptionTextStats;
} {
  const stats: CaptionTextStats = {
    statements: 0,
    groupB: 0,
    failed: 0,
    empty: 0,
    merged: 0,
    truncated: 0,
    rubyRegions: 0,
  };
  const lines: CaptionText[] = [];
  // 字幕の組（AとB）ごとに管理データを持つ（CMの字幕が組Bに載る局がある）
  const managements = new Map<number, ARIBB24CaptionManagement>();
  for (const unit of units) {
    const pes = demuxIndependentPES(unit.payload);
    if (pes?.tag !== 'Caption') continue;
    let group: ReturnType<typeof demuxDatagroup>;
    try {
      group = demuxDatagroup(pes.data);
    } catch {
      stats.failed += 1;
      continue;
    }
    if (group === null) continue;
    if (group.tag === 'CaptionManagement') {
      managements.set(group.group, group);
      continue;
    }
    const management = managements.get(group.group);
    if (management === undefined) continue;
    // 組ごとの第1言語（言語番号の一番小さいもの）のみ
    const first = [...management.languages].sort((a, b) => a.lang - b.lang)[0];
    if (first?.lang !== group.lang || first.TCS !== 0) continue;
    stats.statements += 1;
    if (group.group === 1) stats.groupB += 1;
    let text: string;
    try {
      text = statementText(group, first.iso_639_language_code, stats);
    } catch {
      stats.failed += 1;
      continue;
    }
    text = text.trim();
    if (text === '') {
      stats.empty += 1;
      continue;
    }
    if (text.length > MAX_LINE_CHARS) {
      text = text.slice(0, MAX_LINE_CHARS);
      stats.truncated += 1;
    }
    const previous = lines[lines.length - 1];
    if (previous?.text === text && unit.pts - previous.pts <= RESEND_WITHIN_SEC) {
      stats.merged += 1;
      continue;
    }
    lines.push({ pts: unit.pts, text });
  }
  return { lines, stats };
}

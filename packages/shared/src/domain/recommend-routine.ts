/**
 * 毎日のニュースと通販の番組の判定。
 *
 * 個人設定の切り替えで、おすすめと「よく視聴するシリーズ」から外すために使う。副作用はない。
 *
 * @see docs/design/recommendations.md §14.3
 * @module
 */
import { type ProgramGenre, isShoppingProgram } from './cm-check-targets';

const NEWS_LV1 = 0x0;
const INFO_LV1 = 0x2;
/** ニュース／報道の中分類：定時・総合、天気、交通 */
const NEWS_ROUTINE_LV2: ReadonlySet<number> = new Set([0x0, 0x1, 0xa]);
/** 報道でも、この長さ未満は速報や市況の短い番組とみなす */
const NEWS_MIN_MS = 15 * 60_000;
const SHOPPING_NAME = /ショッピング|通販|ショップチャンネル|QVC|ジャパネット|買物情報|お買い物/u;

/**
 * 毎日のニュース・通販の番組か（経済・市況、特集・ドキュメント、報道特番などの15分以上の報道番組は含まない）
 *
 * @param program 判定する番組
 * @returns 毎日のニュース・通販の番組ならtrue
 */
export function isRoutineProgram(program: {
  genres: readonly ProgramGenre[];
  name: string;
  durationMs: number;
}): boolean {
  if (isShoppingProgram(program.genres)) return true;
  const first = program.genres[0];
  if (first?.lv1 === NEWS_LV1) {
    return (
      (first.lv2 !== undefined && NEWS_ROUTINE_LV2.has(first.lv2)) ||
      program.durationMs < NEWS_MIN_MS
    );
  }
  return (
    (first === undefined || first.lv1 === INFO_LV1) &&
    SHOPPING_NAME.test(program.name.normalize('NFKC'))
  );
}

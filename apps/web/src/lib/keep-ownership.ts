/**
 * 残した番組の持ち主の見え方を決める。画面に渡す形と文。
 *
 * DBは読まない（クライアントの部品も使う）。「残す」のマーカーと「残すのをやめる」は、自分が残したか、
 * 共通で残したかで決める。ほかの人だけが残した番組は、自分には残していない番組として見せ、詳細に一行を添える
 * （自動削除されない理由が分かるように）。
 *
 * @see docs/design/users.md §6
 * @module
 */

/** 番組を残している持ち主の状態 */
export interface KeepOwnership {
  /** 自分が残している */
  keptMine: boolean;
  /** 共通で残している（番組ごとのルールが自動で残した番組、人を消すときに移した番組） */
  keptCommon: boolean;
  /** 自分以外の人が残している（残した順。共通は含めない） */
  keptOthers: string[];
}

/** 誰も残していない状態 */
export const NO_KEEP_OWNERSHIP: KeepOwnership = {
  keptMine: false,
  keptCommon: false,
  keptOthers: [],
};

/**
 * 「削除対象外」「共通」のマーカーを出す番組か（自分が残したか、共通で残した）を判定する。
 *
 * @param o 番組の持ち主の状態
 * @returns マーカーを出す番組ならtrue
 */
export const isKept = (o: KeepOwnership): boolean => o.keptMine || o.keptCommon;

/**
 * `KeepButton`に渡す、持ち主の状態を作る。
 *
 * @param o 番組の持ち主の状態
 * @returns `KeepButton`のprops
 */
export const keepButtonProps = (o: KeepOwnership) => ({
  kept: o.keptMine,
  common: o.keptCommon,
  othersKept: o.keptOthers.length > 0,
});

/**
 * ほかの人が残している番組の詳細の一行を作る。3人以上は「はるかさんほか2人」。
 *
 * @param names ほかの人の名前（残した順）
 * @returns 詳細の一行。ほかの人がいなければnull
 */
export function keptOthersText(names: readonly string[]): string | null {
  if (names.length === 0) return null;
  const who =
    names.length <= 2
      ? names.map((n) => `${n}さん`).join('、')
      : `${names[0]}さんほか${names.length - 1}人`;
  return `${who}が残しています。自動削除されません。`;
}

/** 共通で残した番組のバッジ。番組表の狭いセルでもそのまま出す */
export const KEPT_COMMON_BADGE = '共通';
/** 共通で残した番組のバッジのtitle属性 */
export const KEPT_COMMON_TITLE = '共通の残した番組';

/**
 * イマーシブの番組の詳細の、行き先と名前の決まり。副作用なし。
 *
 * 詳細は`/programs/<番組の番号>?via=<来た画面>`。来た画面は、上のメニューのハイライトと、再生の記録の入口に使う。
 *
 * @see docs/design/immersive-mode.md §3.6
 * @module
 */

/** 詳細を開いた画面（再生の記録の入口`WatchEntry`の一部と同じ名前） */
export const detailVias = ['home', 'recommend', 'guide', 'search', 'programs', 'series'] as const;
/** 詳細を開いた画面の名前（`detailVias`のどれか） */
export type DetailVia = (typeof detailVias)[number];

/**
 * URLの`via`を読む
 *
 * @param value URLの`via`の値
 * @returns 詳細を開いた画面。知らない値・なしは録画一覧（`programs`）
 */
export function parseDetailVia(value: string | string[] | undefined): DetailVia {
  const one = Array.isArray(value) ? value[0] : value;
  return detailVias.find((via) => via === one) ?? 'programs';
}

/**
 * 詳細への行き先
 *
 * @param programId 番組の番号
 * @param via 詳細を開く画面
 * @returns 詳細のパス（`via`を付ける）
 */
export const detailHref = (programId: number, via: DetailVia): string =>
  `/programs/${programId}?via=${via}`;

/** 上のメニューでハイライトする項目（AppShellのactive） */
export type DetailNav = 'home' | 'guide' | 'search' | 'programs';
const detailNavs: readonly DetailNav[] = ['home', 'guide', 'search', 'programs'];

/**
 * 来た画面から、上のメニューでハイライトする項目を決める。同じシリーズの回へ移った（`series`）ときは、最初に開いた画面の
 * 項目（URLの`nav`）を引き継ぐ
 *
 * @param via 詳細を開いた画面
 * @param nav 最初に開いた画面の項目（URLの`nav`）。なければnull
 * @returns ハイライトする項目。決まらなければ録画一覧（`programs`）
 */
export function detailNavActive(via: DetailVia, nav: DetailNav | null = null): DetailNav {
  if (via === 'home' || via === 'recommend') return 'home';
  if (via === 'guide' || via === 'search') return via;
  if (via === 'series' && nav !== null) return nav;
  return 'programs';
}

/**
 * URLの`nav`を読む
 *
 * @param value URLの`nav`の値
 * @returns 上のメニューの項目。知らない値・なしはnull
 */
export function parseDetailNav(value: string | string[] | undefined): DetailNav | null {
  const one = Array.isArray(value) ? value[0] : value;
  return detailNavs.find((nav) => nav === one) ?? null;
}

/**
 * 詳細の窓の中から、同じシリーズの回へ移る行き先。最初に開いた画面のメニューのハイライトを`nav`で引き継ぐ
 *
 * @param programId 移る先の番組の番号
 * @param nav 最初に開いた画面の項目
 * @returns 詳細のパス（`via=series`と`nav`を付ける）
 */
export const seriesEpisodeHref = (programId: number, nav: DetailNav): string =>
  `${detailHref(programId, 'series')}&nav=${nav}`;

/**
 * 再生画面への行き先。番組表から来たときは、戻るリンクも番組表にする
 *
 * @param mediaId 再生する映像の番号
 * @param via 再生へ進む前の画面
 * @param restart 続きではなく最初から再生する（`t=0`を付ける）
 * @returns 再生画面のパス
 */
export const detailWatchHref = (mediaId: number, via: DetailVia, restart = false): string =>
  `/watch/${mediaId}?via=${via}${via === 'guide' ? '&from=guide' : ''}${restart ? '&t=0' : ''}`;

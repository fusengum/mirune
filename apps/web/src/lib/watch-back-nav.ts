/**
 * 再生画面の戻る先を、来た画面から決める部分（副作用なし）。
 *
 * クライアントが画面の移動を覚え（`NavTracker`）、ここで「戻る先の名前・href・上のメニューの強調」に直す。
 * dbを読み込まない（クライアントの部品から使うため）。
 *
 * @module
 */
import { ALWAYS_KEEP_LIST_TITLE } from './series-messages';

/** 再生画面の戻る先 */
export interface BackPathTarget {
  /** 戻る先のURL（パスと検索語） */
  href: string;
  /** 戻るリンクに出す名前 */
  label: string;
  /** 上のメニューで強調する項目（AppShellのactive） */
  active: string;
}

/** 画面の移動の記録（タブごと。sessionStorage） */
export interface NavState {
  /** 再生画面より前の最後の画面（パスと検索語） */
  origin: string | null;
  /** 今の画面のパス（検索語だけが変わったときを見分ける） */
  path: string | null;
  /** 今の再生画面が、別の再生画面から移ってきたか（次の回など） */
  fromWatch: boolean;
}

/** 画面の移動の記録を入れるsessionStorageのキー */
export const NAV_STORAGE_KEY = 'mirune.nav';
/** サーバーが再生画面の戻る先を最初から描くためのコピー（戻る先の判断はsessionStorageが正） */
export const NAV_COOKIE = 'mirune-nav-origin';

/**
 * 再生画面のパスか
 *
 * @param path パス
 * @returns 再生画面なら`true`
 */
export const isWatchPath = (path: string): boolean => path.startsWith('/watch/');

/**
 * 画面を移ったときの記録の更新
 *
 * @param prev 今までの記録
 * @param pathname 移った先のパス
 * @param url 移った先のパスと検索語
 * @returns 新しい記録
 */
export function recordNav(prev: NavState | null, pathname: string, url: string): NavState {
  if (!isWatchPath(pathname)) return { origin: url, path: pathname, fromWatch: false };
  const before = prev ?? { origin: null, path: null, fromWatch: false };
  const fromWatch =
    before.fromWatch ||
    (before.path !== null && isWatchPath(before.path) && before.path !== pathname);
  return { origin: before.origin, path: pathname, fromWatch };
}

/**
 * 画面のURLから戻る先の名前を決める
 *
 * @param url 画面のパスと検索語
 * @returns 戻る先。対応のない画面は`null`（番組表／キャプチャ／録画一覧の既定に任せる）
 */
export function describeBackPath(url: string): BackPathTarget | null {
  const path = url.split(/[?#]/)[0] ?? '';
  const make = (label: string, active: string): BackPathTarget => ({ href: url, label, active });
  if (path === '/') return make('ホーム', 'home');
  if (path === '/guide') return make('番組表', 'guide');
  if (path === '/programs') return make('録画一覧', 'programs');
  if (/^\/programs\/\d+$/.test(path)) return make('番組の詳細', 'programs');
  if (path === '/search') return make('検索', 'search');
  if (path === '/recommendations' || path.startsWith('/recommendations/')) {
    return make('おすすめ', 'home');
  }
  if (path === '/reservations' || path.startsWith('/reservations/')) {
    return make('予約', 'reservations');
  }
  if (path === '/captures') return make('キャプチャ', 'captures');
  if (path === '/series') return make(ALWAYS_KEEP_LIST_TITLE, 'programs');
  return null;
}

/**
 * 記録から戻り方を決める。`back`は`router.back()`（番組の詳細のカードやスクロール位置が戻る）、
 * `go`は覚えた画面へ移る（別の再生画面から移ったあと）。分からないときはnull
 *
 * @param state 画面の移動の記録
 * @returns 戻り方と戻る先。分からなければ`null`
 */
export function resolveWatchBack(
  state: NavState | null,
): { kind: 'back' | 'go'; target: BackPathTarget } | null {
  const origin = state?.origin ?? null;
  if (state === null || origin === null) return null;
  const target = describeBackPath(origin);
  return target === null ? null : { kind: state.fromWatch ? 'go' : 'back', target };
}

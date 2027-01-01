/**
 * 画面上部のメニューと、スマホの下のタブの項目（副作用なし）。
 *
 * PCの上のメニューは`navItems`の全部を並べる。スマホの下のタブは5つで、
 * 先頭の4つ（`TAB_COUNT`）のあとに「その他」を置き、残りの行き先と「全録の状態」を下からのシートに入れる。
 * 画面を足すときは`navItems`に1行足す（並びは表示の順）。5つめ以降は、スマホでは「その他」のシートに入る。
 *
 * イマーシブの上のメニュー（PC）はホーム・番組表・録画一覧の3つで、検索は右の虫めがね。
 * ほかの行き先は、右のユーザーの丸のメニュー（PC）と、スマホの「その他」のシートに入れる。
 *
 * @see docs/design/immersive-mode.md §13.2
 * @module
 */

import { IMMERSIVE_MODE_LABEL } from '../lib/display-mode';

/** メニューの1項目 */
export interface NavItem {
  /** 項目の識別子。`AppShell`の`active`と比べて、いまの画面を強調する */
  id: string;
  /** 画面に出す名前 */
  label: string;
  /** 行き先のパス */
  href: string;
  /** 24x24の線画のpath */
  iconPath: string;
}

/** 上のメニュー（PC）に並べる項目。並びは表示の順 */
export const navItems: readonly NavItem[] = [
  {
    id: 'home',
    label: 'ホーム',
    href: '/',
    iconPath: 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
  },
  {
    id: 'guide',
    label: '番組表',
    href: '/guide',
    iconPath:
      'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 9h18M8 4v16',
  },
  {
    id: 'programs',
    label: '録画一覧',
    href: '/programs',
    iconPath: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  },
  {
    id: 'search',
    label: '検索',
    href: '/search',
    iconPath: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
  },
  {
    id: 'reservations',
    label: '予約',
    href: '/reservations',
    // 時計のアイコン（予約の時刻）
    iconPath: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
  },
  {
    id: 'captures',
    label: 'キャプチャ',
    href: '/captures',
    // カメラ（本体と、レンズの円）
    iconPath:
      'M4 8h3l1.5-2.5h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1zM12 10a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z',
  },
  {
    id: 'settings',
    label: '設定',
    href: '/settings',
    iconPath:
      'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  },
];

/** スマホの下のタブにそのまま出す数（ホーム、番組表、録画一覧、検索）。5つめは「その他」 */
const TAB_COUNT = 4;

/** スマホの下のタブ（「その他」を除く） */
export const tabItems: readonly NavItem[] = navItems.slice(0, TAB_COUNT);

/** 右端のタブ（今のユーザー）の絵のpath。ユーザーを決められないときに使う（24x24の線画） */
export const USER_TAB_ICON_PATH =
  'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z';

/**
 * 「その他」のシートの行。タブに出さないメニューの項目（予約、設定）と、全録の状態。
 * 全録の状態は上のメニューにない（設定の目次の中）が、スマホでは2回で開けるようにここに置く
 */
export const moreItems: readonly NavItem[] = [
  ...navItems.slice(TAB_COUNT),
  {
    id: 'status',
    label: '全録の状態',
    href: '/status',
    // 波形
    iconPath: 'M3 12h4l3-8 4 16 3-8h4',
  },
];

/**
 * いまの場所（URLのパス）が、その行の画面かどうか。`/settings`は`/settings/...`も含む。
 *
 * @param item 「その他」のシートの行
 * @param pathname いまのURLのパス
 * @returns その行の画面を開いているときtrue
 */
export function isMoreItemCurrent(item: NavItem, pathname: string): boolean {
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

/**
 * 右端のユーザーのタブを、選んでいる状態にするか。
 *
 * @param active `AppShell`に渡す、いま開いている画面の識別子（個人設定は`user`）
 * @returns 個人設定か、「その他」のシートの項目の画面を開いているときtrue
 */
export function isMoreTabActive(active: string): boolean {
  return active === 'user' || navItems.slice(TAB_COUNT).some((item) => item.id === active);
}

const IMMERSIVE_TOP_IDS = ['home', 'guide', 'programs'];

/** イマーシブの上のメニュー（PC）の項目 */
export const immersiveTopItems: readonly NavItem[] = navItems.filter((item) =>
  IMMERSIVE_TOP_IDS.includes(item.id),
);

const byId = (id: string): NavItem => {
  const item = [...navItems, ...moreItems].find((candidate) => candidate.id === id);
  if (item === undefined) throw new Error(`nav item not found: ${id}`);
  return item;
};

/** ユーザーのメニューと「その他」のシートの行（上のメニューにない項目。「ユーザーを変更する」と「通常の表示に変更する」は別に足す） */
export const immersiveMenuItems: readonly NavItem[] = [
  { ...byId('reservations'), label: '予約一覧' },
  {
    id: 'keywords',
    label: '気になるキーワード',
    href: '/recommendations/keywords',
    // ふきだし
    iconPath: 'M21 12a8 8 0 0 1-11.5 7.2L4 20l1-4.2A8 8 0 1 1 21 12z',
  },
  byId('captures'),
  byId('status'),
  byId('settings'),
];

/** 通常の表示へ戻す行の名前 */
export const IMMERSIVE_EXIT_LABEL = '通常の表示に変更する';
/** 通常の表示へ戻す行の行き先（cookieを書いてホームへ移るルート。リンクの先読みで切り替わらないよう、ふつうの`<a>`で出す） */
export const IMMERSIVE_EXIT_HREF = '/display/normal';
/** 通常の表示からイマーシブへ移る行の名前 */
export const IMMERSIVE_ENTER_LABEL = `${IMMERSIVE_MODE_LABEL}の表示に変更する`;
/** 通常の表示からイマーシブへ移る行の行き先（上と同じく、ふつうの`<a>`で出す） */
export const IMMERSIVE_ENTER_HREF = '/display/immersive';

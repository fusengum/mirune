/**
 * PWA（インストールできるアプリ）の取り決め。
 * 色は styles/tokens.css の値（pwa.test.tsが食い違いを見張る）。アイコンの絵とマニフェストが同じ値を使う。
 *
 * @see docs/design/pwa.md
 * @module
 */

/** アプリ名 */
export const APP_NAME = 'Mirune';
/** マニフェストに載せるアプリの説明 */
export const APP_DESCRIPTION = '全録した番組をブラウザで視聴する';

/** `--color-action`（操作の青）。アイコンの背景の色 */
export const ICON_BACKGROUND = '#2563eb';
/** `--color-on-action`（青の上の白）。アイコンの絵の色 */
export const ICON_FOREGROUND = '#ffffff';
/** `--color-focus`（今の時刻の線の黄）。アイコンの真ん中のバーの上の四角の色 */
export const ICON_ACCENT = '#e0a800';
/** 白を75 %で青に重ねた色（不透明の値にして、PNG・SVG・WPFで同じに見せる）。アイコンの真ん中のバーの色 */
export const ICON_SOFT = '#c9d8fa';
/**
 * アイコンの絵：番組表の3本のバーで組んだM。真ん中のバーは低く、上に黄の四角を置く。
 * 512のグリッドの座標。バーの角は中心から一辺の約35 %の内側に収まり、maskableの安全領域（中心から40 %）に入る。
 * app/icon.svg とWindowsのインストーラー（deploy/windows/gui.ps1）も同じ値で描く（pwa.test.tsがicon.svgを見張る）
 */
export const ICON_GRID = 512;
/** バーの角の半径（`ICON_GRID`のグリッドの座標） */
export const ICON_BAR_RADIUS = 22;
/** アイコンのバー（`ICON_GRID`のグリッドの座標。`fill`は塗る色） */
export const ICON_BARS = [
  { x: 118, y: 140, width: 76, height: 232, fill: ICON_FOREGROUND },
  { x: 218, y: 218, width: 76, height: 154, fill: ICON_SOFT },
  { x: 318, y: 140, width: 76, height: 232, fill: ICON_FOREGROUND },
  { x: 218, y: 140, width: 76, height: 56, fill: ICON_ACCENT },
] as const;
/** 角を丸めた絵（any）の角の半径。一辺の約22 % */
export const ICON_CORNER = 113;

/** `--color-bg`。起動中の画面（スプラッシュ）の背景 */
export const SPLASH_BACKGROUND = '#eef1f5';
/** `--color-surface`。ヘッダーの色に合わせる（ブラウザの枠・ステータスバーの色） */
export const THEME_COLOR = '#ffffff';

/** アイコンの種類。`/icons/<ファイル名>`で配る（app/icons/[file]/route.tsx） */
export interface IconSpec {
  /** ファイル名 */
  file: string;
  /** 一辺の大きさ（px） */
  size: number;
  /** any＝角を丸めた絵（透明な角あり）。maskable＝端まで塗る（OSが丸や角丸に切り抜く）。apple＝端まで塗る（iOSが角を丸める。透明は黒くなる） */
  kind: 'any' | 'maskable' | 'apple';
}

/** 配るアイコンの一覧 */
export const ICONS: readonly IconSpec[] = [
  { file: 'icon-192.png', size: 192, kind: 'any' },
  { file: 'icon-512.png', size: 512, kind: 'any' },
  { file: 'icon-maskable-512.png', size: 512, kind: 'maskable' },
  { file: 'apple-touch-icon.png', size: 180, kind: 'apple' },
];

/** 長押しのメニューなどに出す、よく使う画面 */
export const SHORTCUTS = [
  { name: '番組表', url: '/guide' },
  { name: '録画一覧', url: '/programs' },
  { name: '検索', url: '/search' },
] as const;

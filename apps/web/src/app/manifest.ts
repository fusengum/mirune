/**
 * `GET /manifest.webmanifest`。Webアプリのマニフェスト。
 *
 * 呼び出せる人：LAN・Tailscaleから開ける誰でも。利用者の情報は含まない。
 *
 * @module
 */
import type { MetadataRoute } from 'next';
import {
  APP_DESCRIPTION,
  APP_NAME,
  ICONS,
  SHORTCUTS,
  SPLASH_BACKGROUND,
  THEME_COLOR,
} from '../lib/pwa';
import { appLaunchUrl } from '../lib/immersive-intro';

/**
 * Webアプリのマニフェスト（`/manifest.webmanifest`）。利用者の情報は含まないので、ログインの確認はしない
 *
 * @returns アプリの名前、起動のURL、アイコン、ショートカットを持つマニフェスト
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: APP_NAME,
    short_name: APP_NAME,
    description: APP_DESCRIPTION,
    lang: 'ja',
    // 起動のマーカー付き（起動のたびに始まりの演出を出す。lib/immersive-intro.ts）
    start_url: appLaunchUrl('/'),
    scope: '/',
    display: 'standalone',
    background_color: SPLASH_BACKGROUND,
    theme_color: THEME_COLOR,
    categories: ['entertainment', 'video'],
    icons: ICONS.filter((icon) => icon.kind !== 'apple').map((icon) => ({
      src: `/icons/${icon.file}`,
      sizes: `${icon.size}x${icon.size}`,
      type: 'image/png',
      purpose: icon.kind === 'maskable' ? ('maskable' as const) : ('any' as const),
    })),
    shortcuts: SHORTCUTS.map((shortcut) => ({
      name: shortcut.name,
      url: appLaunchUrl(shortcut.url),
    })),
  };
}

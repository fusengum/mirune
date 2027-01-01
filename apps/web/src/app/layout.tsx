/**
 * すべての画面の共通のレイアウト。画面の表示（通常・イマーシブ）をcookieから読んで描き、重なる窓（`@modal`）、Service Worker、更新の確認を置く。
 *
 * @module
 */
import type { Metadata, Viewport } from 'next';
import { cookies } from 'next/headers';
import { type ReactNode, Suspense } from 'react';
import { NavProgress } from '../components/NavProgress';
import { NavTracker } from '../components/NavTracker';
import { ImmersiveIntro } from '../components/immersive/ImmersiveIntro';
import { PageTransition } from '../components/PageTransition';
import { AppUpdateWatcher } from '../components/AppUpdateWatcher';
import { ServiceWorkerRegister } from '../components/ServiceWorkerRegister';
import { ViewerRequiredGuard } from '../components/viewers/ViewerRequiredGuard';
import { getDisplayMode } from '../lib/display-mode-server';
import { IMMERSIVE_INTRO_COOKIE } from '../lib/immersive-intro';
import { APP_DESCRIPTION, APP_NAME, THEME_COLOR } from '../lib/pwa';
import '../styles/tokens.css';
import '../styles/tailwind.css';
import '../styles/base.css';
import '../styles/motion.css';

export const metadata: Metadata = {
  title: { default: APP_NAME, template: `%s - ${APP_NAME}` },
  description: APP_DESCRIPTION,
  applicationName: APP_NAME,
  // iPhoneのホーム画面に追加したときの見た目。ステータスバーは白地に黒（ライトテーマのヘッダーと同じ）
  appleWebApp: { capable: true, title: APP_NAME, statusBarStyle: 'default' },
  formatDetection: { telephone: false },
  icons: {
    icon: { url: '/icon.svg', type: 'image/svg+xml' },
    apple: '/icons/apple-touch-icon.png',
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: THEME_COLOR,
};

/** 共通のレイアウト。`children`が画面、`modal`が画面の上に重なる窓 */
export default async function RootLayout({
  children,
  modal,
}: {
  /** 画面の中身 */
  children: ReactNode;
  /** 画面の上に重なる窓（並行ルート`@modal`）の中身 */
  modal: ReactNode;
}) {
  // 画面の表示（通常／イマーシブ）はcookieに覚えてあるので、最初からその見た目で描く（切り替えのちらつきがない）
  const mode = await getDisplayMode();
  // 始まりの演出は、表示の種類によらず、ブラウザで開いた最初の1回だけ（サーバーが描くかどうかを決める）
  const seen = (await cookies()).get(IMMERSIVE_INTRO_COOKIE) !== undefined;
  return (
    <html lang="ja" {...(mode === 'normal' ? {} : { 'data-mode': mode })}>
      <body>
        <ImmersiveIntro offer={!seen} />
        <PageTransition>{children}</PageTransition>
        {/* 画面の上に重なる窓（番組の詳細。app/@modal）。画面の切り替えのフェードには入れない */}
        {modal}
        <ServiceWorkerRegister />
        {/* 新しいバージョンが配備されたら、戻ってきたときか次の移動で読み込み直す */}
        <AppUpdateWatcher />
        {/* 再生画面の戻る先のため、画面の移動を覚える */}
        <Suspense fallback={null}>
          <NavTracker />
        </Suspense>
        {/* 画面の移動中の細い線 */}
        <Suspense fallback={null}>
          <NavProgress />
        </Suspense>
        <ViewerRequiredGuard />
      </body>
    </html>
  );
}

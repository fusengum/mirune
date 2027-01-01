/**
 * Service Workerの登録（画面には何も出さない）。全画面のレイアウトで使用する。
 *
 * @module
 */
'use client';

import { useEffect } from 'react';

/**
 * Service Workerを登録する（画面には何も出さない）。開発サーバーでは登録しない：画面の殻をキャッシュするので、
 * 作りかけのスクリプトが古いまま残ってしまう。
 */
export function ServiceWorkerRegister() {
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production' || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  }, []);
  return null;
}

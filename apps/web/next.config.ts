import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

// ビルドの印。開いたままの画面（PWA）が、新しいバージョンの配備に気付いて読み込み直すのに使う（lib/app-update.ts）。
// ビルドの子のプロセスが設定を読み直しても同じ値になるよう、環境変数に入れて引き継がせる（NEXT_PUBLIC_は画面にも埋め込まれる）
process.env.NEXT_PUBLIC_MIRUNE_BUILD ??= Date.now().toString(36);

const config: NextConfig = {
  // Dockerイメージにはstandaloneの出力だけを入れる
  output: 'standalone',
  // モノレポのrootから依存をたどる（@mirune/shared を含める）
  outputFileTracingRoot: fileURLToPath(new URL('../..', import.meta.url)),
  // @mirune/shared はTypeScriptのまま配るので、Next.jsに変換させる
  transpilePackages: ['@mirune/shared'],
  poweredByHeader: false,
  experimental: {
    // proxy.tsを通る要求の本文の上限（既定10MB）。字幕の字体のファイル（1本32MBまで、3本まで。
    // api/settings/caption-fonts のBODY_MAX_BYTES）を送れるようにする
    proxyClientMaxBodySize: '101mb',
  },
  // 画像の最適化（/_next/image）は使わない。使うと、サムネイルのAPIをProxyの守りを通さず取り出す道になりうる
  // （docs/design/plain-server.md §8）
  images: { unoptimized: true },
  // `next dev`がAGENTS.mdを書き足さないようにする
  agentRules: false,
  // ほかのサイトの枠（iframe）の中に表示させない（クリックジャッキングを防ぐ）。応答の種類の推測と、
  // ほかのサイトへのURLの送信もさせない。CSPは枠の指定のみ
  headers: () =>
    Promise.resolve([
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'same-origin' },
        ],
      },
    ]),
  // 前のURLのブックマークを開けるよう移す
  redirects: () =>
    Promise.resolve([
      { source: '/settings/converting', destination: '/settings/processing', permanent: true },
      // ユーザーごとの設定は右上のユーザーのメニューの「個人設定」、ユーザーの追加・削除は「ユーザーの管理」にある
      { source: '/settings/me', destination: '/user', permanent: true },
      { source: '/settings/viewers', destination: '/settings/users', permanent: true },
      // 保存先は、自動削除とバックアップと一緒の画面にある
      { source: '/settings/retention', destination: '/settings/storage', permanent: true },
      { source: '/settings/tuners', destination: '/settings/machines', permanent: true },
    ]),
};

export default config;

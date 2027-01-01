import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'worker',
    include: ['src/**/*.test.ts'],
    // 外部コマンドの代わりに本物のプロセス（testing/fake-bin、nodeの起動）を1回の試験で何本も起こす試験が多い。
    // 普段は0.2秒ほどだが、CIのランナーが混むと数十倍かかり、既定の5秒では時間切れで落ちる（時間を偽装できない）。
    // 結合試験（test:integration）と同じ30秒にそろえる。
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // 結合テストを流すときだけ、Postgres・Redisのコンテナを1組起こして使い回す
    globalSetup: ['../../packages/shared/src/testing/global-setup.ts'],
  },
});

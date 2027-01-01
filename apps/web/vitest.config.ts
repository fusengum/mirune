import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'web',
    include: ['src/**/*.test.ts'],
    // 結合テストを流すときだけ、Postgres・Redisのコンテナを1組起こして使い回す
    globalSetup: ['../../packages/shared/src/testing/global-setup.ts'],
  },
});

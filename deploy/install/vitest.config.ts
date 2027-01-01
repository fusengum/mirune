import { defineConfig } from 'vitest/config';

// 1回の試験でインストーラー（bash）を何度も起こすので遅く、CIのランナーが混むとさらに延びる。そのため60秒にする。
export default defineConfig({
  test: { name: 'installer', include: ['*.test.ts'], testTimeout: 60_000, hookTimeout: 60_000 },
});

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { name: 'update-script', include: ['*.test.ts'], testTimeout: 30_000, hookTimeout: 30_000 },
});

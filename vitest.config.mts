import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      'packages/*',
      'apps/*',
      'deploy/mirakc',
      'deploy/update',
      'deploy/install',
      'deploy/reset',
      'scripts',
    ],
  },
});

// @mirune/shared のTypeScriptごと1ファイルにまとめる（イメージにはnodeと dist/main.mjs だけ入れる）。
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));

await rm(`${root}dist`, { recursive: true, force: true });
await build({
  entryPoints: {
    main: `${root}src/main.ts`,
    mirune: `${root}src/cli/main.ts`,
    // 書き出し先に触る子プロセス（adapters/export-target.tsが起動する）
    'export-child': `${root}src/adapters/export-child.ts`,
  },
  outdir: `${root}dist`,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  logLevel: 'info',
});

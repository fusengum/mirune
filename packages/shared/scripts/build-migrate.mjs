// db-migrate用に、マイグレーション実行と初期値投入を1ファイルにまとめる。
// 出力は dist/migrate/（migrate.mjsとmigrations/）。
import { cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = `${root}dist/migrate`;

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await build({
  entryPoints: [`${root}src/db/cli/migrate.ts`],
  outfile: `${out}/migrate.mjs`,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  logLevel: 'info',
});
await cp(`${root}src/db/migrations`, `${out}/migrations`, { recursive: true });

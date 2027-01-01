import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * 何も設定しなくても全録と変換は動作する（docs/design/convert-rules.md §0.1）。
 * 初期設定ウィザードとホームには、ルールも変換の設定の値の編集も出さない。
 */

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

const FORBIDDEN = /QualityRulesForm|ProfilesSection|rules-messages|settings\/rules|settings-rules/;

describe('ルールと変換の設定の編集は、必須の設定の流れに出さない', () => {
  it('初期設定ウィザードの部品と画面は、ルールにも変換の設定の編集にも触れない', () => {
    const files = [
      ...filesUnder(join(SRC, 'components', 'setup')),
      ...filesUnder(join(SRC, 'app', 'setup')),
    ].filter((file) => /\.tsx?$/.test(file));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(FORBIDDEN);
    }
  });

  it('ホームと番組の画面は、ルールへのリンクを持たない', () => {
    const files = [
      join(SRC, 'app', 'page.tsx'),
      ...filesUnder(join(SRC, 'app', 'programs')),
      ...filesUnder(join(SRC, 'app', 'guide')),
    ].filter((file) => /\.tsx?$/.test(file));
    for (const file of files) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(FORBIDDEN);
    }
  });
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { changelogSection, loadInstalledNotes } from './installed-notes';

/* インストール済みのバージョンの変更の内容（docs/design/release-update.md §7.6） */

const CHANGELOG = `# 変更の記録

## v0.12.10（2027-01-02、ベータ版）

十の版です。

## v0.12.1（2026-12-31、ベータ版）

一の版です。

### 修正

- 直しました。

## v0.12.0（2026-12-30）

`;

describe('changelogSection', () => {
  it('見出しから次の見出しの前までを返す。v0.12.1がv0.12.10に一致しない', () => {
    expect(changelogSection(CHANGELOG, '0.12.1')).toBe(
      '一の版です。\n\n### 修正\n\n- 直しました。',
    );
    expect(changelogSection(CHANGELOG, '0.12.10')).toBe('十の版です。');
  });

  it('節がないか、本文が空ならnull', () => {
    expect(changelogSection(CHANGELOG, '0.11.0')).toBeNull();
    expect(changelogSection(CHANGELOG, '0.12.0')).toBeNull();
  });
});

describe('loadInstalledNotes', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('先に見つかったファイルから読む。ファイルもバージョンもなければnull', async () => {
    dir = mkdtempSync(join(tmpdir(), 'notes-'));
    const file = join(dir, 'CHANGELOG.md');
    writeFileSync(file, CHANGELOG);
    expect(await loadInstalledNotes('0.12.10', [join(dir, 'none.md'), file])).toBe('十の版です。');
    expect(await loadInstalledNotes(null, [file])).toBeNull();
    expect(await loadInstalledNotes('0.12.10', [join(dir, 'none.md')])).toBeNull();
  });
});

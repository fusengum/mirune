import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseThirdPartyLicenses } from './third-party-licenses';

const LINE = '='.repeat(80);
const SUB = '-'.repeat(80);

describe('第三者のライセンスの文書の読み取り', () => {
  it('先頭の説明を除き、パッケージごとに名前・バージョン・ライセンス・全文に分ける', () => {
    const raw = [
      '説明の文',
      '',
      LINE,
      '@scope/pkg 1.2.3',
      'ライセンス: MIT',
      '配布元: https://example.com',
      SUB,
      'MIT License',
      '',
      'Copyright (c) A',
      '',
      LINE,
      'plain 0.1.0',
      'ライセンス: Apache-2.0',
      SUB,
      'Apache text',
      '',
    ].join('\n');
    expect(parseThirdPartyLicenses(raw)).toEqual([
      {
        name: '@scope/pkg',
        version: '1.2.3',
        license: 'MIT',
        text: 'MIT License\n\nCopyright (c) A',
      },
      { name: 'plain', version: '0.1.0', license: 'Apache-2.0', text: 'Apache text' },
    ]);
  });

  it('作った文書の全項目を読み取れる', () => {
    const raw = readFileSync(
      new URL('../../../../THIRD_PARTY_LICENSES.txt', import.meta.url),
      'utf8',
    );
    const entries = parseThirdPartyLicenses(raw);
    expect(entries.length).toBe(raw.split('\n').filter((l) => l === LINE).length);
    expect(entries.every((e) => e.name !== '' && e.version !== '' && e.license !== '')).toBe(true);
    expect(entries.some((e) => e.name === 'next' && e.text.includes('MIT'))).toBe(true);
  });
});

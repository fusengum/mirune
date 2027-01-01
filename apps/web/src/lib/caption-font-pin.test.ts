import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * 字幕の字体は、リポジトリに置かず、固定したURLとSHA-256で取得する。取得の手順は2つある
 * （開発：apps/web/scripts/caption-font/fetch.mjs、イメージ：deploy/web/Dockerfile）。2つが同じものを指すことを確かめる。
 */
const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../../${path}`, import.meta.url)), 'utf8');

const fetchScript = read('apps/web/scripts/caption-font/fetch.mjs');
const dockerfile = read('deploy/web/Dockerfile');
const requirements = read('apps/web/scripts/caption-font/requirements.txt');

describe('字幕の字体の固定', () => {
  it('取得元は、commitで固定したURLとSHA-256で、開発とイメージで同じ', () => {
    const url = /TTF_URL =\s*'(https:\/\/raw\.githubusercontent\.com\/[^']+)'/.exec(
      fetchScript,
    )?.[1];
    const sha = /TTF_SHA256 = '([0-9a-f]{64})'/.exec(fetchScript)?.[1];
    expect(url).toMatch(/\/[0-9a-f]{40}\//);
    expect(sha).toBeDefined();
    expect(dockerfile).toContain(`--checksum=sha256:${sha}`);
    expect(dockerfile).toContain(url);
  });

  it('変換のfontToolsは、版とハッシュで固定している', () => {
    expect(requirements).toMatch(/^fonttools==\d+\.\d+\.\d+ \\\n\s+--hash=sha256:[0-9a-f]{64}/m);
    expect(requirements).toMatch(/^brotli==\d+\.\d+\.\d+ \\\n\s+--hash=sha256:[0-9a-f]{64}/m);
    expect(dockerfile).toContain('pip install --no-cache-dir --require-hashes');
  });
});

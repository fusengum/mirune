import { describe, expect, it } from 'vitest';
import { etagMatches } from './logos';

describe('etagMatches', () => {
  const etag = '"9-5-0123456789abcdef"';

  it('同じETag、複数の値の中の1つ、弱い比較（W/）、* に合う', () => {
    expect(etagMatches(etag, etag)).toBe(true);
    expect(etagMatches(`"x", ${etag}`, etag)).toBe(true);
    expect(etagMatches(`W/${etag}`, etag)).toBe(true);
    expect(etagMatches('*', etag)).toBe(true);
  });

  it('ヘッダーがない、別のETagには合わない', () => {
    expect(etagMatches(null, etag)).toBe(false);
    expect(etagMatches('"9-5-ffffffffffffffff"', etag)).toBe(false);
    expect(etagMatches('', etag)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import {
  clearViewerCookie,
  issueViewerToken,
  newViewerKey,
  resolveViewerId,
  verifyViewerToken,
  viewerCookie,
  viewerTokenFromHeader,
} from './viewer-cookie';

const key = newViewerKey();
const haruka = { id: 7, pinChangedAt: null };
const sora = { id: 8, pinChangedAt: new Date('2026-11-20T01:02:03.000Z') };

describe('ユーザーの印', () => {
  it('発行した印は、その人として読める', () => {
    expect(verifyViewerToken(issueViewerToken(key, sora), key, [haruka, sora])).toBe(8);
    expect(verifyViewerToken(issueViewerToken(key, haruka), key, [haruka, sora])).toBe(7);
  });

  it('番号を書き換えても別の人にはなれない', () => {
    const token = issueViewerToken(key, haruka);
    const forged = token.replace(/^7\./, '8.');
    expect(verifyViewerToken(forged, key, [haruka, sora])).toBeNull();
  });

  it('別の鍵の印、形の違う印、鍵がないときは合わない', () => {
    const token = issueViewerToken(key, haruka);
    expect(verifyViewerToken(token, newViewerKey(), [haruka])).toBeNull();
    expect(verifyViewerToken(token, null, [haruka])).toBeNull();
    expect(verifyViewerToken('7.0.', key, [haruka])).toBeNull();
    expect(verifyViewerToken('abc', key, [haruka])).toBeNull();
    expect(verifyViewerToken(undefined, key, [haruka])).toBeNull();
  });

  it('PINの世代が変わる、人が消えると、覚えていた印は合わなくなる', () => {
    const token = issueViewerToken(key, sora);
    expect(verifyViewerToken(token, key, [{ id: 8, pinChangedAt: new Date() }])).toBeNull();
    expect(verifyViewerToken(token, key, [{ id: 8, pinChangedAt: null }])).toBeNull();
    expect(verifyViewerToken(token, key, [haruka])).toBeNull();
  });

  it('今の人：印の人、なければ1人のときのみその人、それ以外はnull', () => {
    const token = issueViewerToken(key, sora);
    expect(resolveViewerId(token, key, [haruka, sora])).toBe(8);
    expect(resolveViewerId(undefined, key, [haruka])).toBe(7);
    expect(resolveViewerId('でたらめ', key, [haruka])).toBe(7);
    expect(resolveViewerId(undefined, key, [haruka, sora])).toBeNull();
    expect(resolveViewerId('でたらめ', key, [haruka, sora])).toBeNull();
    expect(resolveViewerId(undefined, key, [])).toBeNull();
    // 1人のときも、2人目を足したあとは印のない端末は選び直し
    expect(resolveViewerId(undefined, null, [haruka, sora])).toBeNull();
  });

  it('Set-Cookieは、HttpOnly・SameSite=Lax・400日。HTTPSのときのみSecure', () => {
    expect(viewerCookie('x', false)).toBe(
      'mirune-viewer=x; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000',
    );
    expect(viewerCookie('x', true)).toContain('; Secure');
    expect(clearViewerCookie(false)).toContain('Max-Age=0');
  });

  it('Cookieヘッダーから印を取り出す', () => {
    expect(viewerTokenFromHeader('a=1; mirune-viewer=7.0.sig; b=2')).toBe('7.0.sig');
    expect(viewerTokenFromHeader('a=1')).toBeUndefined();
    expect(viewerTokenFromHeader(null)).toBeUndefined();
  });
});

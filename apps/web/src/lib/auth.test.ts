import { describe, expect, it } from 'vitest';
import { LoginLimiter, hashPassword, isHttps, safeNextPath, verifyPassword } from './auth';

describe('ハッシュ', () => {
  // scryptは1回32 MBの重い計算で、CIでほかのジョブとCPUを取り合うと5秒を超えることがある
  it(
    'scryptで、塩を毎回変える。平文を含まない。合うものだけ通す',
    { timeout: 30_000 },
    async () => {
      const a = await hashPassword('correct horse battery');
      const b = await hashPassword('correct horse battery');
      expect(a).toMatch(/^scrypt\$32768\$8\$1\$/);
      expect(a).not.toBe(b);
      expect(a).not.toContain('correct');
      expect(await verifyPassword('correct horse battery', a)).toBe(true);
      expect(await verifyPassword('correct horse batterY', a)).toBe(false);
      expect(await verifyPassword('correct horse battery', 'plain')).toBe(false);
      expect(await verifyPassword('x', 'scrypt$99999999$8$1$AA==$AA==')).toBe(false);
    },
  );
});

describe('HTTPSの判定と戻り先', () => {
  it('HTTPSの判定は、前に置いたプロキシのX-Forwarded-Protoを先に見る', () => {
    expect(isHttps(new Headers({ 'x-forwarded-proto': 'https' }), 'http://192.0.2.10:8730/')).toBe(
      true,
    );
    expect(isHttps(new Headers({ 'x-forwarded-proto': 'http' }), 'https://x/')).toBe(false);
    expect(isHttps(new Headers(), 'http://192.0.2.10:8730/')).toBe(false);
  });

  it('戻り先は同じサイトのパスのみ', () => {
    expect(safeNextPath('/guide?date=1')).toBe('/guide?date=1');
    expect(safeNextPath('//evil.example/')).toBe('/');
    expect(safeNextPath('/\\evil.example')).toBe('/');
    expect(safeNextPath('https://evil.example/')).toBe('/');
    expect(safeNextPath('/api/status')).toBe('/');
    expect(safeNextPath(null)).toBe('/');
  });

  it('戻り先：タブ・改行・バックスラッシュ・符号化で外のサイトに出るものは断る', () => {
    for (const next of [
      '/\t/evil.example/',
      '/\n/evil.example/',
      '/\r/evil.example/',
      '/\t\\evil.example/',
      '\t//evil.example/',
      '/%2F/evil.example/',
      '/\\/evil.example/',
      '/\t/api/x',
      '/\napi',
      '/api\\x',
    ]) {
      const result = safeNextPath(next);
      expect(new URL(result, 'http://192.0.2.10:8730').host, next).toBe('192.0.2.10:8730');
      expect(result.startsWith('//'), next).toBe(false);
    }
    expect(safeNextPath('/\t/evil.example/')).toBe('/');
    expect(safeNextPath('/a\tpi/x')).toBe('/');
    expect(safeNextPath('/api\\x')).toBe('/');
    // 同じサイトのパスは、ブラウザと同じ解釈のまま返す
    expect(safeNextPath('/guide#now')).toBe('/guide#now');
    expect(safeNextPath('/search?q=a%2Fb')).toBe('/search?q=a%2Fb');
  });
});

describe('続けて間違えたときの待ち', () => {
  it('5回までは待たない。5回続けて間違えると1分、そのあとは倍', () => {
    const limiter = new LoginLimiter();
    const t = 1_000_000;
    for (let i = 0; i < 4; i += 1) {
      limiter.fail('a', t);
      expect(limiter.check('a', t)).toEqual({ ok: true });
    }
    limiter.fail('a', t);
    expect(limiter.check('a', t)).toEqual({ ok: false, retryAfterSec: 60 });
    expect(limiter.check('a', t + 60_001)).toEqual({ ok: true });
    limiter.fail('a', t + 60_001);
    expect(limiter.check('a', t + 60_001)).toEqual({ ok: false, retryAfterSec: 120 });
    // ほかのキーは待たない
    expect(limiter.check('b', t)).toEqual({ ok: true });
  });

  it('合えば数え直す', () => {
    const limiter = new LoginLimiter();
    for (let i = 0; i < 4; i += 1) limiter.fail('a', 0);
    limiter.succeed('a');
    limiter.fail('a', 0);
    expect(limiter.check('a', 0)).toEqual({ ok: true });
  });

  it('待ちは最大15分', () => {
    const limiter = new LoginLimiter();
    let t = 0;
    for (let i = 0; i < 20; i += 1) {
      limiter.fail('a', t);
      t += 16 * 60_000;
    }
    limiter.fail('a', t);
    const verdict = limiter.check('a', t);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.retryAfterSec).toBeLessThanOrEqual(15 * 60);
  });

  it('全体の上限はない：多くのキーが間違えても、ほかのキーは待たない', () => {
    const limiter = new LoginLimiter();
    for (let i = 0; i < 200; i += 1) limiter.fail(`k${i}`, 1000);
    expect(limiter.check('new', 1000)).toEqual({ ok: true });
  });
});

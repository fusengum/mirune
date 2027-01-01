import { describe, expect, it, vi } from 'vitest';
import type * as AuthModule from './auth';
import type { Database } from '@mirune/shared/db';

/*
 * PINの間違いの回数の制限が、同時に届いた要求にも効くこと（確かめる前に数える）。DBは1行を返すだけの代わりを使う。
 */

const verifyCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('./auth', async (importOriginal) => {
  const actual = await importOriginal<typeof AuthModule>();
  return {
    ...actual,
    verifyPassword: async (password: string, stored: string) => {
      verifyCalls.count += 1;
      return actual.verifyPassword(password, stored);
    },
  };
});
vi.mock('./db', () => ({ getDb: () => undefined }));

const { hashPassword, LoginLimiter } = await import('./auth');
const { checkViewerPin } = await import('./viewers');

const pinHash = await hashPassword('1234');
const fakeDb = {
  select: () => ({ from: () => ({ where: () => Promise.resolve([{ pinHash }]) }) }),
} as unknown as Database;

// 本物のscryptで照合するため、CIが混んでいると既定の5秒を超えることがある
describe('PINの同時の試行', { timeout: 30_000 }, () => {
  it('上限を超えて同時に送っても、確かめに進むのは上限の回数まで。残りは待たせる', async () => {
    verifyCalls.count = 0;
    const t0 = 1_000_000;
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        checkViewerPin(fakeDb, 101, String(i).padStart(4, '0'), t0),
      ),
    );
    expect(verifyCalls.count).toBe(LoginLimiter.FREE_FAILURES);
    // 確かめに進まなかった要求は、すべて待たせる
    expect(
      results.filter((r) => !r.ok && r.reason === 'too_many_attempts').length,
    ).toBeGreaterThanOrEqual(40 - LoginLimiter.FREE_FAILURES);
    expect(results.some((r) => r.ok)).toBe(false);
  });

  it('上限の内なら、合うPINは通り、数え直す', async () => {
    const t0 = 2_000_000;
    const [a, b, right] = await Promise.all([
      checkViewerPin(fakeDb, 102, '0000', t0),
      checkViewerPin(fakeDb, 102, '1111', t0),
      checkViewerPin(fakeDb, 102, '1234', t0),
    ]);
    expect(a).toEqual({ ok: false, reason: 'wrong_pin' });
    expect(b).toEqual({ ok: false, reason: 'wrong_pin' });
    expect(right).toEqual({ ok: true });
    for (let i = 0; i < LoginLimiter.FREE_FAILURES - 1; i += 1) {
      expect(await checkViewerPin(fakeDb, 102, '0000', t0)).toEqual({
        ok: false,
        reason: 'wrong_pin',
      });
    }
  });
});

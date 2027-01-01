import { describe, expect, it } from 'vitest';
import config from '../../next.config';

describe('応答に付けるヘッダー', () => {
  it('すべての道に、枠の中への表示の禁止・種類の推測の禁止・リファラーの制限を付ける', async () => {
    const rules = (await config.headers?.()) ?? [];
    const all = rules.find((rule) => rule.source === '/:path*');
    expect(Object.fromEntries((all?.headers ?? []).map((h) => [h.key, h.value]))).toEqual({
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });
  });
});

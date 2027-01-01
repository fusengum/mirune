import { describe, expect, it } from 'vitest';
import {
  CM_LOGO_FAILED_GRACE_MS,
  CM_LOGO_FILE_NAME,
  CM_LOGO_KEEP_RETIRED,
  CM_LOGO_READY_MAX_AGE_MS,
  type CmLogoGeneration,
  parseCmLogoIdName,
  pickLogosToPrune,
} from './cm-logo-files';

const NOW = new Date('2026-11-10T12:00:00+09:00');
const DAY = 24 * 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe('置き場のディレクトリ名', () => {
  it('数字のidだけを読む。上の階層や数字でない名前は読まない', () => {
    expect(parseCmLogoIdName('7')).toBe(7);
    expect(parseCmLogoIdName('123456789012345')).toBe(123_456_789_012_345);
    for (const name of [
      '..',
      '.',
      '',
      '0',
      '07',
      '-1',
      '+1',
      '1.5',
      '1e3',
      '../1',
      '1/2',
      '1 ',
      ' 1',
      'a1',
      '１２',
      '1234567890123456',
    ]) {
      expect(parseCmLogoIdName(name), name).toBeNull();
    }
  });

  it('画像の名前はencoderが付ける形だけ', () => {
    for (const name of ['frame-r0-00.jpg', 'logo-a3.png', 'check-a2-1-05-in.jpg']) {
      expect(CM_LOGO_FILE_NAME.test(name), name).toBe(true);
    }
    for (const name of ['../x.jpg', 'a/frame-r0-00.jpg', 'frame-r0-00.jpg.bak', 'notes.txt']) {
      expect(CM_LOGO_FILE_NAME.test(name), name).toBe(false);
    }
  });
});

describe('世代の片づけで消すロゴ', () => {
  const logo = (over: Partial<CmLogoGeneration> & { id: number }): CmLogoGeneration => ({
    channelId: 1,
    status: 'retired',
    retiredAt: ago(DAY),
    updatedAt: ago(DAY),
    ...over,
  });

  it('使い終わったロゴは局ごとに新しい5つを残し、古いものを消す', () => {
    const logos = [
      // 局1：7つ（idの小さいものほど早く使い終わった）
      ...[1, 2, 3, 4, 5, 6, 7].map((id) => logo({ id, retiredAt: ago((20 - id) * DAY) })),
      // 局2：5つ以下は消さない
      ...[11, 12, 13].map((id) => logo({ id, channelId: 2 })),
    ];
    expect(CM_LOGO_KEEP_RETIRED).toBe(5);
    expect(pickLogosToPrune(logos, NOW)).toEqual([1, 2]);
  });

  it('使い終わった時刻が同じなら、番号の大きいほうを新しいとする', () => {
    const at = ago(DAY);
    const logos = [1, 2, 3, 4, 5, 6].map((id) => logo({ id, retiredAt: at }));
    expect(pickLogosToPrune(logos, NOW)).toEqual([1]);
  });

  it('失敗は1日、確かめ済みのまま使われなかったものは7日たったら消す', () => {
    const logos = [
      logo({ id: 1, status: 'failed', updatedAt: ago(CM_LOGO_FAILED_GRACE_MS - 1) }),
      logo({ id: 2, status: 'failed', updatedAt: ago(CM_LOGO_FAILED_GRACE_MS) }),
      logo({ id: 3, status: 'ready', updatedAt: ago(CM_LOGO_READY_MAX_AGE_MS - 1) }),
      logo({ id: 4, status: 'ready', updatedAt: ago(CM_LOGO_READY_MAX_AGE_MS) }),
    ];
    expect(pickLogosToPrune(logos, NOW)).toEqual([2, 4]);
  });

  it('使用中と作業中のロゴは、いくら古くても消さない', () => {
    const logos = ['active', 'draft', 'scanning', 'checking'].map((status, index) =>
      logo({ id: index + 1, status, updatedAt: ago(100 * DAY) }),
    );
    expect(pickLogosToPrune(logos, NOW)).toEqual([]);
  });
});

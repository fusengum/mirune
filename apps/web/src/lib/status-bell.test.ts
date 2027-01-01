import { describe, expect, it } from 'vitest';
import type { HomeStatus } from './home-messages';
import { hasStatusAlert, nextStatus } from './status-bell';

const status = (alerts: string[]): HomeStatus => ({
  tone: alerts.length > 0 ? 'warn' : 'ok',
  items: [],
  alerts,
  alertInfo: [],
  noChannels: false,
  notices: [],
  updating: false,
  href: '/status',
});

describe('hasStatusAlert', () => {
  it('まだ読めていないときは異常なしとする', () => {
    expect(hasStatusAlert(null)).toBe(false);
  });
  it('異常がなければfalse、あればtrue', () => {
    expect(hasStatusAlert(status([]))).toBe(false);
    expect(hasStatusAlert(status(['録画が止まっています。']))).toBe(true);
  });
  it('知らせは、更新か復元の失敗のときのみ赤いマークにする', () => {
    const notice = (tone: 'info' | 'danger') => ({
      ...status([]),
      notices: [{ key: 'update:1', tone, text: '', href: '/settings/update', linkLabel: '' }],
    });
    expect(hasStatusAlert(notice('info'))).toBe(false);
    expect(hasStatusAlert(notice('danger'))).toBe(true);
  });
});

describe('nextStatus', () => {
  it('読めなかったときは前の状態のまま', () => {
    const prev = status(['a']);
    expect(nextStatus(prev, null)).toBe(prev);
    expect(nextStatus(null, null)).toBeNull();
  });
  it('読めたら新しい状態にする', () => {
    const fetched = status([]);
    expect(nextStatus(status(['a']), fetched)).toBe(fetched);
    expect(nextStatus(null, fetched)).toBe(fetched);
  });
});

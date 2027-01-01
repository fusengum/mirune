import { describe, expect, it } from 'vitest';
import { paidChannelsView } from './paid-channels';

describe('見られる有料の局のまとめ', () => {
  it('BS・CSの有料の局を、見られる・見られない・まだ確認していないに分ける（機器の側で解けた局も見られる）', () => {
    const view = paidChannelsView([
      { id: 1, type: 'GR', name: '地デジ', paid: false, access: null },
      { id: 2, type: 'BS', name: 'A', paid: true, access: 'card' },
      { id: 3, type: 'BS', name: 'B', paid: true, access: 'ok' },
      { id: 4, type: 'BS', name: 'C', paid: true, access: 'none' },
      { id: 5, type: 'BS', name: 'D', paid: true, access: null },
      { id: 6, type: 'BS', name: '無料', paid: false, access: null },
      { id: 7, type: 'CS', name: 'E', paid: null, access: null },
    ]);
    expect(view.hasBsCs).toBe(true);
    expect(view.counts.BS).toEqual({ ok: 2, none: 1, unknown: 1 });
    expect(view.counts.CS).toEqual({ ok: 0, none: 0, unknown: 0 });
    expect(view.unread).toEqual({ BS: 0, CS: 1 });
    expect(view.rows.map((r) => [r.name, r.state])).toEqual([
      ['A', 'ok'],
      ['B', 'ok'],
      ['C', 'none'],
      ['D', 'unknown'],
    ]);
  });

  it('BS・CSの局がなければ枠を出さない', () => {
    expect(paidChannelsView([{ id: 1, type: 'GR', name: 'x', paid: false }]).hasBsCs).toBe(false);
  });
});

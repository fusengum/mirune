import { describe, expect, it } from 'vitest';
import { tunerLabels } from './host-label';

const local = { id: 1, displayName: null, kind: 'local', baseUrl: null } as const;
const remote = { id: 2, displayName: '居間のPC', kind: 'mirakurun', baseUrl: null } as const;

describe('tunerLabels（チューナーの画面での呼び方）', () => {
  it('マシンが1台なら「チューナー1」「チューナー2」（並び順で番号を振る。内部の名前は出さない）', () => {
    const labels = tunerLabels(
      [
        { id: 11, hostId: 1, sortOrder: 2 },
        { id: 12, hostId: 1, sortOrder: 1 },
      ],
      [local],
    );
    expect(labels.get(12)).toEqual({ short: 'チューナー1', full: 'チューナー1' });
    expect(labels.get(11)).toEqual({ short: 'チューナー2', full: 'チューナー2' });
  });

  it('チューナーを持つマシンが2台以上なら、マシンの呼び方を添える', () => {
    const labels = tunerLabels(
      [
        { id: 11, hostId: 1, sortOrder: 1 },
        { id: 21, hostId: 2, sortOrder: 1 },
        { id: 22, hostId: 2, sortOrder: 2 },
      ],
      [local, remote],
    );
    expect(labels.get(11)?.full).toBe('このマシンのチューナー1');
    expect(labels.get(21)?.full).toBe('居間のPCのチューナー1');
    expect(labels.get(22)).toEqual({ short: 'チューナー2', full: '居間のPCのチューナー2' });
  });
});

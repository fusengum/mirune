import { describe, expect, it } from 'vitest';
import {
  type AssignableChannel,
  type AssignableTuner,
  type PinnedTuner,
  assignTuners,
} from './assign-tuners';

const ch = (serviceId: number, type: 'GR' | 'BS', group: string): AssignableChannel => ({
  mirakcServiceId: serviceId,
  type,
  transportGroup: group,
});

const tuner = (id: number, band: AssignableTuner['band'], sortOrder = id): AssignableTuner => ({
  id,
  band,
  sortOrder,
});

const tunerOf = (result: ReturnType<typeof assignTuners>, group: string) =>
  result.assignments.find((a) => a.transportGroup === group)?.tunerId;

describe('assignTuners（割り当ての固定。docs/design/timeshift-hot-change.md §4.2）', () => {
  it('今の割り当てがなければ、電波の名前順、チューナーの順番で決める', () => {
    const result = assignTuners(
      [ch(1, 'GR', 'GR27'), ch(2, 'GR', 'GR25')],
      [tuner(1, 'gr'), tuner(2, 'gr')],
    );
    expect(tunerOf(result, 'GR25')).toBe(1);
    expect(tunerOf(result, 'GR27')).toBe(2);
    expect(result.moved).toEqual([]);
  });

  it('局を足しても、すでに録っている電波のチューナーは動かさない', () => {
    // 今：GR25 → 1、GR27 → 2。名前順で前に来るGR21を足しても、空いている3に入れる
    const pinned: PinnedTuner[] = [
      { transportGroup: 'GR25', tunerId: 1 },
      { transportGroup: 'GR27', tunerId: 2 },
    ];
    const result = assignTuners(
      [ch(1, 'GR', 'GR27'), ch(2, 'GR', 'GR25'), ch(3, 'GR', 'GR21')],
      [tuner(1, 'gr'), tuner(2, 'gr'), tuner(3, 'gr')],
      pinned,
    );
    expect(tunerOf(result, 'GR25')).toBe(1);
    expect(tunerOf(result, 'GR27')).toBe(2);
    expect(tunerOf(result, 'GR21')).toBe(3);
    expect(result.shortages).toEqual([]);
    expect(result.moved).toEqual([]);
  });

  it('チューナーの順番を入れ替えても、録っている局は移らない', () => {
    const pinned: PinnedTuner[] = [
      { transportGroup: 'GR25', tunerId: 1 },
      { transportGroup: 'GR27', tunerId: 2 },
    ];
    const result = assignTuners(
      [ch(1, 'GR', 'GR27'), ch(2, 'GR', 'GR25')],
      [tuner(1, 'gr', 2), tuner(2, 'gr', 1)],
      pinned,
    );
    expect(tunerOf(result, 'GR25')).toBe(1);
    expect(tunerOf(result, 'GR27')).toBe(2);
    expect(result.moved).toEqual([]);
  });

  it('チューナーが全録用から外れたら、その電波だけを空いたチューナーへ移す', () => {
    const pinned: PinnedTuner[] = [
      { transportGroup: 'GR25', tunerId: 1 },
      { transportGroup: 'GR27', tunerId: 2 },
    ];
    // 1が外れ、予備の3がある
    const result = assignTuners(
      [ch(1, 'GR', 'GR27'), ch(2, 'GR', 'GR25')],
      [tuner(2, 'gr'), tuner(3, 'gr')],
      pinned,
    );
    expect(tunerOf(result, 'GR27')).toBe(2);
    expect(tunerOf(result, 'GR25')).toBe(3);
    expect(result.moved).toEqual(['GR25']);
  });

  it('外した電波の割り当ては使わない（空いたチューナーは新しい電波に回る）', () => {
    const pinned: PinnedTuner[] = [
      { transportGroup: 'GR25', tunerId: 1 },
      { transportGroup: 'GR27', tunerId: 2 },
    ];
    const result = assignTuners(
      [ch(1, 'GR', 'GR27'), ch(3, 'GR', 'GR21')],
      [tuner(1, 'gr'), tuner(2, 'gr')],
      pinned,
    );
    expect(tunerOf(result, 'GR27')).toBe(2);
    expect(tunerOf(result, 'GR21')).toBe(1);
    expect(result.moved).toEqual([]);
  });

  it('受信できる放送が合わなくなった割り当ては残さない', () => {
    // 2はBS・CS専用になった（機種の登録を直したなど）
    const result = assignTuners(
      [ch(1, 'GR', 'GR27')],
      [tuner(1, 'gr'), tuner(2, 'bs_cs')],
      [{ transportGroup: 'GR27', tunerId: 2 }],
    );
    expect(tunerOf(result, 'GR27')).toBe(1);
    expect(result.moved).toEqual(['GR27']);
  });

  it('共用のチューナーに固定した電波は、専用が空いても動かさない', () => {
    const result = assignTuners(
      [ch(1, 'GR', 'GR27')],
      [tuner(1, 'gr'), tuner(2, 'any')],
      [{ transportGroup: 'GR27', tunerId: 2 }],
    );
    expect(tunerOf(result, 'GR27')).toBe(2);
    expect(result.moved).toEqual([]);
  });

  it('固定のままでは足りないが決め直せば足りるときは、決め直して移る電波を返す', () => {
    // 地デジが共用の2を使っていて、専用の1は空き。BSを足すと、BSが入れるのは共用の2だけ
    const result = assignTuners(
      [ch(1, 'GR', 'GR27'), ch(2, 'BS', 'BS15_0')],
      [tuner(1, 'gr'), tuner(2, 'any')],
      [{ transportGroup: 'GR27', tunerId: 2 }],
    );
    expect(result.shortages).toEqual([]);
    expect(tunerOf(result, 'GR27')).toBe(1);
    expect(tunerOf(result, 'BS15_0')).toBe(2);
    expect(result.moved).toEqual(['GR27']);
  });

  it('決め直しても足りなければ、固定のままの不足を返す', () => {
    const result = assignTuners(
      [ch(1, 'GR', 'GR27'), ch(2, 'GR', 'GR25')],
      [tuner(1, 'gr')],
      [{ transportGroup: 'GR27', tunerId: 1 }],
    );
    expect(tunerOf(result, 'GR27')).toBe(1);
    expect(result.shortages.map((s) => s.transportGroup)).toEqual(['GR25']);
    expect(result.moved).toEqual([]);
  });

  it('同じ入力なら同じ結果（並びも同じ）', () => {
    const input = [
      [ch(1, 'GR', 'GR27'), ch(2, 'BS', 'BS15_0'), ch(3, 'GR', 'GR21')],
      [tuner(1, 'gr'), tuner(2, 'any'), tuner(3, 'gr')],
      [{ transportGroup: 'GR27', tunerId: 3 }],
    ] as const;
    expect(assignTuners(...input)).toEqual(assignTuners(...input));
  });
});

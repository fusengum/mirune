import { describe, expect, it } from 'vitest';
import { epgGapsOf, noReserveOf } from './settings-plan';

const host = (kind: 'local' | 'mirakurun') => ({ id: 1, kind });
const tuner = (role: 'timeshift' | 'reserve' | 'unused') => ({
  hostId: 1,
  band: 'gr' as const,
  role,
});
const channels = (timeshiftEnabled: boolean[]) =>
  timeshiftEnabled.map((enabled) => ({ type: 'GR' as const, timeshiftEnabled: enabled }));
const deployment = { manageMirakcB: true, pattern: 1 };

// 型はこの試験が使う項目のみ。呼び出しの型は実際のRecordingSettingsの部分
const call = (input: {
  tuners: ReturnType<typeof tuner>[];
  hosts: ReturnType<typeof host>[];
  channels: ReturnType<typeof channels>;
  deployment: { manageMirakcB: boolean; pattern: number | null };
}) => noReserveOf(input as unknown as Parameters<typeof noReserveOf>[0]);

describe('noReserveOf', () => {
  it('予約・視聴用が1台もなければ0台。全録していない局がこのマシンのチューナーで受ける放送にあれば、番組表にも影響する', () => {
    const base = { tuners: [tuner('timeshift')], hosts: [host('local')], deployment };
    expect(call({ ...base, channels: channels([true, false]) })).toEqual({
      reserveNone: true,
      guide: true,
    });
    expect(call({ ...base, channels: channels([true]) })).toEqual({
      reserveNone: true,
      guide: false,
    });
  });

  it('予約・視聴用が1台でもあれば0台ではない', () => {
    expect(
      call({
        tuners: [tuner('timeshift'), tuner('reserve')],
        hosts: [host('local')],
        channels: channels([true, false]),
        deployment,
      }),
    ).toEqual({ reserveNone: false, guide: false });
  });

  it('予約・視聴をMiruneで行わない構成（管理しない、パターン3・4）は0台と言わない', () => {
    const base = {
      tuners: [tuner('timeshift')],
      hosts: [host('local')],
      channels: channels([true]),
    };
    for (const d of [
      { manageMirakcB: false, pattern: 1 },
      { manageMirakcB: true, pattern: 3 },
      { manageMirakcB: true, pattern: 4 },
    ]) {
      expect(call({ ...base, deployment: d }).reserveNone).toBe(false);
    }
  });

  it('ネットワーク越しのマシンのみなら、番組表はそのマシンから写すので影響しない', () => {
    expect(
      call({
        tuners: [tuner('timeshift')],
        hosts: [host('mirakurun')],
        channels: channels([true, false]),
        deployment,
      }),
    ).toEqual({ reserveNone: true, guide: false });
  });
});

describe('epgGapsOf', () => {
  const local = { id: 1, kind: 'local' as const };
  const remote = { id: 2, kind: 'mirakurun' as const };
  const ch = [
    { type: 'GR' as const, timeshiftEnabled: true },
    { type: 'GR' as const, timeshiftEnabled: false },
  ];
  const assigned = (...ids: number[]) => ({
    assignment: { assignments: ids.map((tunerId) => ({ tunerId })) },
  });
  const call = (
    tuners: { id: number; hostId: number; band: 'gr' | 'bs_cs'; role: 'timeshift' | 'reserve' }[],
    plan: ReturnType<typeof assigned>,
  ) =>
    epgGapsOf(
      { hosts: [local, remote], tuners, channels: ch },
      plan as unknown as Parameters<typeof epgGapsOf>[1],
    );

  it('ほかの放送の種類に予約・視聴用があれば、このマシンの地デジの不足を返す', () => {
    const gaps = call(
      [
        { id: 1, hostId: 1, band: 'gr', role: 'timeshift' },
        { id: 2, hostId: 1, band: 'bs_cs', role: 'reserve' },
      ],
      assigned(1),
    );
    expect(gaps).toEqual([{ band: 'gr', scope: 'local', hostIds: [1], tuners: 1 }]);
  });

  it('予約・視聴用が1台もなければ、このマシンの分は返さない（予約・視聴用がない注意が言う）。ネットワーク越しの分は返す', () => {
    const gaps = call(
      [
        { id: 1, hostId: 1, band: 'gr', role: 'timeshift' },
        { id: 3, hostId: 2, band: 'gr', role: 'timeshift' },
      ],
      assigned(1, 3),
    );
    expect(gaps).toEqual([{ band: 'gr', scope: 'remote', hostIds: [2], tuners: 1 }]);
  });
});

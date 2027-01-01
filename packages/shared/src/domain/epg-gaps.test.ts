import { describe, expect, it } from 'vitest';
import { avoidableEpgGaps, epgCollectionGaps } from './epg-gaps';

const local = { id: 1, kind: 'local' as const };
const remote = { id: 2, kind: 'mirakurun' as const };
const grOff = { type: 'GR' as const, timeshiftEnabled: false };
const grOn = { type: 'GR' as const, timeshiftEnabled: true };
const bsOn = { type: 'BS' as const, timeshiftEnabled: true };
const bsOff = { type: 'BS' as const, timeshiftEnabled: false };

describe('epgCollectionGaps', () => {
  it('全録していない局がなければ警告しない', () => {
    const gaps = epgCollectionGaps({
      hosts: [local],
      tuners: [{ id: 1, hostId: 1, band: 'gr', role: 'timeshift' }],
      channels: [grOn],
      assignedTunerIds: new Set([1]),
    });
    expect(gaps).toEqual([]);
  });

  it('このマシンに予約・視聴用がなければ警告する（1本のときは残せない）', () => {
    const gaps = epgCollectionGaps({
      hosts: [local],
      tuners: [{ id: 1, hostId: 1, band: 'gr', role: 'timeshift' }],
      channels: [grOn, grOff],
      assignedTunerIds: new Set([1]),
    });
    expect(gaps).toEqual([{ band: 'gr', scope: 'local', hostIds: [1], tuners: 1 }]);
    expect(avoidableEpgGaps(gaps)).toEqual([]);
  });

  it('予約・視聴用が1本あれば警告しない。共用のチューナーはどの放送にも数える', () => {
    const gaps = epgCollectionGaps({
      hosts: [local],
      tuners: [
        { id: 1, hostId: 1, band: 'any', role: 'timeshift' },
        { id: 2, hostId: 1, band: 'any', role: 'reserve' },
      ],
      channels: [grOff, bsOff],
      assignedTunerIds: new Set([1]),
    });
    expect(gaps).toEqual([]);
  });

  it('BSの全録していない局があり、予約・視聴用が地デジ専用だけなら警告する', () => {
    const gaps = epgCollectionGaps({
      hosts: [local],
      tuners: [
        { id: 1, hostId: 1, band: 'bs_cs', role: 'timeshift' },
        { id: 2, hostId: 1, band: 'bs_cs', role: 'timeshift' },
        { id: 3, hostId: 1, band: 'gr', role: 'reserve' },
      ],
      channels: [grOn, bsOn, bsOff],
      assignedTunerIds: new Set([1, 2]),
    });
    expect(gaps).toEqual([{ band: 'bs', scope: 'local', hostIds: [1], tuners: 2 }]);
    expect(avoidableEpgGaps(gaps)).toHaveLength(1);
  });

  it('ネットワーク越しのマシンは、チューナーをすべて全録に割り当てているときに警告する', () => {
    const tuners = [
      { id: 1, hostId: 2, band: 'any' as const, role: 'timeshift' as const },
      { id: 2, hostId: 2, band: 'any' as const, role: 'timeshift' as const },
    ];
    const input = { hosts: [remote], tuners, channels: [grOn, grOff] };
    expect(epgCollectionGaps({ ...input, assignedTunerIds: new Set([1, 2]) })).toEqual([
      { band: 'gr', scope: 'remote', hostIds: [2], tuners: 2 },
    ]);
    expect(epgCollectionGaps({ ...input, assignedTunerIds: new Set([1]) })).toEqual([]);
  });

  it('ネットワーク越しのMirakurunは、同じネットワークのBS・CSの局を全録していれば、全録していない局も更新が続く', () => {
    const tuners = [{ id: 1, hostId: 2, band: 'bs_cs' as const, role: 'timeshift' as const }];
    const bs = (sid: number, on: boolean) => ({
      type: 'BS' as const,
      timeshiftEnabled: on,
      mirakcServiceId: 400000 + sid,
    });
    const cs = (net: number, sid: number) => ({
      type: 'CS' as const,
      timeshiftEnabled: false,
      mirakcServiceId: net * 100000 + sid,
    });
    const gaps = epgCollectionGaps({
      hosts: [remote],
      tuners,
      channels: [bs(101, true), bs(141, false), cs(6, 55), cs(7, 296)],
      assignedTunerIds: new Set([1]),
    });
    expect(gaps).toEqual([{ band: 'cs', scope: 'remote', hostIds: [2], tuners: 1 }]);
  });

  it('ネットワーク越しのmirakcは、全録の電波からは更新しない前提で警告する', () => {
    const gaps = epgCollectionGaps({
      hosts: [{ id: 3, kind: 'mirakc' }],
      tuners: [{ id: 1, hostId: 3, band: 'bs_cs', role: 'timeshift' }],
      channels: [
        { type: 'BS', timeshiftEnabled: true, mirakcServiceId: 400101 },
        { type: 'BS', timeshiftEnabled: false, mirakcServiceId: 400141 },
      ],
      assignedTunerIds: new Set([1]),
    });
    expect(gaps).toEqual([{ band: 'bs', scope: 'remote', hostIds: [3], tuners: 1 }]);
  });
});

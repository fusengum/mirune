import { describe, expect, it } from 'vitest';
import {
  assignTuners,
  builtinEncodeProfiles,
  defaultSettings,
  parseSetting,
  qualityParamsSchema,
  measureGbPerHour,
  ringChunks,
  settingDefinitions,
} from './index';

describe('ringChunks', () => {
  it('地デジ2日を換算値7.5GB/時で、新しく作るリングのチャンク（38,502,400バイト、間は4つ）で約9,350チャンクにする', () => {
    expect(ringChunks({ ringDays: 2 })).toBe(9355);
  });

  it('実測のビットレートがあればそちらを使う', () => {
    expect(ringChunks({ ringDays: 2, gbPerHour: 7.46 })).toBe(9305);
  });

  it('すでにあるリングのチャンク（154,009,600バイト、間は1つ）なら、その大きさで数える', () => {
    expect(ringChunks({ ringDays: 2, chunkSize: 154_009_600, numReserves: 1 })).toBe(2339);
    expect(
      ringChunks({ ringDays: 2, gbPerHour: 7.46, chunkSize: 154_009_600, numReserves: 1 }),
    ).toBe(2327);
  });

  it('正でない値は拒否する', () => {
    expect(() => ringChunks({ ringDays: 0 })).toThrow(RangeError);
    expect(() => ringChunks({ ringDays: 1, gbPerHour: -1 })).toThrow(RangeError);
  });
});

describe('measureGbPerHour', () => {
  const hour = 3_600_000;
  it('録り終えた記録の大きさと長さの合計から求める（録画中の記録は使わない）', () => {
    expect(
      measureGbPerHour([
        { size: 15e9, duration: 2 * hour, recording: false },
        { size: 9e9, duration: hour, recording: false },
        { size: 1e9, duration: 60_000, recording: true },
      ]),
    ).toBe(8);
  });
  it('合わせて3時間に満たなければ求めない', () => {
    expect(measureGbPerHour([{ size: 15e9, duration: 2 * hour, recording: false }])).toBeNull();
  });
});

describe('settings', () => {
  it('既定値はそれぞれのスキーマを通る', () => {
    for (const { key, value } of defaultSettings()) {
      expect(() => parseSetting(key, value)).not.toThrow();
    }
  });

  it('既定値', () => {
    expect(settingDefinitions['storage.free_threshold_percent'].default).toBe(5);
    expect(settingDefinitions['maintenance.time'].default).toBe('04:00');
    expect(settingDefinitions['epg.import_interval_minutes'].default).toBe(10);
    expect(settingDefinitions['reconcile.interval_minutes'].default).toBe(5);
    expect(settingDefinitions['epg.import_scope'].default).toBe('all');
    expect(settingDefinitions['convert.keep_data_broadcast'].default).toBe(true);
  });

  it('範囲外の値を拒否する', () => {
    expect(() => parseSetting('maintenance.time', '25:00')).toThrow();
    expect(() => parseSetting('deployment.pattern', 7)).toThrow();
  });
});

describe('builtinEncodeProfiles', () => {
  it('5件で、標準はqvbr 36、インターレース解除はbwdif', () => {
    expect(builtinEncodeProfiles.map((p) => p.name)).toEqual([
      'アニメ',
      'スポーツ',
      '映画',
      'ニュース・トーク',
      'その他',
    ]);
    for (const p of builtinEncodeProfiles) {
      expect(qualityParamsSchema.parse(p.qualityParams).standard.qvbr).toBe(36);
      expect(p.deinterlace).toBe('bwdif');
    }
  });
});

describe('assignTuners', () => {
  const gr = (sid: number, group = `GR${sid}`) => ({
    mirakcServiceId: sid,
    type: 'GR' as const,
    transportGroup: group,
  });
  const bs = (sid: number, group: string) => ({
    mirakcServiceId: sid,
    type: 'BS' as const,
    transportGroup: group,
  });

  it('電波のまとまりごとに1台を割り当てる（BSの複数局は1台）', () => {
    const result = assignTuners(
      [gr(1), bs(10, 'BS15'), bs(11, 'BS15')],
      [
        { id: 1, band: 'gr', sortOrder: 0 },
        { id: 2, band: 'bs_cs', sortOrder: 1 },
      ],
    );
    expect(result.shortages).toEqual([]);
    expect(result.assignments).toEqual([
      { transportGroup: 'GR1', type: 'GR', tunerId: 1, mirakcServiceIds: [1] },
      { transportGroup: 'BS15', type: 'BS', tunerId: 2, mirakcServiceIds: [10, 11] },
    ]);
  });

  it('専用のチューナーを先に使い、共用は溢れた分だけ使う', () => {
    const result = assignTuners(
      [gr(1), gr(2)],
      [
        { id: 1, band: 'any', sortOrder: 0 },
        { id: 2, band: 'gr', sortOrder: 1 },
      ],
    );
    expect(result.assignments.map((a) => [a.transportGroup, a.tunerId])).toEqual([
      ['GR1', 2],
      ['GR2', 1],
    ]);
  });

  it('受信できる放送が合わなければ足りないと返す', () => {
    const result = assignTuners([gr(1), gr(2)], [{ id: 1, band: 'bs_cs', sortOrder: 0 }]);
    expect(result.assignments).toEqual([]);
    expect(result.shortages.map((s) => s.transportGroup)).toEqual(['GR1', 'GR2']);
  });

  it('同じ入力なら同じ結果になる', () => {
    const channels = [gr(3), gr(1), gr(2)];
    const tuners = [
      { id: 5, band: 'gr' as const, sortOrder: 1 },
      { id: 4, band: 'gr' as const, sortOrder: 0 },
    ];
    expect(assignTuners(channels, tuners)).toEqual(assignTuners([...channels].reverse(), tuners));
  });
});

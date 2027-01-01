import { describe, expect, it } from 'vitest';
import type { DetectedTuner } from '@mirune/shared/domain';
import {
  deviceOfCommand,
  localRowsFrom,
  mergeDetected,
  modelFieldOf,
  summarizeLocal,
} from './local-tuners';

const t = (
  index: number,
  name: string,
  band: 'gr' | 'bs_cs' | 'any',
  device: string,
  busy = false,
): DetectedTuner => ({
  index,
  name,
  types: band === 'gr' ? ['GR'] : band === 'bs_cs' ? ['BS', 'CS'] : ['GR', 'BS', 'CS'],
  band,
  device,
  busy,
  driver: 'dvb',
});
const PT3 = [
  t(0, 'Earthsoft PT3 (Terrestrial)', 'gr', '/dev/dvb/adapter1/frontend0', true),
  t(1, 'Earthsoft PT3 (Terrestrial)', 'gr', '/dev/dvb/adapter3/frontend0'),
  t(2, 'Earthsoft PT3 (Satellite)', 'bs_cs', '/dev/dvb/adapter0/frontend0'),
  t(3, 'Earthsoft PT3 (Satellite)', 'bs_cs', '/dev/dvb/adapter2/frontend0'),
];
const cmd = (device: string) => `mirune-tune ${device} {{{channel_type}}} {{{channel}}}`;

describe('localRowsFrom', () => {
  it('名前は放送ごとに t1・s1・m1。受信コマンドは検出の形', () => {
    const rows = localRowsFrom(PT3);
    expect(rows.map((r) => r.name)).toEqual(['t1', 't2', 's1', 's2']);
    expect(rows[0]).toMatchObject({
      command: cmd('/dev/dvb/adapter1/frontend0'),
      model: 'PT3',
      busy: true,
    });
    expect(localRowsFrom([t(0, 'PLEX PX-MLT8PE', 'any', '/dev/pxmlt8video0')])[0]?.name).toBe('m1');
  });

  it('登録済みの行とデバイスが同じなら名前を保つ。ほかの行の名前は避ける', () => {
    const rows = localRowsFrom(
      PT3,
      [{ name: 'main', command: cmd('/dev/dvb/adapter3/frontend0') }],
      new Set(['t1']),
    );
    expect(rows.map((r) => r.name)).toEqual(['t2', 'main', 's1', 's2']);
  });

  it('デバイスのない結果は読み飛ばす', () => {
    expect(localRowsFrom([{ index: 0, name: 'x', types: ['GR'], band: 'gr' }])).toEqual([]);
  });
});

describe('summarizeLocal', () => {
  it('機種ごと・全体・使用中の本数', () => {
    const s = summarizeLocal(localRowsFrom(PT3));
    expect(s.models).toEqual(['PT3']);
    expect(s.total).toEqual({ gr: 2, bsCs: 2, any: 0 });
    expect(s.busy).toEqual({ gr: 1, bsCs: 0, any: 0 });
    expect(s.busyCount).toBe(1);
    const two = summarizeLocal(
      localRowsFrom([...PT3, t(4, 'PLEX PX-MLT8PE', 'any', '/dev/pxmlt8video0')]),
    );
    expect(two.models).toEqual(['PT3', 'PX-MLT8PE']);
    expect(two.perModel[1]?.counts).toEqual({ gr: 0, bsCs: 0, any: 1 });
    expect(modelFieldOf(two.models)).toBe('PT3、PX-MLT8PE');
    expect(modelFieldOf([])).toBeNull();
  });
});

describe('mergeDetected（設定画面）', () => {
  it('新しく見つかった行を足し、見つからなかった登録済みの行を返す。手入力の行は見つからなかったことにしない', () => {
    const existing = [
      { name: 't1', command: cmd('/dev/dvb/adapter1/frontend0') },
      { name: 't3', command: cmd('/dev/dvb/adapter9/frontend0') },
      { name: 'hand', command: 'my-recorder {{{channel}}}' },
    ];
    const merged = mergeDetected(existing, PT3);
    expect(merged.added.map((r) => [r.name, r.device])).toEqual([
      ['t2', '/dev/dvb/adapter3/frontend0'],
      ['s1', '/dev/dvb/adapter0/frontend0'],
      ['s2', '/dev/dvb/adapter2/frontend0'],
    ]);
    expect(merged.missing).toEqual(['t3']);
    expect(merged.found).toBe(4);
  });

  it('deviceOfCommand', () => {
    expect(deviceOfCommand(cmd('/dev/pt3video0'))).toBe('/dev/pt3video0');
    expect(deviceOfCommand('recdvb --dev 1 {{{channel}}} {{{duration}}} -')).toBeNull();
    expect(deviceOfCommand(null)).toBeNull();
  });
});

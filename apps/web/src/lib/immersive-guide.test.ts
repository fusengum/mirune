import { describe, expect, it } from 'vitest';
import { guideBandMeta, tapAction } from './immersive-guide';

describe('イマーシブの番組表', () => {
  it('バーの2行目は、ジャンルがなければ省く', () => {
    const parts = { channel: 'A局', timeRange: '5:30〜5:45', genre: 'ニュース・報道' };
    expect(guideBandMeta(parts)).toBe('A局　5:30〜5:45　ニュース・報道');
    expect(guideBandMeta({ ...parts, genre: null })).toBe('A局　5:30〜5:45');
  });

  it('タッチ：1回目は枠の移動、同じマスの2回目は詳細を開く', () => {
    expect(tapAction(null, '3')).toBe('focus');
    expect(tapAction('2', '3')).toBe('focus');
    expect(tapAction('3', '3')).toBe('open');
  });
});

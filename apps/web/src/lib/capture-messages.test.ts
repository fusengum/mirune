import { describe, expect, it } from 'vitest';
import {
  captureAiredLabel,
  captureDayKey,
  capturePlayHref,
  groupByCaptureDay,
  sceneTimeLabel,
} from './capture-messages';

describe('場面の時刻', () => {
  it('1時間までは分:秒、超えれば時:分:秒', () => {
    expect(sceneTimeLabel(725)).toBe('12:05');
    expect(sceneTimeLabel(221.9)).toBe('3:41');
    expect(sceneTimeLabel(0)).toBe('0:00');
    expect(sceneTimeLabel(3600)).toBe('1:00:00');
    expect(sceneTimeLabel(3725)).toBe('1:02:05');
  });
});

describe('日の区切り', () => {
  it('日本時間の暦で区切る（UTCの15時は翌日）', () => {
    expect(captureDayKey(new Date('2026-11-14T14:59:59Z'))).toBe('2026-11-14');
    expect(captureDayKey(new Date('2026-11-14T15:00:00Z'))).toBe('2026-11-15');
  });

  it('新しい順を保ったまま、日ごとにまとめる', () => {
    const items = [
      { id: 1, createdAt: new Date('2026-11-15T03:00:00Z') },
      { id: 2, createdAt: new Date('2026-11-14T20:00:00Z') },
      { id: 3, createdAt: new Date('2026-11-14T10:00:00Z') },
    ];
    const groups = groupByCaptureDay(items);
    expect(groups.map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([
      ['11/15（日）', [1, 2]],
      ['11/14（土）', [3]],
    ]);
  });
});

describe('局・放送日時と再生へのリンク', () => {
  it('局と放送日時', () => {
    expect(captureAiredLabel('NHK総合', new Date('2026-11-14T12:00:00Z'))).toBe(
      'NHK総合 11/14（土）21:00',
    );
  });
  it('再生へのリンクは秒を切り捨てる', () => {
    expect(capturePlayHref(7, 725.8)).toBe('/watch/7?t=725&from=captures');
  });
});

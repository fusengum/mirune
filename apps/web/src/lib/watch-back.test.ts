import { describe, expect, it } from 'vitest';
import { watchBackTarget, watchEntryOf } from './watch-back';

describe('watchBackTarget', () => {
  it('番組表から来たときは「番組表」へ戻る', () => {
    expect(watchBackTarget('guide')).toEqual({
      from: 'guide',
      href: '/guide',
      label: '番組表',
      active: 'guide',
    });
    expect(watchBackTarget(['guide', 'x']).label).toBe('番組表');
  });

  it('キャプチャから来たときは「キャプチャ」へ戻る', () => {
    expect(watchBackTarget('captures')).toEqual({
      from: 'captures',
      href: '/captures',
      label: 'キャプチャ',
      active: 'captures',
    });
  });

  it('それ以外（指定なし・知らない値）は「録画一覧」へ戻る', () => {
    for (const value of [undefined, '', 'list', 'programs', 'GUIDE']) {
      expect(watchBackTarget(value)).toEqual({
        from: null,
        href: '/programs',
        label: '録画一覧',
        active: 'programs',
      });
    }
  });
});

describe('watchEntryOf', () => {
  it('viaを優先し、なければfrom、どちらもなければother。知らない値はother', () => {
    expect(watchEntryOf('home', 'guide')).toBe('home');
    expect(watchEntryOf(undefined, 'guide')).toBe('guide');
    expect(watchEntryOf(['search'], undefined)).toBe('search');
    expect(watchEntryOf('x', undefined)).toBe('other');
    expect(watchEntryOf(undefined, undefined)).toBe('other');
  });
});

import { describe, expect, it } from 'vitest';
import {
  detailHref,
  detailNavActive,
  detailWatchHref,
  parseDetailNav,
  parseDetailVia,
  seriesEpisodeHref,
} from './immersive-detail';

describe('イマーシブの番組の詳細の行き先', () => {
  it('来た画面を読む。知らない値は録画一覧', () => {
    expect(parseDetailVia('guide')).toBe('guide');
    expect(parseDetailVia(['recommend', 'guide'])).toBe('recommend');
    expect(parseDetailVia('x')).toBe('programs');
    expect(parseDetailVia(undefined)).toBe('programs');
  });

  it('詳細・再生の行き先と、メニューの強調', () => {
    expect(detailHref(5, 'home')).toBe('/programs/5?via=home');
    expect(detailWatchHref(7, 'home')).toBe('/watch/7?via=home');
    expect(detailWatchHref(7, 'guide')).toBe('/watch/7?via=guide&from=guide');
    expect(detailWatchHref(7, 'guide', true)).toBe('/watch/7?via=guide&from=guide&t=0');
    expect(detailNavActive('recommend')).toBe('home');
    expect(detailNavActive('guide')).toBe('guide');
    expect(detailNavActive('series')).toBe('programs');
  });

  it('同じシリーズの回へ移ったときは、最初に開いた画面のメニューの強調を引き継ぐ', () => {
    expect(seriesEpisodeHref(9, 'home')).toBe('/programs/9?via=series&nav=home');
    expect(parseDetailNav('guide')).toBe('guide');
    expect(parseDetailNav('x')).toBeNull();
    expect(parseDetailNav(undefined)).toBeNull();
    expect(detailNavActive('series', 'home')).toBe('home');
    // 来た画面が分かるときは、navより来た画面を優先する
    expect(detailNavActive('guide', 'home')).toBe('guide');
  });
});

import { describe, expect, it } from 'vitest';
import { type NavState, describeBackPath, recordNav, resolveWatchBack } from './watch-back-nav';

describe('describeBackPath', () => {
  it.each([
    ['/', 'ホーム', 'home'],
    ['/guide', '番組表', 'guide'],
    ['/guide?date=2026-12-09', '番組表', 'guide'],
    ['/programs', '録画一覧', 'programs'],
    ['/programs/123', '番組の詳細', 'programs'],
    ['/search?q=a', '検索', 'search'],
    ['/recommendations', 'おすすめ', 'home'],
    ['/recommendations/pick', 'おすすめ', 'home'],
    ['/reservations', '予約', 'reservations'],
    ['/reservations/rules', '予約', 'reservations'],
    ['/captures', 'キャプチャ', 'captures'],
    ['/series', '毎回残すシリーズ', 'programs'],
  ])('%s は「%s」', (url, label, active) => {
    expect(describeBackPath(url)).toEqual({ href: url, label, active });
  });

  it('表にない画面はnull', () => {
    for (const url of ['/settings', '/programs/x', '/series/1/play', '/watch/1']) {
      expect(describeBackPath(url)).toBeNull();
    }
  });
});

describe('recordNav / resolveWatchBack', () => {
  it('ホームから番組の詳細のカード、再生へ移ると、router.back()で戻る', () => {
    let s = recordNav(null, '/', '/');
    s = recordNav(s, '/programs/5', '/programs/5');
    s = recordNav(s, '/watch/9', '/watch/9');
    expect(resolveWatchBack(s)).toEqual({
      kind: 'back',
      target: { href: '/programs/5', label: '番組の詳細', active: 'programs' },
    });
  });

  it('再生から別の再生へ移ったあとは、再生より前の最後の画面へ移る', () => {
    let s = recordNav(null, '/guide', '/guide');
    s = recordNav(s, '/watch/9', '/watch/9');
    s = recordNav(s, '/watch/9', '/watch/9?t=30');
    expect(resolveWatchBack(s)?.kind).toBe('back');
    s = recordNav(s, '/watch/10', '/watch/10');
    expect(resolveWatchBack(s)).toEqual({
      kind: 'go',
      target: { href: '/guide', label: '番組表', active: 'guide' },
    });
    s = recordNav(s, '/watch/11', '/watch/11');
    expect(resolveWatchBack(s)?.kind).toBe('go');
  });

  it('再生画面を出て別の画面から入り直すと、またbackに戻る', () => {
    let s: NavState = { origin: '/guide', path: '/watch/10', fromWatch: true };
    s = recordNav(s, '/programs', '/programs');
    s = recordNav(s, '/watch/1', '/watch/1');
    expect(resolveWatchBack(s)?.kind).toBe('back');
  });

  it('記録がない・表にない画面のときはnull', () => {
    expect(resolveWatchBack(null)).toBeNull();
    expect(resolveWatchBack(recordNav(null, '/watch/1', '/watch/1'))).toBeNull();
    expect(resolveWatchBack(recordNav(null, '/settings', '/settings'))).toBeNull();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NAV_PROGRESS_DELAY_MS,
  NAV_PROGRESS_GIVE_UP_MS,
  createNavProgress,
  isNavigationClick,
} from './nav-progress';

const click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
const anchor = (href: string, attrs: { target?: string; download?: boolean } = {}) => ({
  href,
  target: attrs.target ?? '',
  hasAttribute: (name: string) => name === 'download' && attrs.download === true,
});
const here = 'http://192.0.2.1:8730/reservations?view=tuners';

describe('isNavigationClick', () => {
  it('アプリの中の別の画面・別のクエリへのリンクは移動', () => {
    expect(isNavigationClick(click, anchor('http://192.0.2.1:8730/guide'), here)).toBe(true);
    expect(
      isNavigationClick(click, anchor('http://192.0.2.1:8730/reservations?program=3'), here),
    ).toBe(true);
  });

  it('同じURL・ページ内の印だけの違いは移動しない', () => {
    expect(isNavigationClick(click, anchor(here), here)).toBe(false);
    expect(isNavigationClick(click, anchor(`${here}#top`), here)).toBe(false);
  });

  it('新しいタブ・修飾キー・中ボタン・ダウンロード・外のサイト・APIは対象外', () => {
    const guide = 'http://192.0.2.1:8730/guide';
    expect(isNavigationClick(click, anchor(guide, { target: '_blank' }), here)).toBe(false);
    expect(isNavigationClick({ ...click, metaKey: true }, anchor(guide), here)).toBe(false);
    expect(isNavigationClick({ ...click, button: 1 }, anchor(guide), here)).toBe(false);
    expect(isNavigationClick(click, anchor(guide, { download: true }), here)).toBe(false);
    expect(isNavigationClick(click, anchor('https://example.com/'), here)).toBe(false);
    expect(isNavigationClick(click, anchor('http://192.0.2.1:8730/api/media/1'), here)).toBe(false);
  });
});

describe('createNavProgress', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('待ち時間より前に終われば出さない', () => {
    const seen: boolean[] = [];
    const progress = createNavProgress((v) => seen.push(v));
    progress.start();
    vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS - 1);
    progress.stop();
    vi.advanceTimersByTime(NAV_PROGRESS_GIVE_UP_MS);
    expect(seen.includes(true)).toBe(false);
  });

  it('待ち時間を過ぎたら出し、終わったら隠す', () => {
    let visible = false;
    const progress = createNavProgress((v) => (visible = v));
    progress.start();
    vi.advanceTimersByTime(NAV_PROGRESS_DELAY_MS);
    expect(visible).toBe(true);
    progress.stop();
    expect(visible).toBe(false);
  });

  it('終わりが来なくても上限で隠す', () => {
    let visible = false;
    const progress = createNavProgress((v) => (visible = v));
    progress.start();
    vi.advanceTimersByTime(NAV_PROGRESS_GIVE_UP_MS);
    expect(visible).toBe(false);
  });
});

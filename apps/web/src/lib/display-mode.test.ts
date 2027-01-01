import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DISPLAY_MODE,
  DISPLAY_MODE_COOKIE,
  IMMERSIVE_MODE_LABEL,
  IMMERSIVE_MODE_NOTE,
  displayModeCookie,
  displayModeLabels,
  displayModes,
  parseDisplayMode,
} from './display-mode';

describe('画面の表示のcookie', () => {
  it('既定は通常', () => {
    expect(DEFAULT_DISPLAY_MODE).toBe('normal');
    expect(parseDisplayMode(undefined)).toBe('normal');
  });

  it('決まった2つの値だけ読み、それ以外は通常に戻す（削除した表示のlargeも）', () => {
    expect(parseDisplayMode('immersive')).toBe('immersive');
    expect(parseDisplayMode('normal')).toBe('normal');
    for (const bad of ['', 'large', 'LARGE', 'tv', 'big', '1', 'Immersive', 'toString'])
      expect(parseDisplayMode(bad)).toBe('normal');
  });

  it('書き込むcookieは、このサイト全体に1年', () => {
    const text = displayModeCookie('immersive');
    expect(text).toContain(`${DISPLAY_MODE_COOKIE}=immersive`);
    expect(text).toContain('path=/');
    expect(text).toContain('max-age=31536000');
    expect(text.toLowerCase()).toContain('samesite=lax');
  });

  it('選択肢の名前は「通常」と、1か所の定数で決まる名前', () => {
    expect(displayModes.map((mode) => displayModeLabels[mode])).toEqual([
      '通常',
      IMMERSIVE_MODE_LABEL,
    ]);
    expect(IMMERSIVE_MODE_LABEL).toBe('イマーシブ');
  });

  it('イマーシブの説明は、名前で始まり、設計の文のとおり', () => {
    expect(IMMERSIVE_MODE_NOTE).toBe(
      'イマーシブは、画面の連続性と動きを重視した見た目です。ホーム・番組表・録画一覧・番組の詳細の並びが変わります。この端末のこのブラウザにのみ保存されます。',
    );
  });
});

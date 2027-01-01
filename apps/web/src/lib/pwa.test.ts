import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import manifest from '../app/manifest';
import {
  ICONS,
  ICON_ACCENT,
  ICON_BACKGROUND,
  ICON_BAR_RADIUS,
  ICON_BARS,
  ICON_CORNER,
  ICON_FOREGROUND,
  SPLASH_BACKGROUND,
  THEME_COLOR,
} from './pwa';

const tokens = readFileSync(
  fileURLToPath(new URL('../styles/tokens.css', import.meta.url)),
  'utf8',
);
const token = (name: string): string | undefined =>
  new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(tokens)?.[1]?.toLowerCase();

describe('PWA', () => {
  it('アイコンとマニフェストの色は、デザインのトークンと同じ', () => {
    expect(ICON_BACKGROUND).toBe(token('color-action'));
    expect(ICON_FOREGROUND).toBe(token('color-on-action'));
    expect(ICON_ACCENT).toBe(token('color-focus'));
    expect(SPLASH_BACKGROUND).toBe(token('color-bg'));
    expect(THEME_COLOR).toBe(token('color-surface'));
  });

  it('マニフェスト：名前、単独の画面で開く、アイコン（通常とmaskable）、よく使う画面', () => {
    const m = manifest();
    expect(m.name).toBe('Mirune');
    expect(m.display).toBe('standalone');
    expect(m.start_url).toBe('/?launch=app');
    expect(m.scope).toBe('/');
    expect(m.lang).toBe('ja');
    const icons = m.icons ?? [];
    expect(icons.filter((i) => i.purpose === 'any').map((i) => i.sizes)).toEqual([
      '192x192',
      '512x512',
    ]);
    expect(icons.filter((i) => i.purpose === 'maskable')).toHaveLength(1);
    // マニフェストに載せるアイコンはすべて、配る一覧（ICONS）にある
    const files = new Set(ICONS.map((i) => `/icons/${i.file}`));
    expect(icons.every((i) => files.has(i.src))).toBe(true);
    expect((m.shortcuts ?? []).map((s) => s.url)).toEqual([
      '/guide?launch=app',
      '/programs?launch=app',
      '/search?launch=app',
    ]);
  });

  it('タブ用の app/icon.svg は、PNGのアイコンと同じ絵と色', () => {
    const svg = readFileSync(fileURLToPath(new URL('../app/icon.svg', import.meta.url)), 'utf8');
    expect(svg).toContain(`rx="${ICON_CORNER}" fill="${ICON_BACKGROUND}"`);
    for (const bar of ICON_BARS) {
      expect(svg).toContain(
        `<rect x="${bar.x}" y="${bar.y}" width="${bar.width}" height="${bar.height}" fill="${bar.fill}" rx="${ICON_BAR_RADIUS}"/>`,
      );
    }
  });

  it('バーの角は、maskableの安全領域（中心から一辺の40 %）に収まる', () => {
    const center = 256;
    for (const bar of ICON_BARS) {
      for (const [x, y] of [
        [bar.x, bar.y],
        [bar.x + bar.width, bar.y + bar.height],
      ] as const) {
        expect(Math.hypot(x - center, y - center)).toBeLessThan(512 * 0.4);
      }
    }
  });

  it('iPhoneのホーム画面用のアイコンは180pxで、端まで塗る', () => {
    expect(ICONS.find((i) => i.kind === 'apple')).toMatchObject({ size: 180 });
  });
});

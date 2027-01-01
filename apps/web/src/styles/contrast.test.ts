import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * イマーシブ（ダーク）で文字が読めなくなる色の組み合わせを防ぐ（docs/design/immersive-mode.md §23）。
 * ブラウザを使わず、tokens.cssのトークンの値と、部品のCSSの「文字の色と地の色を同じ規則に書いた箇所」から、
 * WCAGのコントラスト比を計算する。実際の画面の確認は、ブラウザで文字の色と下の地の色を調べて同じ式で出す
 */

const srcDir = fileURLToPath(new URL('..', import.meta.url));

interface Rgb {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColor(value: string): Rgb | null {
  const v = value.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v);
  if (hex) {
    let h = hex[1]!;
    if (h.length === 3) h = h.replace(/./g, (c) => c + c);
    const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) / 255 : 1 };
  }
  const fn = /^rgba?\(([^)]+)\)$/.exec(v);
  if (fn) {
    const parts = fn[1]!.split(/[\s,/]+/).filter(Boolean);
    const [r, g, b] = parts.slice(0, 3).map(Number);
    const alpha = parts[3];
    const a =
      alpha === undefined ? 1 : alpha.endsWith('%') ? parseFloat(alpha) / 100 : Number(alpha);
    if ([r, g, b, a].some((x) => x === undefined || Number.isNaN(x))) return null;
    return { r: r!, g: g!, b: b!, a };
  }
  if (v === 'white') return { r: 255, g: 255, b: 255, a: 1 };
  if (v === 'black') return { r: 0, g: 0, b: 0, a: 1 };
  return null;
}

function over(front: Rgb, back: Rgb): Rgb {
  const mix = (f: number, b: number) => f * front.a + b * (1 - front.a);
  return { r: mix(front.r, back.r), g: mix(front.g, back.g), b: mix(front.b, back.b), a: 1 };
}

function luminance({ r, g, b }: Rgb): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** 宣言ブロック（入れ子のない { } ）を、前の波括弧の後ろからのセレクターと宣言に分ける */
function ruleBlocks(css: string): { selector: string; decls: Map<string, string> }[] {
  const out: { selector: string; decls: Map<string, string> }[] = [];
  for (const m of stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const decls = new Map<string, string>();
    for (const part of m[2]!.split(';')) {
      const i = part.indexOf(':');
      if (i > 0) decls.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    out.push({ selector: m[1]!.trim(), decls });
  }
  return out;
}

function tokenMaps() {
  const css = readFileSync(join(srcDir, 'styles/tokens.css'), 'utf8');
  const base = new Map<string, string>();
  const immersive = new Map<string, string>();
  for (const { selector, decls } of ruleBlocks(css)) {
    const target =
      selector === ':root' ? base : selector === ":root[data-mode='immersive']" ? immersive : null;
    if (!target) continue;
    for (const [k, v] of decls) if (k.startsWith('--')) target.set(k, v);
  }
  return { base, immersive: new Map([...base, ...immersive]) };
}

const { immersive: darkTokens } = tokenMaps();

/** var(--x)をたどって色にする。色にできないもの（グラデーション、color-mixなど）はnull */
function resolveColor(value: string, tokens: Map<string, string>, depth = 0): Rgb | null {
  const v = value.replace(/\s*!important\s*$/, '').trim();
  const ref = /^var\((--[\w-]+)\s*(?:,\s*(.+))?\)$/.exec(v);
  if (ref) {
    const next = tokens.get(ref[1]!) ?? ref[2];
    return next === undefined || depth > 8 ? null : resolveColor(next, tokens, depth + 1);
  }
  return parseColor(v);
}

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : cssFiles(path);
    return name.endsWith('.css') ? [path] : [];
  });
}

describe('イマーシブのトークンの文字の比（WCAG AA）', () => {
  const t = (name: string) => {
    const c = resolveColor(`var(${name})`, darkTokens);
    if (!c) throw new Error(`${name}を色にできない`);
    return c;
  };
  const surfaces = [
    '--color-bg',
    '--color-surface',
    '--color-surface-raised',
    '--color-row-hover',
    '--color-row-open',
    '--color-nav-hover',
    '--color-nav-active',
    '--color-band',
  ];
  // 地の上の文字に使うトークン。--color-border・--color-band-strongなど線と塗りのトークンは、ここに入れない
  const texts = [
    '--color-text',
    '--color-text-sub',
    '--color-text-body',
    '--color-action-text',
    '--color-link',
    '--color-keep',
    '--color-reserve',
    '--color-danger',
  ];
  for (const text of texts) {
    for (const surface of surfaces) {
      it(`${text} on ${surface}`, () => {
        expect(contrastRatio(t(text), over(t(surface), t('--color-bg')))).toBeGreaterThanOrEqual(
          4.5,
        );
      });
    }
  }

  // 面と文字の組み合わせが決まっているもの
  const pairs: [string, string][] = [
    ['--color-on-action', '--color-action'],
    ['--color-on-action', '--color-keep-fill'],
    ['--color-on-action', '--color-danger-fill'],
    ['--color-on-action', '--color-reserve-fill'],
    ['--color-on-action', '--color-band-strong'],
    ['--color-text-sub', '--color-band-strong'],
    ['--color-keep', '--color-keep-bg'],
    ['--color-danger', '--color-danger-bg'],
    ['--color-broadcast-text', '--color-broadcast-bg'],
    ['--color-caption-text', '--color-caption-bg'],
    ['--color-cm-text', '--color-surface'],
    ['--color-on-genre', '--genre-none'],
    ['--color-on-genre-sub', '--genre-none'],
    ['--home-icon-guide', '--home-icon-guide-bg'],
    ['--home-icon-list', '--home-icon-list-bg'],
    ['--home-icon-search', '--home-icon-search-bg'],
    ['--home-icon-settings', '--home-icon-settings-bg'],
  ];
  for (const [fg, bg] of pairs) {
    it(`${fg} on ${bg}`, () => {
      expect(contrastRatio(t(fg), over(t(bg), t('--color-bg')))).toBeGreaterThanOrEqual(4.5);
    });
  }
});

describe('部品のCSSの文字の色', () => {
  const files = cssFiles(srcDir).filter((f) => !f.endsWith('tokens.css'));
  // 線・塗り・幕のトークンは、地と同じ明るさになるテーマがある。文字・アイコンの色には使わない
  const notForText = new Set([
    '--color-border',
    '--color-border-soft',
    '--color-band',
    '--color-band-strong',
    '--color-row-line',
    '--color-row-hover',
    '--color-row-open',
    '--color-nav-hover',
    '--color-nav-active',
    '--color-badge-border',
    '--color-scrim',
    '--color-surface-raised',
  ]);

  it('文字の色（color・fill）に線と塗りのトークンを使わない', () => {
    const found: string[] = [];
    for (const file of files) {
      for (const { selector, decls } of ruleBlocks(readFileSync(file, 'utf8'))) {
        for (const prop of ['color', 'fill']) {
          const m = /^var\((--[\w-]+)\)$/.exec(decls.get(prop) ?? '');
          if (m && notForText.has(m[1]!))
            found.push(`${file.slice(srcDir.length)} ${selector}: ${prop}: ${m[0]}`);
        }
      }
    }
    expect(found).toEqual([]);
  });

  it('同じ規則に書いた文字の色と地の色の比が4.5以上（イマーシブのトークン）', () => {
    const found: string[] = [];
    for (const file of files) {
      for (const { selector, decls } of ruleBlocks(readFileSync(file, 'utf8'))) {
        // 規則の中で--color-*を置き換えているときは、その値を使う
        const tokens = new Map(darkTokens);
        for (const [k, v] of decls) if (k.startsWith('--color-')) tokens.set(k, v);
        const fg = decls.get('color');
        const bg = decls.get('background') ?? decls.get('background-color');
        if (fg === undefined || bg === undefined) continue;
        const fgColor = resolveColor(fg, tokens);
        const bgColor = resolveColor(bg, tokens);
        if (!fgColor || !bgColor) continue;
        const base = over(bgColor, resolveColor('var(--color-bg)', tokens)!);
        const ratio = contrastRatio(over(fgColor, base), base);
        if (ratio < 4.5)
          found.push(
            `${file.slice(srcDir.length)} ${selector}: ${fg} on ${bg} = ${ratio.toFixed(2)}`,
          );
      }
    }
    expect(found).toEqual([]);
  });
});

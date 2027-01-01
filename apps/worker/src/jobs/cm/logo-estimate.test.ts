import { describe, expect, it } from 'vitest';
import { LGD_VALUES_PER_PIXEL } from '@mirune/shared/domain';
import {
  LOGO_SCAN_PARAMS,
  LogoAccumulator,
  type LogoScanParams,
  LogoScanner,
  type ScanGeometry,
  type Triple,
  borderStats,
  chromaToLgd,
  extractRect,
  isUniformBorder,
  judgeOverlap,
  lgdToChroma,
  lgdToLuma,
  lumaShift,
  lumaToLgd,
  memorySceneStore,
  mostConnected,
  renderLogoPreview,
  sceneBytes,
  shiftPattern,
  summarizeLgdPixels,
  toLgdPixels,
} from './logo-estimate';

// 合成した場面（ランダムな単色の背景に、決めた不透明度と色のロゴを重ね、雑音を足す）。放送の録画は使わない

/** 種つきの乱数（mulberry32） */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand: () => number): () => number {
  return () => {
    const u = Math.max(1e-12, rand());
    const v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}

const G: ScanGeometry = { w: 40, h: 20 };
/** ロゴの形：矩形の中の [10, 30) × [5, 15) */
const inLogo = (x: number, y: number) => x >= 10 && x < 30 && y >= 5 && y < 15;

interface LogoSpec {
  alpha: number;
  color: Triple;
}

interface SceneOptions {
  logo: LogoSpec | null;
  /** 枠の雑音（場面の中の雑音はgaussian σ=1） */
  borderNoise?: (n: () => number, rand: () => number) => number;
  /** 枠を単色にしない（ばらばらの絵） */
  busy?: boolean;
  /** 背景の輝度（なければ30〜220のどれか） */
  luma?: number;
  /** 矩形の中に、ロゴと関係のない形（場面ごとにばらばら）が映る */
  clutter?: boolean;
}

function makeScene(rand: () => number, options: SceneOptions): Uint8Array {
  const n = gaussian(rand);
  const W = G.w + 2;
  const H = G.h + 2;
  const plane = W * H;
  const scene = new Uint8Array(sceneBytes(G));
  const background: Triple = [
    options.luma ?? 30 + rand() * 190,
    90 + rand() * 76,
    90 + rand() * 76,
  ];
  // ばらばらの形：矩形の中の決まった大きさの四角を、場面ごとの位置と明るさで重ねる
  const blob =
    options.clutter === true
      ? {
          x: Math.floor(rand() * (G.w - 12)),
          y: Math.floor(rand() * (G.h - 8)),
          v: 60 + rand() * 120,
        }
      : null;
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  for (let c = 0; c < 3; c += 1) {
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const border = x === 0 || y === 0 || x === W - 1 || y === H - 1;
        let value = background[c] ?? 0;
        if (border) {
          value =
            options.busy === true ? rand() * 255 : value + (options.borderNoise?.(n, rand) ?? n());
        } else {
          if (
            blob !== null &&
            c === 0 &&
            x - 1 >= blob.x &&
            x - 1 < blob.x + 12 &&
            y - 1 >= blob.y &&
            y - 1 < blob.y + 8
          ) {
            value = blob.v;
          }
          if (options.logo !== null && inLogo(x - 1, y - 1)) {
            const a = options.logo.alpha;
            value = value * (1 - a) + (options.logo.color[c] ?? 0) * a;
          }
          value += n();
        }
        scene[c * plane + y * W + x] = clamp(value);
      }
    }
  }
  return scene;
}

/** 輝度の平面で、ロゴの中の画素の推定の平均（不透明度、色） */
function logoMean(alpha: Float64Array, color: Float64Array, plane = 0) {
  let a = 0;
  let col = 0;
  let count = 0;
  let outside = 0;
  let outsideCount = 0;
  for (let y = 0; y < G.h; y += 1) {
    for (let x = 0; x < G.w; x += 1) {
      const i = plane * G.w * G.h + y * G.w + x;
      if (inLogo(x, y)) {
        a += alpha[i] ?? 0;
        col += color[i] ?? 0;
        count += 1;
      } else {
        outside = Math.max(outside, alpha[i] ?? 0);
        outsideCount += 1;
      }
    }
  }
  return { alpha: a / count, color: col / count, outsideMax: outside, outsideCount };
}

async function scan(
  seed: number,
  counts: { logo: number; cm: number; busy?: number },
  logo: LogoSpec,
  borderNoise?: SceneOptions['borderNoise'],
) {
  const rand = random(seed);
  const scanner = new LogoScanner(G, memorySceneStore());
  const total = counts.logo + counts.cm + (counts.busy ?? 0);
  // 番組（ロゴあり）とCM（ロゴなし）を混ぜて並べる
  const kinds: ('logo' | 'cm' | 'busy')[] = [
    ...Array<'logo'>(counts.logo).fill('logo'),
    ...Array<'cm'>(counts.cm).fill('cm'),
    ...Array<'busy'>(counts.busy ?? 0).fill('busy'),
  ];
  for (let i = kinds.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [kinds[i], kinds[j]] = [kinds[j] ?? 'logo', kinds[i] ?? 'logo'];
  }
  expect(kinds).toHaveLength(total);
  for (const kind of kinds) {
    await scanner.addScene(
      makeScene(rand, {
        logo: kind === 'cm' ? null : logo,
        busy: kind === 'busy',
        ...(borderNoise === undefined ? {} : { borderNoise }),
      }),
    );
  }
  return scanner.finish();
}

const WHITE: Triple = [235, 128, 128];

describe('枠の単色の判定', () => {
  it('雑音の小さい単色の枠は単色、ばらばらの枠は単色でない', () => {
    const rand = random(1);
    const flat = borderStats(makeScene(rand, { logo: null }), G);
    expect(isUniformBorder(flat, LOGO_SCAN_PARAMS.backgroundThreshold)).toBe(true);
    const busy = borderStats(makeScene(rand, { logo: null, busy: true }), G);
    expect(isUniformBorder(busy, LOGO_SCAN_PARAMS.backgroundThreshold)).toBe(false);
  });

  it('背景の値は並べた真ん中の半分の平均（外れ値に引っぱられない）', () => {
    const scene = new Uint8Array(sceneBytes(G)).fill(100);
    // 枠の1画素だけ大きく外れる
    scene[0] = 255;
    const stats = borderStats(scene, G);
    expect(stats.background).toEqual([100, 100, 100]);
    expect(stats.max[0]).toBe(255);
    expect(isUniformBorder(stats, 12)).toBe(false);
  });

  it('矩形の中だけを平面の順に取り出す', () => {
    const scene = new Uint8Array(sceneBytes(G));
    const W = G.w + 2;
    const plane = W * (G.h + 2);
    scene[1 * W + 1] = 7; // Yの矩形の左上
    scene[plane * 2 + G.h * W + G.w] = 9; // Crの矩形の右下
    const rect = extractRect(scene, G);
    expect(rect).toHaveLength(3 * G.w * G.h);
    expect(rect[0]).toBe(7);
    expect(rect[3 * G.w * G.h - 1]).toBe(9);
  });
});

describe('ロゴの推定', () => {
  it('ロゴありの場面だけなら、不透明度と色を取り戻せる', () => {
    const rand = random(2);
    const acc = new LogoAccumulator(G);
    for (let i = 0; i < 200; i += 1) {
      const scene = makeScene(rand, { logo: { alpha: 0.5, color: WHITE } });
      acc.add(borderStats(scene, G).background, extractRect(scene, G));
    }
    const estimate = acc.estimate();
    const y = logoMean(estimate.alpha, estimate.color, 0);
    expect(y.alpha).toBeCloseTo(0.5, 1);
    expect(Math.abs(y.alpha - 0.5)).toBeLessThan(0.02);
    expect(Math.abs(y.color - 235)).toBeLessThan(3);
    expect(y.outsideMax).toBeLessThan(LOGO_SCAN_PARAMS.validMinOpacity);
    const cb = logoMean(estimate.alpha, estimate.color, 1);
    expect(Math.abs(cb.alpha - 0.5)).toBeLessThan(0.03);
    expect(Math.abs(cb.color - 128)).toBeLessThan(4);
  });

  it('CMの場面が混ざると1回目は不透明度が小さく出て、2回目でCMの場面が落ちて取り戻せる', async () => {
    const outcome = await scan(3, { logo: 210, cm: 90, busy: 60 }, { alpha: 0.5, color: WHITE });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.stats.scenes).toBe(360);
    // ばらばらの場面は使わない
    expect(outcome.stats.uniformScenes).toBe(300);
    expect(outcome.stats.backgroundThreshold).toBe(LOGO_SCAN_PARAMS.backgroundThreshold);
    // 重なっていた場面は、ロゴありの場面（210）とほぼ同じ
    expect(Math.abs(outcome.stats.overlapScenes - 210)).toBeLessThanOrEqual(5);
    const y = logoMean(outcome.estimate.alpha, outcome.estimate.color, 0);
    expect(Math.abs(y.alpha - 0.5)).toBeLessThan(0.02);
    expect(Math.abs(y.color - 235)).toBeLessThan(3);
    // 有効な画素はロゴの形（20×10）
    expect(Math.abs(outcome.stats.validPixels - 200)).toBeLessThanOrEqual(4);
    expect(outcome.stats.meanOpacity).toBeGreaterThan(0.47);
    expect(outcome.stats.meanOpacity).toBeLessThan(0.53);

    // 1回目（CMの場面を含む）は不透明度が小さい
    const rand = random(3);
    const rough = new LogoAccumulator(G);
    for (let i = 0; i < 300; i += 1) {
      const scene = makeScene(rand, { logo: i % 10 < 7 ? { alpha: 0.5, color: WHITE } : null });
      rough.add(borderStats(scene, G).background, extractRect(scene, G));
    }
    expect(logoMean(rough.estimate().alpha, rough.estimate().color).alpha).toBeLessThan(0.45);
  });

  it('淡いロゴ（不透明度0.1）でも取り戻せる', async () => {
    const outcome = await scan(4, { logo: 400, cm: 100 }, { alpha: 0.1, color: WHITE });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(Math.abs(outcome.stats.overlapScenes - 400)).toBeLessThanOrEqual(20);
    const y = logoMean(outcome.estimate.alpha, outcome.estimate.color, 0);
    expect(Math.abs(y.alpha - 0.1)).toBeLessThan(0.01);
    expect(Math.abs(y.color - 235)).toBeLessThan(15);
    expect(outcome.stats.validPixels).toBeGreaterThanOrEqual(190);
  });

  it('CMが半分でも、フェードしている場面（不透明度が半分）も混ざっていても、取り戻せる', async () => {
    const rand = random(9);
    const scanner = new LogoScanner(G, memorySceneStore());
    for (let i = 0; i < 400; i += 1) {
      const kind = i % 8;
      // 0〜3：ロゴあり、4〜6：CM、7：フェードの途中（不透明度0.25）
      const logo =
        kind < 4 ? { alpha: 0.5, color: WHITE } : kind === 7 ? { alpha: 0.25, color: WHITE } : null;
      await scanner.addScene(makeScene(rand, { logo }));
    }
    const outcome = await scanner.finish();
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // ロゴありの200場面が残り、CMとフェードの場面は落ちる
    expect(Math.abs(outcome.stats.overlapScenes - 200)).toBeLessThanOrEqual(8);
    const y = logoMean(outcome.estimate.alpha, outcome.estimate.color, 0);
    expect(Math.abs(y.alpha - 0.5)).toBeLessThan(0.03);
    expect(Math.abs(y.color - 235)).toBeLessThan(5);
  });

  it('重なりの判定：ロゴありの場面は重なる、ロゴなしの場面は重ならない', () => {
    const rand = random(5);
    const acc = new LogoAccumulator(G);
    for (let i = 0; i < 150; i += 1) {
      const scene = makeScene(rand, { logo: { alpha: 0.4, color: WHITE } });
      acc.add(borderStats(scene, G).background, extractRect(scene, G));
    }
    const estimate = acc.estimate();
    let withLogo = 0;
    let withoutLogo = 0;
    for (let i = 0; i < 50; i += 1) {
      const a = makeScene(rand, { logo: { alpha: 0.4, color: WHITE } });
      if (judgeOverlap(estimate, borderStats(a, G).background, extractRect(a, G)).overlaps) {
        withLogo += 1;
      }
      const b = makeScene(rand, { logo: null });
      if (judgeOverlap(estimate, borderStats(b, G).background, extractRect(b, G)).overlaps) {
        withoutLogo += 1;
      }
    }
    expect(withLogo).toBeGreaterThanOrEqual(48);
    expect(withoutLogo).toBeLessThanOrEqual(2);
  });

  it('単色の場面が足りなければ、しきい値を20に上げてやり直す', async () => {
    // 枠の雑音を ±7（最大 − 最小がおよそ13〜14）にする：12では足りず、20なら使える
    const outcome = await scan(
      6,
      { logo: 80, cm: 20 },
      { alpha: 0.5, color: WHITE },
      (_n, rand) => (rand() * 2 - 1) * 7,
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.stats.backgroundThreshold).toBe(LOGO_SCAN_PARAMS.retryBackgroundThreshold);
    expect(outcome.stats.uniformScenes).toBe(100);
  });

  it('単色の場面が足りなければ失敗（周りが単色に近い場面が足りない）', async () => {
    const outcome = await scan(7, { logo: 10, cm: 5, busy: 200 }, { alpha: 0.5, color: WHITE });
    expect(outcome).toMatchObject({ ok: false, reason: 'few_uniform_scenes' });
    expect(outcome.stats.uniformScenes).toBe(15);
  });

  it('ロゴの出ていない録画は失敗（ロゴを読み取れない）', async () => {
    const outcome = await scan(8, { logo: 0, cm: 200 }, { alpha: 0.5, color: WHITE });
    expect(outcome).toMatchObject({ ok: false, reason: 'logo_unreadable' });
    expect(outcome.stats.overlapScenes).toBeLessThan(LOGO_SCAN_PARAMS.minOverlapScenes);
  });
});

/** 種類と数を決めた場面を、混ぜた順に渡して解析する */
async function scanKinds(
  seed: number,
  groups: { count: number; luma: () => number; logo: LogoSpec | null; clutter?: boolean }[],
  params?: LogoScanParams,
) {
  const rand = random(seed);
  const scanner = new LogoScanner(G, memorySceneStore(), params);
  const order = groups.flatMap((group, k) => Array<number>(group.count).fill(k));
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j] ?? 0, order[i] ?? 0];
  }
  for (const k of order) {
    const group = groups[k];
    if (group === undefined) continue;
    await scanner.addScene(
      makeScene(rand, {
        logo: group.logo,
        luma: group.luma(),
        ...(group.clutter === true ? { clutter: true } : {}),
      }),
    );
  }
  return scanner.finish();
}

const between = (rand: () => number, from: number, to: number) => () => from + rand() * (to - from);

describe('1回目の種を「かたまり」にしたやり直し（暗い場面の多くがCMの型）', () => {
  // 白く淡い透かし：明るい背景ではほとんど見えない
  const FAINT_WHITE: LogoSpec = { alpha: 0.08, color: WHITE };

  it('暗い背景でしか見えない淡い白のロゴで、暗い場面の多くがCMでも、かたまりで取り戻せる', async () => {
    const rand = random(21);
    const outcome = await scanKinds(22, [
      // 番組の明るい場面（透かしはほとんど見えない）
      { count: 120, luma: between(rand, 205, 232), logo: FAINT_WHITE },
      // CMの暗い場面（透かしがない）
      { count: 100, luma: between(rand, 16, 70), logo: null },
      // 番組の暗い場面（透かしが見える）
      { count: 45, luma: between(rand, 16, 80), logo: FAINT_WHITE },
      // 矩形に別の物が映った場面（形がばらばら）
      { count: 25, luma: between(rand, 20, 200), logo: null, clutter: true },
    ]);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // AviUtlと同じ手順では読み取れず、かたまりでやり直した
    expect(outcome.stats.seed).toBe('cluster');
    // かたまりは透かしの見える暗い場面（ばらばらの場面とCMは入らない）
    expect(outcome.stats.clusterScenes).toBeGreaterThanOrEqual(35);
    expect(outcome.stats.clusterScenes).toBeLessThanOrEqual(46);
    // 反対側（明るい背景）の平らな場面を添えた
    expect(outcome.stats.anchorScenes).toBeGreaterThan(20);
    const y = logoMean(outcome.estimate.alpha, outcome.estimate.color, 0);
    expect(Math.abs(y.alpha - 0.08)).toBeLessThan(0.015);
    expect(Math.abs(y.color - 235)).toBeLessThan(25);
    expect(outcome.stats.validPixels).toBeGreaterThanOrEqual(180);
  });

  it('同じ録画を、単色の場面すべてを種にするだけでは読み取れない（AviUtlと同じ手順の限界）', async () => {
    const rand = random(21);
    const plain = await scanKinds(
      22,
      [
        { count: 120, luma: between(rand, 205, 232), logo: FAINT_WHITE },
        { count: 100, luma: between(rand, 16, 70), logo: null },
        { count: 45, luma: between(rand, 16, 80), logo: FAINT_WHITE },
        { count: 25, luma: between(rand, 20, 200), logo: null, clutter: true },
      ],
      // かたまりの候補をなくす
      { ...LOGO_SCAN_PARAMS, seedShift: 1e9 },
    );
    expect(plain.ok).toBe(false);
  });

  it('背景が暗い狭い範囲に集まっても、反対側の平らな場面を添えれば壊れない', async () => {
    const rand = random(31);
    const groups = [
      // 透かしの見える場面は、暗い狭い範囲（輝度16〜27）に集まる
      { count: 60, luma: between(rand, 16, 27), logo: FAINT_WHITE },
      // 同じ暗さのCMの場面
      { count: 140, luma: between(rand, 16, 27), logo: null },
      // 明るい平らな場面（透かしはほとんど見えない）
      { count: 60, luma: between(rand, 215, 234), logo: FAINT_WHITE },
    ];
    const outcome = await scanKinds(32, groups);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.stats.seed).toBe('cluster');
    expect(outcome.stats.anchorScenes).toBeGreaterThan(30);
    const y = logoMean(outcome.estimate.alpha, outcome.estimate.color, 0);
    expect(Math.abs(y.alpha - 0.08)).toBeLessThan(0.02);
    expect(Math.abs(y.color - 235)).toBeLessThan(30);

    // 添えないと（反対側の場面を探さない）、回帰の傾きが決まらず、使えるロゴにならない
    const rand2 = random(31);
    const broken = await scanKinds(
      32,
      [
        { count: 60, luma: between(rand2, 16, 27), logo: FAINT_WHITE },
        { count: 140, luma: between(rand2, 16, 27), logo: null },
        { count: 60, luma: between(rand2, 215, 234), logo: FAINT_WHITE },
      ],
      { ...LOGO_SCAN_PARAMS, anchorBrightMin: 1e9, anchorDarkMax: -1e9 },
    );
    if (broken.ok) {
      const z = logoMean(broken.estimate.alpha, broken.estimate.color, 0);
      expect(Math.abs(z.alpha - 0.08) > 0.02 || Math.abs(z.color - 235) > 30).toBe(true);
    }
  });

  it('ロゴのない録画は、かたまりでも読み取れない', async () => {
    const rand = random(41);
    const outcome = await scanKinds(42, [
      { count: 150, luma: between(rand, 16, 230), logo: null },
      { count: 40, luma: between(rand, 16, 230), logo: null, clutter: true },
    ]);
    expect(outcome).toMatchObject({ ok: false, reason: 'logo_unreadable' });
    expect(outcome.stats.seed).toBe('cluster');
  });

  it('AviUtlと同じ手順で読み取れる録画は、やり直さない', async () => {
    const outcome = await scan(3, { logo: 210, cm: 90, busy: 60 }, { alpha: 0.5, color: WHITE });
    expect(outcome.ok && outcome.stats.seed).toBe('all');
  });
});

describe('かたまりの計算の部品', () => {
  it('ずれの形は平均を引いて長さ1にする。同じ形なら相関は1に近く、ずれがなければnull', () => {
    const rand = random(51);
    const a = makeScene(rand, { logo: { alpha: 0.3, color: WHITE }, luma: 40 });
    const b = makeScene(rand, { logo: { alpha: 0.3, color: WHITE }, luma: 60 });
    const pa = shiftPattern(borderStats(a, G).background, extractRect(a, G), G);
    const pb = shiftPattern(borderStats(b, G).background, extractRect(b, G), G);
    expect(pa).not.toBeNull();
    expect(pb).not.toBeNull();
    if (pa === null || pb === null) return;
    let norm = 0;
    let corr = 0;
    for (let i = 0; i < pa.length; i += 1) {
      norm += (pa[i] ?? 0) ** 2;
      corr += (pa[i] ?? 0) * (pb[i] ?? 0);
    }
    expect(norm).toBeCloseTo(1, 5);
    expect(corr).toBeGreaterThan(0.9);
    const flat = new Uint8Array(3 * G.w * G.h).fill(50);
    expect(shiftPattern([50, 128, 128], flat, G)).toBeNull();
    expect(lumaShift([40, 128, 128], flat, G)).toBe(10);
  });

  it('仲間の最も多い場面を選ぶ', async () => {
    const v = (values: number[]) => {
      const out = Float32Array.from(values);
      const norm = Math.hypot(...values);
      return out.map((x) => x / norm);
    };
    const patterns = [v([1, 0, 0]), v([0, 1, 0]), v([0, 1, 0.1]), v([0.05, 1, 0]), v([0, 0, 1])];
    expect(await mostConnected(patterns, 0.7)).toBe(1);
  });

  it('重なりの判定は、色が範囲外の画素とロゴの差が小さい画素を使わない', () => {
    const g = { w: 4, h: 4 };
    const estimate = {
      w: 4,
      h: 4,
      scenes: 10,
      alpha: new Float64Array(3 * 16).fill(0.5),
      color: new Float64Array(3 * 16).fill(500),
    };
    // 色が範囲外（500 > 320）なので、使える画素がない
    const rect = new Uint8Array(3 * 16).fill(120);
    expect(judgeOverlap(estimate, [100, 128, 128], rect).overlaps).toBe(false);
    // 色を範囲内にしても、背景とロゴの色が同じ（差0）なら使えない
    estimate.color.fill(100);
    expect(judgeOverlap(estimate, [100, 128, 128], rect).overlaps).toBe(false);
    expect(lumaShift([100, 128, 128], rect, g)).toBe(20);
  });
});

describe('.lgdの画素', () => {
  it('8 bitの値とAviUtlの尺度を行き来できる', () => {
    expect(lumaToLgd(16)).toBe(0);
    expect(lumaToLgd(235)).toBe(4096);
    expect(chromaToLgd(128)).toBe(0);
    expect(chromaToLgd(240)).toBe(2048);
    expect(lgdToLuma(lumaToLgd(180))).toBeCloseTo(180, 10);
    expect(lgdToChroma(chromaToLgd(60))).toBeCloseTo(60, 10);
  });

  it('推定を不透明度0〜1000と尺度の値にし、範囲外の画素は0にする', () => {
    const estimate = {
      w: 2,
      h: 1,
      scenes: 100,
      // Y・Cb・Crの平面ごとに2画素
      alpha: new Float64Array([0.5, 0.0004, 0.25, 0, 1, 0.5]),
      color: new Float64Array([235, 9999, 128, 0, 240, -9999]),
    };
    const pixels = toLgdPixels(estimate);
    expect(Array.from(pixels)).toEqual([
      // 画素0：dp_y、y、dp_cb、cb、dp_cr、cr
      500, 4096, 250, 0, 1000, 2048,
      // 画素1：Yは不透明度が0に丸まる、Cbは0、Crは範囲外
      0, 0, 0, 0, 0, 0,
    ]);
    expect(summarizeLgdPixels(pixels)).toEqual({ validPixels: 1, meanOpacity: 0.5 });
  });

  it('ロゴの絵は灰色・黒・白の背景に重ねて横に並べる', () => {
    const g = { w: 2, h: 1 };
    const pixels = new Int16Array(g.w * g.h * LGD_VALUES_PER_PIXEL);
    // 画素0は白いロゴ（不透明度1）、画素1はロゴなし
    pixels.set([1000, 4096, 0, 0, 0, 0], 0);
    const preview = renderLogoPreview(pixels, g);
    expect(preview.width).toBe(2 * 3 + 2 * 2);
    expect(preview.height).toBe(1);
    const y = Array.from(preview.data.subarray(0, preview.width));
    // 灰色の背景、区切り、黒の背景、区切り、白の背景
    expect(y).toEqual([235, 126, 64, 64, 235, 16, 64, 64, 235, 235]);
  });
});

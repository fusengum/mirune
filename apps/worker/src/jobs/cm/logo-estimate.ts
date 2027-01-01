/**
 * ロゴ解析の計算。副作用なし。数式から書き起こした（GPLのコードは写していない）。
 *
 * ロゴ解析（`logo-scan.ts`）が呼び出す。
 *
 * 半透明のロゴが背景bに重なった画素の値fは、ロゴの不透明度α、ロゴの色Lとして
 *     f = b(1 − α) + Lα = A·b + B    （A = 1 − α、B = αL）
 * と書ける。ロゴの矩形の1画素外側の枠がほぼ単色の場面では、枠の値をその場面の背景bとみなせるので、
 * 画素ごと・色（Y・Cb・Cr）ごとに、場面をまたいだ (b, f) の組からAとBを回帰で求める。
 * 回帰は、fをbで説明する直線と、bをfで説明する直線（傾きと切片をfの式に直したもの）の平均を取る
 * （どちらか片方だけだと、bとfのどちらの誤差が大きいかで偏るため）。α = 1 − A、L = B ÷ α。
 *
 * CMの場面（ロゴがない、α = 0）や、ロゴがフェードしている場面が混ざると、αが小さく出る。1回目の推定のあと、
 * 各場面に「ロゴが重なっているか」を輝度で判定し、重なっている場面だけで推定し直す：
 *     d_p = α_p(L_p − b)（ロゴがあれば背景から動く量の見込み）、o_p = f_p − b（実際に動いた量）
 *     k = Σ o·d ÷ Σ d²（見込みへの当てはめの倍率）
 *     重なっている ⇔ k が [kMin, kMax] の中、かつ Σ(o − k·d)² < r × Σ o²（ロゴありの残差がロゴなしより十分小さい）
 *
 * CMの場面が多いと1回目の推定は大きく偏り（不透明度が小さく、色が大きく外れる）、倍率kが背景の明るさで大きく
 * 動くので、倍率の範囲で選ぶとロゴのある場面まで落ちる。そこで判定を繰り返す：最初は残差の比だけで選び、
 * その場面で推定し直してから、倍率と残差の両方で選ぶ（選んだ場面が変わらなくなるか、overlapRounds回まで）。
 *
 * 背景の明るいバラエティでは、白く淡い透かしが暗い背景でしか見えず、暗く平らな場面の多くがCMだと、
 * この手順では1回目の推定の不透明度がほぼ0になり、重なりの判定に1枚も通らない。そのときは、
 * 矩形の中のずれの形が互いに似た場面の「かたまり」と、反対側の明るさの平らな場面を種にしてやり直す
 * （LogoScanner.estimateFromCluster）。
 *
 * 入力の場面は、ffmpegが矩形とその1画素外側を切り出した yuv444p の生の画素（(w+2)×(h+2)、Y・Cb・Crの順の平面）。
 *
 * @see docs/design/cm-detection.md §4.3
 * @module
 */
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { LGD_VALUES_PER_PIXEL } from '@mirune/shared/domain';

/** 解析のしきい値。調整しやすいよう、ここの1か所にまとめる */
export const LOGO_SCAN_PARAMS = {
  /** 枠の値の最大 − 最小がこれ以下なら単色の場面とする（8 bit。AviUtlの既定30に当たる） */
  backgroundThreshold: 12,
  /** 単色の場面が足りなければ、しきい値をここまで上げて1回だけやり直す */
  retryBackgroundThreshold: 20,
  /** 単色の場面と、重なっていた場面の最少の数 */
  minUniformScenes: 30,
  minOverlapScenes: 30,
  /** 有効な画素（輝度の不透明度がvalidMinOpacity以上）の最少の数 */
  minValidPixels: 8,
  validMinOpacity: 0.05,
  /** 重なりの判定：当てはめの倍率の範囲と、残差の比の上限 */
  overlapScaleMin: 0.65,
  overlapScaleMax: 1.5,
  overlapResidualRatio: 0.88,
  /** 重なりの判定と推定し直しを繰り返す上限（1回目は残差の比だけで選ぶ） */
  overlapRounds: 4,
  /** 回帰の分母がこれより小さければ（背景がほとんど変わらない画素）、推定しない */
  minVariance: 1e-6,
  /**
   * bをfで説明する直線は、bとfの相関（決定係数）がこれ以上のときだけ平均に入れる。不透明に近い画素はfがほとんど
   * 背景に従わず、逆向きの傾きが大きく振れるため
   */
  reverseMinR2: 0.25,
  /**
   * 重なりの判定に使う画素（logoframeの生成と同じ数値。docs/design/cm-detection.md §4.3）：輝度の不透明度がvalidMinOpacity〜overlapMaxOpacity、
   * ロゴの色がoverlapColorMin〜overlapColorMax（8 bit）、ロゴの差 α(L − 背景) の絶対値がoverlapMinShift以上。
   * 使える画素がoverlapMinPixelsに届かなければ、重なっていないとする
   */
  overlapMaxOpacity: 1.4,
  overlapColorMin: -64,
  overlapColorMax: 320,
  overlapMinShift: 1,
  overlapMinPixels: 8,
  /*
   * 1回目の推定を「かたまり」を種にしてやり直すときの数値（docs/design/cm-detection.md §4.3）
   */
  /** 矩形の中の輝度が、背景から平均でこれ以上ずれた場面を、かたまりの候補にする */
  seedShift: 2.0,
  /** ずれの形の相関がこれを超える場面を、同じ形（同じロゴが見えている）とみなす */
  seedCorrelation: 0.7,
  /** 候補がこれより少なければ、かたまりを作らずに候補をそのまま種にする */
  seedMinScenes: 8,
  /**
   * 仲間の数を数える組み合わせの上限（候補がこれより多ければ、等間隔に選んだこの数の中で最も仲間の多い場面を探す）。
   * 組み合わせの数は候補の数の2乗で増えるので、全フレームで読み直したときにも数秒で済むよう抑える
   */
  seedSampleMax: 800,
  /** 矩形の中も平らとみなす、背景からのずれの平均の上限 */
  flatShiftMax: 1.0,
  /** かたまりの背景の平均が128未満なら、背景の輝度がこれ以上の平らな場面を添える */
  anchorBrightMin: 200,
  /** かたまりの背景の平均が128以上なら、背景の輝度がこれ以下の平らな場面を添える */
  anchorDarkMax: 40,
  /** 2回目に足す「ロゴが見えないはずの場面」：不透明度の中央値 × |ロゴの色の中央値 − 背景| がこれ未満 */
  neutralShiftMax: 1.5,
} as const;

/** 解析のしきい値の形（試験で一部を変えて渡せるよう、数の型にする） */
export type LogoScanParams = { readonly [K in keyof typeof LOGO_SCAN_PARAMS]: number };

/** ロゴの矩形の大きさ */
export interface ScanGeometry {
  /** 矩形の幅（符号化の画素） */
  w: number;
  /** 矩形の高さ（符号化の画素） */
  h: number;
}

/**
 * ffmpegが返す1場面の大きさ（バイト）を返す。枠を含めた (w+2)×(h+2) の3平面。
 *
 * @param g ロゴの矩形の大きさ
 * @returns 1場面のバイト数
 */
export const sceneBytes = (g: ScanGeometry): number => 3 * (g.w + 2) * (g.h + 2);

/**
 * 矩形の中の画素の数 × 3平面（一時ファイルに書く1場面の大きさ）を返す。
 *
 * @param g ロゴの矩形の大きさ
 * @returns 矩形の画素のバイト数
 */
export const rectBytes = (g: ScanGeometry): number => 3 * g.w * g.h;

/** Y・Cb・Crの3平面ごとの値（8 bit） */
export type Triple = [number, number, number];

/** 枠（矩形の1画素外側）の値の統計 */
export interface BorderStats {
  /** 平面ごとの最小 */
  min: Triple;
  /** 平面ごとの最大 */
  max: Triple;
  /** 並べた真ん中の半分の平均（背景の値） */
  background: Triple;
}

/**
 * 枠（1画素外側）の値を平面ごとに集め、最小・最大・背景の値を出す。
 *
 * @param scene ffmpegの1場面（`sceneBytes`の大きさ）
 * @param g ロゴの矩形の大きさ
 * @returns 枠の統計
 */
export function borderStats(scene: Uint8Array, g: ScanGeometry): BorderStats {
  const W = g.w + 2;
  const H = g.h + 2;
  const plane = W * H;
  const min: Triple = [255, 255, 255];
  const max: Triple = [0, 0, 0];
  const background: Triple = [0, 0, 0];
  const count = 2 * W + 2 * (H - 2);
  const values = new Uint8Array(count);
  for (let c = 0; c < 3; c += 1) {
    const base = c * plane;
    let n = 0;
    for (let x = 0; x < W; x += 1) {
      values[n++] = scene[base + x] ?? 0;
      values[n++] = scene[base + (H - 1) * W + x] ?? 0;
    }
    for (let y = 1; y < H - 1; y += 1) {
      values[n++] = scene[base + y * W] ?? 0;
      values[n++] = scene[base + y * W + W - 1] ?? 0;
    }
    values.sort();
    min[c] = values[0] ?? 0;
    max[c] = values[count - 1] ?? 0;
    const from = Math.floor(count / 4);
    const to = Math.max(from + 1, count - Math.floor(count / 4));
    let sum = 0;
    for (let i = from; i < to; i += 1) sum += values[i] ?? 0;
    background[c] = sum / (to - from);
  }
  return { min, max, background };
}

/**
 * 枠が単色に近いか（Y・Cb・Crのすべてで、最大 − 最小がしきい値以下）を判定する。
 *
 * @param stats 枠の統計
 * @param threshold 最大 − 最小の上限（8 bit）
 * @returns 単色に近ければtrue
 */
export const isUniformBorder = (stats: BorderStats, threshold: number): boolean =>
  stats.max.every((value, c) => value - (stats.min[c] ?? 0) <= threshold);

/**
 * 場面から矩形の中だけを取り出す（Y・Cb・Crの平面の順、各 w×h）。
 *
 * @param scene ffmpegの1場面（`sceneBytes`の大きさ）
 * @param g ロゴの矩形の大きさ
 * @returns 矩形の画素（`rectBytes`の長さ）
 */
export function extractRect(scene: Uint8Array, g: ScanGeometry): Uint8Array {
  const W = g.w + 2;
  const plane = W * (g.h + 2);
  const out = new Uint8Array(rectBytes(g));
  let n = 0;
  for (let c = 0; c < 3; c += 1) {
    for (let y = 0; y < g.h; y += 1) {
      const row = c * plane + (y + 1) * W + 1;
      out.set(scene.subarray(row, row + g.w), n);
      n += g.w;
    }
  }
  return out;
}

/** ロゴの推定結果 */
export interface LogoEstimate {
  /** 矩形の幅（符号化の画素） */
  w: number;
  /** 矩形の高さ（符号化の画素） */
  h: number;
  /** 平面ごと（Y・Cb・Cr）の各画素の不透明度（0〜1。推定できなければ0）。長さ 3×w×h */
  alpha: Float64Array;
  /** 平面ごとの各画素のロゴの色（8 bitの値。推定できなければ0） */
  color: Float64Array;
  /** 推定に使った場面の数 */
  scenes: number;
}

/**
 * 回帰の十分統計を足していく。背景bは場面ごとに平面で1つの値なので、Σb、Σb²は平面ごと、
 * Σf、Σf²、Σbfは画素ごとに持つ
 */
export class LogoAccumulator {
  readonly g: ScanGeometry;
  scenes = 0;
  private readonly sumB: Float64Array = new Float64Array(3);
  private readonly sumBB: Float64Array = new Float64Array(3);
  private readonly sumF: Float64Array;
  private readonly sumFF: Float64Array;
  private readonly sumBF: Float64Array;

  /**
   * 矩形の大きさごとに、十分統計の入れ物を作る。
   *
   * @param g ロゴの矩形の大きさ
   */
  constructor(g: ScanGeometry) {
    this.g = g;
    const size = 3 * g.w * g.h;
    this.sumF = new Float64Array(size);
    this.sumFF = new Float64Array(size);
    this.sumBF = new Float64Array(size);
  }

  /**
   * 1場面を足す。
   *
   * @param background 枠の背景の値
   * @param rect 矩形の画素（`extractRect`の形）
   */
  add(background: Triple, rect: Uint8Array): void {
    const pixels = this.g.w * this.g.h;
    for (let c = 0; c < 3; c += 1) {
      const b = background[c] ?? 0;
      this.sumB[c] = (this.sumB[c] ?? 0) + b;
      this.sumBB[c] = (this.sumBB[c] ?? 0) + b * b;
      const base = c * pixels;
      for (let p = 0; p < pixels; p += 1) {
        const f = rect[base + p] ?? 0;
        const i = base + p;
        this.sumF[i] = (this.sumF[i] ?? 0) + f;
        this.sumFF[i] = (this.sumFF[i] ?? 0) + f * f;
        this.sumBF[i] = (this.sumBF[i] ?? 0) + b * f;
      }
    }
    this.scenes += 1;
  }

  /**
   * 足した場面から、画素ごとの不透明度とロゴの色を推定する。場面が2つ未満なら、すべて0を返す。
   *
   * @param params 回帰のしきい値
   * @returns ロゴの推定結果
   */
  estimate(
    params: Pick<LogoScanParams, 'minVariance' | 'reverseMinR2'> = LOGO_SCAN_PARAMS,
  ): LogoEstimate {
    const { w, h } = this.g;
    const pixels = w * h;
    const alpha = new Float64Array(3 * pixels);
    const color = new Float64Array(3 * pixels);
    const n = this.scenes;
    if (n >= 2) {
      for (let c = 0; c < 3; c += 1) {
        const sb = this.sumB[c] ?? 0;
        const varB = n * (this.sumBB[c] ?? 0) - sb * sb;
        if (varB <= params.minVariance * n * n) continue;
        for (let p = 0; p < pixels; p += 1) {
          const i = c * pixels + p;
          const sf = this.sumF[i] ?? 0;
          const cov = n * (this.sumBF[i] ?? 0) - sb * sf;
          const varF = n * (this.sumFF[i] ?? 0) - sf * sf;
          // fをbで説明する直線
          const a1 = cov / varB;
          const b1 = (sf - a1 * sb) / n;
          let a = a1;
          let intercept = b1;
          // bをfで説明する直線 b = C·f + D を、f = (b − D) ÷ C に直す。fがほとんど変わらない（不透明なロゴ）
          // ときと、相関が弱いときは使わない
          const r2 = varF > 0 ? (cov * cov) / (varB * varF) : 0;
          if (varF > params.minVariance * n * n && r2 >= params.reverseMinR2) {
            const c2 = cov / varF;
            const d2 = (sb - c2 * sf) / n;
            a = (a1 + 1 / c2) / 2;
            intercept = (b1 - d2 / c2) / 2;
          }
          const opacity = 1 - a;
          if (!(opacity > 0) || !Number.isFinite(opacity)) continue;
          alpha[i] = Math.min(1, opacity);
          color[i] = intercept / opacity;
        }
      }
    }
    return { w, h, alpha, color, scenes: n };
  }
}

/** 場面にロゴが重なっているかの判定結果 */
export interface OverlapJudgement {
  /** ロゴが重なっていればtrue */
  overlaps: boolean;
  /** 当てはめの倍率k */
  scale: number;
  /** ロゴありの残差 ÷ ロゴなしの残差（ロゴなしの残差が0なら1） */
  residualRatio: number;
}

/**
 * 場面にロゴが重なっているかを、輝度で判定する。使うのは、`LOGO_SCAN_PARAMS`の数値に合う画素のみ。
 *
 * @param estimate 1回目の（または推定し直した）ロゴの推定
 * @param background 場面の背景の値
 * @param rect 場面の矩形の画素
 * @param params 判定のしきい値
 * @param checkScale falseなら倍率の範囲とロゴの色の範囲を見ない
 * @returns 判定の結果
 * @see docs/design/cm-detection.md §4.3
 */
export function judgeOverlap(
  estimate: LogoEstimate,
  background: Triple,
  rect: Uint8Array,
  params: Pick<
    LogoScanParams,
    | 'validMinOpacity'
    | 'overlapScaleMin'
    | 'overlapScaleMax'
    | 'overlapResidualRatio'
    | 'overlapMaxOpacity'
    | 'overlapColorMin'
    | 'overlapColorMax'
    | 'overlapMinShift'
    | 'overlapMinPixels'
  > = LOGO_SCAN_PARAMS,
  /**
   * falseなら倍率の範囲とロゴの色の範囲を見ない（CMの場面を含んだ偏った1回目の推定で選ぶとき。色が大きく外れ、
   * 範囲で選ぶとロゴのある場面まで落ちる）
   */
  checkScale = true,
): OverlapJudgement {
  const none: OverlapJudgement = { overlaps: false, scale: 0, residualRatio: 1 };
  const pixels = estimate.w * estimate.h;
  const b = background[0];
  let od = 0;
  let dd = 0;
  let oo = 0;
  let usable = 0;
  let shifted = 0;
  for (let p = 0; p < pixels; p += 1) {
    const a = estimate.alpha[p] ?? 0;
    const color = estimate.color[p] ?? 0;
    if (a < params.validMinOpacity || a > params.overlapMaxOpacity) continue;
    if (checkScale && (color < params.overlapColorMin || color > params.overlapColorMax)) continue;
    usable += 1;
    const d = a * (color - b);
    if (Math.abs(d) < params.overlapMinShift) continue;
    shifted += 1;
    const o = (rect[p] ?? 0) - b;
    od += o * d;
    dd += d * d;
    oo += o * o;
  }
  if (usable < params.overlapMinPixels || shifted < params.overlapMinPixels || dd <= 0) return none;
  const k = od / dd;
  // Σ(o − k·d)² = Σo² − 2kΣod + k²Σd²
  const residual = Math.max(0, oo - 2 * k * od + k * k * dd);
  const residualRatio = oo > 0 ? residual / oo : 1;
  const inScale = !checkScale || (k >= params.overlapScaleMin && k <= params.overlapScaleMax);
  const overlaps = k > 0 && inScale && oo > 0 && residualRatio < params.overlapResidualRatio;
  return { overlaps, scale: k, residualRatio };
}

/**
 * 矩形の中の輝度の、背景からのずれの平均を求める（ロゴが見えているほど大きい）。
 *
 * @param background 場面の背景の値
 * @param rect 場面の矩形の画素
 * @param g ロゴの矩形の大きさ
 * @returns ずれの平均（8 bit）
 */
export function lumaShift(background: Triple, rect: Uint8Array, g: ScanGeometry): number {
  const pixels = g.w * g.h;
  const b = background[0];
  let sum = 0;
  for (let p = 0; p < pixels; p += 1) sum += Math.abs((rect[p] ?? 0) - b);
  return pixels === 0 ? 0 : sum / pixels;
}

/**
 * 輝度のずれ（画素 − 背景）の並びから平均を引き、長さ1にしたもの。ずれがまったくなければnull。
 * 2つの場面のこれの内積が、ずれの形の相関になる。
 *
 * @param background 場面の背景の値
 * @param rect 場面の矩形の画素
 * @param g ロゴの矩形の大きさ
 * @returns ずれの形。ずれがなければnull
 */
export function shiftPattern(
  background: Triple,
  rect: Uint8Array,
  g: ScanGeometry,
): Float32Array | null {
  const pixels = g.w * g.h;
  const b = background[0];
  const out = new Float32Array(pixels);
  let mean = 0;
  for (let p = 0; p < pixels; p += 1) {
    const v = (rect[p] ?? 0) - b;
    out[p] = v;
    mean += v;
  }
  mean /= Math.max(1, pixels);
  let norm = 0;
  for (let p = 0; p < pixels; p += 1) {
    const v = (out[p] ?? 0) - mean;
    out[p] = v;
    norm += v * v;
  }
  if (!(norm > 0)) return null;
  const scale = 1 / Math.sqrt(norm);
  for (let p = 0; p < pixels; p += 1) out[p] = (out[p] ?? 0) * scale;
  return out;
}

/**
 * 2つのベクトルの内積を求める。
 *
 * @param a 一方のベクトル
 * @param b もう一方のベクトル（aと同じ長さ）
 * @returns 内積
 */
const dot = (a: Float32Array, b: Float32Array): number => {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
};

/**
 * 候補の場面の中で、相関がしきい値を超える仲間の最も多い場面の番号（patternsの添字）。同数なら先のもの。
 * 総当たりで数十秒かかることがあるので、1行ごとに譲る（録画の監視と再生も同じプロセスで動いている）。
 *
 * @param patterns 候補の場面の、ずれの形（`shiftPattern`）
 * @param threshold 仲間とみなす相関の下限（これを超えるもの）
 * @returns 仲間が最も多い場面の添字
 */
export async function mostConnected(
  patterns: readonly Float32Array[],
  threshold: number,
): Promise<number> {
  const counts = new Uint32Array(patterns.length);
  for (let i = 0; i < patterns.length; i += 1) {
    await yieldToEventLoop();
    const a = patterns[i];
    if (a === undefined) continue;
    // 自分自身も仲間に数える（相関は1）
    counts[i] = (counts[i] ?? 0) + 1;
    for (let j = i + 1; j < patterns.length; j += 1) {
      const b = patterns[j];
      if (b === undefined || dot(a, b) <= threshold) continue;
      counts[i] = (counts[i] ?? 0) + 1;
      counts[j] = (counts[j] ?? 0) + 1;
    }
  }
  let best = 0;
  for (let i = 1; i < counts.length; i += 1) {
    if ((counts[i] ?? 0) > (counts[best] ?? 0)) best = i;
  }
  return best;
}

/**
 * 有効な画素（輝度の不透明度がvalidMinOpacity〜overlapMaxOpacity）の、不透明度とロゴの色の中央値を求める。
 *
 * @param estimate ロゴの推定
 * @param params 有効な画素の不透明度の範囲
 * @returns 不透明度の中央値、ロゴの色の中央値（8 bit）、有効な画素の数
 */
export function logoMedians(
  estimate: LogoEstimate,
  params: Pick<LogoScanParams, 'validMinOpacity' | 'overlapMaxOpacity'> = LOGO_SCAN_PARAMS,
): { alpha: number; color: number; pixels: number } {
  const alphas: number[] = [];
  const colors: number[] = [];
  const pixels = estimate.w * estimate.h;
  for (let p = 0; p < pixels; p += 1) {
    const a = estimate.alpha[p] ?? 0;
    if (a < params.validMinOpacity || a > params.overlapMaxOpacity) continue;
    alphas.push(a);
    colors.push(estimate.color[p] ?? 0);
  }
  const median = (values: number[]) => {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((x, y) => x - y);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
      ? (sorted[mid] ?? 0)
      : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  };
  return { alpha: median(alphas), color: median(colors), pixels: alphas.length };
}

/**
 * 8 bitの輝度を、.lgdの尺度（AviUtlの内部の値）に直す。
 *
 * @param value 8 bitの輝度
 * @returns .lgdの値
 */
export const lumaToLgd = (value: number): number => ((value - 16) * 4096) / 219;
/**
 * 8 bitの色差を、.lgdの尺度に直す。
 *
 * @param value 8 bitの色差
 * @returns .lgdの値
 */
export const chromaToLgd = (value: number): number => ((value - 128) * 4096) / 224;
/**
 * .lgdの輝度の値を、8 bitに直す。
 *
 * @param value .lgdの値
 * @returns 8 bitの輝度
 */
export const lgdToLuma = (value: number): number => (value * 219) / 4096 + 16;
/**
 * .lgdの色差の値を、8 bitに直す。
 *
 * @param value .lgdの値
 * @returns 8 bitの色差
 */
export const lgdToChroma = (value: number): number => (value * 224) / 4096 + 128;

/** .lgdの値の範囲。外れた画素は0にする */
const LGD_VALUE_LIMIT = 16383;

/**
 * 推定を.lgdの画素（dp_y、y、dp_cb、cb、dp_cr、cr。不透明度は0〜1000）にする。
 *
 * @param estimate ロゴの推定
 * @returns .lgdの画素の並び
 */
export function toLgdPixels(estimate: LogoEstimate): Int16Array {
  const pixels = estimate.w * estimate.h;
  const out = new Int16Array(pixels * LGD_VALUES_PER_PIXEL);
  for (let p = 0; p < pixels; p += 1) {
    for (let c = 0; c < 3; c += 1) {
      const i = c * pixels + p;
      const dp = Math.round((estimate.alpha[i] ?? 0) * 1000);
      const raw = estimate.color[i] ?? 0;
      const value = Math.round(c === 0 ? lumaToLgd(raw) : chromaToLgd(raw));
      if (dp <= 0 || !Number.isFinite(value) || Math.abs(value) > LGD_VALUE_LIMIT) continue;
      out[p * LGD_VALUES_PER_PIXEL + c * 2] = dp;
      out[p * LGD_VALUES_PER_PIXEL + c * 2 + 1] = value;
    }
  }
  return out;
}

/**
 * 有効な画素の数と、その平均の不透明度（0〜1。輝度で見る）を数える。
 *
 * @param pixels .lgdの画素の並び
 * @param params 有効な画素の不透明度の下限
 * @returns 有効な画素の数と平均の不透明度
 */
export function summarizeLgdPixels(
  pixels: Int16Array,
  params: Pick<LogoScanParams, 'validMinOpacity'> = LOGO_SCAN_PARAMS,
): { validPixels: number; meanOpacity: number } {
  let valid = 0;
  let sum = 0;
  for (let i = 0; i < pixels.length; i += LGD_VALUES_PER_PIXEL) {
    const dp = (pixels[i] ?? 0) / 1000;
    if (dp < params.validMinOpacity) continue;
    valid += 1;
    sum += dp;
  }
  return { validPixels: valid, meanOpacity: valid === 0 ? 0 : sum / valid };
}

/** ロゴの絵の背景（8 bitのY・Cb・Cr）：灰色・黒・白 */
export const PREVIEW_BACKGROUNDS: readonly Triple[] = [
  [126, 128, 128],
  [16, 128, 128],
  [235, 128, 128],
];

/** 絵の区切りの幅（画素） */
const PREVIEW_GAP = 2;

/**
 * .lgdの画素を、背景ごとに重ねた絵（yuv444pの生の画素）にする。背景の数だけ横に並べる（間は区切りの色）。
 * 大きさは (w × 背景の数 + 区切り) × h。拡大と色の変換はffmpegに任せる。
 *
 * @param pixels .lgdの画素の並び
 * @param g ロゴの矩形の大きさ
 * @param backgrounds 重ねる背景（8 bitのY・Cb・Cr）
 * @returns 絵の大きさと、yuv444pの生の画素
 */
export function renderLogoPreview(
  pixels: Int16Array,
  g: ScanGeometry,
  backgrounds: readonly Triple[] = PREVIEW_BACKGROUNDS,
): { width: number; height: number; data: Uint8Array } {
  const width = g.w * backgrounds.length + PREVIEW_GAP * (backgrounds.length - 1);
  const height = g.h;
  const plane = width * height;
  const data = new Uint8Array(plane * 3);
  // 区切りは濃い灰色
  data.fill(64, 0, plane);
  data.fill(128, plane);
  backgrounds.forEach((bg, k) => {
    const left = k * (g.w + PREVIEW_GAP);
    for (let y = 0; y < g.h; y += 1) {
      for (let x = 0; x < g.w; x += 1) {
        const p = y * g.w + x;
        for (let c = 0; c < 3; c += 1) {
          const dp = (pixels[p * LGD_VALUES_PER_PIXEL + c * 2] ?? 0) / 1000;
          const raw = pixels[p * LGD_VALUES_PER_PIXEL + c * 2 + 1] ?? 0;
          const logo = c === 0 ? lgdToLuma(raw) : lgdToChroma(raw);
          const value = (bg[c] ?? 0) * (1 - dp) + logo * dp;
          data[c * plane + y * width + left + x] = Math.max(0, Math.min(255, Math.round(value)));
        }
      }
    }
  });
  return { width, height, data };
}

/** 単色の場面の控え（2回目の推定で読み直す）。本番は作業領域の一時ファイル、試験はメモリ */
export interface SceneStore {
  /** 場面を1つ控える */
  append: (scene: StoredScene) => Promise<void>;
  /** 控えた場面を、控えた順に読み直す */
  replay: () => AsyncIterable<StoredScene>;
}

/** 控えた1場面 */
export interface StoredScene {
  /** 枠の背景の値 */
  background: Triple;
  /** 枠の値の最大 − 最小（Y・Cb・Crの大きい方） */
  spread: number;
  /** extractRectの形 */
  rect: Uint8Array;
}

/**
 * メモリに控える場面の控えを作る（試験用）。
 *
 * @returns 場面の控え
 */
export function memorySceneStore(): SceneStore {
  const scenes: StoredScene[] = [];
  return {
    append: (scene) => {
      scenes.push({ ...scene, rect: scene.rect.slice() });
      return Promise.resolve();
    },
    replay: async function* () {
      for (const scene of scenes) yield await Promise.resolve(scene);
    },
  };
}

/** ロゴ解析で数えた場面と画素の数 */
export interface LogoScanCounts {
  /** 読んだ場面の数 */
  scenes: number;
  /** 単色の場面の数 */
  uniformScenes: number;
  /** ロゴが重なっていた場面の数 */
  overlapScenes: number;
  /** 有効な画素の数 */
  validPixels: number;
  /**
   * 1回目の推定の種。all：単色の場面すべて（AviUtlと同じ）、cluster：読み取れなかったので「かたまり」と
   * 反対側の平らな場面でやり直した（docs/design/cm-detection.md §4.3）
   */
  seed?: 'all' | 'cluster';
  /** cluster：かたまりの場面、添えた反対側の平らな場面、2回目に足したロゴが見えないはずの場面 */
  clusterScenes?: number;
  anchorScenes?: number;
  neutralScenes?: number;
}

/** ロゴ解析の結果。okなら.lgdの画素と推定、そうでなければ読み取れなかった理由 */
export type LogoScanOutcome =
  | {
      ok: true;
      pixels: Int16Array;
      estimate: LogoEstimate;
      stats: LogoScanCounts & { meanOpacity: number; backgroundThreshold: number };
    }
  | { ok: false; reason: 'few_uniform_scenes' | 'logo_unreadable'; stats: LogoScanCounts };

/**
 * 1本の録画のロゴ解析（docs/design/cm-detection.md §4.3の2〜5）。場面をaddSceneで順に渡し、最後にfinishを呼ぶ。
 * 単色の判定は、やり直しのしきい値（20）以下の場面をすべて控えておき、finishで既定のしきい値（12）の場面が
 * 足りなければ20を使う（録画を読み直さずに「しきい値を上げて1回だけやり直す」を行う）。
 * 推定は、まずAviUtlと同じく単色の場面すべてを1回目の種にし、読み取れなければ「かたまり」を種にしてやり直す
 * （docs/design/cm-detection.md §4.3）。Iフレームで読み取れなければ全フレームで読み直すのは、
 * 呼び出す側（logo-scan.ts）が行う
 */
export class LogoScanner {
  scenes = 0;
  /** spreadごとの控えた場面の数（0〜255） */
  private readonly spreadCounts = new Uint32Array(256);

  /**
   * 解析の入れ物を作る。
   *
   * @param g ロゴの矩形の大きさ
   * @param store 単色の場面の控え
   * @param params 解析のしきい値
   */
  constructor(
    readonly g: ScanGeometry,
    private readonly store: SceneStore,
    private readonly params: LogoScanParams = LOGO_SCAN_PARAMS,
  ) {}

  /**
   * しきい値以下の単色の場面の数を数える。
   *
   * @param threshold 枠の最大 − 最小の上限
   * @returns 場面の数
   */
  uniformScenes(threshold: number): number {
    let count = 0;
    for (let s = 0; s <= Math.min(255, threshold); s += 1) count += this.spreadCounts[s] ?? 0;
    return count;
  }

  /**
   * ffmpegの1場面を渡す。枠が単色に近ければ控える。
   *
   * @param scene 1場面（`sceneBytes`の大きさ）
   */
  async addScene(scene: Uint8Array): Promise<void> {
    this.scenes += 1;
    const stats = borderStats(scene, this.g);
    const spread = Math.max(...stats.max.map((value, c) => value - (stats.min[c] ?? 0)));
    if (spread > this.params.retryBackgroundThreshold) return;
    this.spreadCounts[spread] = (this.spreadCounts[spread] ?? 0) + 1;
    await this.store.append({
      background: stats.background,
      spread,
      rect: extractRect(scene, this.g),
    });
  }

  /**
   * 控えた場面から、ロゴを推定する。
   *
   * @returns 推定できたかと、その数
   */
  async finish(): Promise<LogoScanOutcome> {
    const p = this.params;
    const threshold =
      this.uniformScenes(p.backgroundThreshold) >= p.minUniformScenes
        ? p.backgroundThreshold
        : p.retryBackgroundThreshold;
    const uniformScenes = this.uniformScenes(threshold);
    const base: LogoScanCounts = {
      scenes: this.scenes,
      uniformScenes,
      overlapScenes: 0,
      validPixels: 0,
    };
    if (uniformScenes < p.minUniformScenes) {
      return { ok: false, reason: 'few_uniform_scenes', stats: base };
    }
    const plain = await this.estimateFromAll(threshold, base);
    if (plain.ok) return plain;
    return this.estimateFromCluster(threshold, base);
  }

  /**
   * 単色の場面（しきい値以下）を順に読む。
   *
   * @param threshold 枠の最大 − 最小の上限
   * @yields 場面と、単色の場面の中の通し番号（`index`）
   */
  private async *uniform(threshold: number): AsyncGenerator<StoredScene & { index: number }> {
    let index = 0;
    for await (const scene of this.store.replay()) {
      if (scene.spread > threshold) continue;
      yield { ...scene, index };
      index += 1;
    }
  }

  /**
   * 推定を.lgdの画素にし、ロゴを読み取れたかを判定する。
   *
   * @param estimate ロゴの推定
   * @param counts 数えた場面の数
   * @param threshold 使った単色のしきい値
   * @returns 解析の結果
   */
  private conclude(
    estimate: LogoEstimate,
    counts: LogoScanCounts,
    threshold: number,
  ): LogoScanOutcome {
    const p = this.params;
    const pixels = toLgdPixels(estimate);
    const { validPixels, meanOpacity } = summarizeLgdPixels(pixels, p);
    const stats = { ...counts, validPixels };
    if (counts.overlapScenes < p.minOverlapScenes || validPixels < p.minValidPixels) {
      return { ok: false, reason: 'logo_unreadable', stats };
    }
    return {
      ok: true,
      pixels,
      estimate,
      stats: { ...stats, meanOpacity, backgroundThreshold: threshold },
    };
  }

  /**
   * AviUtlと同じ手順：単色の場面すべてで1回目の推定をし、ロゴが重なっていた場面だけで推定し直す
   * （CMの場面と、ロゴがフェードしている場面が落ちる）。選んだ場面が変わらなくなるまで繰り返す。
   * 1回目の推定は偏っているので、最初は倍率を見ない。
   *
   * @param threshold 単色のしきい値
   * @param base 数えた場面の数
   * @returns 解析の結果
   */
  private async estimateFromAll(threshold: number, base: LogoScanCounts): Promise<LogoScanOutcome> {
    const p = this.params;
    const first = new LogoAccumulator(this.g);
    for await (const scene of this.uniform(threshold)) first.add(scene.background, scene.rect);
    let estimate = first.estimate(p);
    let selected: boolean[] = [];
    let overlapScenes = 0;
    for (let round = 0; round < p.overlapRounds; round += 1) {
      const next = new LogoAccumulator(this.g);
      const picks: boolean[] = [];
      for await (const scene of this.uniform(threshold)) {
        const pick = judgeOverlap(estimate, scene.background, scene.rect, p, round > 0).overlaps;
        picks.push(pick);
        if (pick) next.add(scene.background, scene.rect);
      }
      overlapScenes = next.scenes;
      if (overlapScenes < 2) break;
      estimate = next.estimate(p);
      const stable = picks.length === selected.length && picks.every((v, i) => v === selected[i]);
      selected = picks;
      if (stable) break;
    }
    return this.conclude(estimate, { ...base, overlapScenes, seed: 'all' }, threshold);
  }

  /**
   * 「かたまり」を種にしたやり直し（docs/design/cm-detection.md §4.3）：
   *  1. 矩形の中が背景からseedShift以上ずれた場面のうち、ずれの形の相関がseedCorrelationを超える仲間の
   *     最も多い場面と、その仲間を種にする（ロゴは場面によらず同じ形なので、透かしの見えている場面が集まる）
   *  2. かたまりの背景の平均と反対側の明るさの、矩形の中も平らな場面を種に添える（回帰の傾きを決めるため）
   *  3. 1回目の推定で重なっていた場面に、ロゴが見えないはずの平らな場面を足して推定し直す
   *
   * @param threshold 単色のしきい値
   * @param base 数えた場面の数
   * @returns 解析の結果
   */
  private async estimateFromCluster(
    threshold: number,
    base: LogoScanCounts,
  ): Promise<LogoScanOutcome> {
    const p = this.params;
    const g = this.g;
    const shifts: number[] = [];
    const backgrounds: number[] = [];
    const candidates: number[] = [];
    for await (const scene of this.uniform(threshold)) {
      const shift = lumaShift(scene.background, scene.rect, g);
      shifts.push(shift);
      backgrounds.push(scene.background[0]);
      if (shift >= p.seedShift) candidates.push(scene.index);
    }

    const seed = new Set<number>();
    if (candidates.length < p.seedMinScenes) {
      for (const index of candidates) seed.add(index);
    } else {
      // 仲間の最も多い場面を、等間隔に選んだ候補の中から探す
      const sampleSize = Math.min(candidates.length, p.seedSampleMax);
      const sampled = new Set<number>();
      for (let k = 0; k < sampleSize; k += 1) {
        const index = candidates[Math.floor((k * candidates.length) / sampleSize)];
        if (index !== undefined) sampled.add(index);
      }
      const patterns: Float32Array[] = [];
      for await (const scene of this.uniform(threshold)) {
        if (!sampled.has(scene.index)) continue;
        const pattern = shiftPattern(scene.background, scene.rect, g);
        if (pattern !== null) patterns.push(pattern);
      }
      const reference = patterns[await mostConnected(patterns, p.seedCorrelation)];
      const isCandidate = new Set(candidates);
      if (reference !== undefined) {
        for await (const scene of this.uniform(threshold)) {
          if (!isCandidate.has(scene.index)) continue;
          const pattern = shiftPattern(scene.background, scene.rect, g);
          if (pattern !== null && dot(pattern, reference) > p.seedCorrelation)
            seed.add(scene.index);
        }
      }
    }
    const clusterScenes = seed.size;

    let anchorScenes = 0;
    if (clusterScenes > 0) {
      let sum = 0;
      for (const index of seed) sum += backgrounds[index] ?? 0;
      const mean = sum / clusterScenes;
      const far = (b: number) => (mean < 128 ? b >= p.anchorBrightMin : b <= p.anchorDarkMax);
      for (let index = 0; index < shifts.length; index += 1) {
        if (seed.has(index)) continue;
        if (far(backgrounds[index] ?? 0) && (shifts[index] ?? 0) < p.flatShiftMax) {
          seed.add(index);
          anchorScenes += 1;
        }
      }
    }
    const counts: LogoScanCounts = { ...base, seed: 'cluster', clusterScenes, anchorScenes };

    const first = new LogoAccumulator(g);
    for await (const scene of this.uniform(threshold)) {
      if (seed.has(scene.index)) first.add(scene.background, scene.rect);
    }
    if (first.scenes < 2) {
      return { ok: false, reason: 'logo_unreadable', stats: { ...counts, neutralScenes: 0 } };
    }
    const rough = first.estimate(p);
    const medians = logoMedians(rough, p);
    const next = new LogoAccumulator(g);
    let overlapScenes = 0;
    let neutralScenes = 0;
    for await (const scene of this.uniform(threshold)) {
      if (judgeOverlap(rough, scene.background, scene.rect, p, true).overlaps) {
        next.add(scene.background, scene.rect);
        overlapScenes += 1;
        continue;
      }
      const invisible =
        medians.pixels >= p.overlapMinPixels &&
        medians.alpha * Math.abs(medians.color - scene.background[0]) < p.neutralShiftMax &&
        (shifts[scene.index] ?? 0) < p.flatShiftMax;
      if (invisible) {
        next.add(scene.background, scene.rect);
        neutralScenes += 1;
      }
    }
    const estimate = overlapScenes >= p.minOverlapScenes ? next.estimate(p) : rough;
    return this.conclude(estimate, { ...counts, overlapScenes, neutralScenes }, threshold);
  }
}

/**
 * 記録の頭からの時刻をバイト位置にする。
 *
 * ビットレートは番組の中で変わる（CMなど）ので、線形の推定だけでは±30秒ずれる。
 * 推定した位置の最初のPTSを読んで、ずれの分だけ動かす。1回で±9秒、2回で±1秒の見込み。
 * 副作用はなく、PTSを読む部分は引数で受ける（単体テスト用）。
 *
 * @see docs/design/playback.md §9.3
 * @module
 */
import { TS_PACKET } from './ts-time';

/** {@link locateByTime}の引数 */
export interface LocateInput {
  /** 記録の頭から、探したい位置（秒） */
  targetSec: number;
  /** 記録の大きさ（バイト）と長さ（秒）。平均のビットレートに使う */
  sizeBytes: number;
  durationSec: number;
  /**
   * 記録の頭からのバイト位置の最初の映像PTSを、記録の頭からの秒にして返す。読めなければnull
   * （呼び出し側が、記録の先頭のPTSとの差を取って渡す）
   */
  probe: (rel: number) => Promise<number | null>;
  /** 補正の回数（既定3。測定は最大rounds + 1回） */
  rounds?: number;
  /** 補正の収束とみなす誤差（秒） */
  toleranceSec?: number;
}

/** {@link locateByTime}の結果 */
export interface Located {
  /** 読み始めるバイト位置（188の倍数） */
  rel: number;
  /** その位置の映像が、記録の頭から何秒か（probeできなければ推定値） */
  actualSec: number;
  /** probeが使えた回数 */
  probes: number;
}

/**
 * バイト位置を188の倍数に切り下げる
 *
 * @param bytes バイト位置
 * @returns TSパケットの境界に合わせた位置
 */
const align = (bytes: number): number => Math.floor(bytes / TS_PACKET) * TS_PACKET;

/**
 * targetより少し手前（biasSec）に着くように探す。手前から始めれば、利用者が選んだ位置を欠かさない
 * （プレーヤーはoriginSecとtargetの差だけ進めて始める）。
 *
 * @param input 目標の位置、記録の大きさと長さ、PTSを読む関数
 * @returns 読み始めるバイト位置と、その位置の映像の秒
 */
export async function locateByTime(input: LocateInput): Promise<Located> {
  const { sizeBytes, durationSec, probe } = input;
  const rounds = input.rounds ?? 3;
  const tolerance = input.toleranceSec ?? 0.5;
  const rate = sizeBytes / Math.max(durationSec, 1);
  const maxRel = Math.max(0, align(sizeBytes) - TS_PACKET * 1000);
  const clampRel = (rel: number): number => Math.min(maxRel, Math.max(0, align(rel)));

  // 少し手前を狙う：補正の残りの誤差で、先に行き過ぎないように
  const aim = Math.max(0, input.targetSec - 1);
  let rel = clampRel(rate * aim);
  let actual = rel / rate;
  let probes = 0;

  // 測定の記録：目標以前に着いた最良の点（lo）と、目標を過ぎた最良の点（hi）。両方あれば間を補間する
  let lo: { rel: number; sec: number } | null = null;
  let hi: { rel: number; sec: number } | null = null;
  let previous: { rel: number; sec: number } | null = null;
  for (let round = 0; ; round += 1) {
    const measured = await probe(rel);
    probes += 1;
    if (measured === null) break;
    actual = measured;
    const error = aim - measured;
    const point = { rel, sec: measured };
    if (measured <= aim + 0.5) {
      if (lo === null || measured > lo.sec) lo = point;
    } else if (hi === null || measured < hi.sec) {
      hi = point;
    }
    // 少し手前に着いていて、誤差が小さければ終わり
    const close = error >= -0.5 && error <= tolerance + 1;
    if (close || round >= rounds) break;
    let next: number;
    if (lo !== null && hi !== null && hi.sec > lo.sec) {
      next = lo.rel + ((aim - lo.sec) * (hi.rel - lo.rel)) / (hi.sec - lo.sec);
    } else {
      let localRate = rate;
      if (previous !== null && Math.abs(measured - previous.sec) > 0.1) {
        const slope = (rel - previous.rel) / (measured - previous.sec);
        if (slope > 0) localRate = slope;
      }
      next = rel + error * localRate;
    }
    previous = point;
    const aligned = clampRel(next);
    if (aligned === rel) break;
    rel = aligned;
  }
  // 最後の測定が目標を過ぎていても、手前に着いた点があればそちらから始める（選んだ位置を欠かさない）
  if (lo !== null && actual > aim + 0.5) return { rel: lo.rel, actualSec: lo.sec, probes };
  return { rel, actualSec: actual, probes };
}

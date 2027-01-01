/**
 * 変換の設定画面に出す「1日分を処理しきれるか」の計算。
 *
 * 副作用のない関数のみ。1日に増える変換の量（残す時間帯の合計）と、ワーカーが1日に変換できる量を比べる。
 *
 * @module
 */

/**
 * 実測がないときの倍速の目安。NVENC（GTX 1080）の実測では、切り出し・検査を含めた1本あたりで
 * 5〜6.6倍速だった。低いほうを取る
 */
export const DEFAULT_SPEED_FACTOR = 5;

/**
 * ソフトウェア（HWを使わない）変換の倍速の目安。4コアのCPUの実測で、一括の変換は0.51〜0.52倍速だった。
 * 低いほうを丸める
 */
export const SOFTWARE_SPEED_FACTOR = 0.5;

/** 容量の計算に使うワーカー1台の情報 */
export interface EncodeWorkerInput {
  /** 同時に動かす変換の数 */
  concurrency: number;
  /** 変換する時間帯（時）。両方nullなら常時。start === endも常時とみなす */
  windowStart: number | null;
  /** 変換する時間帯の終わり（時）。windowStartと同じく、nullなら常時 */
  windowEnd: number | null;
  /** 実測の倍速（番組の長さ ÷ 変換にかかった時間）。nullなら既定の目安 */
  speedFactor: number | null;
  /** 変換に使える状態か（エンコーダーが準備中・ツールがない・止まっているworkerは数えない） */
  available: boolean;
}

/** 容量の計算の入力 */
export interface EncodeCapacityInput {
  /** 1日に変換する番組の長さの合計（時間）。残す時間帯の合計 */
  contentHoursPerDay: number;
  /** ワーカー */
  workers: readonly EncodeWorkerInput[];
}

/** 容量の計算の結果 */
export interface EncodeCapacity {
  /** 1日に変換する番組の長さの合計（時間） */
  contentHoursPerDay: number;
  /** ワーカーが1日に変換できる番組の長さの合計（時間） */
  capacityHoursPerDay: number;
  /** 必要な時間に対する余裕（1なら同じ。2なら倍の余裕） */
  ratio: number | null;
  /** 1日分を1日以内に処理しきれるか */
  ok: boolean;
  /** 実測のないworkerがあり、目安の倍速で計算した */
  estimated: boolean;
  /** 使えるworkerがない */
  noWorker: boolean;
  /** 変換する時間帯を24時間より短く決めているworkerがある（外では、消えそうな番組と残した番組のみ変換する） */
  windowed: boolean;
}

/**
 * 変換する時間帯の長さを求める。
 *
 * @param start 時間帯の始まり（時）。nullなら常時
 * @param end 時間帯の終わり（時）。nullなら常時
 * @returns 長さ（時間）。常時なら24
 */
export function windowHours(start: number | null, end: number | null): number {
  if (start === null || end === null || start === end) return 24;
  return end > start ? end - start : 24 - start + end;
}

/**
 * 日本時間の時が、変換する時間帯に入るか。
 *
 * @param hour 日本時間の時（0〜23）
 * @param start 時間帯の始まり（時）。nullなら常時
 * @param end 時間帯の終わり（時）。nullなら常時
 * @returns 入るか、常時ならtrue
 */
export function isWithinWindow(hour: number, start: number | null, end: number | null): boolean {
  if (start === null || end === null || start === end) return true;
  return end > start ? hour >= start && hour < end : hour >= start || hour < end;
}

/**
 * 1日分の変換を処理しきれるか見積もる。
 *
 * @param input 1日に変換する量と、ワーカー
 * @returns 見積もり
 */
export function estimateEncodeCapacity(input: EncodeCapacityInput): EncodeCapacity {
  let capacity = 0;
  let estimated = false;
  let usable = 0;
  let windowed = false;
  for (const worker of input.workers) {
    if (!worker.available) continue;
    usable += 1;
    if (windowHours(worker.windowStart, worker.windowEnd) < 24) windowed = true;
    if (worker.speedFactor === null) estimated = true;
    const speed = worker.speedFactor ?? DEFAULT_SPEED_FACTOR;
    capacity += windowHours(worker.windowStart, worker.windowEnd) * worker.concurrency * speed;
  }
  const content = Math.max(0, input.contentHoursPerDay);
  const ratio = content === 0 ? null : capacity / content;
  return {
    contentHoursPerDay: content,
    capacityHoursPerDay: capacity,
    ratio,
    ok: usable > 0 && (ratio === null || ratio >= 1),
    estimated,
    noWorker: usable === 0,
    windowed,
  };
}

/**
 * 変換の履歴から倍速を求める。番組の長さの合計 ÷ かかった時間の合計にする。
 * 1本ごとの平均ではなく合計の比にして、短い番組の切り出しの固定費に引きずられないようにする。
 *
 * @param jobs 変換の履歴。番組の長さ（ミリ秒）とかかった時間（秒）
 * @returns 倍速。記録がなければnull
 */
export function speedFactorOf(
  jobs: readonly { durationMs: number; totalSeconds: number }[],
): number | null {
  let duration = 0;
  let elapsed = 0;
  for (const job of jobs) {
    if (!(job.durationMs > 0) || !(job.totalSeconds > 0)) continue;
    duration += job.durationMs / 1000;
    elapsed += job.totalSeconds;
  }
  return elapsed === 0 ? null : duration / elapsed;
}

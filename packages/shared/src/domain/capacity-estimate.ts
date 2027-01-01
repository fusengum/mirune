/**
 * 残す時間帯の画面と初期設定ウィザードに出す、容量の見積もり。
 *
 * 副作用のない関数のみ。値はすべてバイト（表示の単位は画面側で選ぶ）。
 *
 * @module
 */
import type { StoreMode } from './conversion';
import type { QualityTier } from './profiles';
import { DEFAULT_GB_PER_HOUR } from './ring';

const GB = 1e9;

/**
 * 変換で減らない、映像以外（音声・字幕・データ放送）の1時間あたりの大きさ（GB）。
 * 実測2.76 Mbps ≒ 1.24 GB/時
 */
export const NON_VIDEO_GB_PER_HOUR = 1.24;

/**
 * 変換後の映像だけの1時間あたりの大きさ（GB）。実測：
 * 標準（qvbr 36）は実際の変換で全体2.42〜2.69 GB/時 → 映像 約1.2〜1.45 GB/時。
 * 高画質（qvbr 32）と長時間（qvbr 40）は2つの場面の映像ビットレートの中間
 * （32：4.27〜6.86 Mbps、40：1.27〜2.44 Mbps）から見積もった仮の値
 */
export const VIDEO_GB_PER_HOUR: Record<QualityTier, number> = {
  high: 2.5,
  standard: 1.4,
  long: 0.85,
};

/** 変換済みの1時間あたりの大きさ（GB）。映像 + 映像以外。標準は約2.6 GB/時 */
export const CONVERTED_GB_PER_HOUR: Record<QualityTier, number> = {
  high: VIDEO_GB_PER_HOUR.high + NON_VIDEO_GB_PER_HOUR,
  standard: VIDEO_GB_PER_HOUR.standard + NON_VIDEO_GB_PER_HOUR,
  long: VIDEO_GB_PER_HOUR.long + NON_VIDEO_GB_PER_HOUR,
};

/** 実際に変換した番組の大きさから求めた、局×画質ごとのGB/時。なければ既定値（CONVERTED_GB_PER_HOUR） */
export type ConvertedRates = Partial<Record<QualityTier, number>>;

/**
 * 変換済みの1時間あたりの大きさ（GB）。実測があればそれを、なければ既定値を使う。
 *
 * @param quality 画質
 * @param measured 局ごとの実測
 * @returns GB/時
 */
export function convertedGbPerHour(quality: QualityTier, measured?: ConvertedRates | null): number {
  const value = measured?.[quality];
  return value !== undefined && value > 0 ? value : CONVERTED_GB_PER_HOUR[quality];
}

/**
 * 変換済みの大きさの実測（局×画質）。大きさの合計 ÷ 長さの合計でGB/時にする。
 * 短い記録のぶれを避けるため、合計がminHours時間（既定1時間）に満たない組は採用しない。
 *
 * @param rows 変換済みの番組の大きさ（バイト）と長さ（ミリ秒）
 * @param minHours 採用する最小の合計時間（時間）
 * @returns GB/時。採用できなければnull
 */
export function measuredConvertedRate(
  rows: readonly { sizeBytes: number; durationMs: number }[],
  minHours = 1,
): number | null {
  let bytes = 0;
  let ms = 0;
  for (const row of rows) {
    if (!(row.sizeBytes > 0) || !(row.durationMs > 0)) continue;
    bytes += row.sizeBytes;
    ms += row.durationMs;
  }
  if (ms < minHours * 3_600_000) return null;
  return bytes / GB / (ms / 3_600_000);
}

/**
 * DR（放送画質）の1時間あたりの大きさ（GB）の目安。局ごとの実測がないときに使う。
 * 地デジは全録の書き込みの実測、BSはBS11の実測（ほかのBSの局は未実測）。CSは未実測のため地デジと同じ値
 */
export const BROADCAST_GB_PER_HOUR: Record<'GR' | 'BS' | 'CS', number> = {
  GR: DEFAULT_GB_PER_HOUR,
  BS: 8.5,
  CS: DEFAULT_GB_PER_HOUR,
};

/** 見積もりの対象になる局の設定 */
export interface EstimateChannel {
  /** 全録するか */
  timeshiftEnabled: boolean;
  /** 24ビット。bit0 = 0時台 */
  keepHoursMask: number;
  /** DR（放送画質）で残す日数 */
  ringDays: number;
  /** 変換済みの保持期間（日） */
  retentionDays: number;
  /** 変換の画質 */
  quality: QualityTier;
  /** 局ごとの実測のDR（放送画質）の大きさ（GB/時）。nullなら既定の換算値 */
  measuredGbPerHour?: number | null;
  /** 局ごとの、実際に変換した番組から求めた画質ごとのGB/時。なければ既定値 */
  measuredConverted?: ConvertedRates | null;
  /** 放送の種類。DR（放送画質）のまま残すときの、実測がない局の大きさの目安に使う。省けば地デジの値 */
  type?: 'GR' | 'BS' | 'CS';
}

/** 容量の見積もり */
export interface CapacityEstimate {
  /** 全録する局の数 */
  channels: number;
  /** 1日に変換して残す時間（全録する局の、残す時間帯の合計） */
  keepHoursPerDay: number;
  /** DR（放送画質）に要る容量（時間帯に関係なく一定） */
  ringBytes: number;
  /**
   * 残す番組が保持期間ぶん溜まったときの容量。変換して残すときは変換済み、DR（放送画質）のまま残すときは
   * 保存先にコピーしたDRの大きさ
   */
  convertedBytes: number;
}

/**
 * 24ビットの時間帯のうち、選ばれている時間の数を数える。
 *
 * @param mask 24ビットの時間帯（bit0 = 0時台）
 * @returns 選ばれている時間の数
 */
export function countKeepHours(mask: number): number {
  let count = 0;
  for (let hour = 0; hour < 24; hour += 1) if ((mask & (1 << hour)) !== 0) count += 1;
  return count;
}

/**
 * 全録する局の設定から、容量を見積もる。
 *
 * DR（放送画質）のまま残すときは、残す番組もDRの大きさで数える（画質と変換の実測は使わない）。
 *
 * @param channels 局の設定。全録しない局は数えない
 * @param mode 番組の残し方。省けば変換して残す
 * @returns 見積もり
 */
export function estimateCapacity(
  channels: readonly EstimateChannel[],
  mode: StoreMode = 'convert',
): CapacityEstimate {
  let keepHoursPerDay = 0;
  let ringBytes = 0;
  let convertedBytes = 0;
  let count = 0;
  for (const channel of channels) {
    if (!channel.timeshiftEnabled) continue;
    count += 1;
    const hours = countKeepHours(channel.keepHoursMask);
    keepHoursPerDay += hours;
    const gbPerHour = channel.measuredGbPerHour ?? DEFAULT_GB_PER_HOUR;
    ringBytes += channel.ringDays * 24 * gbPerHour * GB;
    const keptGbPerHour =
      mode === 'dr'
        ? (channel.measuredGbPerHour ?? BROADCAST_GB_PER_HOUR[channel.type ?? 'GR'])
        : convertedGbPerHour(channel.quality, channel.measuredConverted);
    convertedBytes += hours * keptGbPerHour * channel.retentionDays * GB;
  }
  return { channels: count, keepHoursPerDay, ringBytes, convertedBytes };
}

/**
 * 局1つのリングの大きさ。放送画質の期間を変えたときの差を見せるのに使う。
 *
 * @param ringDays DR（放送画質）で残す日数
 * @param measuredGbPerHour 局ごとの実測（GB/時）。nullやundefinedなら既定値
 * @returns バイト数
 */
export function ringBytesOf(
  ringDays: number,
  measuredGbPerHour: number | null | undefined,
): number {
  return ringDays * 24 * (measuredGbPerHour ?? DEFAULT_GB_PER_HOUR) * GB;
}

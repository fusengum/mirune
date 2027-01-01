/**
 * 変換ワーカーごとの設定。
 *
 * DBのworkersが正で、encoder（DBにつながない）にはRedisのhashで渡す。
 * web（設定画面）とcoordinator（起動時）が同じ形で書き、encoderが起動時と1分ごとに読む。
 *
 * @see docs/design/encoders.md
 * @module
 */

import { z } from 'zod';
import { CM_DETECT_CONCURRENCY_MAX } from './cm-shared-source';

/** 変換のエンコーダーの指定。autoは使えるものから自動で選ぶ */
export const encodeBackendValues = ['auto', 'nvenc', 'qsv', 'amf', 'software'] as const;
/** 変換のエンコーダーの指定 */
export type EncodeBackend = (typeof encodeBackendValues)[number];

/**
 * 変換で動くエンコーダー。作っていないものは選択肢として見せるが「準備中」にする。
 * 今はすべて動く。QSVとAMDは、IntelとAMDの実機では未確認
 */
export const readyEncodeBackends: readonly EncodeBackend[] = [
  'auto',
  'nvenc',
  'qsv',
  'amf',
  'software',
];

/** 実際に変換するエンコーダーの種類（autoを除く） */
export type EncoderId = Exclude<EncodeBackend, 'auto'>;

/** 「自動」で選ぶ順。ソフトウェアは入れない（遅く、黙って切り替えると1日分を処理しきれなくなる。docs/design/encoders.md §5.2） */
export const AUTO_ENCODER_ORDER: readonly EncoderId[] = ['nvenc', 'qsv', 'amf'];

/**
 * workers.capabilitiesの`encoders`（このマシンで使えるエンコーダー）を読む。
 * 古いバージョンが書いた行にはない（null。画面は絞り込まない）。
 *
 * @param capabilities workers.capabilitiesの値
 * @returns 使えるエンコーダー。読めなければnull
 */
export function parseCapableEncoders(capabilities: unknown): EncoderId[] | null {
  if (typeof capabilities !== 'object' || capabilities === null) return null;
  const list = (capabilities as Record<string, unknown>).encoders;
  if (!Array.isArray(list)) return null;
  return list.filter(
    (value): value is EncoderId =>
      typeof value === 'string' &&
      (encodeBackendValues as readonly string[]).includes(value) &&
      value !== 'auto',
  );
}

/**
 * このマシンで使えないと分かっているエンコーダーか判定する（encodersが分かり、そこにない。自動は常に選べる）。
 *
 * @param available このマシンで使えるエンコーダー。分からなければnull
 * @param backend 判定するエンコーダーの指定
 * @returns 使えないと分かっていればtrue
 */
export const isUnavailableBackend = (
  available: readonly EncoderId[] | null,
  backend: EncodeBackend,
): boolean => available !== null && backend !== 'auto' && !available.includes(backend);

/**
 * 変換で動くエンコーダーか判定する。
 *
 * @param backend エンコーダーの指定
 * @returns 動くならtrue
 */
export const isReadyBackend = (backend: EncodeBackend): boolean =>
  readyEncodeBackends.includes(backend);

/**
 * 視聴のためのトランスコード（streamerのffmpeg）で動くエンコーダー。番組の変換と違い、ソフトウェア（libx264）でも
 * 動かせる。QSVとAMDはどちらもVA-APIで動かす（docs/design/encoders.md §3.2）
 */
export const readyStreamBackends: readonly EncodeBackend[] = [
  'auto',
  'nvenc',
  'qsv',
  'amf',
  'software',
];

/**
 * 視聴のためのトランスコードで動くエンコーダーか判定する。
 *
 * @param backend エンコーダーの指定
 * @returns 動くならtrue
 */
export const isReadyStreamBackend = (backend: EncodeBackend): boolean =>
  readyStreamBackends.includes(backend);

/** 変換ワーカーごとの設定のスキーマ */
export const workerSettingsSchema = z.object({
  /** 番組の変換に使うエンコーダー */
  encodeBackend: z.enum(encodeBackendValues),
  /** 視聴のためのトランスコードに使うエンコーダー（streamerが読む） */
  streamBackend: z.enum(encodeBackendValues),
  /** 同時に変換する数 */
  concurrency: z.number().int().min(1).max(8),
  /** 変換が失敗し続けたとき、最後の試行をソフトウェアで行う（workers.software_fallback）。古いバージョンのhashにはない */
  softwareFallback: z.boolean().optional(),
  /** 変換する時間帯の始まり（時）。両方nullなら常時 */
  windowStart: z.number().int().min(0).max(23).nullable(),
  /** 変換する時間帯の終わり（時） */
  windowEnd: z.number().int().min(0).max(24).nullable(),
  /**
   * CMの位置を同時に調べる数の上限（workers.cm_detect_concurrency。docs/design/cm-detection.md §4.22）。
   * 古いバージョンが書いたhashにはない。encoderはないときCM_DETECT_CONCURRENCY_DEFAULTとして扱う
   */
  cmDetectConcurrency: z.number().int().min(1).max(CM_DETECT_CONCURRENCY_MAX).optional(),
});
/** 変換ワーカーごとの設定 */
export type WorkerSettings = z.infer<typeof workerSettingsSchema>;

/**
 * Redisのhashの値（文字列）から設定を読む。
 *
 * @param raw Redisのhashの値
 * @returns 設定。形が違えばnull（encoderは環境変数の値のままにする）
 */
export function parseWorkerSettings(raw: Record<string, string>): WorkerSettings | null {
  const parsed = workerSettingsSchema.safeParse({
    encodeBackend: raw.encodeBackend,
    // 古いバージョンが書いたhashにはstreamBackendがない。自動として読む
    streamBackend:
      raw.streamBackend === undefined || raw.streamBackend === '' ? 'auto' : raw.streamBackend,
    concurrency: Number(raw.concurrency),
    ...(raw.softwareFallback === undefined || raw.softwareFallback === ''
      ? {}
      : { softwareFallback: raw.softwareFallback === '1' }),
    windowStart:
      raw.windowStart === undefined || raw.windowStart === '' ? null : Number(raw.windowStart),
    windowEnd: raw.windowEnd === undefined || raw.windowEnd === '' ? null : Number(raw.windowEnd),
    ...(raw.cmDetectConcurrency === undefined || raw.cmDetectConcurrency === ''
      ? {}
      : { cmDetectConcurrency: Number(raw.cmDetectConcurrency) }),
  });
  return parsed.success ? parsed.data : null;
}

/**
 * 設定をRedisのhashに書く形にする。
 *
 * @param settings 設定
 * @returns Redisのhashに書く値
 */
export function serializeWorkerSettings(settings: WorkerSettings): Record<string, string> {
  return {
    encodeBackend: settings.encodeBackend,
    streamBackend: settings.streamBackend,
    concurrency: String(settings.concurrency),
    ...(settings.softwareFallback === undefined
      ? {}
      : { softwareFallback: settings.softwareFallback ? '1' : '0' }),
    windowStart: settings.windowStart === null ? '' : String(settings.windowStart),
    windowEnd: settings.windowEnd === null ? '' : String(settings.windowEnd),
    ...(settings.cmDetectConcurrency === undefined
      ? {}
      : { cmDetectConcurrency: String(settings.cmDetectConcurrency) }),
  };
}

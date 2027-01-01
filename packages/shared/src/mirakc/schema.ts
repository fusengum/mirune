/**
 * mirakcのWeb APIの応答のスキーマ。mirakcはMirakurun互換の形で返す。
 *
 * - timeshiftのrecorderとrecordはmirakcのソース（mirakc-core/src/web/api/models.rs）と
 *   実機で確かめた項目だけを必須にしている。
 * - Mirakurun互換のprogram・serviceは、mirakcのソース（mirakc-core/src/models.rs）の
 *   MirakurunProgram・MirakurunServiceに合わせた。実機のrecordsの応答では未確認。
 *   channel・tunerは必須を最小限にしてある。知らない項目は読み捨てる（z.objectは未知の項目を落とす）。
 * - 予約録画（recording API）は、mirakc 3.4.92のソース（web/api/models.rs）で確かめた形。
 *
 * @see docs/design/reservation.md §1.1
 * @module
 */
import { z } from 'zod';
import type { components } from './openapi-types';

/** UNIXミリ秒 */
const epochMs = z.number().int();

/** `/api/version`の応答 */
export const versionSchema = z.object({ current: z.string(), latest: z.string() });
export type MirakcVersion = z.infer<typeof versionSchema>;

/** 局（サービス）。`/api/services`の1件 */
export const serviceSchema = z.object({
  /** mirakcのサービスID（network_id × 100000 + service_id） */
  id: z.number().int(),
  serviceId: z.number().int(),
  networkId: z.number().int(),
  transportStreamId: z.number().int().optional(),
  name: z.string().optional(),
  type: z.number().int().optional(),
  remoteControlKeyId: z.number().int().optional(),
  /** SDTのlogo_id。放送の局ロゴ（CDT）とnetworkId + logoIdで結びつく。NHKは0のことがある（「なし」ではない） */
  logoId: z.number().int().nullish(),
  channel: z.object({ type: z.string(), channel: z.string() }).optional(),
});
export type MirakcService = z.infer<typeof serviceSchema>;

/** 物理チャンネル。`/api/channels`の1件。同じ電波の局を`services`に持つ */
export const channelSchema = z.object({
  type: z.string(),
  channel: z.string(),
  name: z.string().optional(),
  services: z.array(serviceSchema).optional(),
});
export type MirakcChannel = z.infer<typeof channelSchema>;

/** チューナー。`/api/tuners`の1件 */
export const tunerSchema = z.object({
  index: z.number().int(),
  name: z.string(),
  types: z.array(z.string()),
  command: z.string().nullish(),
  pid: z.number().int().nullish(),
  isAvailable: z.boolean().optional(),
  isFree: z.boolean().optional(),
  isUsing: z.boolean().optional(),
  isFault: z.boolean().optional(),
  /** いま使っている利用者（Mirakurun／mirakcともidとpriorityを持つ）。ネットワーク越しのマシンの取り合いを見つけるのに使う */
  users: z.array(z.object({ id: z.string(), priority: z.number().int().optional() })).optional(),
});
export type MirakcTuner = z.infer<typeof tunerSchema>;

/** 番組（Mirakurun互換）。`/api/programs`の1件 */
export const programSchema = z.object({
  /** network_id × 10^10 + service_id × 10^5 + event_id */
  id: z.number().int(),
  eventId: z.number().int(),
  serviceId: z.number().int(),
  networkId: z.number().int(),
  /** 開始・長さが未定の番組はnull（mirakcはOptionをそのままnullで返す） */
  startAt: epochMs.nullable(),
  /** ミリ秒 */
  duration: z.number().int().nonnegative().nullable(),
  isFree: z.boolean().optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  extended: z.record(z.string(), z.string()).optional(),
  /**
   * 映像（component descriptor）。種類・解像度はmirakcが付けた文字列（`h.264`、`1080i`）。分からなければnull
   */
  video: z
    .object({
      type: z.string().nullish(),
      resolution: z.string().nullish(),
      streamContent: z.number().int().nullish(),
      componentType: z.number().int().nullish(),
    })
    .optional(),
  genres: z
    .array(
      z.object({
        lv1: z.number().int(),
        lv2: z.number().int(),
        un1: z.number().int().optional(),
        un2: z.number().int().optional(),
      }),
    )
    .optional(),
  audios: z
    .array(
      z.object({
        componentType: z.number().int().optional(),
        componentTag: z.number().int().optional(),
        isMain: z.boolean().optional(),
        samplingRate: z.number().int().optional(),
        langs: z.array(z.string()).optional(),
      }),
    )
    .optional(),
  /** イベント共有・リレー・移動（イベントグループ記述子）。mirakc Bに番組情報を渡すときに使う（eit-sections.ts） */
  relatedItems: z
    .array(
      z.object({
        type: z.string().optional(),
        networkId: z.number().int().nullish(),
        serviceId: z.number().int(),
        eventId: z.number().int(),
      }),
    )
    .optional(),
  series: z
    .object({
      id: z.number().int(),
      repeat: z.number().int().optional(),
      pattern: z.number().int().optional(),
      expireAt: epochMs.optional(),
      episode: z.number().int().optional(),
      lastEpisode: z.number().int().optional(),
      name: z.string().optional(),
    })
    .optional(),
});
export type MirakcProgram = z.infer<typeof programSchema>;

/** タイムシフトのrecorder（全録の局1つ分）。`/api/timeshift`の1件 */
export const timeshiftRecorderSchema = z.object({
  name: z.string(),
  service: serviceSchema,
  startTime: epochMs.nullable(),
  endTime: epochMs.nullable(),
  /** ミリ秒 */
  duration: z.number().int().nonnegative(),
  numRecords: z.number().int().nonnegative(),
  recording: z.boolean(),
  currentRecordId: z.number().int().nullable(),
});
export type MirakcTimeshiftRecorder = z.infer<typeof timeshiftRecorderSchema>;

/** 予約の状態。trackingは放送中の番組情報を追っている（onair trackerがあるときだけ） */
export const recordingScheduleStateSchema = z.enum([
  'scheduled',
  'rescheduling',
  'tracking',
  'recording',
  'finished',
  'failed',
]);

/** 失敗の理由。typeはstart-recording-failed、io-error、pipeline-error、need-rescheduling、schedule-expired、removed-from-epg */
export const recordingFailedReasonSchema = z.object({
  type: z.string(),
  message: z.string().optional(),
  // io-errorはosErrorを持つ。読み捨ててもよいが、ログのために残す
  osError: z.number().int().nullish(),
  exitCode: z.number().int().nullish(),
});
export type MirakcRecordingFailedReason = z.infer<typeof recordingFailedReasonSchema>;

/** 予約の録画の設定 */
export const recordingOptionsSchema = z.object({
  /** recording.basedirからの相対パス */
  contentPath: z.string(),
  /** 録画の優先度 */
  priority: z.number().int().optional(),
  preFilters: z.array(z.string()).optional(),
  postFilters: z.array(z.string()).optional(),
});

/** 予約録画の予約1件 */
export const recordingScheduleSchema = z.object({
  state: recordingScheduleStateSchema,
  program: programSchema,
  options: recordingOptionsSchema,
  tags: z.array(z.string()).default([]),
  failedReason: recordingFailedReasonSchema.nullish(),
});
export type MirakcRecordingSchedule = z.infer<typeof recordingScheduleSchema>;

/** 予約の登録の入力。形は固定したmirakcのOpenAPI（openapi.json）から作った型 */
export type MirakcRecordingScheduleInput = components['schemas']['WebRecordingScheduleInput'];

/** 録画中の予約（WebRecordingRecorder）。ファイルの大きさ・長さはない */
export const recordingRecorderSchema = z.object({
  programId: z.number().int(),
  /** 録画を始めた時刻（UNIXミリ秒） */
  startedAt: epochMs,
});
export type MirakcRecordingRecorder = z.infer<typeof recordingRecorderSchema>;

/** タイムシフトの録画（番組1つ分）。`/api/timeshift/{recorder}/records`の1件 */
export const timeshiftRecordSchema = z.object({
  /** 録画開始のUNIX秒。timeshift.record-startedのrecordIdと同じ */
  id: z.number().int(),
  program: programSchema,
  startTime: epochMs,
  /** ミリ秒。録画中はチャンクが埋まるか番組が終わるときだけ更新される */
  duration: z.number().int().nonnegative(),
  /** バイト。録画中はチャンクが埋まるごとに更新される */
  size: z.number().int().nonnegative(),
  recording: z.boolean(),
});
export type MirakcTimeshiftRecord = z.infer<typeof timeshiftRecordSchema>;

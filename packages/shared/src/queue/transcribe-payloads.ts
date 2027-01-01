/**
 * 音声の文字起こし（transcribeキュー）のペイロードのスキーマ。
 *
 * ジョブを積むのはcoordinator。encoderはDBを見ないので、読むファイルの場所と、重なりの決まりに使う字幕を持たせる。
 * 結果（register-transcript）と進み（transcript-progress）はregistryキューでcoordinatorが登録する。
 *
 * @see docs/design/transcript-search.md §7.3
 * @module
 */
import { z } from 'zod';
import { CAPTION_MAX_LINES } from './caption-payloads';

const id = z.number().int().positive();
const pts = z.number().int().nonnegative();

/** transcribeキューのペイロード。recordingIdとattemptで1つに決まる */
export const transcribePayloadSchema = z.object({
  recordingId: id,
  /** 積み直すたびに進める（recording_transcripts.attempt）。古い番号の結果は登録されない */
  attempt: z.number().int().nonnegative(),
  /** 読む実体（program_media） */
  mediaId: id,
  /** 読むファイル。変換の`file`の入力と同じ形（pathは保存先の中の絶対パス） */
  file: z.object({ storageId: id, path: z.string().startsWith('/') }),
  expectedSizeBytes: z.number().int().nonnegative(),
  /** 重なりの決まりに使う字幕（recording_captions。linesは[字幕の原点からのミリ秒, 文]）。字幕がなければnull */
  captions: z
    .object({
      attempt: z.number().int().nonnegative(),
      originPts: pts,
      lines: z.array(z.tuple([z.number().int(), z.string()])).max(CAPTION_MAX_LINES),
    })
    .nullable(),
});
/** transcribeキューのペイロード */
export type TranscribePayload = z.infer<typeof transcribePayloadSchema>;

/** 文字起こしの結果。done（起こした）、none（音声がない）、failed（失敗） */
export const transcriptOutcomes = ['done', 'none', 'failed'] as const;

/** 文字起こしの結果と進みの登録（registryキュー）。linesは[読んだファイルの最初の映像PTSからのミリ秒, 文] */
export const transcriptRegistryPayloadSchemas = [
  z.object({
    kind: z.literal('register-transcript'),
    recordingId: id,
    attempt: z.number().int().nonnegative(),
    mediaId: id,
    outcome: z.enum(transcriptOutcomes),
    /** 最初の映像のPTS（90kHz、33ビット）。noneとdoneのとき */
    originPts: pts.nullable(),
    /** 重なりの決まりに使った字幕のattempt（字幕なしで起こしたらnull） */
    captionsAttempt: z.number().int().nonnegative().nullable(),
    lines: z.array(z.tuple([z.number().int(), z.string()])).max(CAPTION_MAX_LINES),
    error: z.string().max(2000).optional(),
    metrics: z.record(z.string(), z.unknown()).default({}),
  }),
  /** 区切りを譲ったときなどに、どこまで起こしたかを知らせる（recording_transcripts.progress_ms） */
  z.object({
    kind: z.literal('transcript-progress'),
    recordingId: id,
    attempt: z.number().int().nonnegative(),
    progressMs: z.number().int().nonnegative(),
  }),
] as const;

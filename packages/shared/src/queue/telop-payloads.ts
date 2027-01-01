/**
 * テロップの読み取り（telop-ocrキュー）のペイロードのスキーマ。
 *
 * ジョブを積むのはcoordinator。encoderはDBを見ないので、読むファイルの場所と、ずっと出ている表示の割合を数えるときに除く
 * CMの区間を持たせる。結果（register-telop）と進み（telop-progress）はregistryキューでcoordinatorが登録する。
 *
 * @see docs/design/transcript-search.md §8.3
 * @module
 */
import { z } from 'zod';
import { CAPTION_MAX_LINES } from './caption-payloads';

const id = z.number().int().positive();
const pts = z.number().int().nonnegative();
const ms = z.number().int().nonnegative();

/** telop-ocrキューのペイロード。recordingIdとattemptで1つに決まる */
export const telopOcrPayloadSchema = z.object({
  recordingId: id,
  /** 積み直すたびに進める（recording_telops.attempt）。古い番号の結果は登録されない */
  attempt: z.number().int().nonnegative(),
  /** 読む実体（program_media） */
  mediaId: id,
  /** 読むファイル。変換の`file`の入力と同じ形（pathは保存先の中の絶対パス） */
  file: z.object({ storageId: id, path: z.string().startsWith('/') }),
  expectedSizeBytes: z.number().int().nonnegative(),
  /** 再生に使うCM解析の区間（originPtsからのミリ秒の[開始, 終わり]）。CM解析がなければnull */
  cm: z.object({ originPts: pts, ranges: z.array(z.tuple([ms, ms])) }).nullable(),
});
/** telop-ocrキューのペイロード */
export type TelopOcrPayload = z.infer<typeof telopOcrPayloadSchema>;

/** テロップの読み取りの結果。done（読んだ）、none（映像がない）、failed（失敗） */
export const telopOutcomes = ['done', 'none', 'failed'] as const;

/** テロップの読み取りの結果と進みの登録（registryキュー）。linesは[読んだファイルの最初の映像PTSからのミリ秒, 文] */
export const telopRegistryPayloadSchemas = [
  z.object({
    kind: z.literal('register-telop'),
    recordingId: id,
    attempt: z.number().int().nonnegative(),
    mediaId: id,
    outcome: z.enum(telopOutcomes),
    /** 最初の映像のPTS（90kHz、33ビット）。noneとdoneのとき */
    originPts: pts.nullable(),
    lines: z.array(z.tuple([z.number().int(), z.string()])).max(CAPTION_MAX_LINES),
    error: z.string().max(2000).optional(),
    metrics: z.record(z.string(), z.unknown()).default({}),
  }),
  /** 区切りを譲ったときなどに、どこまで読んだかを知らせる（recording_telops.progress_ms） */
  z.object({
    kind: z.literal('telop-progress'),
    recordingId: id,
    attempt: z.number().int().nonnegative(),
    progressMs: ms,
  }),
] as const;

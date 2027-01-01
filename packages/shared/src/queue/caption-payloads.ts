/**
 * 字幕の抽出（caption-extractキュー）のペイロードのスキーマ。
 *
 * ジョブを積むのはcoordinator。encoderはDBを見ないので、読むファイルの場所を持たせる。
 * 結果（register-captions）はregistryキューでcoordinatorが登録する。
 *
 * @see docs/design/caption-search.md §2.3
 * @module
 */
import { z } from 'zod';

const id = z.number().int().positive();

/** 1録画の行数の上限。超えたら切る（docs/design/caption-search.md §2.3の「大きさの上限」） */
export const CAPTION_MAX_LINES = 30_000;
/** 1つの字幕文の文字数の上限 */
export const CAPTION_MAX_TEXT_CHARS = 500;

/** caption-extractキューのペイロード。recordingIdとattemptで1つに決まる */
export const captionExtractPayloadSchema = z.object({
  recordingId: id,
  /** 積み直すたびに進める（recording_captions.attempt）。古い番号の結果は登録されない */
  attempt: z.number().int().nonnegative(),
  /** 読む実体（program_media） */
  mediaId: id,
  /** 読むファイル。変換の`file`の入力と同じ形（pathは保存先の中の絶対パス） */
  file: z.object({ storageId: id, path: z.string().startsWith('/') }),
  expectedSizeBytes: z.number().int().nonnegative(),
});
/** caption-extractキューのペイロード */
export type CaptionExtractPayload = z.infer<typeof captionExtractPayloadSchema>;

/** 字幕の抽出の結果。done（抽出した）、none（字幕がない）、failed（失敗） */
export const captionOutcomes = ['done', 'none', 'failed'] as const;

/** 抽出した字幕の登録（registryキュー）。linesは[録画の頭からのミリ秒, 文] */
export const captionRegistryPayloadSchemas = [
  z.object({
    kind: z.literal('register-captions'),
    recordingId: id,
    attempt: z.number().int().nonnegative(),
    mediaId: id,
    outcome: z.enum(captionOutcomes),
    /** 最初の映像のPTS（90kHz、33ビット）。noneとdoneのとき */
    originPts: z.number().int().nonnegative().nullable(),
    lines: z.array(z.tuple([z.number().int(), z.string()])).max(CAPTION_MAX_LINES),
    error: z.string().max(2000).optional(),
    metrics: z.record(z.string(), z.unknown()).default({}),
  }),
] as const;

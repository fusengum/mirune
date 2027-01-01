/**
 * 新しいバージョンの確認の結果（`settings`の`release.latest`）と目録（`release.json`）の形。副作用なし。
 *
 * @see docs/design/release-update.md §4.2
 * @see docs/design/release-update.md §5.3
 * @module
 */
import { z } from 'zod';

/** リリースの目録（`release.json`） */
export const releaseManifestSchema = z.object({
  version: z.string(),
  tag: z.string(),
  minUpdateFrom: z.string().regex(/^\d+\.\d+\.\d+$/),
  hashes: z.object({ mirakc: z.string(), tunerPc: z.string(), windowsHost: z.string() }),
  beforeUpdate: z.string(),
});
/** リリースの目録 */
export type ReleaseManifest = z.infer<typeof releaseManifestSchema>;

/** 確認に失敗した理由の種類。`config`は取得元の設定の不備 */
export const RELEASE_ERROR_KINDS = ['network', 'auth', 'not_found', 'format', 'config'] as const;
/** 確認に失敗した理由の種類 */
export type ReleaseErrorKind = (typeof RELEASE_ERROR_KINDS)[number];

/**
 * 最後の確認の結果。失敗したときは`ok: false`と理由の種類を書き、前回の成功した内容（`version`以下）を残す。
 * `version`がないのは、取得元にリリースがまだないとき
 */
export const releaseLatestSchema = z.object({
  checkedAt: z.string(),
  ok: z.boolean(),
  error: z.enum(RELEASE_ERROR_KINDS).nullable(),
  version: z.string().optional(),
  tag: z.string().optional(),
  publishedAt: z.string().nullable().optional(),
  pageUrl: z.string().nullable().optional(),
  notes: z.string().optional(),
  manifest: releaseManifestSchema.omit({ version: true, tag: true }).optional(),
});
/** 最後の確認の結果 */
export type ReleaseLatest = z.infer<typeof releaseLatestSchema>;

/**
 * coordinatorが確かめている取得元（`settings`の`release.source`）。webには取得元の設定を渡さないので、これで知る。
 * 取得元の名前とURLは入れない（`id`は指紋）
 */
export const releaseSourceStateSchema = z.object({
  provider: z.enum(['github', 'gitlab']),
  id: z.string(),
});
/** coordinatorが確かめている取得元 */
export type ReleaseSourceState = z.infer<typeof releaseSourceStateSchema>;

/** リリースノートを残す長さの上限（文字） */
export const RELEASE_NOTES_LIMIT = 8_000;

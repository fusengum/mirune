/**
 * 録画の書き出し先の追加・変更の入力の決まり。管理コマンド（`mirune admin export target`）と設定の画面のAPIが
 * 同じ検査を使う。副作用のない定義のみを持つ。
 *
 * @see docs/design/export.md §2、§8.1
 * @module
 */
import { z } from 'zod';
import { exportContents, exportLayouts, exportScopes } from './export';

/** 書き出し先の名前の長さの上限（文字）。画面のカードとお知らせの題名に入る */
export const EXPORT_TARGET_NAME_MAX = 40;
/** 書き出し先のフォルダー名の長さの上限（UTF-8のバイト）。Linuxのファイル名の上限 */
export const EXPORT_DIR_NAME_MAX_BYTES = 255;

// 制御文字と、改行・タブ。名前はお知らせの本文にもそのまま入る
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** 書き出し先の名前。前後の空白を除いて1〜{@link EXPORT_TARGET_NAME_MAX}文字、制御文字を含まない */
export const exportTargetNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(EXPORT_TARGET_NAME_MAX)
  .refine((name) => !CONTROL.test(name));

/**
 * 書き出し用の置き場所の直下のフォルダー名。1段のみで、`/`とNULを含まず、`.`で始まらない
 * （`.`で始まる名前は一覧に出さない。目印や作業用のファイルと紛れないため）
 */
export const exportDirNameSchema = z
  .string()
  .min(1)
  .refine((dir) => new TextEncoder().encode(dir).length <= EXPORT_DIR_NAME_MAX_BYTES)
  .refine((dir) => !dir.startsWith('.') && !dir.includes('/') && !dir.includes('\0'))
  .refine((dir) => !CONTROL.test(dir));

/** 書き出し先の設定（名前、対象、中身、ある方で代えるか、フォルダーの形） */
export const exportTargetSettingsSchema = z.object({
  name: exportTargetNameSchema,
  scope: z.enum(exportScopes),
  content: z.enum(exportContents),
  fallback: z.boolean(),
  layout: z.enum(exportLayouts),
});
/** 書き出し先の設定 */
export type ExportTargetSettings = z.infer<typeof exportTargetSettingsSchema>;

/**
 * 書き出し先の追加の入力。`existing`はすでにある番組も対象にするか（docs/design/export.md D7）。
 * `acceptUnmounted`・`acceptOtherMirune`は、マウントがない・別のMiruneの目印があることを利用者が確認したか
 */
export const exportTargetCreateSchema = exportTargetSettingsSchema.extend({
  dir: exportDirNameSchema,
  existing: z.boolean(),
  acceptUnmounted: z.boolean().default(false),
  acceptOtherMirune: z.boolean().default(false),
});
/** 書き出し先の追加の入力（既定のある欄は省ける） */
export type ExportTargetCreateInput = z.input<typeof exportTargetCreateSchema>;
/** 書き出し先の追加の入力（検査済み） */
export type ExportTargetCreate = z.infer<typeof exportTargetCreateSchema>;

/** 書き出し先の変更の入力。省いた欄は変えない。1つ以上が必要 */
export const exportTargetUpdateSchema = exportTargetSettingsSchema
  .partial()
  .extend({ enabled: z.boolean().optional() })
  .refine((changes) => Object.values(changes).some((value) => value !== undefined));
/** 書き出し先の変更の入力 */
export type ExportTargetUpdate = z.infer<typeof exportTargetUpdateSchema>;

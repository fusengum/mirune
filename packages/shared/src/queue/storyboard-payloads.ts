/**
 * ストーリーボードの作成（storyboardキュー）のペイロードのスキーマ。
 *
 * ジョブを積むのはcoordinator。encoderはDBを見ないので、読むファイルの場所と時刻の原点の決め方（変換済みかDRか）を持たせる。
 * 結果は実体の隣のファイルに書くので、registryへの登録はない。
 *
 * @see docs/design/storyboard.md §3
 * @module
 */
import { z } from 'zod';

/** storyboardキューのペイロード */
export const storyboardPayloadSchema = z.object({
  /** 作る実体（program_media）。ログ用 */
  mediaId: z.number().int().positive(),
  /** 変換済みは再生の0秒がファイルの0秒、DRは最初の映像の時刻（lib/playback）。ずれの決め方が違う */
  kind: z.enum(['converted', 'broadcast']),
  /** 読むファイル（保存先の中の絶対パス） */
  path: z.string().startsWith('/'),
});
/** storyboardキューのペイロード */
export type StoryboardPayload = z.infer<typeof storyboardPayloadSchema>;

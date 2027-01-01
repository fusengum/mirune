/**
 * ストーリーボードの作成のジョブを積む。
 *
 * 積む先はstoryboardキューで、ペイロードは`storyboardPayloadSchema`（`@mirune/shared/queue`）。
 * 変換済みの登録のあとと、DRのコピーの登録のあとに呼ぶ。
 * 積み損ねても、登録の結果は変えない（ストーリーボードがないだけ。管理コマンドで作り直せる）。ジョブIDは実体（mediaId）ごとに
 * 決まるので、同じ実体のジョブがまだ残っていれば、BullMQが同じIDの追加を捨てる（冪等）。
 *
 * @see docs/design/storyboard.md §3
 * @module
 */
import { type StoryboardPayload, jobIds } from '@mirune/shared/queue';
import type { Deps } from './deps';

/**
 * ストーリーボードの作成を積む。失敗は警告のログに残すだけで、例外にしない。
 *
 * @param deps キューとログ
 * @param payload 作成する実体（`mediaId`）のペイロード
 */
export async function enqueueStoryboard(
  deps: Pick<Deps, 'queues' | 'log'>,
  payload: StoryboardPayload,
): Promise<void> {
  try {
    await deps.queues.storyboard.add('storyboard', payload, {
      jobId: jobIds.storyboard(payload.mediaId),
    });
  } catch (error) {
    deps.log.warn({ err: error, mediaId: payload.mediaId }, 'ストーリーボードの作成を積めなかった');
  }
}

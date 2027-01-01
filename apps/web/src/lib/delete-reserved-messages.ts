/**
 * 予約で録った番組の手での削除の文言。
 *
 * 全録の番組は自動削除のみなので、このボタンは予約で録った番組にだけ出す。
 * 「削除」はファイルの持ち出し（ダウンロード）とも、「残すのをやめる」とも別の操作である。
 *
 * @see docs/design/reservation.md §6.2.1
 * @module
 */

import { judgeManualDelete } from '@mirune/shared/domain';
import type { GuideMedia } from './guide-status';

export const DELETE_RESERVED_BUTTON = '削除する';
export const DELETE_RESERVED_TITLE = 'この番組を削除しますか？';
export const DELETE_RESERVED_CONFIRM = '削除する';
export const DELETE_RESERVED_CANCEL = 'やめる';
export const DELETE_RESERVED_WORKING = '削除しています…';
export const DELETE_RESERVED_ACCEPTED =
  '削除を受け付けました。反映まで少しお待ちください。画面が変わらないときは、再読み込みしてください。';

/**
 * 確認の文を1行ずつ作る。残している番組は、残すのもやめることを伝える。
 *
 * @param kept 番組を残しているか
 * @returns 確認の文の配列
 */
export function deleteReservedLines(kept: boolean): string[] {
  const lines = ['DR（放送画質）と変換済みの番組を削除します。削除すると取り消しできません。'];
  if (kept) lines.push('この番組は残しています。削除すると、残すのもやめます。');
  return lines;
}

/** APIの`error`のコードごとの、削除の失敗の文。 */
export const deleteReservedMessages = {
  recording: '録画中の番組は削除できません。予約を取り消してから、削除してください。',
  not_reserved: 'この番組は自動で削除されます。手で削除できるのは、予約で録画した番組のみです。',
  not_found: 'この番組はすでに削除されています。',
  unavailable: '削除の依頼に失敗しました。しばらくしてから、もう一度お試しください。',
  failed: '削除を完了できませんでした。しばらくしてから、もう一度お試しください。',
} as const;

/**
 * APIのコードを、削除の失敗の文にする。
 *
 * @param code APIの`error`のコード。知らないコードは失敗の文にする
 * @returns 失敗の文
 */
export const deleteReservedMessageFor = (code: unknown): string =>
  typeof code === 'string' && code in deleteReservedMessages
    ? deleteReservedMessages[code as keyof typeof deleteReservedMessages]
    : deleteReservedMessages.failed;

/**
 * 「削除する」を出すか判定する。予約で録った実体があり、録画中でないときに出す（実体は削除済みを除く）。
 * 判定は受付とworkerの実行と同じ（`judgeManualDelete`）。
 *
 * @param media 番組の映像の実体
 * @param reservationRecording 予約が録画中であること
 * @returns 「削除する」を出すときtrue
 */
export function canDeleteByHand(
  media: readonly GuideMedia[],
  reservationRecording: boolean,
): boolean {
  return (
    judgeManualDelete(
      media.map((m) => ({
        kind: m.kind,
        status: m.status,
        origin: m.origin ?? 'timeshift',
        deletedAt: m.deleted ? new Date(0) : null,
      })),
      { reservationRecording },
    ).kind === 'ok'
  );
}

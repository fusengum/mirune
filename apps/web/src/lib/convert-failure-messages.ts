/**
 * 変換に失敗した番組の画面の文言。副作用はない。
 *
 * 失敗の理由はjobs.error（内部の用語やパスが混じる）から、利用者の言葉の短い文に言い換える。元の文は画面に出さない。
 * 画面の言葉は docs/design/ui-wording.md に従う。
 *
 * @see docs/design/convert-failed-dr.md §7.2
 * @module
 */

import { COPY_FILE_GONE, isInputReadFailure, isUndecodedFailure } from '@mirune/shared/domain';

export const CONVERT_FAILURES_TITLE = '変換に失敗した番組';
export const CONVERT_FAILURES_NOTE =
  '変換を何度か実行しても完了しなかった番組です。DR（放送画質）が残っている間は、変換を再実行できます。DR（放送画質）が上書きされた番組は、再実行できないため、ここには表示しません。';
export const CONVERT_RETRY_LABEL = '変換を再実行する';
export const CONVERT_RETRY_BUSY_LABEL = '受付中';
export const CONVERT_RETRY_STARTED_TEXT =
  '変換待ちに戻しました。順番が来ると、変換を最初から再実行します。';
export const CONVERT_RETRY_ALREADY_TEXT = 'この番組はすでに変換待ちか変換中です。';
export const CONVERT_RETRY_GONE_TEXT =
  'DR（放送画質）がすでに上書きされているため、変換を再実行できません。';
export const CONVERT_RETRY_NOT_FAILED_TEXT = 'この番組は変換に失敗した状態ではありません。';
export const CONVERT_RETRY_FAILED_TEXT =
  '再実行を受け付けることができませんでした。しばらくしてから、もう一度お試しください。';

/** 変換の代わりにDR（放送画質）を残す処理の状態ごとの文。 */
export const CONVERT_FALLBACK_NOTES = {
  copying: 'DR（放送画質）を残す処理中です。',
  kept: 'DR（放送画質）で残しています。',
  failed: 'DR（放送画質）を残すことができませんでした。',
} as const;

/** 理由が分からないとき、または言い換えられないときの文。 */
export const CONVERT_REASON_UNKNOWN = '変換の途中で問題が発生しました。';

/**
 * 失敗の理由（jobs.error）を、利用者の言葉に言い換える。上から順に当てはめ、どれにも当たらなければ汎用の文にする。
 *
 * @param error jobs.errorの文。記録がなければnull
 * @returns 利用者向けの短い文
 */
export function convertFailureReason(error: string | null): string {
  if (error === null || error.trim() === '') return CONVERT_REASON_UNKNOWN;
  if (error.includes(COPY_FILE_GONE))
    return '残したDR（放送画質）が見つからず、変換できませんでした。';
  if (/上書き|リングから消え/.test(error)) return 'DR（放送画質）の録画が上書きされていました。';
  // 復号に失敗したまま録られた録画（カードリーダーかカードの問題。通知でも確認を促している）
  if (isUndecodedFailure(error)) return '暗号を解除できず、変換できませんでした。';
  // 録画のエラーやドロップで、映像を読み取れなかった（やり直すと、前と別の読み方で試す）
  if (isInputReadFailure(error)) return '録画にエラーやドロップがあり、変換できませんでした。';
  if (/元の映像が見つからない|PAT|PMT/.test(error)) {
    return '録画に映像が含まれていないか、録画が壊れていました。';
  }
  if (error.includes('検証に合格')) return '変換した映像の確認で問題が見つかりました。';
  if (/切り出|HTTP|記録がまだ空/.test(error)) return '録画データの読み出しに失敗しました。';
  if (error.includes('空き') || error.includes('ENOSPC'))
    return '変換に必要な空き容量が足りませんでした。';
  return CONVERT_REASON_UNKNOWN;
}

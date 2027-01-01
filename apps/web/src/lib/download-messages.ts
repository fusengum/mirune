/**
 * ダウンロード（番組をTSファイルとして持ち出す）の画面の文言。
 *
 * APIの`error`のコード（HEADでは`x-mirune-error`）と画面の文言の対応はここ1か所に置く。
 * 「保存」は保存先の意味でしか使わない（ダウンロードを「保存」と呼ぶと、「残す」と混ざる。docs/design/ui-wording.md）。
 *
 * @module
 */

import { formatClock, formatDuration } from './format';

export const DOWNLOAD_LABEL = 'ダウンロード';

/** 選択する映像の呼び名。DRは文中では「DR（放送画質）」と呼ぶ。 */
export const downloadChoiceLabels = {
  converted: '変換済み',
  broadcast: 'DR（放送画質）',
} as const;

/** ダウンロードする映像の種類（変換済み、DR（放送画質））。 */
export type DownloadChoice = keyof typeof downloadChoiceLabels;

export const DOWNLOAD_INTRO = '選択した映像をTSファイルでダウンロードします。';
export const DOWNLOAD_BROADCAST_NOTE =
  'DR（放送画質）は大きいファイルです。ダウンロードを同時に行える数には上限があります。';
export const DOWNLOAD_RECORDING_NOTE =
  '録画中の番組のDR（放送画質）は、録画が完了してからダウンロードできます。';
export const DOWNLOAD_RESUME_NOTE =
  'ダウンロードが途中で中断したときは、ブラウザのダウンロードの一覧から再開できます。';
export const DOWNLOAD_NO_RESUME_NOTE =
  '再開できない場合は、もう一度「ダウンロード」を選択して、最初から再実行してください。';

/** APIの`error`のコードごとの、ダウンロードの失敗の文。 */
export const downloadMessages = {
  not_found: 'ダウンロードできる映像が見つかりませんでした。ページを再読み込みしてください。',
  still_recording: DOWNLOAD_RECORDING_NOTE,
  too_many_downloads: 'ほかのダウンロードが進行中です。完了してから、もう一度お試しください。',
  source_unavailable:
    'DR（放送画質）はすでに上書きされたため、ダウンロードできません。変換済みの映像は、ダウンロードできる場合があります。',
  ring_unreadable:
    '全録を解除した局のDR（放送画質）は、録画サーバーとは別のマシンではダウンロードできません。',
  failed: '操作を完了できませんでした。しばらくしてから、もう一度お試しください。',
} as const;

/**
 * APIのコード（またはHTTPの状態）を、利用者の言葉にする。知らないコードは失敗の文にする。
 *
 * @param code APIの`error`のコード
 * @param status HTTPの状態。コードで決まらないときに使用する（503、409）
 * @returns 失敗の文
 */
export function downloadMessageFor(code: unknown, status?: number): string {
  if (typeof code === 'string' && code in downloadMessages) {
    return downloadMessages[code as keyof typeof downloadMessages];
  }
  if (status === 503) return downloadMessages.too_many_downloads;
  if (status === 409) return downloadMessages.still_recording;
  return downloadMessages.failed;
}

const trimZeros = (text: string): string =>
  text.includes('.') ? text.replace(/\.?0+$/, '') : text;

/**
 * ファイルの大きさを表示する形にする。単位は値の大きさに合わせ、整数部が1〜3桁に収まるようにする（docs/design/ui-wording.md §1.1）。
 * 1000区切り。小数は有効数字3桁までにする（「7.52 GB」「752 MB」）。
 *
 * @param bytes バイト数。有限でない値と負の値は空文字にする
 * @returns `7.52 GB`のような文字列
 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  const text = unit === 0 ? String(Math.round(value)) : trimZeros(value.toFixed(digits));
  return `${text} ${units[unit] ?? 'B'}`;
}

/**
 * ダウンロードを始めたあとの案内を作る。大きさが分かれば添える。
 *
 * @param sizeBytes ファイルの大きさ（バイト）。分からなければnull
 * @returns 案内の文
 */
export function downloadStartedNote(sizeBytes: number | null): string {
  return sizeBytes === null || sizeBytes <= 0
    ? 'ダウンロードを開始しました。'
    : `ダウンロードを開始しました（約${formatFileSize(sizeBytes)}）。`;
}

/**
 * 録画が分かれた番組のダウンロードの、録画ごとの見出し（「21:00から（14分）」）を作る。録画の頭が分からなければ「続き」にする。
 *
 * @param recordedFrom 録画の開始日時。分からなければnull
 * @param durationMs 録画の長さ（ミリ秒）。分からなければnull
 * @returns 見出しの文字列
 */
export function downloadPartHeading(recordedFrom: Date | null, durationMs: number | null): string {
  const head = recordedFrom === null ? '続き' : `${formatClock(recordedFrom)}から`;
  return durationMs === null ? head : `${head}（${formatDuration(durationMs)}）`;
}

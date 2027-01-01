/**
 * 設定「音声の文字起こし」の画面の文言と、データの取得の進捗の計算。
 *
 * 画面の言葉は`docs/design/ui-wording.md`に従う（Whisper、ASR、モデルなどの内部の言葉は出さない）。
 * 副作用なし。単体テストはtranscript-messages.test.ts。
 *
 * @see docs/design/transcript-search.md §7.12
 * @see docs/design/ui-wording.md
 * @module
 */

import { formatBytes } from './format';

export const TRANSCRIPT_TITLE = '音声の文字起こし';
export const TRANSCRIPT_LEAD =
  '番組の音声を文字にして、字幕にない言葉も検索できるようにします。変換が完了した番組と、予約で録画した番組、残した番組が対象です。録画サーバーにNVIDIAのGPUがあることを、強くおすすめします。GPUがないと処理に時間がかかり、すべての番組には追いつきません。';

/* ---- 状態のカード ---- */

export const TRANSCRIPT_STATUS_TITLE = '文字起こしの状態';
export const TRANSCRIPT_UNREADABLE_BADGE = '状況を取得できません';
export const TRANSCRIPT_UNREADABLE_TEXT =
  '文字起こしの状況の取得に失敗しました。録画サーバーが動作しているか確認して、しばらくしてから、もう一度開いてください。';

export const ABSENT_BADGE = '追加していません';
export const ABSENT_TEXT = '音声の文字起こしは、このMiruneに追加されていません。';
export const ABSENT_HOWTO_LEAD =
  '追加するには、MiruneをインストールしたPCで次の操作を行ってください。この画面からは追加できません。';
/** 音声の文字起こしを追加する操作の手順。`code`はコード表記で示す部分 */
export const ABSENT_HOWTO_STEPS = [
  { before: 'インストーラーを「', code: '--reconfigure', after: '」を付けて実行し直します。' },
  { before: '「音声の文字起こし」の質問で「はい」を選択します。', code: '', after: '' },
] as const;
export const ABSENT_HOWTO_NOTE =
  '追加すると、文字起こしに必要なデータを取得します。取得が完了すると、自動で文字起こしを開始します。';
export const ABSENT_NO_GPU_WARNING =
  'このMiruneのマシンにはNVIDIAのGPUがないため、文字起こしに時間がかかります。すべての番組の処理は間に合わず、字幕のない番組から先に、新しい番組のみを文字起こしする形になります。GPUを使用せずに変換している環境には、おすすめしません。';

export const PREPARING_BADGE = '準備中';
export const PREPARING_TEXT = '文字起こしの準備中です。準備が完了すると、自動で取得を開始します。';
export const PREPARING_NOTE =
  '準備には時間がかかることがあります。5分以上経過しても変わらないときは、MiruneをインストールしたPCで、インストーラーをもう一度実行してください。';

export const DOWNLOADING_TEXT =
  '文字起こしに必要なデータの取得中です。取得が完了すると、自動で文字起こしを開始します。';
export const DOWNLOADING_NOTE =
  '取得のあいだも、録画と変換は通常どおり行います。録画に影響しないよう、取得の速さを抑えています。';

export const FETCH_FAILED_BADGE = '取得に失敗';
export const FETCH_INTERRUPTED_TEXT = '中断しました';
export const FETCH_RETRY_NOTE =
  '1時間ごとに自動で再実行します。すぐに再実行するときは「もう一度取得する」を選択してください。取得済みのぶんは、続きから取得します。';
export const FETCH_RETRY_LABEL = 'もう一度取得する';
export const FETCH_RETRY_BUSY_LABEL = '依頼中';
export const FETCH_RETRY_DONE_TEXT =
  'もう一度取得します。しばらくすると、この画面の状態が変わります。';

/**
 * 取得の失敗の理由の文。asrが返す種類から作り、生の文は出さない。
 *
 * @param kind asrが返す失敗の種類（`network`、`space`、`checksum`）。ほかの値やnullは一般の文にする
 * @returns 失敗の文
 */
export function fetchFailureText(kind: string | null): string {
  const reason =
    kind === 'network'
      ? 'インターネットに接続できません。'
      : kind === 'space'
        ? '保存先の空き容量が不足しています。'
        : kind === 'checksum'
          ? '取得したデータが壊れていました。'
          : '取得中に問題が発生しました。';
  return `文字起こしに必要なデータを取得できませんでした。${reason}`;
}

export const RUNNING_BADGE = '動作中';
export const IDLE_BADGE = '完了';
export const IDLE_TEXT =
  '対象の番組は、すべて文字起こしが完了しています。新しい番組は、変換が完了すると文字起こしします。';
export const WAITING_BADGE = '待機中';
export const OFF_BADGE = 'オフ';
export const OFF_TEXT =
  '音声の文字起こしはオフです。新しい番組の文字起こしは行いません。文字起こし済みの番組は、そのまま検索できます。';

export const TILE_WAITING = '文字起こし待ち';
export const TILE_DONE_TODAY = '今日完了';
export const TILE_HOURS_TODAY = '今日完了した番組の長さ';

export const FACT_METHOD = '処理の方法';
export const FACT_METHOD_GPU = 'NVIDIAのGPUを使用';
export const FACT_METHOD_CPU = 'GPUを使用しない（時間がかかります）';
export const FACT_DONE_TOTAL = '文字起こし済み';

export const RUNNING_ORDER_NOTE =
  '字幕のない番組を先に、新しい番組から順に文字起こしします。変換待ちの番組があるあいだは、変換を先に行います。';
export const CURRENT_RUNNING_LABEL = '文字起こし中';
export const CURRENT_PAUSED_LABEL = '一時停止中';
export const FALLING_BEHIND_TEXT =
  '文字起こしが放送に追いついていません。新しい番組から先に文字起こしするため、古い番組は文字起こしの前に自動削除される場合があります。ジャンルを絞ると、追いつきやすくなります。';

/**
 * 止まっている理由（`blocked`の値）の文。理由を知らない値は、ほかの処理を優先している、と言う。
 * 時間帯の外のときは、変換を行う時間帯（マシンの設定）を添える。
 *
 * @param blocked 止まっている理由
 * @param window 変換を行う時間帯の開始と終了の時。設定がなければnull
 * @returns 理由の文
 */
export function blockedText(
  blocked: string,
  window: { start: number; end: number } | null,
): string {
  switch (blocked) {
    case 'convert_waiting':
    case 'converting':
      return '変換待ちの番組があるため、文字起こしは待機中です。変換が完了すると、続きから再開します。';
    case 'viewing':
      return '番組を再生しているため、文字起こしは待機中です。再生が終わると、続きから再開します。';
    case 'draining':
      return '更新のため、文字起こしは待機中です。更新が完了すると、続きから再開します。';
    case 'window': {
      const range = window === null ? '' : `（${window.start}:00〜${window.end}:00）`;
      const next = window === null ? '' : `次は${window.start}:00から開始します。`;
      return `変換を行う時間帯${range}以外のため、文字起こしは待機中です。${next}`;
    }
    default:
      return 'ほかの処理を優先しているため、文字起こしは待機中です。続きから再開します。';
  }
}

/**
 * 今の番組の進捗の表示（「38分／54分」）。
 *
 * @param doneMs 文字起こしが済んだ長さ（ミリ秒）
 * @param totalMs 番組の長さ（ミリ秒）
 * @returns 表示の文
 */
export const progressMinutesText = (doneMs: number, totalMs: number): string =>
  `${Math.floor(doneMs / 60_000)}分／${Math.round(totalMs / 60_000)}分`;

/**
 * 件数の表示（「1,284件」）。
 *
 * @param count 件数
 * @returns 表示の文
 */
export const countText = (count: number): string => `${count.toLocaleString('ja-JP')}件`;

/**
 * 今日完了した番組の長さ（時間）。10時間未満は小数1桁まで。
 *
 * @param durationMs 長さ（ミリ秒）
 * @returns 時間の数値の文字列
 */
export function hoursText(durationMs: number): string {
  const hours = durationMs / 3_600_000;
  return hours >= 10 ? String(Math.round(hours)) : String(Math.round(hours * 10) / 10);
}

/* ---- 取得の進捗 ---- */

/** 文字起こしに必要なデータの取得の進捗 */
export interface DownloadProgress {
  /** 取得済みのバイト数 */
  doneBytes: number;
  /** 全体のバイト数。分からなければ0以下 */
  totalBytes: number;
  /** 取得の速さ（バイト/秒）。分からなければ0以下 */
  bytesPerSec: number;
}

/**
 * 取得の進捗の割合。
 *
 * @param d 取得の進捗
 * @returns 割合（0〜100の整数）。全体が分からなければnull
 */
export function downloadPercent(d: DownloadProgress): number | null {
  if (!(d.totalBytes > 0)) return null;
  return Math.min(100, Math.max(0, Math.floor((d.doneBytes / d.totalBytes) * 100)));
}

/**
 * 残りの見込み（秒）＝（全体−済み）÷速さ。
 *
 * @param d 取得の進捗
 * @returns 残りの秒数。速さか全体が分からないときはnull
 */
export function downloadEtaSec(d: DownloadProgress): number | null {
  if (!(d.totalBytes > 0) || !(d.bytesPerSec > 0)) return null;
  return Math.max(0, (d.totalBytes - d.doneBytes) / d.bytesPerSec);
}

/**
 * 残りの見込みの表示（「残り約23分」「残り約1時間5分」）。1分に満たなければ「残り1分未満」。
 *
 * @param sec 残りの秒数
 * @returns 表示の文
 */
export function etaText(sec: number): string {
  if (sec < 60) return '残り1分未満';
  const minutes = Math.round(sec / 60);
  if (minutes < 60) return `残り約${minutes}分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `残り約${hours}時間` : `残り約${hours}時間${rest}分`;
}

/**
 * 取得した量の表示（「2.1 GB／4.8 GB」）。
 *
 * @param d 取得の進捗
 * @returns 表示の文
 */
export const downloadSizeText = (d: DownloadProgress): string =>
  `${formatBytes(d.doneBytes)}／${formatBytes(d.totalBytes)}`;

/**
 * 取得の速さの表示（「約2.0 MB/秒」）。
 *
 * @param bytesPerSec 取得の速さ（バイト/秒）
 * @returns 表示の文。速さが分からなければnull
 */
export const downloadSpeedText = (bytesPerSec: number): string | null =>
  bytesPerSec > 0 ? `約${formatBytes(bytesPerSec)}/秒` : null;

/* ---- 失敗した番組 ---- */

/**
 * 文字起こしに失敗した番組があるときの注意の文。
 *
 * @param count 失敗した番組の数
 * @returns 注意の文
 */
export const failedNoticeText = (count: number): string =>
  `文字起こしに失敗した番組が${count}件あります。`;
/**
 * 失敗した番組の一覧（折りたたみ）の見出し。
 *
 * @param count 失敗した番組の数
 * @returns 見出し
 */
export const failedFoldTitle = (count: number): string => `文字起こしに失敗した番組（${count}件）`;
export const FAILED_RETRY_LABEL = '文字起こしを再実行する';
export const FAILED_RETRY_BUSY_LABEL = '再実行中';
/**
 * 失敗した番組をまとめて再実行するボタンの文字。
 *
 * @param count 再実行する番組の数
 * @returns ボタンの文字
 */
export const failedRetryAllLabel = (count: number): string => `${count}件すべて再実行する`;
export const FAILED_RETRY_STARTED_TEXT = '文字起こしを再実行します。順番が来ると開始します。';
export const FAILED_RETRY_NONE_TEXT = '再実行する番組はありません。';

/**
 * 失敗の理由の文。`recording_transcripts.error`の生の文は出さず、音声を読めなかった場合のみ分ける。
 *
 * @param error `recording_transcripts.error`の値。なければnull
 * @returns 理由の文
 */
export function failureReasonText(error: string | null): string {
  if (error !== null && /ファイル|音声|ENOENT|ffmpeg|ffprobe/i.test(error)) {
    return '番組の音声の読み取りに失敗しました。';
  }
  return '文字起こしの途中で問題が発生しました。';
}

/* ---- 設定のカード ---- */

export const SETTINGS_TITLE = '文字起こしの設定';
export const ENABLED_LABEL = '音声の文字起こしを行う';
export const ENABLED_NOTE =
  'オフにすると、新しい番組の文字起こしを行いません。文字起こし済みの番組は、オフのあいだも検索できます。';
export const ENABLED_OFF_DONE_TEXT =
  'オフにしました。文字起こし済みの番組は、そのまま検索できます。';
export const ENABLED_ON_DONE_TEXT = 'オンにしました。新しい番組から順に文字起こしします。';
export const GENRES_TITLE = '文字起こしするジャンル';
export const GENRES_NOTE =
  '選択したジャンルの番組の音声を文字にします。最初はすべてのジャンルを選択してあります。通販の番組は対象外です。ジャンルの情報がない番組は「その他」として扱います。';
export const GENRES_PRESET_ALL = 'すべて選択';
export const GENRES_SAVE_LABEL = '保存';
export const GENRES_SAVING_LABEL = '保存中';
export const GENRES_NONE_TEXT = 'ジャンルを選択していないため、文字起こしは行いません。';

export const GENRE_CONFIRM_TITLE = 'ジャンルの変更';
export const GENRE_CONFIRM_YES = '変更する';
export const GENRE_CONFIRM_NO = 'キャンセル';

/**
 * 解除するジャンルがあるときの確認の文（1行ずつ）。
 *
 * @param removedNames 解除するジャンルの名前
 * @param count 消える文字起こしの数。数えられない、または0なら数を入れない
 * @returns 確認の文の各行
 */
export function genreConfirmLines(removedNames: readonly string[], count: number | null): string[] {
  const names = removedNames.map((name) => `「${name}」`).join('');
  const target =
    count === null || count === 0 ? 'このジャンルの番組' : `このジャンルの番組（${count}件）`;
  return [
    `${names}を解除すると、${target}は文字起こしした結果が削除され、音声では検索できなくなります。`,
    'もう一度選択したときは、最初から文字起こしします。',
  ];
}

/** 保存した旨の文 */
const SAVED = '保存しました。';
/** ジャンルを解除したときに添える文 */
const REMOVED =
  '解除したジャンルの番組は文字起こしした結果が削除され、音声では検索できなくなります。';
/** ジャンルを追加したときに添える文 */
const ADDED = '追加したジャンルの番組を、新しい番組から順に文字起こしします。';

/**
 * ジャンルを保存したあとの知らせ。
 *
 * @param before 保存前のジャンルの大分類の番号
 * @param after 保存後のジャンルの大分類の番号
 * @returns 知らせの文。解除や追加があれば、その説明を添える
 */
export function genresSavedText(before: readonly number[], after: readonly number[]): string {
  const removed = before.some((lv1) => !after.includes(lv1));
  const added = after.some((lv1) => !before.includes(lv1));
  return `${SAVED}${removed ? REMOVED : ''}${added ? ADDED : ''}`;
}

/* ---- 「処理の状況」の1行 ---- */

export const PROCESSING_GROUP_TITLE = '音声の文字起こし';
export const PROCESSING_LINK_LABEL = '音声の文字起こしの状態を表示';
export const PROCESSING_UNREADABLE_TEXT = '音声の文字起こしの状況の取得に失敗しました。';

/**
 * 「処理の状況」の1行の文。
 *
 * @param waiting 待っている番組の数
 * @param running 実行中の番組の数
 * @returns 表示の文
 */
export const processingLineText = (waiting: number, running: number): string =>
  `待ち ${waiting}件・実行中 ${running}件`;

/* ---- 最近の文字起こしのカード ---- */

export const RECENT_TITLE = '最近の文字起こし';
export const RECENT_NOTE = '番組を選択すると、再生の画面を開きます。';
export const RECENT_CURRENT_TITLE = '文字起こし中の番組';
export const RECENT_CURRENT_EMPTY = '現在、文字起こし中の番組はありません。';
export const RECENT_WAITING_TITLE = '文字起こし待ちの番組';
export const RECENT_WAITING_BADGE = '待ち';
export const RECENT_DONE_TITLE = '最近完了した文字起こし';
export const RECENT_DONE_EMPTY = '文字起こしが完了した番組は、まだありません。';
export const RECENT_MORE_LABEL = 'もっと表示';
export const RECENT_MORE_BUSY_LABEL = '読み込み中';
export const RECENT_NO_WORDS = '言葉なし';
export const RECENT_UNPLAYABLE_TEXT = 'この番組は再生できません。';

/**
 * 文字起こし待ちの番組を載せきれないときの文。
 *
 * @param count 載せきれなかった文字起こし待ちの数
 * @returns 文
 */
export const recentWaitingMoreText = (count: number): string =>
  `ほか${count.toLocaleString('ja-JP')}件が文字起こし待ちです。`;
/**
 * 文字起こしした文の数の表示。
 *
 * @param count 文の数
 * @returns 表示の文。0なら言葉がなかった番組の文
 */
export const recentLineCountText = (count: number): string =>
  count > 0 ? `${count.toLocaleString('ja-JP')}文` : RECENT_NO_WORDS;

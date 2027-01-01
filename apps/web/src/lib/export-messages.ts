/**
 * 「録画のバックアップ」（仕様の言葉は録画の書き出し）の画面の文言。設定の欄・ページ、処理の状況の区画、番組の詳細の1行。
 *
 * 副作用のない定数と関数のみ。画面では「書き出し」と言わず、「録画のバックアップ」「バックアップ先」「バックアップ済み」と書く。
 *
 * @see docs/design/export.md §8
 * @see docs/design/ui-wording.md §4
 * @module
 */
import type {
  ExportContent,
  ExportFolder,
  ExportLayout,
  ExportScope,
  ExportTargetState,
  SetupFailureReason,
} from '@mirune/shared/domain';
import { approxBytes, formatBytes } from './format';

/** 欄・ページの見出し */
export const EXPORT_TITLE = '録画のバックアップ';
/** ページのパス */
export const EXPORT_PAGE_PATH = '/settings/storage/export';

/** 冒頭の説明 */
export const EXPORT_LEAD =
  '録画を、NASなどのバックアップ先へ自動でコピーします。コピーしたファイルは、Miruneからは削除しません。Miruneで残すのをやめても、自動削除されても、バックアップ先のファイルは残ります。バックアップ先のファイルは、Miruneでは再生できず、Miruneへ復元することもできません。';

/** 「保存先と自動削除」の欄の、設定のページへのリンク */
export const EXPORT_SETUP_LINK = '設定する';
/** 書き出し先がないときの欄の文 */
export const EXPORT_NONE_TEXT = 'バックアップ先は登録されていません。';
/** 「保存先と自動削除」へ戻るリンク */
export const EXPORT_BACK_LABEL = '保存先と自動削除';

/** 今の設定と番組情報のバックアップの欄の見出し（録画のバックアップと書き分ける） */
export const SETTINGS_BACKUP_TITLE = '設定と番組情報のバックアップ';
/** 今の設定と番組情報のバックアップの欄の説明 */
export const SETTINGS_BACKUP_NOTE =
  '設定と番組情報を毎日バックアップします。録画した映像は含みません。録画は「録画のバックアップ」でNASなどへコピーできます。バックアップの時刻を自動削除の少し前にすると、削除する前の設定と番組情報に復元できます。';

/** 対象の名前 */
export const SCOPE_LABELS: Record<ExportScope, string> = {
  kept: '残した番組のみ',
  all: 'すべての録画',
};
/** 中身の名前 */
export const CONTENT_LABELS: Record<ExportContent, string> = {
  converted: '変換済み',
  broadcast: 'DR（放送画質）',
  both: '両方',
};
/** フォルダーの形の名前 */
export const LAYOUT_LABELS: Record<ExportLayout, string> = {
  series: 'シリーズ別',
  channel: '局別',
  flat: 'フォルダーなし',
};
/** フォルダーの形の例（バックアップ先からのパス） */
export const LAYOUT_EXAMPLES: Record<ExportLayout, string> = {
  series: '例：シリーズ名/2026-12-08 21-00 局名 番組名',
  channel: '例：局名/シリーズ名/2026-12-08 21-00 番組名',
  flat: '例：2026-12-08 21-00 局名 番組名',
};

/** 「すべての録画」の注意（選択したとき、追加の確認、カードの3か所） */
export const ALL_SCOPE_NOTICE =
  '残していない番組は、バックアップが済むのを待たずに、保持期間と空き容量に従ってMiruneから自動削除されます。コピーが追いつかないと、バックアップ先にコピーされない番組があります。必ず残したい番組は「残す」を選択してください。容量も大きくなります。';
/** 変換して残す方式で「すべての録画」とDRを選択したとき */
export const ALL_SCOPE_DR_NOTE =
  'DR（放送画質）をコピーできるのは、残した番組と予約で録画した番組のみです。';
/** ある方で代える */
export const FALLBACK_LABEL = '選択した映像がない番組は、ある方の映像をコピーする';
/** カードの中身の欄に添える、ある方で代えるときの補足 */
export const FALLBACK_SHORT = '（選択した映像がない番組は、ある方の映像）';
/** まだ1本もコピーしていないとき */
export const NEVER_COPIED_TEXT = 'まだコピーしていません';
/** すでにある番組 */
export const EXISTING_LABEL = 'すでにある番組もコピーする';

/** 欄の名前 */
export const FIELD_LABELS = {
  folder: 'フォルダー',
  name: '名前',
  scope: '対象',
  content: '中身',
  layout: 'フォルダーの形',
  state: '状態',
  space: '空き容量',
  counts: '本数',
  lastCopied: '最後にコピーした日時',
  check: '定期の確認',
} as const;

/** 操作の名前 */
export const ACTION_LABELS = {
  add: 'バックアップ先を追加',
  addConfirm: '確認して追加',
  rescan: 'フォルダーを再確認する',
  edit: '設定を変更',
  save: '保存',
  cancel: '取り消す',
  pause: '一時停止',
  resume: '再開',
  retry: '失敗した番組を再実行',
  remove: '削除',
} as const;

/** 状態の文 */
export const STATE_TEXTS: Record<ExportTargetState | 'paused', string> = {
  ok: '利用できます',
  missing: 'バックアップ先が見つかりません。NASの電源と接続を確認してください。',
  full: 'バックアップ先の空き容量が不足しています。空き容量を確保すると、自動で再開します。',
  paused: '一時停止中',
};
/** 状態の短い名前（処理の状況の区画と、欄の要約） */
export const STATE_SHORT: Record<ExportTargetState | 'paused', string> = {
  ok: '利用できます',
  missing: '見つかりません',
  full: '空き容量の不足',
  paused: '一時停止中',
};
/** 見つからないときの補足。NASを接続し直しても、録画サーバーの構成によっては更新するまで認識されない */
export const MISSING_HINT =
  'NASを接続し直しても認識されない場合は、手順書「録画のバックアップ」の「再び認識されないとき」を確認してください。';

/**
 * 状態の名前を決める（一時停止を先にする）
 *
 * @param target バックアップ先の有効と状態
 * @param target.enabled 有効か（一時停止していなければtrue）
 * @param target.state 状態
 * @returns 状態の名前
 */
export const stateKey = (target: {
  enabled: boolean;
  state: ExportTargetState;
}): ExportTargetState | 'paused' => (target.enabled ? target.state : 'paused');

/**
 * 空き容量の文
 *
 * @param free 空き（バイト）。測っていなければnull
 * @param total 全体（バイト）。測っていなければnull
 * @returns `空き1.2 TB／4.0 TB`の形。測っていなければ「未測定」
 */
export function spaceText(free: number | null, total: number | null): string {
  if (free === null || total === null || total <= 0) return '未測定';
  return `空き${formatBytes(free)}／${formatBytes(total)}`;
}

/**
 * 本数の文
 *
 * @param counts 済み・待ち（コピー中を含む）・失敗の本数
 * @param counts.done バックアップ済みの本数
 * @param counts.waiting 待ちとコピー中の本数
 * @param counts.failed 失敗の本数
 * @returns `バックアップ済み128本・待ち3本・失敗1本`
 */
export function countsText(counts: { done: number; waiting: number; failed: number }): string {
  const n = (value: number) => value.toLocaleString('ja-JP');
  return `バックアップ済み${n(counts.done)}本・待ち${n(counts.waiting)}本・失敗${n(counts.failed)}本`;
}

/**
 * 自動削除された本数の文
 *
 * @param count 直近30日に、バックアップの前に自動削除された本数
 * @returns 文
 */
export const missedText = (count: number): string =>
  `バックアップの前に自動削除された番組：${count.toLocaleString('ja-JP')}本（直近30日）`;

/**
 * 定期の確認の文
 *
 * @param checkedAt 最後に確認した日時（「11/5（木）21:00」の形）。まだ確認していなければnull
 * @param recopied 直近30日に、見つからずコピーし直した本数
 * @returns 文
 */
export function checkText(checkedAt: string | null, recopied: number): string {
  const head = checkedAt === null ? 'まだ確認していません。' : `最後に確認した日時：${checkedAt}。`;
  return `${head}バックアップ先で見つからず、コピーし直した番組：${recopied.toLocaleString('ja-JP')}本（直近30日）`;
}

/**
 * 元もない番組の文
 *
 * @param count 本数
 * @returns 文
 */
export const lostText = (count: number): string =>
  `バックアップ先で見つからず、Miruneにも残っていない番組：${count.toLocaleString('ja-JP')}本`;

/**
 * 取り違えの疑いの文
 *
 * @param count 見つからなかった本数
 * @returns 文
 */
export const suspectText = (count: number): string =>
  `多くのファイル（${count.toLocaleString('ja-JP')}本）が見つからないため、コピーし直していません。マウントしているフォルダーが正しいか確認してください。`;

/**
 * コピーする映像がない番組の文
 *
 * @param count 本数
 * @returns 文
 */
export const skippedText = (count: number): string =>
  `コピーする映像がない番組：${count.toLocaleString('ja-JP')}本`;

/* ---------- 追加の枠 ---------- */

/** フォルダーがないとき */
export const NO_FOLDERS_TEXT =
  'バックアップ先にできるフォルダーがありません。録画サーバーで、NASなどをバックアップ用の置き場所の下にマウントしてください。';
/** フォルダーはあるが、どれも登録済みか確認できないとき */
export const NO_UNREGISTERED_TEXT =
  '選択できるフォルダーがありません。別の共有を、バックアップ用の置き場所の下にマウントしてください。';
/** 置き場所のパスの前置き */
export const ROOT_PATH_LABEL = 'バックアップ用の置き場所';
/** 手順書の案内 */
export const RUNBOOK_TEXT =
  'NFS・SMBの共有のマウントの方法は、手順書「録画のバックアップ」の「NASをマウントする」にあります。';
/** 置き場所が録画サーバーにないとき（更新の前の構成など） */
export const UNAVAILABLE_TEXT =
  '録画サーバーにバックアップ用の置き場所がありません。録画サーバーを更新してから、もう一度お試しください。';
/** フォルダーの確認中 */
export const SCANNING_TEXT = 'フォルダーを確認中…';
/** フォルダーの確認を受け付けられなかった・失敗した */
export const SCAN_FAILED_TEXT =
  'フォルダーを確認できませんでした。録画サーバーの状態を確認して、もう一度お試しください。';
/** マウントがない */
export const UNMOUNTED_TEXT =
  'このフォルダーには、NASなどがマウントされていない可能性があります。録画サーバーのディスクにコピーされます。';
/** 別のMirune */
export const OTHER_MIRUNE_TEXT = '別のMiruneが使用していたバックアップ先です。';
/** 名前の欄の注意 */
export const NAME_HINT = '40文字まで。お知らせにも表示されます。';
/** 名前がないとき */
export const NAME_REQUIRED_TEXT = '名前を入力してください。';
/** 追加の確認の題 */
export const ADD_CONFIRM_TITLE = 'バックアップ先の追加';
/** 追加の確認の「はい」 */
export const ADD_CONFIRM_LABEL = '追加';
/** 追加の受付中 */
export const ADDING_TEXT = 'バックアップ先を追加中…';
/** 追加した */
export const ADDED_TEXT = 'バックアップ先を追加しました。コピーは数分以内に開始します。';
/** 見積もりの読み込みに失敗 */
export const ESTIMATE_FAILED_TEXT =
  'コピーする番組の本数を読み込めませんでした。もう一度お試しください。';
/** すでにある番組をコピーしないとき */
export const EXISTING_SKIP_TEXT =
  'すでにある番組はコピーせず、これから対象になる番組をコピーします。';

/**
 * 追加の確認の、すでにある番組の文（docs/design/export.md D7）
 *
 * @param scope 対象
 * @param programs 本数
 * @param bytes 大きさの合計（バイト）
 * @returns 文
 */
export function existingCopyText(scope: ExportScope, programs: number, bytes: number): string {
  const label = scope === 'kept' ? '残した番組' : '録画';
  if (programs === 0)
    return `現在コピーできる${label}はありません。これから対象になる番組をコピーします。`;
  return `${label}${programs.toLocaleString('ja-JP')}本（${approxBytes(bytes)}）をバックアップ先へコピーします。`;
}

/**
 * フォルダーの選択肢の補足（状態、目印、空き）
 *
 * @param folder フォルダーの確認の結果
 * @returns 補足の文。登録済みなら「登録済み」
 */
export function folderNote(folder: ExportFolder): string {
  if (folder.targetId !== null) return '登録済み';
  if (folder.state === 'timeout') return '応答がありません';
  if (folder.state === 'gone') return '見つかりません';
  if (folder.state === 'error') return '読み込めません';
  const space = spaceText(folder.freeBytes, folder.totalBytes);
  if (folder.marker === 'other') return `${space}・別のMiruneが使用していました`;
  if (folder.sameFs) return `${space}・マウントされていない可能性があります`;
  return space;
}

/**
 * フォルダーを選択できるか
 *
 * @param folder フォルダーの確認の結果
 * @returns 選択できればtrue
 */
export const folderSelectable = (folder: ExportFolder): boolean =>
  folder.targetId === null && folder.state === 'ok';

/**
 * 追加に失敗したときの文
 *
 * @param reason 作業の失敗の種類。分からなければnull
 * @returns 文
 */
export function addFailedText(reason: SetupFailureReason | null | undefined): string {
  switch (reason) {
    case 'export_unavailable':
      return UNAVAILABLE_TEXT;
    case 'export_not_found':
      return 'フォルダーが見つかりません。「フォルダーを再確認する」を選択して、もう一度お試しください。';
    case 'export_registered':
      return 'このフォルダーはすでに登録されています。';
    case 'export_unmounted':
    case 'export_other_mirune':
      return 'フォルダーの状態が変わりました。「フォルダーを再確認する」を選択して、もう一度お試しください。';
    case 'export_write':
      return 'バックアップ先に書き込めませんでした。フォルダーの権限と空き容量を確認してください。';
    default:
      return 'バックアップ先を追加できませんでした。録画サーバーの状態を確認して、もう一度お試しください。';
  }
}

/* ---------- カードの操作 ---------- */

/**
 * 削除の確認
 *
 * @param name 名前
 * @returns 文
 */
export const removeConfirmText = (name: string): string =>
  `バックアップ先「${name}」を削除します。バックアップ済みのファイルは、バックアップ先に残ります。`;
/** 削除の確認の題 */
export const REMOVE_CONFIRM_TITLE = 'バックアップ先の削除';
/** 削除した */
export const REMOVED_TEXT = 'バックアップ先を削除しました。';
/** 変更を保存した */
export const SAVED_TEXT = 'バックアップ先の設定を保存しました。';
/** 一時停止した */
export const PAUSED_TEXT = 'バックアップを一時停止しました。';
/** 再開した */
export const RESUMED_TEXT = 'バックアップを再開しました。';
/**
 * 再実行した
 *
 * @param count 待ちに戻した本数
 * @returns 文
 */
export const retriedText = (count: number): string =>
  count === 0
    ? '再実行する番組はありません。'
    : `${count.toLocaleString('ja-JP')}本をもう一度コピーします。`;
/** 操作に失敗した */
export const ACTION_FAILED_TEXT = '操作を完了できませんでした。もう一度お試しください。';
/** 設定の変更の注意（フォルダーの形は、これからコピーする番組から） */
export const LAYOUT_CHANGE_NOTE =
  'フォルダーの形を変更すると、これからコピーする番組から新しい形になります。バックアップ済みのファイルは移動しません。';

/* ---------- 処理の状況 ---------- */

/** 区画の見出し */
export const PROCESSING_TITLE = '録画のバックアップ';
/** 区画の件数の名前 */
export const PROCESSING_SUMMARY = {
  active: 'コピー中',
  pending: 'バックアップ待ち',
  failed: '失敗',
};
/** コピー中の見出し */
export const PROCESSING_ACTIVE_TITLE = 'コピー中の番組';
/** コピー中がないとき */
export const PROCESSING_ACTIVE_EMPTY = 'コピー中の番組はありません。';
/** 失敗の見出し */
export const PROCESSING_FAILED_TITLE = 'バックアップに失敗した番組';
/** 失敗がないとき */
export const PROCESSING_FAILED_EMPTY = 'バックアップに失敗した番組はありません。';
/** 失敗の説明 */
export const PROCESSING_FAILED_NOTE =
  '失敗した番組は、1日後に自動で再実行します。すぐに再実行するときは「再実行」を選択してください。';
/** 失敗の再実行（区画の中のボタン） */
export const PROCESSING_RETRY_LABEL = '再実行';
/** 再実行の受付中 */
export const PROCESSING_RETRYING_LABEL = '受付中';
/** 全録を優先して一時停止しているとき */
export const PROCESSING_HOLD_TEXT =
  '全録の書き込みが遅れているため、全録を優先して、コピーを一時停止中です。';
/** 処理の状況から設定のページへのリンク */
export const PROCESSING_SETTINGS_LINK = 'バックアップ先の設定';
/** 待ちの説明（同時1本で、残すコピーのあと） */
export const PROCESSING_NOTE = 'コピーは1本ずつ行い、DR（放送画質）を残す処理を優先します。';

/**
 * コピー中の番組の補足（どのバックアップ先へ、どの映像か）
 *
 * @param targetName バックアップ先の名前
 * @param broadcast DR（放送画質）のコピーか
 * @returns 文
 */
export const activeDetailText = (targetName: string, broadcast: boolean): string =>
  `${targetName}へ・${broadcast ? 'DR（放送画質）' : '変換済み'}`;

/**
 * 書き出し先ごとの失敗の文
 *
 * @param targetName バックアップ先の名前
 * @param count 失敗の本数
 * @returns 文
 */
export const failedTargetText = (targetName: string, count: number): string =>
  `${targetName}：${count.toLocaleString('ja-JP')}本`;

/* ---------- 番組の詳細 ---------- */

/**
 * 番組の詳細の1行。バックアップ先が1つもないとき（`null`）と、この番組が対象でないときは出さない
 *
 * @param states 書き出し先ごとの状態。バックアップ先がなければnull
 * @returns 1行の文。出さなければnull
 */
export function programBackupLine(
  states: readonly { targetName: string; state: 'done' | 'waiting' | 'failed' }[] | null,
): string | null {
  if (states === null || states.length === 0) return null;
  const names = (state: 'done' | 'waiting' | 'failed') =>
    states.filter((s) => s.state === state).map((s) => s.targetName);
  const parts: string[] = [];
  const done = names('done');
  const waiting = names('waiting');
  const failed = names('failed');
  if (done.length > 0) parts.push(`バックアップ済み（${done.join('、')}）`);
  if (waiting.length > 0) parts.push(`バックアップ待ち（${waiting.join('、')}）`);
  if (failed.length > 0) parts.push(`バックアップに失敗しました（${failed.join('、')}）`);
  return parts.join('　');
}

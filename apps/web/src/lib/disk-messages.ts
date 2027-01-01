/**
 * 設定「保存先と自動削除」の、ディスクの追加のウィザードの文言（用途・ディスク・確認・実行・完了の5画面と、詳細設定）。
 *
 * 副作用のない定数と関数のみ。デバイス名・マウント・fstabなどの内部の言葉は、手順書への案内を除いて画面に出さない。
 *
 * @see docs/design/disk-wizard.md §7
 * @see docs/design/ui-wording.md
 * @module
 */
import type { DiskCandidate, SetupFailureReason, SetupTaskProgress } from '@mirune/shared/domain';
import { formatBytes } from './format';

export const DISK_ADD_BUTTON = 'ディスクを追加';
export const DISK_WIZARD_TITLE = 'ディスクの追加';
export const DISK_WIZARD_LEAD =
  'このマシンに接続したディスクを、全録の録画先か保存先として追加します。全録は中断しません。';

/** Windows（WSL2）の録画サーバーで、ウィザードの代わりに表示する案内 */
export const DISK_WSL_NOTE =
  'ディスクの追加は、Windowsのインストーラーで行います。Windowsの手順書の7.3（録画用のディスクを追加する）を参照してください。';

/* 1. 用途 */
export const DISK_PURPOSE_HEADING = '用途';
export const DISK_PURPOSE_LEAD = 'ディスクを何に使用するかを選択してください。';

/* 2. ディスク */
export const DISK_LIST_HEADING = 'ディスク';
export const DISK_LIST_DETECTING = 'ディスクの検出中…';
export const DISK_LIST_FAILED = 'ディスクを検出できませんでした。もう一度検出してください。';
export const DISK_LIST_EMPTY =
  '追加できるディスクが見つかりません。ディスクの接続を確認してください。';
export const DISK_LIST_RETRY = 'もう一度検出する';
export const DISK_LIST_WSL =
  'この録画サーバーはWindowsの中で動作しているため、ディスクの追加はWindowsのインストーラーで行います。Windowsの手順書の7.3（録画用のディスクを追加する）を参照してください。';
export const DISK_LIST_PROPAGATION =
  'この録画サーバーでは、追加したディスクを再起動なしで認識できません。手順書の7.3の手順で追加してください（全録が約85秒中断します）。';
export const DISK_STATE_MOUNT = 'そのまま使用できます（中身は削除しません）';
export const DISK_STATE_BLANK = '空のディスクです（フォーマットが必要です）';
export const DISK_STATE_SHOW = '使用できません';

/* 3. 確認 */
export const DISK_CONFIRM_HEADING = '確認';
export const DISK_CONFIRM_FORMAT_WARNING =
  'このディスクをフォーマットします。ディスクの中身はすべて削除されます。';
export const DISK_CONFIRM_MODEL_LABEL = '確認のため、機種名を入力してください';
export const DISK_CONFIRM_SERIAL_LABEL = '確認のため、シリアル番号を入力してください';
export const DISK_CONFIRM_FORMAT_BUTTON = 'フォーマットして追加';
export const DISK_CONFIRM_MOUNT_BUTTON = '追加';

/* 4. 実行・5. 完了 */
export const DISK_RUN_HEADING = '実行';
export const DISK_RUN_NOTE = '画面を閉じても、作業は続行します。';
export const DISK_DONE_HEADING = '完了';
export const DISK_RING_NEXT = '局ごとの録画先は、全録の設定で選択してください。';
export const DISK_RING_LINK = '全録の設定';

/* 共通のボタン */
export const DISK_NEXT = '次へ';
export const DISK_BACK = '戻る';
export const DISK_CLOSE = '閉じる';
export const DISK_BUSY =
  'ほかのディスクの作業が終わっていません。完了してから、もう一度お試しください。';
export const DISK_REQUEST_FAILED = '依頼を送信できませんでした。もう一度お試しください。';

/* 詳細設定 */
export const DISK_ADVANCED_SUMMARY = '詳細設定（パスを入力して追加）';
export const DISK_ADVANCED_LEAD = '自分でマウントした場所を、パスを入力して登録します。';

/** 「使用できません」の理由（`DiskCandidate`の`reason`） */
const REASONS: Record<string, string> = {
  'no-id': 'WWNとシリアル番号が不明なため、ディスクを特定できません',
  'duplicate-id': '同じシリアル番号のディスクがほかにもあるため、ディスクを特定できません',
  usb: 'USBで接続したディスクは使用できません（接続が切れると録画が停止し、ディスクが壊れることがあるため）',
  fstab: 'すでにこのマシンの自動マウントの設定に記載されています',
  nofs: 'ファイルシステムがありません',
  ptonly:
    'パーティションの表のみがあります。空にする方法は、手順書の3.3（録画用のディスク）を参照してください',
};

/**
 * 「使用できません」の理由の文
 *
 * @param reason 一覧の行の`reason`
 * @returns 画面に表示する理由。理由がなければ空
 */
export function diskReasonText(reason: string | null): string {
  if (reason === null) return '';
  if (reason.startsWith('otherfs:')) {
    return `${reason.slice(8)}のファイルシステムは、録画に使用できません`;
  }
  return REASONS[reason] ?? '使用できない状態です';
}

/**
 * 一覧の行の状態のラベル
 *
 * @param disk 一覧の行
 * @returns ラベルの文
 */
export function diskStateText(disk: DiskCandidate): string {
  if (disk.state === 'mount') return DISK_STATE_MOUNT;
  if (disk.state === 'blank') return DISK_STATE_BLANK;
  return DISK_STATE_SHOW;
}

/**
 * 一覧の行の説明（容量、種類、接続、シリアル番号の末尾4文字）
 *
 * @param disk 一覧の行
 * @returns 説明の文
 */
export function diskSpecText(disk: DiskCandidate): string {
  const media = disk.virtual
    ? '仮想ディスク'
    : disk.media === 'hdd'
      ? 'HDD'
      : disk.media === 'ssd'
        ? 'SSD'
        : '種類不明';
  const parts = [formatBytes(disk.sizeBytes), media];
  if (disk.transport !== '') parts.push(disk.transport.toUpperCase());
  if (disk.serial !== '') parts.push(`シリアル番号の末尾 ${disk.serial.slice(-4)}`);
  return parts.join('・');
}

/**
 * 一覧の行の名前（機種名。なければ種類）
 *
 * @param disk 一覧の行
 * @returns 名前
 */
export const diskName = (disk: DiskCandidate): string =>
  disk.model === '' ? '機種名のないディスク' : disk.model;

/**
 * 確認で入力してもらう値（機種名。機種名のないディスクはシリアル番号の全体）
 *
 * @param disk 一覧の行
 * @returns 入力と照合する値
 */
export const diskConfirmTarget = (disk: DiskCandidate): string =>
  disk.model === '' ? disk.serial : disk.model;

/**
 * 入力が確認の値と一致するか（前後の空白を除き、大文字と小文字を区別しない。guardと同じ規則）
 *
 * @param disk 一覧の行
 * @param typed 入力した値
 * @returns 一致すればtrue
 */
export function diskConfirmMatches(disk: DiskCandidate, typed: string): boolean {
  const target = diskConfirmTarget(disk).trim().toLowerCase();
  return target !== '' && typed.trim().toLowerCase() === target;
}

/**
 * マウントのみの確認の文
 *
 * @param purposeLabel 用途の名前（「全録の録画先」など）
 * @returns 確認の文
 */
export const diskConfirmMountText = (purposeLabel: string): string =>
  `このディスクを${purposeLabel}として使用します。中身は削除しません。`;

/**
 * 実行の画面の状態
 *
 * @param stage 実行・登録のどこにいるか
 * @param progress ディスクの作業の進み具合
 * @returns 状態の文（名詞の形）
 */
export function diskRunText(
  stage: 'work' | 'register',
  progress: SetupTaskProgress | null,
): string {
  if (stage === 'register') return '登録中…';
  if (progress?.phase === 'formatting') return 'フォーマット中…';
  if (progress?.phase === 'mounting') return 'マウント中…';
  return '確認中…';
}

/**
 * 完了の文
 *
 * @param name 追加した保存先の表示名
 * @param totalBytes 容量（バイト）
 * @returns 完了の文
 */
export const diskDoneText = (name: string, totalBytes: number): string =>
  `${name}（容量${formatBytes(totalBytes)}）を追加しました。`;

/**
 * 作業が失敗したときの文（何が起きたか＋できること）
 *
 * @param reason 失敗の種類（`SetupTaskView`の`errorKind`）
 * @returns 画面に表示する文
 */
export function diskFailureText(reason: SetupFailureReason | null): string {
  switch (reason) {
    case 'disk_confirm_mismatch':
      return '入力した機種名がディスクと一致しないため、中止しました。入力を確認してください。';
    case 'disk_not_blank':
      return 'ディスクの状態が確認のときと異なるため、フォーマットを中止しました。もう一度検出してください。';
    case 'disk_not_found':
    case 'disk_not_mountable':
      return 'ディスクの状態が確認のときと異なるため、中止しました。もう一度検出してください。';
    case 'disk_propagation':
      return DISK_LIST_PROPAGATION;
    case 'disk_unavailable':
      return DISK_LIST_WSL;
    case 'disk_root_missing':
      return '保存先の置き場所が見つかりません。録画用のディスクの接続を確認してください。';
    case 'disk_not_visible':
      return 'ディスクはマウントしましたが、Miruneから認識できません。手順書の7.3の手順4で確認してください。';
    case 'timeout':
      return '作業が時間内に完了しなかったため、中止しました。ディスクの状態を確認してから、もう一度お試しください。';
    case 'disk_interrupted':
      return '作業の途中で録画サーバーが再起動したため、中止しました。もう一度検出してください。';
    default:
      return 'ディスクを追加できませんでした。録画サーバーのログを確認してから、もう一度お試しください。';
  }
}

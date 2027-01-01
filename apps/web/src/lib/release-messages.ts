/**
 * 設定の「Miruneの更新」（`/settings/update`）と、「マシンとチューナー」のバージョンのカードの文言。
 * 画面からの更新の見込み・確認・進み具合・結果の文言（`UpdateWizard`・`UpdateProgress`）もここに置く。
 *
 * @see docs/design/release-update.md §7.6
 * @module
 */
import type { ReleaseErrorKind } from '@mirune/shared/release/latest';

/** 画面の名前 */
export const UPDATE_TITLE = 'Miruneの更新';
export const UPDATE_LEAD =
  '新しいバージョンを確認し、Miruneを更新します。更新のあとに問題があれば、元のバージョンに復元できます。';

/** マシンごとのバージョンのカードの見出し */
export const MACHINE_VERSIONS_TITLE = 'Miruneのバージョン';
export const VERSION_UNKNOWN = '不明';
export const VERSION_MISMATCH_LABEL = 'バージョンが異なります';

/**
 * バージョンの表示。
 *
 * @param version - 表示用のバージョン。`null`は分からない、`dev`はバージョンを焼き込まずに作成したもの
 * @returns `v0.12.0`の形。分からなければ「不明」、`dev`は「開発版」
 */
export function versionText(version: string | null): string {
  if (version === null) return VERSION_UNKNOWN;
  return version === 'dev' ? '開発版' : `v${version}`;
}

/**
 * 現在のバージョンの行。
 *
 * @param version - 録画サーバーの表示用のバージョン
 * @returns 「現在のバージョン：v0.12.0」の形
 */
export function currentVersionText(version: string): string {
  return `現在のバージョン：${versionText(version)}`;
}

/**
 * インストール済みのバージョンの変更の内容の見出し。
 *
 * @param version - インストール済みのバージョン
 * @returns 「v0.12.9の変更の内容」の形
 */
export function installedNotesTitle(version: string): string {
  return `${versionText(version)}の変更の内容`;
}

/** 「今すぐ確認」のボタン */
export const CHECK_NOW_LABEL = '今すぐ確認';
export const CHECKING_TEXT = '新しいバージョンを確認中です。';
export const CHECK_REQUEST_FAILED = '確認を開始できませんでした。もう一度お試しください。';
export const CHECK_PENDING_TEXT =
  '確認に時間がかかっています。しばらくしてから画面を開き直してください。';
export const NOT_CONFIGURED_TEXT = '新しいバージョンの確認は設定されていません。';
export const NOT_CONFIGURED_GUIDE =
  '設定するには、録画サーバーのdeployフォルダーで「./install/install.sh --reconfigure」と「./update/update.sh」を順に実行してください。詳しくは手順書を確認してください。';
export const NEVER_CHECKED_TEXT = 'まだ確認していません。';
export const UP_TO_DATE_TEXT = '最新のバージョンです。';
/** 一番上の状態：最新のとき */
export const UP_TO_DATE_TITLE = 'Miruneは最新です。';
/** 一番上の状態：最新のときの添え書き */
export const UP_TO_DATE_NOTE = '新しいバージョンが公開されると、ここに表示します。';
/** 一番上の状態：確認に失敗したとき */
export const CHECK_FAILED_TITLE = '新しいバージョンを確認できませんでした。';
/** 新しいバージョンの「更新する」の近くに置く、細かい選択の開閉 */
export const UPDATE_OPTIONS_LABEL = '詳細なオプション';
/** 終わった更新か復元の結果の区画の見出し */
export const LAST_RESULT_TITLE = '前回の更新';
/** 元のバージョンへの復元の区画の見出し */
export const ROLLBACK_SECTION_TITLE = '元のバージョンへの復元';
/** 元のバージョンへの復元の区画の説明 */
export const ROLLBACK_SECTION_NOTE =
  '更新したバージョンで問題があるときに、1つ前のバージョンに復元します。';
export const NOTES_LABEL = '変更の内容';
export const NOTES_EXPAND_LABEL = 'すべて表示';
export const NOTES_COLLAPSE_LABEL = '一部のみ表示';
export const RELEASE_PAGE_LABEL = 'リリースのページを開く';
/** 更新か復元の実行中に、すべてのユーザーのベルとホームに出す知らせ */
export const UPDATE_RUNNING_NOTICE =
  'Miruneを更新しています。更新の間は、再生や画面の操作が一時的に停止することがあります。';
/** 新しいバージョンの知らせの「確認しました」の読み上げの名前 */
export const NOTICE_DISMISS_ARIA = '新しいバージョンの知らせを確認しました';
/** ホーム、ベルのポップオーバー、設定の概要の知らせからのリンク */
export const NOTICE_LINK_LABEL = '詳細を確認';

/**
 * 新しいバージョンがあることを知らせる文。
 *
 * @param version - 新しいバージョン
 * @returns 文
 */
export function newVersionText(version: string): string {
  return `新しいバージョン（v${version}）があります。`;
}

/**
 * 確認に失敗したことを知らせる文。
 *
 * @param kind - 失敗の理由の種類
 * @returns 文
 */
export function checkFailedText(kind: ReleaseErrorKind): string {
  return `${CHECK_FAILED_TITLE}${checkFailedHint(kind)}`;
}

/**
 * 確認に失敗したときに、利用者ができることの文。
 *
 * @param kind - 失敗の理由の種類
 * @returns 文
 */
export function checkFailedHint(kind: ReleaseErrorKind): string {
  return kind === 'network' || kind === 'format'
    ? '接続を確認してください。'
    : '取得元の設定を確認してください。';
}

/**
 * 日本時間の日付（と時刻）の文字列を作る。
 *
 * @param iso - ISO 8601の日時
 * @param withTime - 時刻も付けるか
 * @returns 「12月31日」か「12月31日 9:00」の形。日時として読めなければ`null`
 */
function japanDate(iso: string, withTime: boolean): string | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    month: 'long',
    day: 'numeric',
    ...(withTime ? { hour: 'numeric', minute: '2-digit' } : {}),
  }).format(at);
}

/**
 * 最後に確認した時刻の行。
 *
 * @param iso - 確認した時刻
 * @returns 「最終確認：12月31日 9:00」の形
 */
export function lastCheckedText(iso: string): string {
  return `最終確認：${japanDate(iso, true) ?? VERSION_UNKNOWN}`;
}

/**
 * 終わった更新か復元の時刻の行。
 *
 * @param iso - 終わった時刻。分からなければ`null`
 * @returns 「終了の時刻：12月31日 9:20」の形。分からなければ`null`
 */
export function finishedAtText(iso: string | null): string | null {
  const at = iso === null ? null : japanDate(iso, true);
  return at === null ? null : `終了の時刻：${at}`;
}

/**
 * 公開日の行。
 *
 * @param iso - 公開の日時。分からなければ`null`
 * @returns 「公開日：12月30日」の形。分からなければ`null`
 */
export function publishedText(iso: string | null): string | null {
  const date = iso === null ? null : japanDate(iso, false);
  return date === null ? null : `公開日：${date}`;
}

/* ---------- 画面からの更新（docs/design/release-update.md §7.6） ---------- */

export const UPDATE_BUTTON = '更新する';
export const UPDATE_NOT_ALLOWED_TEXT =
  'このバージョンからは、画面で更新できません。手順書の手順で更新してください。';
export const UPDATE_REQUEST_FAILED = '更新を開始できませんでした。もう一度お試しください。';
export const UPDATE_BUSY_TEXT = 'ほかの更新を実行中です。完了してから、もう一度お試しください。';
export const PLAN_RUNNING_TEXT = '更新の内容を確認中';
export const PLAN_FAILED_TEXT =
  '更新を開始できませんでした。Miruneは元のバージョンのまま動作しています。';
export const PLAN_EXPIRED_TEXT =
  '確認した内容が古くなりました。もう一度、更新の内容を確認してください。';
export const PLAN_RETRY_LABEL = 'もう一度確認';
export const CANCEL_LABEL = 'キャンセル';
export const START_UPDATE_LABEL = '更新を開始する';
export const RECORDING_CHOICE_LABEL = '全録の扱い';
export const CHOICE_BODY_ONLY = '本体のみ更新する（全録は中断しません）';
export const CHOICE_WITH_RECORDING = '全録も更新する（録画が中断します）';
export const RECORDING_CONFIRM_LABEL = '録画が中断することを確認しました';
export const RECORDING_UNKNOWN_NOTE =
  '全録の更新が必要かどうか、判定できない項目があります。全録も更新すると、必要な場合のみ全録を再作成します。';
export const BEFORE_UPDATE_TITLE = '更新の前に読む事項';
export const PLAN_TABLE_TITLE = '更新の内容';
export const BACKUP_UNAVAILABLE_TEXT =
  'データベースのバックアップの保存先を使用できないため、更新を開始できません。';
export const SOURCE_CHANGED_TEXT =
  'Miruneのソースに変更があるため、画面から更新できません。手順書の手順で更新してください。';
export const RECORDING_PENDING_TEXT = '全録の更新が残っています。';
export const RECORDING_NONE_TEXT = '全録の更新はありません。';
export const RECORDING_UPDATE_BUTTON = '全録を更新する';
export const WEB_RESTARTING_TEXT = 'Miruneを再起動しています。この画面を開いたままお待ちください。';
export const UNREACHABLE_TEXT = 'Miruneに接続できません。';
export const UNREACHABLE_GUIDE =
  '録画サーバーの端末で、deployフォルダーの「.update-state/last-update.log」と「docker compose ps」を確認してください。詳しくは手順書（7.1）を確認してください。';
export const UPDATE_FAILED_TEXT = '更新を完了できませんでした。';
export const UPDATE_INTERRUPTED_TEXT =
  '更新の処理が途中で停止しました。録画サーバーの端末で状態を確認してください。';
export const UPDATE_LOG_LABEL = '更新の記録';
export const UPDATE_STEPS_TITLE = '更新の進み具合';
export const UPDATE_RUNNING_TITLE = 'Miruneを更新中';
export const CLOSE_LABEL = '閉じる';
export const CONVERT_NO_WAIT_LABEL = '変換中の番組の完了を待機せずに更新する';
export const CONVERT_NO_WAIT_NOTE = '変換中の番組の変換は、最初から再実行します。';

/* ---------- 変換の完了の待機（実行中。docs/design/release-update.md §7.3・§7.6） ---------- */

/**
 * 変換の完了の待機の間の文。
 *
 * @param active - 変換中の番組の数。分からなければnull
 * @param etaSec - 変換中の番組のうち最も長い残りの目安（秒）。分からなければnull
 * @returns 「変換中の番組2本の完了を待機中です（残り約25分）。」の形
 */
export function convertWaitingText(active: number | null, etaSec: number | null): string {
  const count = active === null || active === 0 ? '' : `${active}本`;
  const rest = etaSec === null ? '' : `（残り${minutesText(etaSec)}）`;
  return `変換中の番組${count}の完了を待機中です${rest}。`;
}
export const CONVERT_SKIP_LABEL = '待機せずに続行する';
export const CONVERT_SKIP_CONFIRM_TITLE = '変換の完了を待機せずに続行';
export const CONVERT_SKIP_CONFIRM_TEXT =
  '変換中の番組は中断し、変換待ちになります。更新のあとに、最初から変換します。録画したデータは削除されません。';
export const CONVERT_SKIP_START_LABEL = '続行する';
export const CONVERT_SKIP_REQUESTED_TEXT = '待機を終了して、更新を続行します。';
export const CONVERT_SKIP_FAILED_TEXT =
  '待機を終了できませんでした。変換の完了を待機する段が終わっている可能性があります。';

/** 進み具合の段の表示（固定の鍵から。docs/design/release-update.md §6.2） */
const STEP_LABELS: Record<string, string> = {
  prereq: '確認中',
  'recording-state': '確認中',
  'recording-judge': '確認中',
  plan: '確認中',
  fetch: '取得中',
  checksum: '取得中',
  source: '取得中',
  build: 'イメージの作成中',
  'db-backup': 'データベースのバックアップ中',
  'db-migrate': 'データベースの更新中',
  'convert-wait': '変換の完了を待機中',
  stores: '置き換え中',
  recreate: '置き換え中',
  'config-b': '置き換え中',
  'convert-resume': '置き換え中',
  'config-a': '置き換え中',
  'recording-recreate': '全録の再作成中',
  verify: '確認中',
  cleanup: '確認中',
  'source-restore': '元のバージョンへの復元中',
  rollback: '元のバージョンへの復元中',
  retag: '元のバージョンへの復元中',
  'db-restore': 'データベースの復元中',
};

/**
 * 進み具合の段の表示。同じ表示の段は、画面で1つにまとめる
 *
 * @param key 段の固定の鍵
 * @returns 表示の文。表示しない段（前提の確認など）はnull
 */
export function stepLabel(key: string): string | null {
  return STEP_LABELS[key] ?? null;
}

/**
 * 全録に変更がないときの確認の文。
 *
 * @param version - 更新先のバージョン
 * @returns 文
 */
export function planNoRecordingText(version: string): string {
  return `v${version}に更新します。全録は中断しません。`;
}

/**
 * 全録に変更があるときの確認の文。
 *
 * @param stations - 全録する局の数。分からなければnull
 * @returns 文
 */
export function planRecordingText(stations: number | null): string {
  const who = stations === null ? '全録の' : `${stations}局の`;
  return `この更新には、全録の更新が含まれます。全録を更新すると、${who}録画が数十秒から約85秒中断します。`;
}

/**
 * 全録のみを更新するときの確認の文。
 *
 * @param stations - 全録する局の数。分からなければnull
 * @returns 文
 */
export function recordingOnlyText(stations: number | null): string {
  const who = stations === null ? '全録の' : `${stations}局の`;
  return `全録を更新します。${who}録画が数十秒から約85秒中断します。`;
}

/**
 * 秒数を「約12分」の形にする。
 *
 * @param seconds - 秒数
 * @returns 文
 */
function minutesText(seconds: number): string {
  return `約${Math.max(1, Math.round(seconds / 60))}分`;
}

/**
 * 変換中の番組の行。
 *
 * @param active - 変換中の番組の数
 * @param etaSec - 残りの目安（秒）。分からなければnull
 * @param wait - 完了を待機するか
 * @returns 文
 */
export function planConvertText(active: number, etaSec: number | null, wait: boolean): string {
  const rest = etaSec === null ? '' : `（残り${minutesText(etaSec)}）`;
  return wait
    ? `変換中の番組が${active}本あります。完了まで待機します${rest}。`
    : `変換中の番組が${active}本あります。待機せずに更新し、変換は最初から再実行します。`;
}

/**
 * 視聴中の再生の行。
 *
 * @param active - 視聴中の再生の数
 * @returns 文
 */
export function planPlaybackText(active: number): string {
  return `視聴中の再生が${active}件あります。更新の間、再生が停止します。`;
}

export const PLAN_RESERVE_TEXT = '予約録画中のため、予約録画の部分は次の更新で置き換えます。';

/**
 * 作成するイメージの行。
 *
 * @param count - 作成するイメージの数
 * @param lastSeconds - 前回の作成に要した秒数。なければnull
 * @returns 文。作成するイメージがなければnull
 */
export function planBuildText(count: number, lastSeconds: number | null): string | null {
  if (count === 0) return null;
  const time = lastSeconds === null ? '10〜30分' : minutesText(lastSeconds);
  return `イメージの作成に${time}かかります。作成の間、Miruneはそのまま使用できます。`;
}

/** 空き容量の見込み（self-update.sh --planの`disk`） */
export interface PlanDisk {
  availableKb: number | null;
  enough: boolean | null;
  cleanup?: boolean | undefined;
  reclaimableKb?: number | null | undefined;
  imagesKb?: number | null | undefined;
  buildCacheKb?: number | null | undefined;
}

/**
 * KBを「18 GB」「1.2 TB」「850 MB」の形にする
 *
 * @param kb - 大きさ（KB）
 * @returns 文
 */
function sizeText(kb: number): string {
  const gb = kb / 1024 / 1024;
  if (gb >= 1024) return `${(gb / 1024).toFixed(1)} TB`;
  if (gb >= 1) return `${Math.floor(gb)} GB`;
  return `${Math.floor(kb / 1024)} MB`;
}

/**
 * 空き容量の行。足りないが、使用していないビルドキャッシュを整理すれば足りるときは、その旨を出す。
 * 足りないときは、何が場所を取っているか（イメージ、ビルドキャッシュ、それ以外）を添える。
 *
 * @param disk - 空き容量の見込み
 * @returns 文。分からなければnull
 */
export function planDiskText(disk: PlanDisk): string | null {
  const { availableKb, enough } = disk;
  if (availableKb === null || enough === null) return null;
  const amount = sizeText(availableKb);
  if (enough && disk.cleanup === true) {
    const reclaim = disk.reclaimableKb == null ? '' : `（約${sizeText(disk.reclaimableKb)}）`;
    return `イメージの保存場所の空きは約${amount}です。イメージを作成する前に、使用していないビルドキャッシュ${reclaim}を整理します。`;
  }
  if (enough) return `イメージの保存場所の空き：約${amount}`;
  const parts: string[] = [];
  if (disk.imagesKb != null) parts.push(`イメージが約${sizeText(disk.imagesKb)}`);
  if (disk.buildCacheKb != null) parts.push(`ビルドキャッシュが約${sizeText(disk.buildCacheKb)}`);
  const breakdown =
    parts.length === 0
      ? ''
      : `使用中の内訳は、${parts.join('、')}で、それ以外は録画などほかのデータです。`;
  return `イメージの保存場所の空きが不足しています（約${amount}。20 GB以上が必要です）。更新を開始できません。${breakdown}`;
}

/**
 * データベースの更新の行。
 *
 * @param pending - 適用するマイグレーションの数。分からなければnull
 * @returns 文。なければnull
 */
export function planMigrationText(pending: number | null): string | null {
  return pending === null || pending === 0
    ? null
    : '更新の直前にデータベースのバックアップを作成し、データベースを更新します。';
}

/**
 * 完了の文。
 *
 * @param version - 更新したバージョン
 * @returns 文
 */
export function updatedText(version: string): string {
  return `v${version}に更新しました。`;
}

/**
 * 完了したが確認が必要な項目があるときの文。
 *
 * @param count - 確認が必要な項目の数
 * @returns 文
 */
export function updatedWithWarningsText(count: number): string {
  return `更新は完了しましたが、確認が必要な項目が${count}件あります。`;
}

/**
 * 中止した段の文。
 *
 * @param label - 中止した段の表示。分からなければnull
 * @returns 文。分からなければnull
 */
export function stoppedAtText(label: string | null): string | null {
  return label === null ? null : `中止した段階：${label}`;
}

/** Windows側のファイルの更新が必要なときの表示 */
export const WINDOWS_UPDATE_TEXT = 'Windows側のファイルの更新が必要です。';
/** Windows側のファイルの更新の手順 */
export const WINDOWS_UPDATE_GUIDE =
  'このMiruneが動作しているWindowsで、Miruneを取得したフォルダーから次のコマンドを実行してください。';
/** Windows側のファイルを更新するコマンド */
export const WINDOWS_UPDATE_COMMAND = '.\\deploy\\windows\\install-windows.cmd -Update';

/* ---------- 元のバージョンへの復元（docs/design/release-update.md §7.6・§8） ---------- */

export const ROLLBACK_BUTTON = '元のバージョンに復元する';
export const START_ROLLBACK_LABEL = '復元を開始する';
export const ROLLBACK_RUNNING_TITLE = '元のバージョンに復元中';
export const ROLLBACK_LOST_TEXT = '更新のあとに行った変更（予約、設定など）は失われます。';
export const ROLLBACK_CONFIRM_LABEL = '変更が失われることを確認しました';
export const ROLLBACK_NO_WAIT_LABEL = '変換中の番組の完了を待機せずに復元する';
export const ROLLBACK_KEEPS_RECORDINGS = '録画したデータは削除されません。全録は中断しません。';
export const ROLLBACK_FAILED_TEXT = '元のバージョンに復元できませんでした。';
export const ROLLBACK_FAILED_GUIDE =
  '録画サーバーの端末で、deployフォルダーの「./update/self-update.sh --rollback」を実行してください。詳しくは手順書（7.1）を確認してください。';
export const ROLLBACK_REQUEST_FAILED = '復元を開始できませんでした。もう一度お試しください。';
export const ROLLBACK_UNAVAILABLE_TEXT =
  '元のバージョンに復元するための記録がありません。画面を再読み込みしてください。';

/**
 * 復元できる元のバージョンの行。
 *
 * @param version - 元のバージョン。分からなければnull
 * @returns 「更新の前のバージョン（v0.11.0）に復元できます。」の形
 */
export function rollbackAvailableText(version: string | null): string {
  return version === null
    ? '更新の前のバージョンに復元できます。'
    : `更新の前のバージョン（${versionText(version)}）に復元できます。`;
}

/**
 * 復元の確認の文。
 *
 * @param version - 元のバージョン。分からなければnull
 * @returns 文
 */
export function rollbackConfirmText(version: string | null): string {
  return version === null
    ? '元のバージョンに復元します。'
    : `${versionText(version)}に復元します。`;
}

/**
 * データベースも復元するときの確認の文。
 *
 * @param backupAt - 更新の直前のバックアップの時刻（ISO 8601）。分からなければnull
 * @returns 文
 */
export function rollbackDatabaseText(backupAt: string | null): string {
  const at = backupAt === null ? null : japanDate(backupAt, true);
  return at === null
    ? 'データベースを、更新の直前の状態に復元します。'
    : `データベースを、更新の直前（${at}）の状態に復元します。`;
}

/**
 * 復元が完了したときの文。
 *
 * @param version - 元のバージョン。分からなければnull
 * @returns 文
 */
export function rolledBackText(version: string | null): string {
  return version === null
    ? '元のバージョンに復元しました。'
    : `${versionText(version)}に復元しました。`;
}

/**
 * 復元は完了したが確認が必要な項目があるときの文。
 *
 * @param count - 確認が必要な項目の数
 * @returns 文
 */
export function rolledBackWithWarningsText(count: number): string {
  return `復元は完了しましたが、確認が必要な項目が${count}件あります。`;
}

/**
 * 更新を完了できず、自動で元のバージョンに復元したときの文。
 *
 * @param version - 元のバージョン。分からなければnull
 * @returns 文
 */
export function autoRolledBackText(version: string | null): string {
  return version === null
    ? '更新を完了できなかったため、元のバージョンに復元しました。'
    : `更新を完了できなかったため、元のバージョン（${versionText(version)}）に復元しました。`;
}

/** 自動の復元でデータベースも戻したときの添え書き */
export const AUTO_ROLLBACK_DATABASE_NOTE =
  'データベースも、更新の直前の状態に復元しました。更新の間に行った変更は失われています。';

/* ---------- 終わった更新の結果の知らせ（管理者のベルとホーム。docs/design/release-update.md §7.6） ---------- */

/** 結果の知らせの「確認しました」の読み上げの名前 */
export const OUTCOME_DISMISS_ARIA = '更新の結果の知らせを確認しました';

/**
 * 知らせの「確認しました」の読み上げの名前。
 *
 * @param key - 知らせの鍵（`release:<バージョン>`か`update:<作業の番号>`）
 * @returns 読み上げの名前
 */
export function noticeDismissAria(key: string): string {
  return key.startsWith('update:') ? OUTCOME_DISMISS_ARIA : NOTICE_DISMISS_ARIA;
}

/**
 * 終わった更新か復元の結果を知らせる文。
 *
 * @param input - 結果
 * @param input.kind - 更新（`update-apply`）か復元（`update-rollback`）
 * @param input.outcome - 完了、確認が必要な項目のある完了、失敗
 * @param input.version - 更新先か、復元した先のバージョン。分からなければnull
 * @param input.warningCount - 確認が必要な項目の数
 * @param input.autoRolledBackTo - 更新が失敗して自動で復元した先のバージョン。自動の復元でなければnull
 * @returns 文
 */
export function updateOutcomeText(input: {
  kind: 'update-apply' | 'update-rollback';
  outcome: 'done' | 'warning' | 'failed';
  version: string | null;
  warningCount: number;
  autoRolledBackTo: string | null;
}): string {
  if (input.kind === 'update-rollback') {
    if (input.outcome === 'failed') return ROLLBACK_FAILED_TEXT;
    return input.outcome === 'warning'
      ? rolledBackWithWarningsText(input.warningCount)
      : rolledBackText(input.version);
  }
  if (input.outcome === 'failed') {
    return input.autoRolledBackTo === null
      ? UPDATE_FAILED_TEXT
      : autoRolledBackText(input.autoRolledBackTo);
  }
  if (input.outcome === 'warning') return updatedWithWarningsText(input.warningCount);
  return input.version === null ? 'Miruneを更新しました。' : updatedText(input.version);
}

/**
 * 設定画面「マシンとチューナー」の文言。
 *
 * マシンの状態、チューナーの用途と一覧の編集、反映のタイミング、局の取り込み、カードリーダー、保存先の追加と名前の変更を含む。
 * 副作用のない関数と定数にまとめ、単体テストで内部用語と文末を見る。初期設定と共通の文言はsetup-messages.tsにある。
 *
 * @see docs/design/ui-wording.md
 * @see docs/design/settings-rethink.md §11.4
 * @module
 */

import type { ChannelTypeCounts, SetupTaskResult } from '@mirune/shared/domain';
import type { RevisionWarning } from '@mirune/shared/mirakc-plan';
import type { ApplyImpact } from './apply-impact';
import { formatMonthDay, formatStart } from './format';
import {
  NO_RESTART_TEXT,
  applyConfirmText,
  applyLaterConfirmText,
  applyNowConfirmText,
  configIssueText,
  maintenanceTimeText,
  warningText,
} from './settings-messages';
import { hostDeleteConfirmText } from './setup-messages';

export const MACHINES_LEAD = 'チューナーのあるマシンごとに、状態とチューナーの用途を表示します。';
export const STORAGE_LEAD =
  '録画を置くディスクと、容量が足りなくなったときの削除、設定のバックアップです。';

/** マシンの状態ごとの表示名 */
export const HOST_STATUS_LABELS = {
  online: '動作中',
  offline: '停止中',
  unknown: '不明',
} as const;

export const HOST_STATUS_NOTE =
  'マシンの状態は、録画サーバーが1分ごとに応答を確認して判定します。応答しない状態が約5分続いた場合は「停止中」となり、Discordに通知します。応答が再開したときも、Discordに通知します。';

export const ROLE_MODE_TITLE = 'チューナーの用途';
export const APPLY_TIMING_LABEL = '反映';
/**
 * 「メンテナンスの時刻に反映」の選択肢の表示名。
 *
 * @param time メンテナンスの時刻（`HH:MM`）
 * @returns 表示名
 */
export const APPLY_MAINTENANCE_LABEL = (time: string) =>
  `${maintenanceTimeText(time)}（録画が途切れにくい）`;
export const APPLY_NOW_LABEL = '今すぐ';

export const TUNERS_CONFIRM_TITLE = 'チューナーの保存';
export const HOST_DELETE_TITLE = 'マシンの削除';
export const CHANGES_CONFIRM_TITLE = '変更の保存';

export const HOST_RENAME_FAILED_TEXT = '名前を変更できませんでした。もう一度お試しください。';
export const HOST_DELETED_TEXT = 'マシンを削除しました。';

/**
 * 保存できない理由の文を作る。
 *
 * @param prefix 先頭に付ける文（保存できないこと）
 * @param issues 設定の問題のコード
 * @returns 先頭の文に、問題ごとの文を続けた文。問題がなければ先頭の文のみ
 */
export function changeIssuesText(prefix: string, issues: readonly string[]): string {
  return issues.length > 0 ? `${prefix}${issues.map(configIssueText).join('')}` : prefix;
}
export const TUNERS_NOT_SAVED_PREFIX = 'この構成は保存できません。';
export const HOST_NOT_DELETED_PREFIX = 'このマシンは削除できません。';

/*
 * 画面の下の保存バー（用途、用途の決定方法、ほかの録画ソフトに譲る、復号する場所の変更をまとめて保存する。
 * docs/design/settings-rethink.md §11.4）
 */
export const SAVE_BAR_LABEL = '変更の保存';
export const SAVE_CHANGES_BUTTON = '変更を保存';
export const DISCARD_CHANGES_BUTTON = '取り消す';
export const CHANGED_TAG = '変更あり';
/**
 * 保存していない変更の件数の表示。
 *
 * @param count 変更の件数
 * @returns 表示の文
 */
export const changeCountText = (count: number): string => `変更が${count}件あります`;
/**
 * 「チューナーの用途の決定方法」の変更の1行。
 *
 * @param auto 自動にするか
 * @returns 変更の文
 */
export const roleModeChangeText = (auto: boolean): string =>
  `チューナーの用途の決定方法 → ${auto ? '自動' : '手動'}`;
/**
 * チューナーの用途の変更の1行。
 *
 * @param host マシンの名前
 * @param tuner チューナーの名前
 * @param role 変更後の用途の表示名
 * @returns 変更の文
 */
export const tunerRoleChangeText = (host: string, tuner: string, role: string): string =>
  `${host}：${tuner}の用途 → ${role}`;
/**
 * 「ほかの録画ソフトに譲る」の変更の1行。
 *
 * @param host マシンの名前
 * @param on オンにするか
 * @returns 変更の文
 */
export const yieldChangeText = (host: string, on: boolean): string =>
  `${host}：ほかの録画ソフトに譲る → ${on ? 'オン' : 'オフ'}`;
/**
 * 「復号する場所」の変更の1行。
 *
 * @param host マシンの名前
 * @param setting 変更後の設定の表示名
 * @returns 変更の文
 */
export const decodeChangeText = (host: string, setting: string): string =>
  `${host}：復号する場所 → ${setting}`;
/**
 * 「予約録画と視聴のために確保する台数」の変更の1行。
 *
 * @param gr 地デジの台数
 * @param bsCs BS・CSの台数
 * @returns 変更の文
 */
export const minReserveChangeText = (gr: number, bsCs: number): string =>
  `予約録画と視聴のために確保する台数 → 地デジ${gr}台・BS・CS ${bsCs}台`;
export const REASSIGN_CHANGE_TEXT = '全録する局のチューナーを順番どおりに割り当て直す';
export const CHANGES_SAVED_TEXT = '変更を保存しました。';
/** チューナーの一覧を保存する前に、保存バーの変更を処理してもらう（一覧の保存で画面を読み直すと、保存バーの変更が消えるため） */
export const SAVE_BAR_FIRST_NOTE =
  'チューナーの一覧を保存する前に、画面の下の変更を保存するか、取り消してください。';

/* マシンのカード */
export const YIELD_CARD_NOTE = 'ほかの録画ソフトが使用している間は、全録が途切れます。';
export const RENAME_BUTTON = '名前の変更';
export const CHANNELS_CHECK_BUTTON = '受信できる局を確認';
export const ADD_HOST_BUTTON = '＋ マシンを追加';
export const TUNERS_EDIT_TITLE = 'チューナーの一覧の編集';
export const TUNERS_EDIT_LEAD =
  '検出の結果です。名前と受信できる放送を確認して保存してください。新しく見つかったチューナーは「使用しない」です。';
export const TUNERS_EDIT_CANCEL = '編集を中止';
export const NO_TUNERS_TEXT = 'チューナーはまだ登録されていません。';

/**
 * 反映の説明。全録の設定が変わらなければ、その旨。サーバーが反映の影響（impact）を返していれば、チューナーごとの全録では
 * 途切れる局だけを示す（`applyConfirmText`）。
 *
 * @param options 反映の条件
 * @param options.changes 全録の設定が変わるか
 * @param options.restartsTimeshift 全録をいったん止めて再開するか
 * @param options.applyMode 反映のタイミング。`now`は今すぐ、`maintenance`はメンテナンスの時刻
 * @param options.scheduledAt メンテナンスの反映の予定時刻。今すぐならnull
 * @param options.impact サーバーが返した反映の影響。なければ省略かnull
 * @returns 反映の説明の文
 */
export function applyLine(options: {
  changes: boolean;
  restartsTimeshift: boolean;
  applyMode: 'now' | 'maintenance';
  scheduledAt: Date | null;
  impact?: ApplyImpact | null;
}): string {
  if (!options.changes) return NO_RESTART_TEXT;
  if (options.impact !== undefined && options.impact !== null) {
    return applyConfirmText(options.impact, options.applyMode, options.scheduledAt);
  }
  if (options.applyMode === 'now' || options.scheduledAt === null) {
    return applyNowConfirmText({ restartsTimeshift: options.restartsTimeshift });
  }
  return applyLaterConfirmText(options.scheduledAt);
}

/**
 * マシンの削除の確認の文。使用しているマシンは、全録または予約・視聴の設定が変わることを添える。
 *
 * @param options 確認の文の材料
 * @param options.label マシンの表示名
 * @param options.inUse マシンのチューナーが全録または予約・視聴に使用されているか
 * @param options.warnings 設定の変更の警告
 * @param options.apply 反映の説明の文
 * @returns 確認の文の各行
 */
export function hostDeleteLines(options: {
  label: string;
  inUse: boolean;
  warnings: readonly RevisionWarning[];
  apply: string;
}): string[] {
  if (!options.inUse) return [hostDeleteConfirmText(options.label)];
  return [
    `「${options.label}」と、そのチューナーの登録を削除します。このマシンのチューナーは全録または予約・視聴に使用されています。`,
    ...options.warnings.map(warningText),
    options.apply,
  ];
}

/**
 * チューナーの保存の確認の文。
 *
 * @param options 確認の文の材料
 * @param options.warnings 設定の変更の警告
 * @param options.apply 反映の説明の文
 * @returns 確認の文の各行
 */
export function tunersConfirmLines(options: {
  warnings: readonly RevisionWarning[];
  apply: string;
}): string[] {
  return [...options.warnings.map(warningText), options.apply];
}

export const STORAGE_RENAME_BUTTON = '名前の変更';
export const STORAGE_ADD_LEAD =
  '置き場所を入力して「確認して登録」を選択します。録画サーバーが置き場所を作成し、書き込めるかと容量を確認してから登録します。';
export const STORAGE_RENAME_NOTE =
  '名前は、画面に表示する名前です。空にすると、種類と置き場所から自動で設定した名前に戻ります。';
export const STORAGE_NAME_LABEL = '名前';
export const STORAGE_RENAME_FAILED_TEXT = '名前を変更できませんでした。もう一度お試しください。';
export const STORAGE_RENAMED_TEXT = '名前を変更しました。';
export const STORAGE_ADD_NOTE =
  '追加した保存先は、全録の局の録画先として選択できるようになります（「全録の設定」の表）。変換済みの番組は、空き容量の多い保存先に保存されます。';

/* 局の取り込み（docs/design/settings.md §11） */

/** 放送の種類。地デジ・BS・CS */
export type ChannelKind = 'GR' | 'BS' | 'CS';
/** 放送の種類の一覧（表示の順） */
export const CHANNEL_KINDS: readonly ChannelKind[] = ['GR', 'BS', 'CS'];
/** 放送の種類ごとの表示名 */
export const CHANNEL_KIND_LABELS: Record<ChannelKind, string> = {
  GR: '地デジ',
  BS: 'BS',
  CS: 'CS',
};

export const CHANNELS_IMPORT_TITLE = '局の取り込み';
export const CHANNELS_IMPORT_LEAD =
  'このマシンで受信できる局を読み込み、取り込む放送の種類（地デジ・BS・CS）を選択します。取り込んだ局の全録はオフで、すでにある局の設定と並び順は変わりません。新しい局は、すでにある局の後ろに追加されます。';
/** このマシンで全録している局がないとき：チューナーで受信できる局を検出して取り込む（およそ6分） */
export const CHANNELS_IMPORT_LEAD_LOCAL =
  'このマシンのチューナーで受信できる局を検出し、取り込む放送の種類（地デジ・BS・CS）を選択します。検出にはおよそ6分かかります。取り込んだ局の全録はオフで、すでにある局の設定と並び順は変わりません。新しい局は、すでにある局の後ろに追加されます。';
/** 全録している局があるとき：新しい局は検出できないので、録画サーバーが認識している局を読む */
export const CHANNELS_IMPORT_LEAD_LOCAL_BUSY =
  '全録が動作している間は、新しい局を検出できません。録画サーバーが認識している局のうち、まだ取り込んでいない局を読み込みます。取り込んだ局の全録はオフで、すでにある局の設定と並び順は変わりません。新しい局は、すでにある局の後ろに追加されます。';
export const CHANNELS_IMPORT_NOTE =
  '全録の設定は変わらないため、全録は途切れません。全録する局は、取り込んだあとに「全録の設定」で選択します。';
export const LNB_COLUMN_LABEL = 'アンテナへの給電';
export const LNB_CHECK_LABEL = '給電する';
export const LNB_TABLE_NOTE =
  'テレビやブースターからアンテナに給電していない場合のみ、オンにしてください。テレビの「アンテナ電源」と同じ設定です。集合住宅の共用アンテナでは、オンにしないでください。機器の故障の原因になることがあります。';
export const LNB_DETECT_NOTE = '局の検出のときも、アンテナに給電します。';
export const CHANNELS_NO_BSCS_NOTE =
  'BS・CSの局が見つからないときは、上の表の「アンテナへの給電」をオンにして保存し、もう一度確認してください。';
export const CHANNELS_READ_LABEL = '受信できる局を確認する';
export const CHANNELS_READING_LABEL = '読み取り中…';
export const CHANNELS_SCANNING_LABEL = '検出中…';
export const CHANNELS_LAST_LABEL = '前回の結果を表示';
export const CHANNELS_NO_PREVIOUS_TEXT = '前回の検出の結果がありません。';
export const CHANNELS_SCAN_NONE_NOTE =
  'アンテナ線の接続を確認してください。深夜や早朝に放送を休止している局は、その時間帯には見つかりません。';
/**
 * 結果の見出しの横に添える、検出した日（例：「12月5日に検出」）。
 *
 * @param at 検出した日時
 * @returns 表示の文
 */
export const channelsDetectedText = (at: Date): string => `${formatMonthDay(at)}に検出`;
export const CHANNELS_IMPORT_LABEL = '選択した放送を取り込む';
export const CHANNELS_IMPORTING_LABEL = '取り込み中…';
export const CHANNELS_RESULT_TITLE = '受信できる局';
export const CHANNELS_READ_FAILED_TEXT =
  '局の一覧の読み込みに失敗しました。マシンが動作しているか確認してから、もう一度お試しください。';
export const CHANNELS_IMPORT_FAILED_TEXT =
  '局を取り込めませんでした。マシンが動作しているか確認してから、もう一度お試しください。';
export const CHANNELS_NONE_TEXT = '受信できる局が見つかりませんでした。';
export const CHANNELS_PICK_HINT = '取り込む放送を選択してください。';

/** 局の取り込みで選択する、放送の種類ごとの選択肢 */
export interface ChannelChoice {
  /** 放送の種類 */
  kind: ChannelKind;
  /** 表示名 */
  label: string;
  /** 局の数の説明 */
  detail: string;
  /** 選べるか。取り込める新しい局がなければ選べない */
  selectable: boolean;
}

/**
 * 放送の種類ごとの選択肢を作る。局がなければ、またはすべて取り込み済みなら選択できない。
 *
 * @param counts 受信できる局の数（`total`）と、取り込み済みの局の数（`added`）。放送の種類ごと
 * @returns 放送の種類ごとの選択肢
 */
export function channelChoices(counts: {
  total: ChannelTypeCounts;
  added: ChannelTypeCounts;
}): ChannelChoice[] {
  return CHANNEL_KINDS.map((kind) => {
    const total = counts.total[kind];
    const added = counts.added[kind];
    const label = CHANNEL_KIND_LABELS[kind];
    if (total === 0) return { kind, label, detail: '受信できる局はありません', selectable: false };
    if (added === 0) {
      return { kind, label, detail: `${total}局（すべて取り込み済みです）`, selectable: false };
    }
    return {
      kind,
      label,
      detail: `${total}局（新しく取り込む局：${added}局）`,
      selectable: true,
    };
  });
}

type ImportResult = Extract<SetupTaskResult, { kind: 'import-channels' }>;

/**
 * 予約・視聴の番組情報の反映の説明（取り込みの結果に添える）。
 *
 * @param reserve 取り込みの結果の、予約・視聴への反映の状態
 * @returns 説明の文。反映がなければnull
 */
export function reserveLine(reserve: ImportResult['reserve']): string | null {
  if (reserve.status === 'unchanged' || reserve.scheduledAt === null) return null;
  if (reserve.status === 'not_queued') {
    return '予約・視聴の番組情報への反映を開始できませんでした。録画サーバーの状態を確認してから、反映のタイミングを「今すぐ」にして「チューナーを保存」を選択してください。';
  }
  return `取り込んだ局は、${formatStart(new Date(reserve.scheduledAt))}に予約・視聴の番組情報へ反映します。その時刻に、予約録画と視聴が数十秒途切れることがあります。`;
}

/**
 * 取り込みの結果の案内。
 *
 * @param result 局の取り込みの結果
 * @returns 案内の文
 */
export function importedText(result: ImportResult): string {
  const parts = CHANNEL_KINDS.filter((kind) => result.added[kind] > 0).map(
    (kind) => `${CHANNEL_KIND_LABELS[kind]} ${result.added[kind]}局`,
  );
  const head =
    parts.length === 0
      ? '新しく取り込んだ局はありませんでした。'
      : `${parts.join('、')}を取り込みました。全録はオフです。`;
  const reserve = reserveLine(result.reserve);
  return reserve === null ? head : `${head}${reserve}`;
}

/* カードリーダー（設定「マシンとチューナー」。docs/design/paid-channels-remote-card.md §3.5） */

export const CARD_TITLE = 'カードリーダー';
export const CARD_STATE_LABEL = '状態';
export const CARD_NOT_CHECKED_TEXT = 'まだ確認していません';
export const CARD_CHECK_FAILED_TEXT =
  '確認できませんでした。しばらくしてから、もう一度お試しください。';
/**
 * 受信に使うチューナーがすべてチューナーのあるマシンで復号しているとき、録画サーバーにカードリーダーがなくても警告にしない
 * （docs/design/tuner-pc-decode.md §3.5）
 */
export const CARD_DECODED_ELSEWHERE_NOTE =
  'チューナーのあるマシンで復号しています。録画サーバーにカードリーダーを接続する必要はありません。';
export const CARD_NONE_NOTE =
  'カードリーダーは使用しない設定です。このマシンで使用するときは、「--reconfigure」を指定してインストーラーを再実行し、B-CASのカードリーダーを使用すると回答してください。チューナーのあるマシンで復号するときは、そのマシンにカードリーダーを接続します。';
/**
 * カードリーダーの状態を確認した時刻の添え書き。
 *
 * @param checkedAt 確認した日時
 * @returns 添え書き
 */
export const cardCheckedText = (checkedAt: Date): string => `（${formatStart(checkedAt)}に確認）`;

/** チューナーPCの更新が必要なときの表示（docs/design/release-update.md §10） */
export const TUNER_PC_UPDATE_TEXT = 'このマシンの更新が必要です。';
/** チューナーPCの更新の手順。録画サーバーの画面からは実行しない */
export const TUNER_PC_UPDATE_GUIDE =
  'このマシン（Proxmoxで準備した場合はホスト）で、Miruneのソースのフォルダーから次のコマンドを実行してください。更新の間は、このマシンで受信している局の全録が中断します。';
/** チューナーPCを更新するコマンド */
export const TUNER_PC_UPDATE_COMMAND = './deploy/update/self-update.sh --tuner-pc';

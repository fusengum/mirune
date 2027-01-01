/**
 * 通常の予約録画の画面（番組の詳細、番組表、予約の一覧、毎回予約の一覧）の文言。
 *
 * 副作用のない関数だけ（単体テストあり）。
 * 内部の状態名（mode、tuner、timeshift、scheduled…）は出さず、利用者の言葉にする。
 *
 * @see docs/design/reservation.md §8
 * @see docs/design/ui-wording.md §4
 * @module
 */

import { describeReservationFailure, formatReservationGap } from '@mirune/shared/domain';
import { formatDuration, formatStart } from './format';

/** 詳細のカード・バナーのボタン */
export const RESERVE_BUTTON = '予約する';
export const RESERVE_CANCEL_BUTTON = '予約を取り消す';
/** 処理中のボタンの表示 */
export const RESERVE_WORKING = '受付中';
export const RESERVE_CANCEL_WORKING = '取り消し中';

/** 番組表・一覧のバッジ。「残す」の緑とは別の色 */
export const RESERVE_BADGE = '予約';
export const RESERVE_CONFLICT_BADGE = 'チューナー不足';
export const RESERVE_WAITING_BADGE = '登録待ち';
export const RECORDING_BADGE = '録画中';
/** 予約で録った番組（DR）のバッジと説明 */
export const RESERVED_RECORDING_BADGE = '予約';
export const RESERVED_RECORDING_NOTE = '予約で録画した番組です。';
/** 録画一覧の絞り込み「予約で録画した番組」（選択している条件のラベル） */
export const RESERVED_FILTER_LABEL = '予約で録画した番組';

/** 毎回予約（シリーズ・キーワードのルール。`docs/design/reservation.md §4`） */
export const ALWAYS_RESERVE_ON = '毎回予約';
export const ALWAYS_RESERVE_OFF = '毎回予約をやめる';
/** 毎回予約をやめる前の確認。ルールはこのMiruneで共通なので、全員に及ぶことを伝える */
export const ALWAYS_RESERVE_OFF_TITLE = '毎回予約をやめますか？';
/** 毎回予約がこのMirune共通の設定であることを伝える1行 */
const ALWAYS_RESERVE_SHARED_LINE =
  '毎回予約はこのMirune共通の設定のため、すべてのユーザーに反映されます。';
/** シリーズの毎回予約をやめる確認の本文 */
export const ALWAYS_RESERVE_OFF_LINES: readonly string[] = [
  'このシリーズの、これから録画する予約も取り消されます。録画中・録画済みの番組はそのまま残ります。',
  ALWAYS_RESERVE_SHARED_LINE,
];
/** キーワードの毎回予約をやめる確認の本文 */
export const KEYWORD_RULE_OFF_LINES: readonly string[] = [
  'この条件の、これから録画する予約も取り消されます。録画中・録画済みの番組はそのまま残ります。',
  ALWAYS_RESERVE_SHARED_LINE,
];
export const ALWAYS_RESERVE_OFF_CANCEL = 'やめない';
export const ALWAYS_RESERVE_BADGE = '毎回予約';
export const KEYWORD_RULE_BUTTON = 'この条件で毎回予約';
export const KEYWORD_RULE_OFF = 'この条件の毎回予約をやめる';
/** 検索の結果の上で、毎回予約のボタンの下（スマホは右）に添える説明の1行 */
export const KEYWORD_RULE_HELP = 'これから放送する番組を予約します。このMiruneで共通です。';
/**
 * シリーズに付いている状態の説明（番組の詳細）。
 *
 * @param seriesName シリーズの名前
 * @returns 説明の文
 */
export const alwaysReserveStateNote = (seriesName: string): string =>
  `「${seriesName}」は毎回予約する設定です。新しい回を自動で予約します。`;
/** キーワードのルールを作った直後の案内 */
export const KEYWORD_RULE_CREATED_NOTE =
  'この条件に該当する番組を毎回予約します。全録している局の番組は、全録の録画を自動で残します。';
export const RULES_TITLE = '毎回予約の一覧';
export const RULES_LEAD =
  'シリーズやキーワードに一致する番組を、番組情報を受信するたびに自動で予約します。全録している局の番組は、全録の録画を放送後に残します。';
export const RULES_EMPTY =
  'まだ毎回予約はありません。番組の詳細の「毎回予約」や、検索の「この条件で毎回予約」から追加できます。';
/**
 * 毎回予約のルールの種類の表示名。
 *
 * @param kind ルールの種類
 * @returns 表示名
 */
export const ruleKindLabel = (kind: 'series' | 'keyword'): string =>
  kind === 'series' ? 'シリーズ' : 'キーワード';
/**
 * ルールに該当する番組の数の文（「今後7日で該当する番組：3本」「該当する番組はありません」）。
 *
 * @param count 今後7日で該当する番組の数
 * @returns 表示の文
 */
export const ruleMatchesText = (count: number): string =>
  count === 0 ? '該当する番組はありません' : `今後7日で該当する番組：${count}本`;
/**
 * ルールで録画した番組の数の文。
 *
 * @param count 録画した番組の数
 * @returns 表示の文
 */
export const ruleFinishedText = (count: number): string => `録画した番組${count}本`;

/** 毎回予約のAPIの`error`のコードごとの、画面に出す文言 */
export const alwaysReserveMessages = {
  not_found: 'この番組が見つかりませんでした。ページを再読み込みしてください。',
  no_series: 'この番組は番組名からシリーズを判定できないため、「毎回予約」を設定できません。',
  empty: '検索語がないため、毎回予約を設定できません。',
  failed: '操作を完了できませんでした。しばらくしてから、もう一度お試しください。',
} as const;

/**
 * 毎回予約のAPIの`error`のコードを、画面に出す文言にする。
 *
 * @param code APIの応答の`error`の値
 * @returns 文言。未知のコードや文字列でない値は`failed`の文言
 */
export const alwaysReserveMessageFor = (code: unknown): string =>
  typeof code === 'string' && code in alwaysReserveMessages
    ? alwaysReserveMessages[code as keyof typeof alwaysReserveMessages]
    : alwaysReserveMessages.failed;

/** チューナーが足りない見込みのときの確認（`docs/design/reservation.md §5.2`）に出す、重なる予約 */
export interface ConflictItem {
  /** 重なる予約の番組名 */
  programName: string;
  /** 重なる予約の放送開始の日時 */
  startAt: Date;
}
/**
 * 重なる予約の名前を、最大3件に省略して並べる。
 *
 * @param conflicts 重なる予約
 * @returns 「番組名（開始）」を「、」で並べた文字列。4件以上は「ほかN本」を添える
 */
function conflictNames(conflicts: readonly ConflictItem[]): string {
  const names = conflicts
    .slice(0, 3)
    .map((c) => `${c.programName}（${formatStart(c.startAt)}）`)
    .join('、');
  const rest = conflicts.length > 3 ? `ほか${conflicts.length - 3}本` : '';
  return `${names}${rest}`;
}
/**
 * チューナーが足りない見込みの予約を確定するときの確認の文。
 *
 * @param conflicts 重なる予約
 * @returns 確認の文
 */
export function conflictConfirmText(conflicts: readonly ConflictItem[]): string {
  return `この時間帯はチューナーが足りません。重なる予約：${conflictNames(conflicts)}。このまま予約すると、どちらかが録画できません。`;
}
/**
 * 予約する前の注意（番組を選択した時点で出す。`docs/design/guide.md §10.2`）。
 *
 * @param conflicts 重なる予約。分からなければ空にして、名前を省く
 * @returns 注意の文
 */
export function conflictWarningText(conflicts: readonly ConflictItem[]): string {
  const names = conflicts.length === 0 ? '' : `重なる予約：${conflictNames(conflicts)}。`;
  return `この時間帯はチューナーが足りません。${names}予約すると、どちらかが録画できません。`;
}
export const CONFLICT_FORCE_BUTTON = 'それでも予約する';
export const CONFLICT_CANCEL_BUTTON = 'やめる';
export const CONFLICT_NOTE = '同じ時間帯の予約が多いため、この予約は録画できない見込みです。';

/** 予約の一覧 */
export const RESERVATIONS_TITLE = '予約';
export const RESERVATIONS_LEAD =
  '全録とは別に、番組ごとに録画を予約できます。番組表・検索・番組の詳細の「予約する」から登録できます。';
export const RESERVATIONS_UPCOMING_HEADING = 'これからの予約';
export const RESERVATIONS_UPCOMING_EMPTY = 'これからの予約はありません。';
export const RESERVATIONS_RESULTS_HEADING = '録画できなかった予約';
export const RESERVATIONS_RESULTS_EMPTY = '最近7日に録画できなかった予約はありません。';
export const RESERVATIONS_RESERVED_LINK = '予約で録画した番組';

/** 予約の画面の「一覧／チューナーごと」（`docs/design/reservation.md §15.2`） */
export const RESERVATIONS_VIEW_LABEL = '予約の表示';
export const RESERVATIONS_VIEW_LIST = '一覧';
export const RESERVATIONS_VIEW_TUNERS = 'チューナーごと';
export const TUNER_SCHEDULE_NOTE = 'チューナーの割り当ては見込みです。';
/**
 * 「チューナーごと」の表に載らない、全録から残す予約の注意。
 *
 * @param count 全録から残す予約の数
 * @returns 注意の文
 */
export const tunerTimeshiftNote = (count: number): string =>
  `全録から残す予約（${count}本）は、チューナーを使用しないため表にありません。`;
export const TUNER_MISSED_HEADING = '録画できない見込み';
export const TUNER_SCHEDULE_EMPTY = 'この日に、チューナーで録画する予約はありません。';
export const TUNER_SCHEDULE_NO_TUNER =
  '予約・視聴用のチューナーがないため、チューナーごとの表はありません。';
/**
 * 一覧の上の注意（足りない見込みの予約があるときのみ）。
 *
 * @param count チューナーが足りない予約の数
 * @returns 注意の文
 */
export const conflictSummaryText = (count: number): string =>
  `チューナーが足りない予約が${count}本あります。`;
export const TUNER_VIEW_LINK = 'チューナーごとに表示';
/** 番組表の注意と詳細の説明に添えるリンク */
export const OVERLAP_LINK = '重なっている予約を表示';

/** 予約の種類（一覧のバッジ）。`tuner`はチューナーで録画、`timeshift`は全録から残す */
export type ReservationModeLabel = 'tuner' | 'timeshift';
/**
 * 予約の種類の表示名。
 *
 * @param mode 予約の種類
 * @returns 表示名
 */
export const reservationModeLabel = (mode: ReservationModeLabel): string =>
  mode === 'timeshift' ? '全録から残す' : 'チューナーで録画';

/** 予約の状態の判定に使用する値 */
export interface ReservationStateInput {
  /** 予約の状態（`pending`、`scheduled`、`recording`、`finished`など） */
  status: string;
  /** チューナーが足りず、録画できない見込みか */
  conflict: boolean;
}

/**
 * 予約の状態の表示名（`docs/design/reservation.md §8.2`）。名詞の形。
 * 予約済み（登録済み・開始時刻の確定待ち）、登録待ち（番組情報の反映待ち）、録画中、録画しました、録画できませんでした、取り消し。
 *
 * @param input 予約の状態
 * @returns 表示名。未知の状態はその値のまま
 */
export function reservationStatusLabel(input: ReservationStateInput): string {
  switch (input.status) {
    case 'pending':
    case 'scheduled':
    case 'rescheduling':
      return input.conflict ? RESERVE_CONFLICT_BADGE : '予約済み';
    case 'waiting_epg':
      return RESERVE_WAITING_BADGE;
    case 'recording':
      return RECORDING_BADGE;
    case 'finished':
      return '録画しました';
    case 'failed':
      return '録画できませんでした';
    case 'cancelled':
      return '取り消し';
    case 'expired':
      return '結果を確認できませんでした';
    default:
      return input.status;
  }
}

/**
 * 番組表のセルと詳細の、短いバッジ。有効な予約だけに出す（終わった予約は録画の有無で分かる）。
 *
 * @param input 予約の状態
 * @returns バッジの文字。有効な予約でなければnull
 */
export function reservationBadge(input: ReservationStateInput): string | null {
  switch (input.status) {
    case 'pending':
    case 'scheduled':
    case 'rescheduling':
      return input.conflict ? RESERVE_CONFLICT_BADGE : RESERVE_BADGE;
    case 'waiting_epg':
      return RESERVE_WAITING_BADGE;
    case 'recording':
      return RECORDING_BADGE;
    default:
      return null;
  }
}

/** 番組表のセルの予約の枠とバッジ（`docs/design/guide.md §10.3`） */
export interface GuideReserveMark {
  /** 枠の種類 */
  frame: 'reserved' | 'waiting' | 'conflict';
  /** 塗りのバッジの文字。録画中は状態のバッジに任せてnull */
  badge: string | null;
}

/**
 * 番組表のセルに付ける予約の枠とバッジを決める。
 *
 * @param input 予約の状態と、毎回予約のルールによる予約か（`fromRule`）
 * @returns 枠とバッジ。有効な予約でなければnull
 */
export function guideReserveMark(
  input: ReservationStateInput & { fromRule: boolean },
): GuideReserveMark | null {
  switch (input.status) {
    case 'pending':
    case 'scheduled':
    case 'rescheduling':
      if (input.conflict) return { frame: 'conflict', badge: RESERVE_CONFLICT_BADGE };
      return { frame: 'reserved', badge: input.fromRule ? ALWAYS_RESERVE_BADGE : RESERVE_BADGE };
    case 'waiting_epg':
      return { frame: 'waiting', badge: RESERVE_WAITING_BADGE };
    case 'recording':
      return { frame: 'reserved', badge: null };
    default:
      return null;
  }
}

/**
 * 予約を入れた直後の案内（予約の種類で変わる）。
 *
 * @param mode 予約の種類
 * @param startAt 放送開始の日時
 * @returns 案内の文
 */
export function reservedNotice(mode: ReservationModeLabel, startAt: Date): string {
  return mode === 'timeshift'
    ? 'この番組は全録で録画されます。放送が終了したら自動で残します。'
    : `${formatStart(startAt)}から録画します。`;
}

/** 予約の詳細に添える説明の判定に使用する値 */
export interface ReservationNoteInput extends ReservationStateInput {
  /** 予約の種類 */
  mode: ReservationModeLabel;
  /** 放送開始の日時 */
  startAt: Date;
  /** 録画に失敗した理由のコード。失敗していなければnull */
  failedReason: string | null;
}

/**
 * 詳細のカードに添える説明の文（ですます調）。
 *
 * @param input 予約の状態、種類、開始日時、失敗の理由
 * @returns 説明の文。説明が要らない状態はnull
 */
export function reservationNote(input: ReservationNoteInput): string | null {
  switch (input.status) {
    case 'pending':
    case 'scheduled':
    case 'rescheduling':
      if (input.conflict) {
        return '予約しています。同じ時間帯の予約が多いため、この予約は録画できない見込みです。';
      }
      return input.mode === 'timeshift'
        ? '予約しています。この番組は全録で録画されます。放送が終了したら自動で残します。'
        : `予約しています。${formatStart(input.startAt)}から録画します。`;
    case 'waiting_epg':
      return '予約しています。予約録画のソフトへの番組情報の反映待ちです。';
    case 'recording':
      return '予約した番組を録画中です。最初から再生できます。';
    case 'failed':
      return `予約した番組を録画できませんでした。${describeReservationFailure(input.failedReason)}`;
    default:
      return null;
  }
}

/** 録画中の予約を取り消すときの確認 */
export const RESERVE_CANCEL_RECORDING_CONFIRM =
  '録画中の予約を取り消します。ここまでの録画は残ります。よろしいですか？';

/** 「予約する」「予約を取り消す」の失敗を、利用者の言葉で。APIの`error`のコードと画面の文言の対応はここ1か所に置く */
export const reservationMessages = {
  not_found: 'この番組が見つかりませんでした。ページを再読み込みしてください。',
  ended: 'この番組はすでに終了しているため、予約できません。',
  airing: '放送中の番組は「残す」で残すことができます。',
  already_reserved: 'この番組はすでに予約されています。',
  no_reserve_tuner: 'この番組を受信できる予約・視聴用のチューナーがないため、予約できません。',
  no_backend: '予約録画のソフトがこのサーバーにないため、予約できません。',
  no_archive:
    '変換済みの保存先がないため、予約できません。設定の「保存先と自動削除」で保存先を登録してください。',
  failed: '操作を完了できませんでした。しばらくしてから、もう一度お試しください。',
} as const;

/**
 * 予約のAPIの`error`のコードを、画面に出す文言にする。
 *
 * @param code APIの応答の`error`の値
 * @returns 文言。未知のコードや文字列でない値は`failed`の文言
 */
export const reservationMessageFor = (code: unknown): string =>
  typeof code === 'string' && code in reservationMessages
    ? reservationMessages[code as keyof typeof reservationMessages]
    : reservationMessages.failed;

/** 予約の結果の文の判定に使用する値 */
export interface ReservationResultInput {
  /** 予約の状態 */
  status: string;
  /** 録画に失敗した理由のコード。失敗していなければnull */
  failedReason: string | null;
  /** 録れた長さ（分からなければnull） */
  recordedMs: number | null;
  /** 番組の長さ（ミリ秒） */
  programDurationMs: number;
  /** 途中までの録画（取り込みの判定） */
  isPartial: boolean;
  /** 録れたもの（DRまたは変換済み）がある */
  hasMedia: boolean;
  /** 途中で途切れて続きを録画した予約の、録画がない区間（ミリ秒）。続きがなければnullか省く */
  gapMs?: number | null;
}

/**
 * 一覧の「録画できなかった予約」の、結果の文（ですます調）。
 *
 * @param input 予約の状態、録画できた長さ、失敗の理由など
 * @returns 結果の文
 */
export function reservationResultText(input: ReservationResultInput): string {
  const partial = () =>
    input.recordedMs === null
      ? '途中までしか録画できませんでした。'
      : `途中までしか録画できませんでした（${formatDuration(input.recordedMs)}／${formatDuration(input.programDurationMs)}）。`;
  if (input.gapMs != null && (input.status === 'finished' || input.status === 'failed')) {
    return `録画が途切れました（録画がない区間：${formatReservationGap(input.gapMs)}）。`;
  }
  switch (input.status) {
    case 'finished':
      return input.isPartial ? partial() : '録画しました。';
    case 'failed':
      return input.hasMedia
        ? `${partial()}${describeReservationFailure(input.failedReason)}`
        : `録画できませんでした。${describeReservationFailure(input.failedReason)}`;
    case 'cancelled':
      return input.hasMedia ? '取り消しました。途中までの録画が残っています。' : '取り消しました。';
    case 'expired':
      return '予約録画のソフトから結果を確認できませんでした。';
    default:
      return reservationStatusLabel({ status: input.status, conflict: false });
  }
}

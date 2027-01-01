/**
 * 通常の予約録画の状態の決め方。副作用のない関数のみ。
 *
 * 録画の仕組み（mirakc B）の予約の状態・イベントから、Miruneの予約の状態と、取り込んだDRのマーカーを決める。
 * 画面に出す言葉は web の lib/reservation-messages.ts が決める（ここは状態の値だけ）。
 *
 * @see docs/design/reservation.md
 * @module
 */
import { jstYearMonthPath } from './jst';

/** 録画の仕組み（mirakc）の予約の状態（WebRecordingSchedule.state） */
export const mirakcScheduleStates = [
  'scheduled',
  'rescheduling',
  'tracking',
  'recording',
  'finished',
  'failed',
] as const;
/** 録画の仕組み（mirakc）の予約の状態 */
export type MirakcScheduleState = (typeof mirakcScheduleStates)[number];

/** Miruneの予約の状態のうち、録画の仕組みの状態から決まるもの */
export type SyncedReservationStatus =
  'scheduled' | 'rescheduling' | 'recording' | 'finished' | 'failed';

/**
 * 録画の仕組みの予約の状態を、Miruneの予約の状態に読み替える。
 * tracking（放送中の番組情報を追っている）は、利用者から見れば登録済みと同じ
 *
 * @param state 録画の仕組みの予約の状態
 * @returns Miruneの予約の状態
 */
export function statusFromScheduleState(state: MirakcScheduleState): SyncedReservationStatus {
  switch (state) {
    case 'scheduled':
    case 'tracking':
      return 'scheduled';
    case 'rescheduling':
      return 'rescheduling';
    case 'recording':
      return 'recording';
    case 'finished':
      return 'finished';
    case 'failed':
      return 'failed';
  }
}

/**
 * 録画の仕組みが返す失敗の理由（RecordingFailedReason.type）。
 * start-recording-failed（チューナーを取れなかった）、io-error、pipeline-error、need-rescheduling（開始時刻の確定待ち。失敗ではない）、
 * schedule-expired（開始から15時間過ぎた）、removed-from-epg（番組情報から消えた）
 */
export const mirakcFailedReasons = [
  'start-recording-failed',
  'io-error',
  'pipeline-error',
  'need-rescheduling',
  'schedule-expired',
  'removed-from-epg',
] as const;
/** 録画の仕組みが返す失敗の理由 */
export type MirakcFailedReason = (typeof mirakcFailedReasons)[number];

/** Mirune自身が付ける失敗の理由 */
export const miruneFailedReasons = [
  /** 録画は終わったが、ファイルがない・空だった */
  'empty-file',
  /** 録画の仕組みの再起動などで録画が途切れ、結果を読めなかった */
  'interrupted',
  /** 全録している局の予約で、放送が終わっても全録の録画がなかった */
  'timeshift-down',
  /** 録画の仕組みに、ほかのツールが入れた同じ番組の予約があった */
  'foreign-schedule',
  /** 番組が終わっても、録画の仕組みから結果を読めなかった */
  'not-registered',
] as const;
/** Mirune自身が付ける失敗の理由 */
export type MiruneFailedReason = (typeof miruneFailedReasons)[number];

/** 予約の失敗の理由 */
export type ReservationFailedReason = MirakcFailedReason | MiruneFailedReason;

/**
 * 録画の仕組みの`recording.failed`が「失敗」か。need-reschedulingは開始時刻の確定を待つだけで、失敗ではない
 *
 * @param reason 失敗の理由（RecordingFailedReason.type）
 * @returns 失敗ならtrue
 */
export const isTerminalFailure = (reason: string): boolean => reason !== 'need-rescheduling';

/**
 * 失敗の理由を利用者の言葉で（ですます調の1文）。通知の本文と、予約の一覧の結果の文に使う。
 * 録画の仕組みからは理由が細かく分からないので、一般の文にまとめる
 *
 * @see docs/design/reservation.md §3.2
 * @param reason 失敗の理由。分からなければnull
 * @returns 理由の文
 */
export function describeReservationFailure(reason: string | null): string {
  switch (reason) {
    case 'start-recording-failed':
      return 'チューナーを使用できなかったためです。';
    case 'schedule-expired':
    case 'removed-from-epg':
      return '番組情報が変わり、番組を特定できなかったためです。';
    case 'timeshift-down':
      return '全録の録画が止まっていたためです。';
    case 'foreign-schedule':
      return '予約録画のソフトに、ほかのソフトで追加した同じ番組の予約があったためです。';
    case 'not-registered':
      return '予約録画のソフトに登録できなかったためです。';
    case 'io-error':
    case 'pipeline-error':
    case 'empty-file':
    case 'interrupted':
    default:
      return '録画の途中で問題が発生したためです。';
  }
}

const startParts = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/**
 * `11/12（木）21:00`（日本時間）。通知の本文に使う（webのformatStartと同じ形）
 *
 * @param date 時刻
 * @returns 日本時間の文字列
 */
export function formatReservationStart(date: Date): string {
  const p = Object.fromEntries(startParts.formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.month}/${p.day}（${p.weekday}）${p.hour}:${p.minute}`;
}

/**
 * `18分`、`1時間54分`（通知の「途中まで」の文に使う）
 *
 * @param ms 長さ（ミリ秒）
 * @returns 分単位の文字列。1分未満は1分
 */
export function formatReservationMinutes(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}分`;
  const rest = minutes % 60;
  return rest === 0 ? `${minutes / 60}時間` : `${Math.floor(minutes / 60)}時間${rest}分`;
}

/**
 * 途切れた間の長さ。1分未満は「1分未満」、それ以上は「約N分」（録れた長さの合計から求めるので秒までは正確でない）
 *
 * @param ms 長さ（ミリ秒）
 * @returns 文字列
 */
export function formatReservationGap(ms: number): string {
  return ms < 60_000 ? '1分未満' : `約${formatReservationMinutes(ms)}`;
}

/** 録画の開始が番組の開始よりこれ以上遅い、または終わりがこれ以上早ければ、途中までの録画とする（全録のisPartialRecordと同じ幅） */
export const RESERVATION_PARTIAL_MARGIN_MS = 60_000;

/** {@link decideRecordedRange}に渡す値 */
export interface RecordedRangeInput {
  /** 録画が始まった時刻（録画の仕組みのrecordersのstartedAt）。分からなければnull */
  recordingStartedAt: Date | null;
  /** 録画が終わった（stoppedを受けた、または取り込んだ）時刻 */
  stoppedAt: Date;
  /** 番組の開始の時刻 */
  programStart: Date;
  /** 番組の終了の時刻 */
  programEnd: Date;
}

/** 取り込むDRの記録の範囲 */
export interface RecordedRange {
  /** 記録の始まり */
  recordedFrom: Date;
  /** 記録の終わり */
  recordedTo: Date;
  /** 記録の長さ（ミリ秒） */
  durationMs: number;
  /** 途中までの録画か */
  isPartial: boolean;
}

/**
 * 取り込むDRの記録の始まり・終わりと、途中までかの判定。
 * - 始まりは録画の開始時刻（なければ番組の開始）。録画の仕組みは番組の開始の15秒前にチューナーを取るので、番組の開始より前なら番組の開始にそろえる
 * - 終わりは番組の終わり。録画の終わりが番組の終わりより遅れることがある（読み出しの遅れ）ので、停止の時刻ではなく番組の終わりを採る。
 *   番組の終わりより前に止まったときは、その時刻
 * - 途中まで：始まりが番組の開始より60秒以上遅い、または終わりが番組の終わりより60秒以上早い
 *
 * @see docs/design/reservation.md §3.2
 * @param input 録画の開始・停止の時刻と、番組の開始・終了の時刻
 * @returns 記録の範囲
 */
export function decideRecordedRange(input: RecordedRangeInput): RecordedRange {
  const start = Math.max(
    input.programStart.getTime(),
    input.recordingStartedAt?.getTime() ?? input.programStart.getTime(),
  );
  const end = Math.max(start + 1, Math.min(input.programEnd.getTime(), input.stoppedAt.getTime()));
  const isPartial =
    start > input.programStart.getTime() + RESERVATION_PARTIAL_MARGIN_MS ||
    end < input.programEnd.getTime() - RESERVATION_PARTIAL_MARGIN_MS;
  return {
    recordedFrom: new Date(start),
    recordedTo: new Date(end),
    durationMs: end - start,
    isPartial,
  };
}

/**
 * 録れた長さが番組の長さのこの割合を下回ったら、「途中までしか録画できませんでした」と知らせる
 *
 * @see docs/design/reservation.md §7.1
 */
export const PARTIAL_NOTIFY_RATIO = 0.9;

/**
 * 録れた長さが短く、途中までの通知の対象か
 *
 * @param durationMs 録れた長さ（ミリ秒）
 * @param programDurationMs 番組の長さ（ミリ秒）
 * @returns 対象ならtrue
 */
export const isShortRecording = (durationMs: number, programDurationMs: number): boolean =>
  programDurationMs > 0 && durationMs < programDurationMs * PARTIAL_NOTIFY_RATIO;

/** 録画の仕組みのタグ。ほかのツールがBに入れた予約と見分ける */
export const RESERVATION_TAG = 'mirune';

/**
 * 予約のタグ（`mirune:<予約の番号>`）
 *
 * @param reservationId 予約の番号
 * @returns タグ
 */
export const reservationTagOf = (reservationId: number): string => `mirune:${reservationId}`;

/**
 * タグの並びから、Miruneの予約の番号を読む
 *
 * @param tags 録画の仕組みの予約のタグ
 * @returns 予約の番号。Miruneの予約でなければnull
 */
export function reservationIdFromTags(tags: readonly string[]): number | null {
  for (const tag of tags) {
    const match = /^mirune:(\d+)$/.exec(tag);
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return null;
}

/**
 * 局名からディレクトリ名に使えない文字を落とす（変換済みの保存先の`<局>`と同じ決め方）
 *
 * @param name 局名
 * @returns ディレクトリ名。空になれば`channel`
 */
export function channelDirLabel(name: string): string {
  const label = Array.from(name)
    .filter((ch) => ch.charCodeAt(0) >= 0x20 && !'\\/:*?"<>|'.includes(ch))
    .join('')
    .trim();
  return label === '' ? 'channel' : label;
}

/**
 * 予約で録るDRのファイルの、保存先からの相対パス：`reserve/<局>/<yyyy>/<mm>/<番組ID>.ts`。
 * 変換済みの置き方（`<局>/<yyyy>/<mm>/...`）に`reserve/`を前置し、混ざらないようにする。年月は番組の開始（日本時間）
 *
 * @see docs/design/reservation.md §6.1
 * @param channelLabel {@link channelDirLabel}で整えた局名
 * @param startAt 番組の開始の時刻
 * @param programId 番組の番号
 * @returns 保存先からの相対パス
 */
export function reserveRelPath(channelLabel: string, startAt: Date, programId: number): string {
  return `reserve/${channelLabel}/${jstYearMonthPath(startAt)}/${programId}.ts`;
}

/**
 * 末尾の`/`を取る
 *
 * @param path パス
 * @returns 末尾の`/`のないパス
 */
const trimSlash = (path: string): string => path.replace(/\/+$/, '');

/**
 * 録画の仕組みに渡すcontentPath（recording.basedir = archiveの根からの相対パス）。保存先（archive）は根の下にあるので、
 * 根からの保存先の相対パスに、保存先の中の相対パスを続ける。保存先が根そのものなら、保存先の中の相対パスだけ。
 * 保存先が根の下になければnull（Bに渡せない）
 *
 * @param archiveRoot archiveの根のパス
 * @param storagePath 保存先のパス
 * @param relPathInStorage 保存先の中の相対パス
 * @returns contentPath。保存先が根の下になければnull
 */
export function reserveContentPath(
  archiveRoot: string,
  storagePath: string,
  relPathInStorage: string,
): string | null {
  const root = trimSlash(archiveRoot);
  const storage = trimSlash(storagePath);
  if (storage === root) return relPathInStorage;
  if (!storage.startsWith(`${root}/`)) return null;
  return `${storage.slice(root.length + 1)}/${relPathInStorage}`;
}

/**
 * 録画の仕組みのチューナーの取り合いの優先度。ふつうの予約は1（視聴の0を奪う）、「優先」は2
 *
 * @see docs/design/reservation.md §5.3
 */
export const RESERVATION_PRIORITY_NORMAL = 1;

/** 全録している局の予約（mode = timeshift）で、放送が終わってから全録の記録を待つ時間。これを過ぎても記録がなければ失敗にする */
export const TIMESHIFT_SETTLE_GRACE_MS = 15 * 60_000;

/**
 * 開始前にこれを切っても録画の仕組みに登録できていない予約は、通知する（reservation_not_registered）
 *
 * @see docs/design/reservation.md §7.1
 */
export const NOT_REGISTERED_WARN_MS = 30 * 60_000;

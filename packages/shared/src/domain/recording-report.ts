/**
 * 録りこぼしと「消えた番組」の数え方。副作用のない判定のみで、DBは読まない。
 *
 * 管理コマンド`report recording`がDBから入力を集めて呼び、結果を文章にする（recording-report-format.ts）。
 * - 録りこぼし：全録する局ごとに放送画質の記録（program_mediaのbroadcast）を時刻順に並べ、記録と記録のあいだの
 *   切れ目（既定2秒以上）を数える。切れ目の原因は、同じ時刻の出来事（recording_events、設定の反映、記録の立て直し）と
 *   突き合わせて1つ決める。
 * - 消えた番組：変換の対象だったのに、放送画質がすべて上書きされ、変換済みが1本もできなかった番組。
 * - 24時間：放送終了から変換の完了まで。DR（放送画質）のまま残す番組は、保存先へのコピーの完了まで。
 *
 * @see docs/design/recording-report.md
 * @module
 */

/**
 * 全録に関わる出来事（録りこぼしの原因の突き合わせに使う）。
 * recorder_started / recorder_stopped / record_startedはmirakcの /events、events_connected / events_disconnectedは
 * その接続、mirakc_restartedはmirakc Aのentrypointの結果（restart-*.result）、host_* はチューナーのあるマシンの応答の変わり目、
 * recording_unreadable / recording_readableはmirakc AのAPIが読めない・読めるの変わり目、recording_lagging /
 * recording_caught_upは局の書き込みが遅れた・追いついた変わり目（docs/design/dr-store.md §2.3）
 *
 * @see docs/design/recording-report.md §3.1
 */
export const recordingEventKinds = [
  'recorder_started',
  'recorder_stopped',
  'record_started',
  'events_connected',
  'events_disconnected',
  'mirakc_restarted',
  'host_unreachable',
  'host_reachable',
  'recording_unreadable',
  'recording_readable',
  'recording_lagging',
  'recording_caught_up',
] as const;
/** 全録に関わる出来事の種類 */
export type RecordingEventKind = (typeof recordingEventKinds)[number];

/** 放送画質の記録を変換しないと決めた理由（decideConversionの理由に、保存先がないときのno_archiveを足したもの） */
export const convertSkipReasons = [
  'too_short',
  'outside_hours',
  'no_profile',
  'no_archive',
  /** 番組ごとのルールの「変換しない」に当たった番組。DRのみ（docs/design/convert-rules.md） */
  'rule_skip',
  /** DR（放送画質）のまま残す設定（store.mode = dr）の対象の番組。変換せず、番組の終わりに保存先へコピーする（docs/design/dr-store.md §2.2） */
  'dr_store',
] as const;
/** 放送画質の記録を変換しないと決めた理由 */
export type ConvertSkipReason = (typeof convertSkipReasons)[number];

/** 同じ時刻（この間に始まる）の切れ目は、1つの出来事にまとめる（ミリ秒） */
export const INCIDENT_GROUP_MS = 10_000;
/** 出来事と切れ目が「同じ時刻」と見なす前後の幅（ミリ秒） */
export const CAUSE_WINDOW_MS = 2 * 60_000;
/** 放送終了から変換の完了までの期限（ミリ秒） */
export const CONVERT_DEADLINE_MS = 24 * 3_600_000;

// ---------------------------------------------------------------------------------------------
// 原因

/**
 * 先に当たったものを採る順。記録の立て直しは、同じ局のINCONSISTENTより先に見る。causeの並びとは別
 *
 * @see docs/design/recording-report.md §1.2
 */
export const causeIds = [
  'config_reload',
  'update',
  'broadcast_break',
  'host_down',
  'receive_fault',
  'inconsistent_restart',
  'repair',
  'recording_down',
  'unknown',
] as const;
/** 録りこぼしの原因 */
export type CauseId = (typeof causeIds)[number];

/** app = アプリ側の原因（完了条件1の判定に数える）、other = アプリ以外（件数は常に出す） */
export type CauseSide = 'app' | 'other';

/** 原因の分類と呼び方 */
export interface CauseInfo {
  /** アプリ側か、アプリ以外か */
  side: CauseSide;
  /** 利用者に見せる呼び方 */
  label: string;
  /** 分類の説明（アプリ側かどうかの理由） */
  note: string;
}

/** 原因ごとの分類と呼び方 */
export const causeInfo: Record<CauseId, CauseInfo> = {
  config_reload: {
    side: 'other',
    label: '設定の反映',
    note: '利用者の操作で全録を作り直した',
  },
  update: {
    side: 'other',
    label: '更新のコマンド',
    note: '利用者の操作で全録を作り直した',
  },
  broadcast_break: {
    side: 'other',
    label: '放送休止',
    note: '番組情報に番組がない時間帯で、放送そのものがない（録るものがない）',
  },
  host_down: {
    side: 'other',
    label: 'チューナーのあるマシンの停止',
    note: '機器・回線の原因',
  },
  receive_fault: {
    side: 'other',
    label: '受信の途切れ',
    note: 'チューナー・受信の原因',
  },
  inconsistent_restart: {
    side: 'other',
    label: '録画の仕組みの再起動（受信の途切れが引き金）',
    note: '録画の仕組み（mirakc）の作りで、受信の途切れの直後に全局が数秒途切れる',
  },
  repair: {
    side: 'app',
    label: '録画データの修復',
    note: '録画データを戻した・作り直した',
  },
  recording_down: {
    side: 'app',
    label: '録画の仕組みの停止、または状態を見ていなかった',
    note: '録画の仕組みが応答しない、落ちた、Miruneが状態を見ていなかった',
  },
  unknown: {
    side: 'app',
    label: '原因不明',
    note: '原因を示す記録がない。見逃さないよう、アプリ側に数える',
  },
};

// ---------------------------------------------------------------------------------------------
// 入力

/** 報告に使う全録の局 */
export interface ReportStation {
  /** 録画の仕組みの記録の名前（`ch_<サービスID>`） */
  recorder: string;
  /** 局の名前 */
  name: string;
  /**
   * この局を録っているネットワーク越しのマシン（tuner_hosts.id）。このマシンのチューナー、割り当てなしはnull
   * （このマシンの録画の仕組みの停止はhostではなくrecording_unreadableで見る）
   */
  hostId: number | null;
}

/** 放送画質の記録1件 */
export interface ReportRecord {
  /** 録画の仕組みの記録の名前 */
  recorder: string;
  /** 記録の始まり */
  recordedFrom: Date;
  /** 記録の終わり */
  recordedTo: Date;
  /** 録画中（recording）の記録。recordedToは最長5分遅れるので、期間の終わりまで続いているものとして扱う */
  recording: boolean;
}

/** 放送休止（その局の番組情報に番組がない時間帯。domain/broadcast-break.ts のfindBroadcastBreaks） */
export interface ReportBreak {
  /** 録画の仕組みの記録の名前 */
  recorder: string;
  /** 休止の始まり */
  from: Date;
  /** 休止の終わり */
  to: Date;
}

/** 全録に関わる出来事1件（recording_events） */
export interface ReportEvent {
  /** 出来事の番号 */
  id: number;
  /** 起きた時刻 */
  at: Date;
  /** 種類 */
  kind: RecordingEventKind;
  /** 録画の仕組みの記録の名前。局に関わらなければnull */
  recorder: string | null;
  /** チューナーのあるマシン（tuner_hosts.id）。関わらなければnull */
  hostId: number | null;
  /** 種類ごとの付属の情報 */
  payload: Record<string, unknown>;
}

/** 通知recording_repairedのpayload.resultsの1件 */
export interface ReportRepair {
  /** 通知のid */
  id: number;
  /** 録画の仕組みの記録の名前 */
  recorder: string;
  /** 修復した時刻 */
  at: Date;
  /** 修復の方法（戻した、作り直した） */
  method: 'restored' | 'reset';
}

/** config_revisions（対象mirakc_a、applied）の1件 */
export interface ReportReload {
  /** 設定の改訂の番号 */
  id: number;
  /** 反映した時刻 */
  appliedAt: Date;
}

/** 記録ごとの受信の状態 */
export interface ReportHealthRow {
  /** 録画の仕組みの記録の名前 */
  recorder: string;
  /** TSパケットのエラーの数（transport_error_indicator） */
  tei: number;
  /** 連続性カウンターのエラーの数 */
  ccErrors: number;
  /** スクランブルの数 */
  scrambled: number;
}

/** 報告に使う番組 */
export interface ReportProgram {
  /** 番組の番号 */
  id: number;
  /** 録画の仕組みの記録の名前 */
  recorder: string;
  /** 番組名 */
  name: string;
  /** 開始の時刻 */
  startAt: Date;
  /** 終了の時刻 */
  endAt: Date;
  /** 残した番組（keepsにある） */
  kept: boolean;
  /** 放送画質の行 */
  broadcast: {
    status: string;
    /** deleted_atが入っている（コピーを削除した） */
    deleted: boolean;
    /** 変換しないと決めた理由（{@link ConvertSkipReason}）。なければnull */
    skipReason: string | null;
    /** 保存先へのコピー（keep_copyのジョブ、completed）の完了時刻。DR（放送画質）のまま残す番組の完了に使う。なければnull */
    copiedAt?: Date | null;
  }[];
  /** 変換済みの行。finishedAtは変換のジョブ（completed）の完了時刻 */
  converted: { status: string; finishedAt: Date | null }[];
}

/** 録りこぼしの確認に渡す入力 */
export interface RecordingReportInput {
  /** 期間の始まり（含む） */
  from: Date;
  /** 期間の終わり（含まない） */
  to: Date;
  /** 確認する時刻 */
  now: Date;
  /** 切れ目として数える長さ（ミリ秒） */
  gapMs: number;
  /** 全録する局 */
  stations: ReportStation[];
  /** 放送画質の記録 */
  records: ReportRecord[];
  /** 放送休止の時間帯（省くと、放送休止の判定をしない）。期間の前後を含めて渡す */
  breaks?: ReportBreak[];
  /** 全録に関わる出来事 */
  events: ReportEvent[];
  /** 録画データの修復 */
  repairs: ReportRepair[];
  /** 設定の反映 */
  reloads: ReportReload[];
  /** 記録ごとの受信の状態 */
  health: ReportHealthRow[];
  /** 番組 */
  programs: ReportProgram[];
}

// ---------------------------------------------------------------------------------------------
// 出力

/** 切れ目の位置（期間の全体、始まり、途中、終わり） */
export type GapPosition = 'whole' | 'start' | 'middle' | 'end';

/** 局ごとの記録の切れ目 */
export interface Gap {
  /** 録画の仕組みの記録の名前 */
  recorder: string;
  /** 局の名前 */
  station: string;
  /** 切れ目の始まり */
  from: Date;
  /** 切れ目の終わり */
  to: Date;
  /** 長さ（ミリ秒） */
  ms: number;
  /** whole = 期間の全体で記録がない、start = 期間の始まりから、end = 期間の終わりまで（記録が止まったまま） */
  position: GapPosition;
}

/** 原因の根拠 */
export interface Evidence {
  /** `recording_events#12`のような、記録の場所 */
  ref: string;
  /** 記録の時刻 */
  at: Date;
  /** 利用者に見せる説明 */
  text: string;
}

/** 原因を決めた切れ目 */
export interface ClassifiedGap extends Gap {
  /** 原因 */
  cause: CauseId;
  /** アプリ側か、アプリ以外か */
  side: CauseSide;
  /** 根拠 */
  evidence: Evidence[];
}

/** 同じ時刻に始まる切れ目をまとめた出来事 */
export interface Incident {
  /** 最初の切れ目の始まり */
  at: Date;
  /** まとめた切れ目 */
  gaps: ClassifiedGap[];
  /** 含まれる原因 */
  causes: CauseId[];
  /** アプリ側の原因の切れ目を含む */
  appSide: boolean;
  /** 最も長い切れ目 */
  maxMs: number;
}

/** 原因ごとの件数 */
export interface CauseCount {
  /** 原因 */
  cause: CauseId;
  /** アプリ側か、アプリ以外か */
  side: CauseSide;
  /** 出来事の数 */
  incidents: number;
  /** 局ごとの切れ目の数 */
  gaps: number;
  /** 切れ目の長さの合計（ミリ秒） */
  totalMs: number;
}

/** 切れ目の長さの区分と、その切れ目の数 */
export interface LengthBucket {
  /** 区分の名前 */
  label: string;
  /** 切れ目の数 */
  gaps: number;
}

/** 消えた番組の分類（変換が間に合わなかった、失敗した、変換を積めなかった） */
export type MissingKind = 'late' | 'failed' | 'not_queued';

/** 消えた番組 */
export interface MissingProgram {
  /** 番組の番号 */
  programId: number;
  /** 局の名前 */
  station: string;
  /** 番組名 */
  name: string;
  /** 開始の時刻 */
  startAt: Date;
  /** 終了の時刻 */
  endAt: Date;
  /** 分類 */
  kind: MissingKind;
  /** 消えた時点の変換済みの状態。行がなければnull */
  convertStatus: string | null;
}

/** 24時間を超えて変換できた、またはまだ変換できていない番組 */
export interface DelayedProgram {
  /** 番組の番号 */
  programId: number;
  /** 局の名前 */
  station: string;
  /** 番組名 */
  name: string;
  /** 終了の時刻 */
  endAt: Date;
  /** 変換の完了。まだ変換できていなければnull */
  completedAt: Date | null;
  /** 放送終了から変換の完了まで（未変換は、放送終了から報告の時点まで） */
  elapsedMs: number;
}

/** 変換を取り消した番組 */
export interface CancelledProgram {
  /** 番組の番号 */
  programId: number;
  /** 局の名前 */
  station: string;
  /** 番組名 */
  name: string;
  /** 終了の時刻 */
  endAt: Date;
}

/** 局ごとの受信の乱れ */
export interface Disturbance {
  /** 録画の仕組みの記録の名前 */
  recorder: string;
  /** 局の名前 */
  station: string;
  /** 乱れの数 */
  errors: number;
  /** スクランブル（暗号が解けていない）の数。errorsには入れない */
  scrambled: number;
  /** 乱れのあった記録の数 */
  recordsWithErrors: number;
  /** 調べた記録の数 */
  records: number;
}

/** 録りこぼしの確認の結果 */
export interface RecordingReport {
  /** 期間の始まり（含む） */
  from: Date;
  /** 期間の終わり（含まない） */
  to: Date;
  /** 確認した時刻 */
  now: Date;
  /** 数えた範囲の終わり（期間の終わりと報告の時点の早いほう） */
  countedUntil: Date;
  /** 切れ目として数えた長さ（ミリ秒） */
  gapMs: number;
  /** 全録の局 */
  stations: { recorder: string; name: string }[];
  /** 切れ目 */
  gaps: ClassifiedGap[];
  /** 出来事 */
  incidents: Incident[];
  /** 原因ごとの件数 */
  causes: CauseCount[];
  /** 切れ目の長さの分布 */
  lengths: LengthBucket[];
  /** 消えた番組 */
  missing: MissingProgram[];
  /** 24時間を超えて変換できた番組 */
  delayed: DelayedProgram[];
  /** 放送画質がまだあるが、24時間を過ぎても変換できていない番組 */
  pending: DelayedProgram[];
  /** 取り消した変換 */
  cancelled: CancelledProgram[];
  /** 受信の乱れ（参考） */
  disturbances: Disturbance[];
  /** 件数のまとめ */
  summary: {
    /** 出来事の数 */
    incidents: number;
    /** 局ごとの切れ目の数 */
    gaps: number;
    /** アプリ側の原因の出来事の数 */
    appSideIncidents: number;
    /** アプリ側の原因の切れ目の数 */
    appSideGaps: number;
    /** 切れ目の長さの合計（ミリ秒） */
    totalGapMs: number;
    /** 対象だった番組の数（放送終了が期間の中の、変換の対象の番組） */
    targetPrograms: number;
    /** 24時間以内に変換できた番組 */
    inTime: number;
    /** 放送終了から24時間がまだ過ぎておらず、変換を待っている番組 */
    withinGrace: number;
    /** 変換済みだが完了の時刻が分からない番組 */
    unknownTime: number;
    /** 放送終了から変換の完了までの最長（ミリ秒） */
    maxElapsedMs: number;
  };
  /** 完了条件の判定 */
  verdict: {
    /** 完了条件1：アプリ側の原因による録りこぼしが0件 */
    condition1: boolean;
    /** 完了条件2：消えた番組、24時間を超えた番組が0件 */
    condition2: boolean;
  };
}

// ---------------------------------------------------------------------------------------------
// 切れ目

/**
 * 1つの局の切れ目。recordsはこの局の記録（順不同でよい）。
 * 重なる記録や含まれる記録があっても、これまでの最も遅い終わりを基準にする
 *
 * @param station 局
 * @param records 局の記録（順不同でよい）
 * @param from 期間の始まり
 * @param countedUntil 数えた範囲の終わり
 * @param gapMs 切れ目として数える長さ（ミリ秒）
 * @returns 切れ目
 */
export function findGaps(
  station: { recorder: string; name: string },
  records: readonly ReportRecord[],
  from: Date,
  countedUntil: Date,
  gapMs: number,
): Gap[] {
  const fromMs = from.getTime();
  const endMs = countedUntil.getTime();
  const mine = records
    .filter((r) => r.recorder === station.recorder && r.recordedFrom.getTime() < endMs)
    .sort((a, b) => a.recordedFrom.getTime() - b.recordedFrom.getTime());
  const gaps: Gap[] = [];
  const add = (a: number, b: number, position: GapPosition) => {
    if (b - a >= gapMs) {
      gaps.push({
        recorder: station.recorder,
        station: station.name,
        from: new Date(a),
        to: new Date(b),
        ms: b - a,
        position,
      });
    }
  };

  let cursor = fromMs;
  let sawAny = false;
  for (const record of mine) {
    const start = record.recordedFrom.getTime();
    if (start > cursor) add(cursor, start, sawAny ? 'middle' : 'start');
    sawAny = true;
    const end = record.recording ? endMs : record.recordedTo.getTime();
    cursor = Math.max(cursor, Math.min(end, endMs));
  }
  if (!sawAny) {
    add(fromMs, endMs, 'whole');
  } else if (endMs > cursor) {
    add(cursor, endMs, 'end');
  }
  return gaps;
}

// ---------------------------------------------------------------------------------------------
// 原因

/** 出来事の対（開始と終了）の区間 */
interface Interval {
  /** 始まり（ミリ秒） */
  start: number;
  /** 終わり（ミリ秒）。閉じていなければInfinity */
  end: number;
  /** 区間を開いた出来事 */
  opened: ReportEvent;
}

/**
 * openの出来事からcloseの出来事までを区間にする。keyが同じものどうしで対にする
 *
 * @param events 出来事
 * @param open 区間を開く種類
 * @param close 区間を閉じる種類
 * @param key 対にする単位のキーを返す関数
 * @returns 区間とそのキー
 */
function buildIntervals(
  events: readonly ReportEvent[],
  open: RecordingEventKind,
  close: RecordingEventKind,
  key: (event: ReportEvent) => string,
): { key: string; interval: Interval }[] {
  const sorted = [...events].sort((a, b) => a.at.getTime() - b.at.getTime() || a.id - b.id);
  const opened = new Map<string, Interval>();
  const result: { key: string; interval: Interval }[] = [];
  for (const event of sorted) {
    if (event.kind === open) {
      const k = key(event);
      if (!opened.has(k)) {
        const interval: Interval = { start: event.at.getTime(), end: Infinity, opened: event };
        opened.set(k, interval);
        result.push({ key: k, interval });
      }
    } else if (event.kind === close) {
      const k = key(event);
      const interval = opened.get(k);
      if (interval !== undefined) {
        interval.end = event.at.getTime();
        opened.delete(k);
      }
    }
  }
  return result;
}

/**
 * 出来事の付属の情報から文字列を読む
 *
 * @param event 出来事
 * @param key 項目の名前
 * @returns 文字列。なければ空文字
 */
const payloadString = (event: ReportEvent, key: string): string => {
  const value = event.payload[key];
  return typeof value === 'string' ? value : '';
};

/**
 * mirakc Aのentrypointが残した再起動の理由
 *
 * @param event mirakc_restartedの出来事
 * @returns 理由。形が違えばnull
 */
function restartReason(event: ReportEvent): 'reload' | 'update' | 'crash' | 'start' | null {
  const reason = payloadString(event, 'reason');
  return reason === 'reload' || reason === 'update' || reason === 'crash' || reason === 'start'
    ? reason
    : null;
}

/**
 * 記録の不整合（INCONSISTENT）による終了か
 *
 * @param event mirakc_restartedの出来事
 * @returns 不整合ならtrue
 */
function isInconsistent(event: ReportEvent): boolean {
  return (
    event.payload.inconsistent === true ||
    event.payload.inconsistent === 1 ||
    /INCONSISTENT/i.test(payloadString(event, 'message'))
  );
}

const JST_HM = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
/**
 * 日本時間の`HH:MM`
 *
 * @param date 時刻
 * @returns 文字列
 */
const hm = (date: Date): string => JST_HM.format(date);

/**
 * 出来事から根拠を作る
 *
 * @param event 出来事
 * @param text 利用者に見せる説明
 * @returns 根拠
 */
const evidenceOfEvent = (event: ReportEvent, text: string): Evidence => ({
  ref: `recording_events#${event.id}`,
  at: event.at,
  text,
});

/** 切れ目の原因を決めるもの */
interface Classifier {
  /** 切れ目の原因と根拠を決める */
  classify: (gap: Gap, station: ReportStation | undefined) => ClassifiedGap;
}

/**
 * 原因を決めるものを作る
 *
 * @param input 録りこぼしの確認の入力
 * @returns 切れ目の原因を決めるもの
 */
function createClassifier(input: RecordingReportInput): Classifier {
  const events = [...input.events].sort((a, b) => a.at.getTime() - b.at.getTime() || a.id - b.id);
  const restarts = events.filter((e) => e.kind === 'mirakc_restarted');
  const stops = events.filter((e) => e.kind === 'recorder_stopped');
  const hostIntervals = buildIntervals(
    events,
    'host_unreachable',
    'host_reachable',
    (e) => `${e.hostId ?? ''}`,
  );
  const unreadable = buildIntervals(events, 'recording_unreadable', 'recording_readable', () => '');
  const disconnected = buildIntervals(events, 'events_disconnected', 'events_connected', () => '');

  const near = (at: Date, gap: Gap): boolean =>
    at.getTime() >= gap.from.getTime() - CAUSE_WINDOW_MS &&
    at.getTime() <= gap.to.getTime() + CAUSE_WINDOW_MS;
  const overlaps = (interval: Interval, gap: Gap): boolean =>
    interval.start <= gap.to.getTime() + CAUSE_WINDOW_MS &&
    interval.end >= gap.from.getTime() - CAUSE_WINDOW_MS;

  const restartText = (event: ReportEvent): string => {
    const reason = restartReason(event);
    const label =
      reason === 'reload'
        ? '設定の反映で再起動'
        : reason === 'update'
          ? '更新のコマンドで作り直し'
          : reason === 'crash'
            ? isInconsistent(event)
              ? '記録の不整合で終了して再起動'
              : '終了して再起動'
            : '起動';
    return `録画の仕組みが${label}`;
  };

  return {
    classify: (gap, station) => {
      const done = (cause: CauseId, evidence: Evidence[]): ClassifiedGap => ({
        ...gap,
        cause,
        side: causeInfo[cause].side,
        evidence,
      });

      // 1. 設定の反映
      const reloadEvents = restarts.filter((e) => restartReason(e) === 'reload' && near(e.at, gap));
      const reloads = input.reloads.filter((r) => near(r.appliedAt, gap));
      if (reloadEvents.length > 0 || reloads.length > 0) {
        return done('config_reload', [
          ...reloadEvents.map((e) => evidenceOfEvent(e, restartText(e))),
          ...reloads.map((r) => ({
            ref: `config_revisions#${r.id}`,
            at: r.appliedAt,
            text: '設定を反映した',
          })),
        ]);
      }

      // 2. 更新のコマンド
      const updates = restarts.filter((e) => restartReason(e) === 'update' && near(e.at, gap));
      if (updates.length > 0) {
        return done(
          'update',
          updates.map((e) => evidenceOfEvent(e, restartText(e))),
        );
      }

      // 放送休止：番組情報に番組がない時間帯の切れ目。放送そのものがないので、録りこぼしではない。
      // 休止中は受信が毎分のように受け直されるため、休止が明けてから録画が戻るまでの少しの間（前後の幅）も含める
      const resting = (input.breaks ?? []).find(
        (b) =>
          b.recorder === gap.recorder &&
          gap.from.getTime() >= b.from.getTime() - CAUSE_WINDOW_MS &&
          gap.to.getTime() <= b.to.getTime() + CAUSE_WINDOW_MS,
      );
      if (resting !== undefined) {
        return done('broadcast_break', [
          {
            ref: 'programs',
            at: resting.from,
            text: `番組情報に番組がない時間帯（${hm(resting.from)}〜${hm(resting.to)}）`,
          },
        ]);
      }

      // 3. チューナーのあるマシンの停止
      if (station?.hostId !== null && station?.hostId !== undefined) {
        const hostId = String(station.hostId);
        const hit = hostIntervals.find((h) => h.key === hostId && overlaps(h.interval, gap));
        if (hit !== undefined) {
          return done('host_down', [
            evidenceOfEvent(hit.interval.opened, 'チューナーのあるマシンが応答しなくなった'),
          ]);
        }
      }

      // 4. 受信の途切れ（その局の録画だけが止まった）
      const stopped = stops.filter((e) => e.recorder === gap.recorder && near(e.at, gap));
      if (stopped.length > 0) {
        return done(
          'receive_fault',
          stopped.map((e) => evidenceOfEvent(e, 'その局の録画が止まった')),
        );
      }

      // 6. 録画データの修復（同じ局に修復があれば、INCONSISTENTの再起動より先にアプリ側と見る）
      const repairs = input.repairs.filter((r) => r.recorder === gap.recorder && near(r.at, gap));
      if (repairs.length > 0) {
        return done(
          'repair',
          repairs.map((r) => ({
            ref: `notifications#${r.id}`,
            at: r.at,
            text: r.method === 'restored' ? '録画データを戻した' : '録画データを作り直した',
          })),
        );
      }

      // 5. 記録の不整合による終了と再起動
      const crashes = restarts.filter((e) => restartReason(e) === 'crash' && near(e.at, gap));
      const inconsistent = crashes.filter(isInconsistent);
      if (inconsistent.length > 0) {
        return done(
          'inconsistent_restart',
          inconsistent.map((e) => evidenceOfEvent(e, restartText(e))),
        );
      }

      // 7. 録画の仕組みが応答しない・落ちた・状態を見ていなかった
      const down: Evidence[] = [
        ...crashes.map((e) => evidenceOfEvent(e, restartText(e))),
        ...unreadable
          .filter((u) => overlaps(u.interval, gap))
          .map((u) => evidenceOfEvent(u.interval.opened, '録画の仕組みの状態を読めなかった')),
        ...disconnected
          .filter((d) => overlaps(d.interval, gap))
          .map((d) =>
            evidenceOfEvent(d.interval.opened, '録画の仕組みのイベントを受けていなかった'),
          ),
      ];
      if (down.length > 0) return done('recording_down', down);

      // 8. 原因不明（起動の記録があれば、手がかりとして添える）
      const starts = restarts.filter((e) => restartReason(e) === 'start' && near(e.at, gap));
      return done(
        'unknown',
        starts.map((e) => evidenceOfEvent(e, restartText(e))),
      );
    },
  };
}

/**
 * 同じ時刻（INCIDENT_GROUP_MS以内）に始まる切れ目を、1つの出来事にまとめる
 *
 * @param gaps 原因を決めた切れ目
 * @returns 出来事
 * @throws グループが空になったとき（起こらない前提の防御）
 */
export function groupIncidents(gaps: readonly ClassifiedGap[]): Incident[] {
  const sorted = [...gaps].sort(
    (a, b) => a.from.getTime() - b.from.getTime() || a.recorder.localeCompare(b.recorder),
  );
  const groups: ClassifiedGap[][] = [];
  for (const gap of sorted) {
    const group = groups[groups.length - 1];
    const first = group?.[0];
    if (group !== undefined && first !== undefined) {
      if (gap.from.getTime() - first.from.getTime() <= INCIDENT_GROUP_MS) {
        group.push(gap);
        continue;
      }
    }
    groups.push([gap]);
  }
  return groups.map((group) => {
    const first = group[0];
    if (first === undefined) throw new Error('空の出来事');
    return {
      at: first.from,
      gaps: group,
      causes: causeIds.filter((cause) => group.some((g) => g.cause === cause)),
      appSide: group.some((g) => g.side === 'app'),
      maxMs: Math.max(...group.map((g) => g.ms)),
    };
  });
}

const LENGTH_BUCKETS: { label: string; maxMs: number }[] = [
  { label: '5秒未満', maxMs: 5_000 },
  { label: '5秒以上10秒未満', maxMs: 10_000 },
  { label: '10秒以上30秒未満', maxMs: 30_000 },
  { label: '30秒以上2分未満', maxMs: 120_000 },
  { label: '2分以上10分未満', maxMs: 600_000 },
  { label: '10分以上', maxMs: Infinity },
];

/**
 * 切れ目の長さの分布
 *
 * @param gaps 切れ目
 * @returns 長さの区分ごとの数
 */
export function lengthDistribution(gaps: readonly { ms: number }[]): LengthBucket[] {
  return LENGTH_BUCKETS.map((bucket, index) => {
    const min = index === 0 ? 0 : (LENGTH_BUCKETS[index - 1]?.maxMs ?? 0);
    return {
      label: bucket.label,
      gaps: gaps.filter((g) => g.ms >= min && g.ms < bucket.maxMs).length,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// 消えた番組・遅れた番組

/** 変換はできた（期限切れ・容量のための削除も、できたあとのこと） */
const MADE_STATUSES = ['ready', 'expired', 'deleted'] as const;

/** 番組の分析の結果（RecordingReportのsummaryと同じ項目の元） */
interface ProgramAnalysis {
  /** 消えた番組 */
  missing: MissingProgram[];
  /** 24時間を超えて変換できた番組 */
  delayed: DelayedProgram[];
  /** 24時間を過ぎても変換できていない番組 */
  pending: DelayedProgram[];
  /** 取り消した変換 */
  cancelled: CancelledProgram[];
  /** 対象だった番組の数 */
  targetPrograms: number;
  /** 24時間以内に変換できた番組の数 */
  inTime: number;
  /** 24時間がまだ過ぎておらず、変換を待っている番組の数 */
  withinGrace: number;
  /** 完了の時刻が分からない番組の数 */
  unknownTime: number;
  /** 放送終了から変換の完了までの最長（ミリ秒） */
  maxElapsedMs: number;
}

/** 変換の進み具合の強さ。消えた時点の状態として、いちばん進んだ行を見せる */
const CONVERT_PROGRESS = ['failed', 'queued', 'extracting', 'encoding', 'verifying'];

/**
 * 番組を、消えた・遅れた・取り消したなどに分ける
 *
 * @param programs 番組
 * @param stations 全録の局
 * @param from 期間の始まり（含む）
 * @param to 期間の終わり（含まない）
 * @param now 確認する時刻
 * @returns 分析の結果
 */
export function analyzePrograms(
  programs: readonly ReportProgram[],
  stations: readonly { recorder: string; name: string }[],
  from: Date,
  to: Date,
  now: Date,
): ProgramAnalysis {
  const names = new Map(stations.map((s) => [s.recorder, s.name]));
  const result: ProgramAnalysis = {
    missing: [],
    delayed: [],
    pending: [],
    cancelled: [],
    targetPrograms: 0,
    inTime: 0,
    withinGrace: 0,
    unknownTime: 0,
    maxElapsedMs: 0,
  };

  for (const program of programs) {
    const station = names.get(program.recorder);
    const endMs = program.endAt.getTime();
    if (station === undefined || endMs < from.getTime() || endMs >= to.getTime()) continue;

    // 5秒未満の記録（too_short）は、録画の話なので切れ目の側で数える
    const live = program.broadcast.filter((row) => row.skipReason !== 'too_short');
    if (live.length === 0) continue;
    // 残す時間帯の外（outside_hours）の記録しかない番組は、変換の対象ではなかった。残した番組は対象
    // ルールの「変換しない」に当たった番組も、変換の対象ではない
    if (
      live.every(
        (row) =>
          row.skipReason === 'rule_skip' || (!program.kept && row.skipReason === 'outside_hours'),
      )
    ) {
      continue;
    }
    result.targetPrograms += 1;

    const made = program.converted.filter((c) =>
      (MADE_STATUSES as readonly string[]).includes(c.status),
    );
    const cancelled = made.length === 0 && program.converted.some((c) => c.status === 'cancelled');
    if (cancelled) {
      result.cancelled.push({
        programId: program.id,
        station,
        name: program.name,
        endAt: program.endAt,
      });
      continue;
    }

    const deadline = endMs + CONVERT_DEADLINE_MS;
    // DR（放送画質）のまま残す番組（dr_store）は、保存先へのコピーの完了を変換の完了の代わりに数える（docs/design/dr-store.md §3）
    const stored = live.filter((row) => row.skipReason === 'dr_store');
    const copied =
      made.length === 0 &&
      stored.length > 0 &&
      stored.every((row) => row.status === 'copied' || (row.copiedAt ?? null) !== null);
    if (made.length > 0 || copied) {
      // すべての記録の変換（またはコピー）が終わった時刻（最大）
      const times =
        made.length > 0
          ? made.flatMap((c) => (c.finishedAt === null ? [] : [c.finishedAt.getTime()]))
          : stored.flatMap((row) => (row.copiedAt == null ? [] : [row.copiedAt.getTime()]));
      if (times.length === 0) {
        result.unknownTime += 1;
        continue;
      }
      const completed = Math.max(...times);
      const elapsed = completed - endMs;
      result.maxElapsedMs = Math.max(result.maxElapsedMs, elapsed);
      if (completed > deadline) {
        result.delayed.push({
          programId: program.id,
          station,
          name: program.name,
          endAt: program.endAt,
          completedAt: new Date(completed),
          elapsedMs: elapsed,
        });
      } else {
        result.inTime += 1;
      }
      continue;
    }

    // 変換済みが1本もない。放送画質がすべて上書きされて（または削除されて）いれば、消えた
    const gone = live.every((row) => row.status === 'overwritten' || row.deleted);
    if (gone) {
      const states = program.converted.map((c) => c.status);
      const progress = CONVERT_PROGRESS.find((s) => states.includes(s)) ?? null;
      const notQueued =
        program.converted.length === 0 &&
        live.some((row) => row.skipReason === 'no_profile' || row.skipReason === 'no_archive');
      result.missing.push({
        programId: program.id,
        station,
        name: program.name,
        startAt: program.startAt,
        endAt: program.endAt,
        kind: states.includes('failed') ? 'failed' : notQueued ? 'not_queued' : 'late',
        convertStatus: progress,
      });
    } else if (deadline <= now.getTime()) {
      result.pending.push({
        programId: program.id,
        station,
        name: program.name,
        endAt: program.endAt,
        completedAt: null,
        elapsedMs: now.getTime() - endMs,
      });
    } else {
      result.withinGrace += 1;
    }
  }

  const byEnd = (a: { endAt: Date }, b: { endAt: Date }) => a.endAt.getTime() - b.endAt.getTime();
  result.missing.sort((a, b) => a.endAt.getTime() - b.endAt.getTime());
  result.cancelled.sort(byEnd);
  result.delayed.sort((a, b) => b.elapsedMs - a.elapsedMs);
  result.pending.sort((a, b) => b.elapsedMs - a.elapsedMs);
  return result;
}

// ---------------------------------------------------------------------------------------------
// 受信の乱れ

/**
 * 局ごとの受信の乱れを数える
 *
 * @param stations 全録の局
 * @param rows 記録ごとの受信の状態
 * @returns 局ごとの乱れ
 */
export function summarizeDisturbances(
  stations: readonly { recorder: string; name: string }[],
  rows: readonly ReportHealthRow[],
): Disturbance[] {
  return stations.map((station) => {
    const mine = rows.filter((r) => r.recorder === station.recorder);
    const errors = mine.reduce((sum, r) => sum + r.tei + r.ccErrors, 0);
    return {
      recorder: station.recorder,
      station: station.name,
      errors,
      scrambled: mine.reduce((sum, r) => sum + r.scrambled, 0),
      recordsWithErrors: mine.filter((r) => r.tei + r.ccErrors > 0).length,
      records: mine.length,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// まとめ

/**
 * 録りこぼしと消えた番組の確認の結果を作る
 *
 * @param input 録りこぼしの確認の入力
 * @returns 確認の結果
 */
export function buildRecordingReport(input: RecordingReportInput): RecordingReport {
  const countedUntil = new Date(Math.min(input.to.getTime(), input.now.getTime()));
  const stations = input.stations.map(({ recorder, name }) => ({ recorder, name }));
  const classifier = createClassifier(input);
  const stationByRecorder = new Map(input.stations.map((s) => [s.recorder, s]));

  const gaps = input.stations
    .flatMap((station) =>
      findGaps(station, input.records, input.from, countedUntil, input.gapMs).map((gap) =>
        classifier.classify(gap, stationByRecorder.get(gap.recorder)),
      ),
    )
    .sort((a, b) => a.from.getTime() - b.from.getTime() || a.recorder.localeCompare(b.recorder));
  const incidents = groupIncidents(gaps);

  const causes: CauseCount[] = causeIds.map((cause) => {
    const mine = gaps.filter((g) => g.cause === cause);
    return {
      cause,
      side: causeInfo[cause].side,
      incidents: incidents.filter((i) => i.causes.includes(cause)).length,
      gaps: mine.length,
      totalMs: mine.reduce((sum, g) => sum + g.ms, 0),
    };
  });

  const programs = analyzePrograms(input.programs, stations, input.from, input.to, input.now);
  const appSideIncidents = incidents.filter((i) => i.appSide).length;
  const appSideGaps = gaps.filter((g) => g.side === 'app').length;

  return {
    from: input.from,
    to: input.to,
    now: input.now,
    countedUntil,
    gapMs: input.gapMs,
    stations,
    gaps,
    incidents,
    causes,
    lengths: lengthDistribution(gaps),
    missing: programs.missing,
    delayed: programs.delayed,
    pending: programs.pending,
    cancelled: programs.cancelled,
    disturbances: summarizeDisturbances(stations, input.health),
    summary: {
      incidents: incidents.length,
      gaps: gaps.length,
      appSideIncidents,
      appSideGaps,
      totalGapMs: gaps.reduce((sum, g) => sum + g.ms, 0),
      targetPrograms: programs.targetPrograms,
      inTime: programs.inTime,
      withinGrace: programs.withinGrace,
      unknownTime: programs.unknownTime,
      maxElapsedMs: programs.maxElapsedMs,
    },
    verdict: {
      condition1: appSideIncidents === 0 && appSideGaps === 0,
      condition2:
        programs.missing.length === 0 &&
        programs.delayed.length === 0 &&
        programs.pending.length === 0,
    },
  };
}

/**
 * 録画の書き出し（NASなどの書き出し先へのコピー）の決まり。何を書き出すかと、積む順を決める副作用のない関数のみ。
 *
 * @see docs/design/export.md §3
 * @module
 */

/** 書き出し先の対象。残した番組のみ／すべての録画 */
export const exportScopes = ['kept', 'all'] as const;
/** 書き出し先の対象 */
export type ExportScope = (typeof exportScopes)[number];

/** 書き出し先の中身。変換済み／DR（放送画質）／両方 */
export const exportContents = ['converted', 'broadcast', 'both'] as const;
/** 書き出し先の中身 */
export type ExportContent = (typeof exportContents)[number];

/** フォルダーの形。シリーズ別／局別／フォルダーなし */
export const exportLayouts = ['series', 'channel', 'flat'] as const;
/** フォルダーの形 */
export type ExportLayout = (typeof exportLayouts)[number];

/** 書き出し先の状態。利用できる／目印がない（外れている）／空きが足りない */
export const exportTargetStates = ['ok', 'missing', 'full'] as const;
/** 書き出し先の状態 */
export type ExportTargetState = (typeof exportTargetStates)[number];

/**
 * 書き出し先と実体の組の状態。missedは書き出す前に元が消えたもの、lostは書き出し済みのファイルが
 * 書き出し先から消え、元もないもの
 */
export const exportFileStates = [
  'pending',
  'copying',
  'done',
  'failed',
  'skipped',
  'missed',
  'lost',
] as const;
/** 書き出し先と実体の組の状態 */
export type ExportFileState = (typeof exportFileStates)[number];

/** 読み直しの読み方 */
export const exportVerifyModes = ['direct', 'nocache'] as const;

/** 取り違えを疑う、見つからないファイルの数の下限 */
const SUSPECT_MIN_MISSING = 10;

/** 定期の確認の対象の1件 */
export interface ExportCheckFile {
  /** export_filesの番号 */
  id: number;
  /** 書いた大きさ */
  sizeBytes: number | null;
  /** 書き出し先で見つけた大きさ。ファイルがなければnull */
  foundBytes: number | null;
  /** 元の映像。waitは今は読めないが、なくなってはいない */
  source: 'ready' | 'wait' | 'gone';
}

/** 定期の確認の判定。値はexport_filesの番号 */
export interface ExportCheckPlan {
  /** 見つからなかった（大きさ違いを含む）数 */
  missing: number;
  /** フォルダーの取り違えを疑う。このときは、どの行も変えない */
  suspect: boolean;
  present: number[];
  recopy: number[];
  lost: number[];
}

/**
 * 書き出し済みのファイルの確認の結果から、行の扱いを決める。
 *
 * @param files 書き出し済みの行と、書き出し先で見つけた大きさ
 * @returns あるもの、コピーし直すもの、失われたもの
 */
export function judgeExportCheck(files: readonly ExportCheckFile[]): ExportCheckPlan {
  const plan: ExportCheckPlan = { missing: 0, suspect: false, present: [], recopy: [], lost: [] };
  const gone = files.filter((file) => {
    const present = file.foundBytes !== null && file.foundBytes === file.sizeBytes;
    if (present) plan.present.push(file.id);
    return !present;
  });
  plan.missing = gone.length;
  if (gone.length >= SUSPECT_MIN_MISSING && gone.length * 2 > files.length) {
    return { ...plan, suspect: true, present: [] };
  }
  for (const file of gone) {
    if (file.source === 'ready') plan.recopy.push(file.id);
    else if (file.source === 'gone') plan.lost.push(file.id);
  }
  return plan;
}

/** 空きの不足と失敗の通知を繰り返さない間（ミリ秒） */
export const EXPORT_NOTICE_INTERVAL_MS = 24 * 3_600_000;

/** {@link judgeExportNotices}の入力。書き出し先の今の状態と、前に通知した時刻 */
export interface ExportNoticeInput {
  /** 今の状態 */
  state: ExportTargetState;
  /** 今の状態になった時刻 */
  stateSince: Date | null;
  /** 見つからないことを通知した時刻（戻ったことを通知すると消す） */
  missingNotifiedAt: Date | null;
  /** 空きの不足を最後に通知した時刻 */
  fullNotifiedAt: Date | null;
  /** 失敗を最後に通知した時刻 */
  failedNotifiedAt: Date | null;
  /** 今`failed`の行の数 */
  failedCount: number;
  /** 見つからない状態がこの時間（時間）続いたら通知する */
  missingNotifyHours: number;
  /** 現在時刻 */
  now: Date;
}

/** {@link judgeExportNotices}の結果。それぞれ出すかどうか */
export interface ExportNotices {
  /** `export_target_missing` */
  missing: boolean;
  /** `export_target_recovered` */
  recovered: boolean;
  /** `export_target_full` */
  full: boolean;
  /** `export_failed` */
  failed: boolean;
}

/**
 * 書き出し先の通知を出すかを決める（docs/design/export.md §6.4）。
 *
 * - 見つからない：その状態が`missingNotifyHours`続いたら、1回のみ。通知したあとで見つかれば、戻ったことを1回
 * - 空きの不足：不足になったら1回。前の通知から24時間たつまでは、不足になり直しても出さない
 * - 失敗：`failed`の行があれば、書き出し先ごとに24時間に1回
 *
 * @param input 書き出し先の状態と、前に通知した時刻
 * @returns 出す通知
 */
export function judgeExportNotices(input: ExportNoticeInput): ExportNotices {
  const { state, stateSince, now } = input;
  const elapsed = (at: Date) => now.getTime() - at.getTime();
  const missing =
    state === 'missing' &&
    stateSince !== null &&
    (input.missingNotifiedAt === null || input.missingNotifiedAt < stateSince) &&
    elapsed(stateSince) >= input.missingNotifyHours * 3_600_000;
  const full =
    state === 'full' &&
    stateSince !== null &&
    (input.fullNotifiedAt === null ||
      (input.fullNotifiedAt < stateSince &&
        elapsed(input.fullNotifiedAt) >= EXPORT_NOTICE_INTERVAL_MS));
  const failed =
    input.failedCount > 0 &&
    (input.failedNotifiedAt === null ||
      elapsed(input.failedNotifiedAt) >= EXPORT_NOTICE_INTERVAL_MS);
  return {
    missing,
    recovered: state !== 'missing' && input.missingNotifiedAt !== null,
    full,
    failed,
  };
}

/** 書き出し先のフォルダーの直下に置く目印のファイル名 */
export const EXPORT_MARKER_FILE = '.mirune-export';
/** 書き出し中の作業用のファイル名の前置き（うしろに行の番号を付ける） */
export const EXPORT_PARTIAL_PREFIX = '.mirune-partial-';
/** コピー先の空きに、元の大きさのほかに求める余裕（バイト） */
export const EXPORT_SPACE_MARGIN_BYTES = 1_000_000_000;

/** 書き出しの判定に使う実体 */
export interface ExportMedia {
  /** program_mediaの番号 */
  id: number;
  /** 実体の状態。削除済みの行は`deleted`を渡す */
  status: string;
}

/** 録画1回分の、書き出しの判定に使う情報 */
export interface ExportRecording {
  /** 残した番組か */
  kept: boolean;
  /** DR（放送画質）の実体。なければnull */
  broadcast: (ExportMedia & { willCopy: boolean }) | null;
  /** 変換済みの実体。なければnull */
  converted: ExportMedia | null;
  /** 変換の対象でないと決まった（`convert_skip_reason`がある） */
  convertSkipped: boolean;
}

/** 書き出しの判定の結果 */
export interface ExportPlan {
  /** 書き出す実体の番号 */
  export: number[];
  /** 「書き出す映像がありません」とする実体の番号 */
  skip: number[];
}

/** 映像が使えるか。waitはこれからできる、neverはもうできない */
type Availability = 'ready' | 'wait' | 'never';

const broadcastAvailability = (dr: ExportRecording['broadcast']): Availability => {
  if (dr === null) return 'never';
  if (dr.status === 'copied' || dr.status === 'recorded') return 'ready';
  if (dr.status === 'recording' || dr.status === 'recording_file') return 'wait';
  // リングにだけあるDRは、保存先へコピーされるものだけを待つ
  if ((dr.status === 'available' || dr.status === 'detached') && dr.willCopy) return 'wait';
  return 'never';
};

const convertedAvailability = (recording: ExportRecording): Availability => {
  const { converted, broadcast, convertSkipped } = recording;
  if (converted === null) return convertSkipped || broadcast === null ? 'never' : 'wait';
  if (converted.status === 'ready') return 'ready';
  if (['queued', 'extracting', 'encoding', 'verifying'].includes(converted.status)) return 'wait';
  return 'never';
};

/**
 * 録画1回分について、書き出し先の設定で書き出す実体を決める。まだそろっていないものは、どちらにも入れない。
 *
 * @param target 書き出し先の対象、中身、代わりの映像を書き出すか
 * @param recording 録画1回分の実体と、残した番組か
 * @returns 書き出す実体と、書き出す映像がないとする実体
 */
export function planExports(
  target: { scope: ExportScope; content: ExportContent; fallback: boolean },
  recording: ExportRecording,
): ExportPlan {
  const plan: ExportPlan = { export: [], skip: [] };
  if (target.scope === 'kept' && !recording.kept) return plan;
  const kinds = {
    converted: {
      media: recording.converted,
      state: convertedAvailability(recording),
      other: 'broadcast' as const,
    },
    broadcast: {
      media: recording.broadcast,
      state: broadcastAvailability(recording.broadcast),
      other: 'converted' as const,
    },
  };
  const wanted =
    target.content === 'both' ? (['converted', 'broadcast'] as const) : [target.content];
  const chosen = new Set<number>();
  let waiting = false;
  for (const name of wanted) {
    const kind = kinds[name];
    const use = kind.state === 'never' && target.fallback ? kinds[kind.other] : kind;
    if (use.state === 'ready' && use.media !== null) chosen.add(use.media.id);
    else if (use.state === 'wait') waiting = true;
  }
  plan.export = [...chosen];
  if (chosen.size === 0 && !waiting) {
    const media = wanted
      .map((name) => kinds[name].media ?? kinds[kinds[name].other].media)
      .find((found) => found !== null);
    if (media !== undefined) plan.skip = [media.id];
  }
  return plan;
}

/** 優先度の時刻の基準 */
const PRIORITY_EPOCH_MS = Date.UTC(2026, 0, 1);
/** 期限のある実体の優先度の上限 */
const EXPIRING_PRIORITY_MAX = 1_999_999;
/** 期限のない実体（残した番組など）の優先度。期限のあるもののあとに、積んだ順で処理する */
export const EXPORT_PRIORITY_NO_EXPIRY = 2_000_000;

/**
 * BullMQの優先度（小さいほど先）。期限の早い順になるよう、時刻そのものを10分単位にする
 * （積んだ時刻によらず、書き出し先をまたいで比べられる）。
 *
 * @param expiresAt 自動削除される時刻。残した番組や期限のないものはnull
 * @returns 1以上の優先度
 */
export function exportPriority(expiresAt: Date | null): number {
  if (expiresAt === null) return EXPORT_PRIORITY_NO_EXPIRY;
  const units = Math.floor((expiresAt.getTime() - PRIORITY_EPOCH_MS) / 600_000);
  return Math.min(EXPIRING_PRIORITY_MAX, Math.max(1, units));
}

/**
 * 残した番組の放送画質のコピー。
 *
 * 状態の決め方と、コピーの優先度の決め方を置く。副作用のない関数のみ。
 *
 * @see docs/design/dr-store.md §2.2
 * @see docs/design/convert-failed-dr.md §4
 * @module
 */
import { isUndecodedFailure } from './convert-failure';

const HOUR_MS = 3_600_000;

/**
 * 残した番組の放送画質のコピーの状態（画面では「残す」と言う）。
 *
 * pending（待ち：始める前。残してから少し待つ間と、録画が終わるまで）→ copying（進行中。進み具合を持つ）→
 * copied（完了）／missed（残した時点、またはコピーする前に上書きされて残せなかった）／failed（コピーに失敗した）。
 * 途中で「残すのをやめる」とkeepsの行ごとなくなる（中止）
 */
export const keepCopyStates = ['pending', 'copying', 'copied', 'missed', 'failed'] as const;
/** 残した番組の放送画質のコピーの状態 */
export type KeepCopyState = (typeof keepCopyStates)[number];

/**
 * DRのまま残す設定（store.mode = dr）で、番組の終わりにコピーするDRの状態（program_media.store_copy。DRの行のみ、ほかはNULL）。
 * コピーが済めば行の状態がcopiedになるので、ここには持たない。
 */
export const storeCopyStates = ['pending', 'copying', 'failed', 'missed'] as const;
/** 番組の終わりにコピーするDRの状態 */
export type StoreCopyState = (typeof storeCopyStates)[number];

/** 上書きまでこれを切ったコピー待ちは、間に合わないおそれがあるものとして通知する */
export const COPY_RISK_WITHIN_MS = 2 * HOUR_MS;

/** コピーの優先度で、上書きの見込みが分からないものの値（最も後） */
export const COPY_PRIORITY_UNKNOWN = 100_000;

/** コピーの元になれる放送画質の状態：録画中（終わるのを待つ）、リングに残っている、全録から外した局のリングに残っている */
export const COPY_SOURCE_STATUSES = ['recording', 'available', 'detached'] as const;

/**
 * コピーの元になれる状態か
 *
 * @param status 放送画質の実体の状態
 * @returns 元になれればtrue
 */
const isCopySource = (status: string): boolean =>
  (COPY_SOURCE_STATUSES as readonly string[]).includes(status);

/**
 * archiveにすでに実体がある放送画質：残した番組のコピー（copied）と、予約で録ったDR（recorded。コピーは要らない）、
 * 録画中の予約のファイル（recording_file。録画が終われば同じ行がrecordedになる）。
 *
 * @see docs/design/reservation.md §3.4
 */
export const COPIED_LIKE_STATUSES = ['copied', 'recorded', 'recording_file'] as const;

/**
 * すでに実体がある状態か
 *
 * @param status 放送画質の実体の状態
 * @returns コピーが要らない状態ならtrue
 */
const isCopiedLike = (status: string): boolean =>
  (COPIED_LIKE_STATUSES as readonly string[]).includes(status);

/**
 * 残した番組の放送画質のコピーの状態を、その番組の放送画質の実体の状態から決める。
 *
 * 録画の中断で1番組が複数の記録に分かれることがあるので、実体は複数ありうる。
 * - コピーの元がまだ1つでもあればpending（待ち）。ただし進行中（copying）と失敗のマーカー（failed）は、元が残っていても保つ
 * - 元がなく、コピー済み（または予約で録ったDR）が1つでもあればcopied
 * - どちらもなければmissed（上書き済みで残せなかった）
 *
 * @param parts 番組の放送画質の実体の状態
 * @param current いまのコピーの状態。まだなければnull
 * @returns 新しいコピーの状態
 */
export function decideKeepCopyState(
  parts: readonly { status: string }[],
  current: KeepCopyState | null = null,
): KeepCopyState {
  if (parts.some((part) => isCopySource(part.status))) {
    return current === 'failed' || current === 'copying' ? current : 'pending';
  }
  return parts.some((part) => isCopiedLike(part.status)) ? 'copied' : 'missed';
}

/**
 * コピーのジョブの優先度。小さいほど先（BullMQのpriority）。上書きまでの残り時間（時間、切り上げ）で決める。
 * 過ぎている・1時間未満は1。見込みが分からなければ最も後。
 *
 * @param estimatedOverwriteAt 上書きされる見込みの時刻。分からなければnull
 * @param now いまの時刻
 * @returns 優先度（1以上。見込みが分からなければ{@link COPY_PRIORITY_UNKNOWN}）
 */
export function computeCopyPriority(estimatedOverwriteAt: Date | null, now: Date): number {
  if (estimatedOverwriteAt === null) return COPY_PRIORITY_UNKNOWN;
  const remaining = estimatedOverwriteAt.getTime() - now.getTime();
  return Math.max(1, Math.ceil(remaining / HOUR_MS));
}

/**
 * コピー待ちの放送画質が、上書きまで {@link COPY_RISK_WITHIN_MS} を切った（すでに過ぎた見込みも含む）か
 *
 * @param estimatedOverwriteAt 上書きされる見込みの時刻。分からなければnull
 * @param now いまの時刻
 * @param withinMs 上書きまでの残りがこの長さ以下なら危険とみなす（ミリ秒）
 * @returns 危険ならtrue。見込みが分からなければfalse
 */
export function isCopyRisk(
  estimatedOverwriteAt: Date | null,
  now: Date,
  withinMs: number = COPY_RISK_WITHIN_MS,
): boolean {
  return (
    estimatedOverwriteAt !== null && estimatedOverwriteAt.getTime() - now.getTime() <= withinMs
  );
}

/** 上書きまでこれを切った放送画質は、残してからの待ち時間を待たずにコピーを始める */
export const COPY_NO_WAIT_WITHIN_MS = 6 * HOUR_MS;

/** コピーを始めてよいかの判定に渡す値 */
export interface CopyStartInput {
  /** 残した時刻（keepsの作成時刻） */
  keptAt: Date;
  /** 残してからコピーを始めるまで待つ時間（ミリ秒。設定keep_copy.start_delay_minutes） */
  delayMs: number;
  /** 上書きされる見込みの時刻。分からなければnull */
  deadline: Date | null;
  /** いまの時刻 */
  now: Date;
}

/**
 * コピーを始めてよいか。「残す」を押してすぐ「やめる」を押されることがあり、コピーは時間がかかる（1時間約7.5GB）ので、
 * 残してから少し待つ。待つ間に「やめる」と、コピーは始めない。ただし上書きまでの残り時間が短ければ、待たずに始める。
 *
 * @param input 残した時刻、待つ時間、上書きの見込み、いまの時刻
 * @returns 始めてよければtrue
 */
export function shouldStartCopy({ keptAt, delayMs, deadline, now }: CopyStartInput): boolean {
  if (deadline !== null && deadline.getTime() - now.getTime() < COPY_NO_WAIT_WITHIN_MS) return true;
  return now.getTime() - keptAt.getTime() >= delayMs;
}

/**
 * 始めてよくなるまでの待ち（ミリ秒）。すでに始めてよければ0
 *
 * @param input 残した時刻、待つ時間、上書きの見込み、いまの時刻
 * @returns 待ち時間（ミリ秒）
 */
export function copyStartWaitMs(input: CopyStartInput): number {
  if (shouldStartCopy(input)) return 0;
  return Math.max(0, input.keptAt.getTime() + input.delayMs - input.now.getTime());
}

/** 先回りのコピーを始める、上書きまでの残り（上書き間近の通知と同じ境） */
export const FALLBACK_COPY_AHEAD_MS = COPY_RISK_WITHIN_MS;

/** 変換が終わっていない状態（待ち・変換中） */
const CONVERT_OPEN = ['queued', 'extracting', 'encoding', 'verifying'] as const;

/** 変換の代わりにDRを残すかの判定に渡す値 */
export interface FallbackCopyInput {
  /** 変換の行（kind = converted）の状態 */
  convertStatus: string;
  /** 最後の変換ジョブのエラー（jobs.error）。失敗していなければnull */
  error: string | null;
  /** 最後の変換ジョブの試行の回数（jobs.attempt） */
  attempt: number;
  /** DRの上書きの見込み。分からなければnull */
  deadline: Date | null;
  /** いまの時刻 */
  now: Date;
}

/**
 * 変換の代わりにDRを保存先へ残すか。
 *
 * final：変換が最後まで失敗した。ahead：1回でも失敗した変換が、上書きまで2時間を切っても済んでいない。
 * 取り消し（cancelled）、暗号を解除できていない録画、失敗していない遅れは対象にしない。
 * DRの状態（残っているか、すでにマーカーがあるか）は呼ぶ側が絞る。
 *
 * @see docs/design/convert-failed-dr.md §4
 * @param input 変換の状態、エラー、試行の回数、上書きの見込み、いまの時刻
 * @returns finalまたはaheadなら残す。対象でなければnull
 */
export function decideFallbackCopy(input: FallbackCopyInput): 'final' | 'ahead' | null {
  if (isUndecodedFailure(input.error)) return null;
  if (input.convertStatus === 'failed') return 'final';
  if (
    (CONVERT_OPEN as readonly string[]).includes(input.convertStatus) &&
    input.attempt >= 1 &&
    input.error !== null &&
    input.error !== '' &&
    isCopyRisk(input.deadline, input.now, FALLBACK_COPY_AHEAD_MS)
  ) {
    return 'ahead';
  }
  return null;
}

/**
 * 予約を、録画の仕組み（mirakc B）の予約を使わずに自分で録る。
 *
 * Bは自分の番組情報にない番組を予約できず、番組情報の更新をAPIで促す口もない。開始の間際になってもBに登録できない
 * 予約は、Bの局の受信（番組IDが要らない）をcoordinatorが受けて、予約の録画先に書く。番組の境目ではなく時刻で切るので、
 * ファイルの前後に数秒の余りが付く。
 * 録っている予約はこのプロセスの中でのみ覚える。workerが止まれば受信も切れ、次の突き合わせが「途切れた」として
 * 録れた分を取り込む（Bの再起動で途切れた予約と同じ扱い）。呼ぶのは`./sync`。
 *
 * @see docs/design/reservation.md §3.2
 * @module
 */
import { eq } from 'drizzle-orm';
import { type Reservation, programs, reservations } from '@mirune/shared/db';
import { downloadToFile } from '../../../adapters/http-download';
import type { Deps } from '../deps';
import { abortableSleep } from '../events';

/** 開始までこれを切っても（放送中も含む）Bに登録できない予約は、自分で録る */
export const SELF_RECORD_LEAD_MS = 60_000;
/** 受信を始めるのは番組の開始のこれだけ前（チューナーの受信と復号が出そろうまでの余り） */
const START_MARGIN_MS = 5_000;
/** 受信を止めるのは番組の終わりのこれだけ後 */
const END_MARGIN_MS = 3_000;

/**
 * ended：番組の終わりまで録った。broken：途中で受信が切れた（録れた分はある）。
 * failed-open：1バイトも録れなかった（チューナーを取れない、Bが局を知らない）
 */
export type SelfRecordOutcome = 'ended' | 'broken' | 'failed-open';

/** {@link startSelfRecording}の入力 */
export interface SelfRecordInput {
  /** 録る予約 */
  reservation: Reservation;
  /** Bの局の受信のURL */
  url: URL;
  /** 受信のリクエストに付けるヘッダー */
  headers: Record<string, string>;
  /** 録画先の絶対パス */
  dest: string;
  /** 最初のデータを書いたとき */
  onStarted: (startedAt: Date) => Promise<void>;
  /** 録り終えたとき。止められた（取り消し、coordinatorの停止）ときは呼ばない */
  onDone: (outcome: SelfRecordOutcome) => Promise<void>;
}

/** 番組の終わりで止めたことを示す、中断の理由 */
const ENDED = Symbol('ended');
/** 自分で録っている予約（予約のIDごと）。中断の制御と、片づけが終わるのを待つPromise */
const active = new Map<number, { control: AbortController; done: Promise<void> }>();

/**
 * この予約を自分で録っているか（受信を待っている間と、結果を取り込んでいる間も含む）。
 *
 * @param reservationId 予約のID
 * @returns 録っていればtrue
 */
export const isSelfRecording = (reservationId: number): boolean => active.has(reservationId);

/** 番組の終わりを見直す間隔（短縮・延長の追従）。試験で短くする */
export const selfRecordTuning = { followIntervalMs: 30_000 };

/**
 * 番組の終わりで受信を止める。30秒ごとにDBの番組の終わり（10分ごとの取り込みが更新する）を読み、早まっても延びても
 * 止める時刻と予約の終了時刻を合わせる（追従の精度は番組情報の取り込みまで）。
 *
 * @param deps coordinatorの依存
 * @param reservation 録っている予約
 * @param control 受信を中断する制御。番組の終わりで中断する
 */
async function stopAtProgramEnd(
  deps: Deps,
  reservation: Reservation,
  control: AbortController,
): Promise<void> {
  const { signal } = control;
  let endAt = reservation.endAt;
  for (;;) {
    const left = endAt.getTime() + END_MARGIN_MS - deps.now().getTime();
    if (left <= 0) break;
    await abortableSleep(Math.min(left, selfRecordTuning.followIntervalMs), signal);
    if (signal.aborted) return;
    const [program] = await deps.db
      .select({ endAt: programs.endAt })
      .from(programs)
      .where(eq(programs.id, reservation.programId))
      .catch(() => []);
    if (
      program === undefined ||
      program.endAt.getTime() === endAt.getTime() ||
      program.endAt.getTime() <= reservation.startAt.getTime()
    ) {
      continue;
    }
    endAt = program.endAt;
    await deps.db
      .update(reservations)
      .set({ endAt })
      .where(eq(reservations.id, reservation.id))
      .catch(() => undefined);
    deps.log.info(
      { reservationId: reservation.id, endAt },
      '自分で録っている予約の番組の終わりが変わった',
    );
  }
  control.abort(ENDED);
}

/**
 * 開始の少し前まで待ち、受信してファイルに書く。
 *
 * @param deps coordinatorの依存
 * @param input 録る予約と、受信・保存先
 * @param control 受信を中断する制御
 * @returns 録った結果。止められた（取り消し、coordinatorの停止）ときはnull
 */
async function run(
  deps: Deps,
  input: SelfRecordInput,
  control: AbortController,
): Promise<SelfRecordOutcome | null> {
  const { signal } = control;
  const { reservation } = input;
  // 止められたか（取り消し、coordinatorの停止）、番組の終わりで止めたか。待ちのあとで読み直す
  const stopped = (): 'ended' | 'stopped' | null =>
    !signal.aborted ? null : signal.reason === ENDED ? 'ended' : 'stopped';
  await abortableSleep(
    reservation.startAt.getTime() - START_MARGIN_MS - deps.now().getTime(),
    signal,
  );
  if (stopped() !== null) return null;
  const state: { started?: Promise<void> } = {};
  const watch = stopAtProgramEnd(deps, reservation, control);
  try {
    await downloadToFile(
      input.url,
      input.dest,
      signal,
      () => {
        state.started ??= input.onStarted(deps.now());
      },
      input.headers,
    );
  } catch (error) {
    if (stopped() === null) {
      deps.log.warn(
        { reservationId: reservation.id, reason: error instanceof Error ? error.message : error },
        '自分で録っている予約の受信が切れた',
      );
    }
  }
  const how = stopped();
  control.abort();
  await watch;
  await state.started;
  if (how === 'stopped') return null;
  if (state.started === undefined) return 'failed-open';
  // 止めていないのに終わったのは、相手が閉じた（チューナーを奪われた、Bの再起動）
  return how === 'ended' ? 'ended' : 'broken';
}

/**
 * 自分で録り始める（もう録っていれば何もしない）。開始の少し前まで待ってから受信を始める。
 *
 * @param deps coordinatorの依存
 * @param input 録る予約と、受信・保存先
 */
export function startSelfRecording(deps: Deps, input: SelfRecordInput): void {
  const id = input.reservation.id;
  if (active.has(id)) return;
  const control = new AbortController();
  const done = (async () => {
    try {
      const outcome = await run(deps, input, control);
      if (outcome !== null) await input.onDone(outcome);
    } catch (error) {
      deps.log.error({ err: error, reservationId: id }, '自分で録った予約を片づけられなかった');
    } finally {
      active.delete(id);
    }
  })();
  active.set(id, { control, done });
}

/**
 * 受信を止めて、止まるまで待つ（結果は取り込まない）。IDを省くと、録っているものすべて。
 *
 * @param reservationId 止める予約のID。省くとすべて
 */
export async function stopSelfRecording(reservationId?: number): Promise<void> {
  const targets = [...active].filter(([id]) => reservationId === undefined || id === reservationId);
  for (const [, target] of targets) target.control.abort();
  await Promise.all(targets.map(([, target]) => target.done));
}

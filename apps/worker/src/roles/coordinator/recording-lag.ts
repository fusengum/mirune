/**
 * 全録の書き込みの遅れの見張り（healthの1分ごとの確認から呼ぶ）。
 *
 * DR（放送画質）を保存先へ残すコピーは、全録と同じディスクを読み書きする。全録の書き込みが遅れると、受信したデータを
 * 捨てて録画が欠ける。全録中の局ごとに、録画中の記録の終わり（開始＋長さ。チャンクごとに伸び、平常は今から20秒ほど前）と
 * 今の時刻の差を見て、{@link LAG_THRESHOLD_MS}を超える局が{@link LAG_STRIKES}回続いたら「遅れている」とする。
 *
 * - 遅れている間は、Redisの印（`mirune:store-copy:hold`、5分の期限。見ている間は張り直す）を立てる。encoderは印がある間、
 *   新しいコピーを始めず、コピー中のものは読み書きを止めて待つ（`jobs/keep-copy.ts`）。
 * - 遅れが{@link LAG_NOTIFY_AFTER_MS}続いたら`recording_lag`で通知する（続く間は30分に1回）。
 * - 遅れ始め・追いついたの変わり目を、全録の出来事（`recording_events`）に残す。
 *
 * 読めないとき（mirakc AのAPIが応えない）は何もしない（止まりの見張りが知らせる）。録画していない局は数えない。
 *
 * @see docs/design/dr-store.md §2.3
 * @module
 */
import { eq } from 'drizzle-orm';
import { channels } from '@mirune/shared/db';
import { recorderName } from '@mirune/shared/mirakc';
import { redisKeys } from '@mirune/shared/queue';
import type { Deps } from './deps';
import { GAP_RESET_MS, MINUTE_MS, STATE_TTL_SECONDS } from './health-common';
import { raiseNotification } from './notify';
import { recordingLagMessage } from './notify-messages';
import { recordEvent } from './recording-events';

/** 記録の終わりと今の時刻の差がこれを超えたら、遅れの1回に数える。平常はチャンクの伸び（約19秒）ぶんの差がある */
export const LAG_THRESHOLD_MS = 90_000;
/** 遅れがこの回数（1分ごと）続いたら「遅れている」とする */
export const LAG_STRIKES = 2;
/** 遅れがこの長さ続いたら通知する */
export const LAG_NOTIFY_AFTER_MS = 10 * MINUTE_MS;
/** コピーを止める印の期限（秒）。見ている間は1分ごとに張り直す。見張りが止まっても、コピーが止まりきりにならない */
export const HOLD_TTL_SECONDS = 5 * 60;

/** 遅れの見張りの状態（Redisに持つ） */
export interface LagState {
  /** 局（recorderの名前）ごとの、続けて遅れた回数 */
  strikes: Record<string, number>;
  /** 遅れている（どこかの局が{@link LAG_STRIKES}回続いた）と最初に決めた時刻（UNIXミリ秒）。遅れていなければnull */
  since: number | null;
  /** 前回の確認の時刻（UNIXミリ秒） */
  checkedAt: number;
}

/** {@link stepLag}の結果 */
export interface LagStep {
  /** 次の状態 */
  next: LagState;
  /** 遅れている局（recorderの名前）。空なら遅れていない */
  lagging: string[];
  /** 今回から遅れていると決めた局 */
  started: string[];
  /** 今回、遅れが解けた局 */
  caughtUp: string[];
  /** 通知する時間に達しているか */
  notify: boolean;
}

/**
 * 1回の確認の結果から、遅れの状態を進める（純粋な関数）。
 *
 * @param prev 前回の状態。なければnull
 * @param lags 録画中の局（recorderの名前）ごとの、記録の終わりと今の時刻の差（ミリ秒）
 * @param nowMs 今の時刻（UNIXミリ秒）
 * @returns 次の状態と、変わり目
 */
export function stepLag(
  prev: LagState | null,
  lags: ReadonlyMap<string, number>,
  nowMs: number,
): LagStep {
  // 前回の確認から長く空いていたら、続けて遅れた回数を数え直す（見ていない間のことは分からない）
  const fresh = prev === null || nowMs - prev.checkedAt > GAP_RESET_MS;
  const before = fresh ? {} : prev.strikes;
  const strikes: Record<string, number> = {};
  for (const [recorder, lag] of lags) {
    if (lag > LAG_THRESHOLD_MS) strikes[recorder] = (before[recorder] ?? 0) + 1;
  }
  const confirmed = (record: Record<string, number>) =>
    Object.keys(record).filter((recorder) => (record[recorder] ?? 0) >= LAG_STRIKES);
  const lagging = confirmed(strikes).sort();
  const was = new Set(confirmed(prev?.strikes ?? {}));
  const now = new Set(lagging);
  const since =
    lagging.length === 0 ? null : prev === null || fresh ? nowMs : (prev.since ?? nowMs);
  return {
    next: { strikes, since, checkedAt: nowMs },
    lagging,
    started: lagging.filter((recorder) => !was.has(recorder)),
    caughtUp: [...was].filter((recorder) => !now.has(recorder)).sort(),
    notify: since !== null && nowMs - since >= LAG_NOTIFY_AFTER_MS,
  };
}

/** {@link checkRecordingLag}の結果 */
export interface RecordingLagSummary {
  /** 遅れている局の数 */
  lagging: number;
  /** `recording_lag`を通知した */
  notified: boolean;
}

/**
 * 全録の書き込みの遅れを確かめ、遅れている間はコピーを止める印を張り、続けば通知する。
 *
 * @param deps coordinatorの依存
 * @returns 遅れている局の数と、通知したか
 */
export async function checkRecordingLag(deps: Deps): Promise<RecordingLagSummary> {
  const { client, db, redis, log } = deps;
  const summary: RecordingLagSummary = { lagging: 0, notified: false };
  let recorders;
  try {
    recorders = await client.getTimeshiftRecorders();
  } catch {
    return summary; // 読めないことは、止まりの見張りが知らせる
  }
  const nowMs = deps.now().getTime();
  const enabled = await db
    .select({ id: channels.mirakcServiceId, name: channels.name })
    .from(channels)
    .where(eq(channels.timeshiftEnabled, true));
  const names = new Map(enabled.map((row) => [recorderName(row.id), row.name]));
  const lags = new Map<string, number>();
  // recorderのendTimeは録画中の記録の始まり（直前の記録の終わり）で、書き込みにつれて伸びないので使わない
  const watched = recorders.filter(
    (recorder) =>
      recorder.recording && recorder.currentRecordId !== null && names.has(recorder.name),
  );
  await Promise.all(
    watched.map(async (recorder) => {
      if (recorder.currentRecordId === null) return;
      const record = await client
        .getRecord(recorder.name, recorder.currentRecordId)
        .catch(() => null);
      if (!record?.recording) return; // 記録の切り替わりの間は次の回に見る
      lags.set(recorder.name, nowMs - (record.startTime + record.duration));
    }),
  );

  const raw = await redis.get(redisKeys.healthRecordingLag);
  const prev = raw === null ? null : (JSON.parse(raw) as LagState);
  const step = stepLag(prev, lags, nowMs);
  summary.lagging = step.lagging.length;

  if (step.lagging.length > 0) {
    await redis.set(redisKeys.storeCopyHold, '1', 'EX', HOLD_TTL_SECONDS);
  }
  for (const recorder of step.started) {
    await recordEvent(deps, {
      kind: 'recording_lagging',
      recorder,
      payload: { lagMs: lags.get(recorder) ?? null },
    });
    log.warn(
      { recorder, lagMs: lags.get(recorder) },
      '全録の書き込みが遅れている。DRを残すコピーを止める',
    );
  }
  for (const recorder of step.caughtUp) {
    await recordEvent(deps, { kind: 'recording_caught_up', recorder });
    log.info({ recorder }, '全録の書き込みが追いついた');
  }
  if (step.notify && step.next.since !== null) {
    const result = await raiseNotification(deps, {
      kind: 'recording_lag',
      severity: 'warning',
      message: recordingLagMessage(step.lagging.map((recorder) => names.get(recorder) ?? recorder)),
      payload: {
        recorders: step.lagging,
        since: step.next.since,
        lagMs: Object.fromEntries(step.lagging.map((recorder) => [recorder, lags.get(recorder)])),
      },
      // 遅れの1回ごとにキーを変える。続く間は同じキーで、30分に1回だけ出る
      dedupeKey: `recording_lag:${step.next.since}`,
    });
    summary.notified = result === 'queued';
  }
  await redis.set(redisKeys.healthRecordingLag, JSON.stringify(step.next), 'EX', STATE_TTL_SECONDS);
  return summary;
}

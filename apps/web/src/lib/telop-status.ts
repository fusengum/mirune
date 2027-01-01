/**
 * 設定「テロップの読み取り」の状況の読み出し。作りは文字起こし（transcript-status.ts）と同じ。
 *
 * webはasrに聞かない。encoderがRedisに置いた状態（キー`mirune:worker:<名前>:telop`）と、coordinatorが置いた待ちの数、
 * DBの`recording_telops`を読むだけ。Redisを読めなくても設定とDBの数は返す（`readable: false`）。
 * 画面の最初の描画と、取り直しのAPI（/api/status/telops）が同じものを使う。
 *
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
import { asc, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  type Database,
  channels,
  listTelopCandidates,
  needsTelop,
  programMedia,
  programs,
  readTelopSettings,
  recordingTelops,
  recordings,
  workers,
} from '@mirune/shared/db';
import { isTelopTarget, parseProgramGenres, workerLabel } from '@mirune/shared/domain';
import { readTelopStatuses, redisKeys, telopBacklogSchema } from '@mirune/shared/queue';
import { isPlayableBroadcastRow, isPlayableConverted } from './program-timeline';
import type {
  TelopCurrent,
  TelopDoneRow,
  TelopFailure,
  TelopLine,
  TelopRow,
  TelopStatus,
  TelopWorker,
} from './telop-status-wire';
import {
  TRANSCRIPT_FAILURE_LIMIT,
  TRANSCRIPT_WAITING_SHOWN,
  jstDayStart,
} from './transcript-status';
import { TRANSCRIPT_RECENT_FIRST, runningPercent } from './transcript-status-wire';

/** Redisが落ちているとき、つながるまで返らないのを避ける */
const REDIS_TIMEOUT_MS = 2_000;

type RedisReader = Parameters<typeof readTelopStatuses>[0];

/**
 * 処理にタイムアウトを付ける
 *
 * @param work 待つ処理
 * @returns `work`の結果
 * @throws タイムアウトを過ぎたとき
 */
async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Redisが応えない'));
    }, REDIS_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Redisからマシンの状態と待ちの数を読む
 *
 * @param redis Redisの読み取り用の操作
 * @returns マシンごとの状態と、待ちの数（壊れた値・未設定は`null`）
 */
async function readRedis(redis: RedisReader) {
  const [statuses, rawBacklog] = await Promise.all([
    readTelopStatuses(redis),
    redis.get(redisKeys.telopsBacklog),
  ]);
  let backlog: number | null = null;
  if (rawBacklog !== null) {
    try {
      const parsed = telopBacklogSchema.safeParse(JSON.parse(rawBacklog));
      if (parsed.success) backlog = parsed.data.count;
    } catch {
      // 壊れた値は、数えていないものとして扱う
    }
  }
  return { statuses, backlog };
}

const t = recordingTelops;

/**
 * 録画の番号から、番組名・局・放送の日時・長さを引く（行の表示に使う）
 *
 * @param db DB
 * @param ids 録画の番号
 * @returns 録画ごとの番組名・局名・放送開始・長さ
 */
const programsOf = (db: Database, ids: readonly number[]) =>
  ids.length === 0
    ? Promise.resolve([])
    : db
        .select({
          recordingId: recordings.id,
          programName: programs.name,
          channelName: channels.name,
          startAt: programs.startAt,
          durationMs: programs.durationMs,
        })
        .from(recordings)
        .innerJoin(programs, eq(programs.id, recordings.programId))
        .innerJoin(channels, eq(channels.id, programs.channelId))
        .where(inArray(recordings.id, [...ids]));

/**
 * 状況をまとめて読む
 *
 * @param db DB
 * @param redis Redisの読み取り用の操作
 * @param now 現在時刻（今日の集計の起点に使う）
 * @param recentLimit 最近完了した番組の件数
 * @returns 状況
 * @throws DBを読めないとき（画面は読み込みの失敗として扱う）
 */
export async function loadTelopStatus(
  db: Database,
  redis: RedisReader,
  now: Date = new Date(),
  recentLimit: number = TRANSCRIPT_RECENT_FIRST,
): Promise<TelopStatus> {
  const settings = await readTelopSettings(db);
  const fromRedis = await withTimeout(readRedis(redis)).catch(() => null);
  const finished = inArray(t.status, ['done', 'none']);

  const dayStart = jstDayStart(now).toISOString();
  const [workerRows, [counts], failureRows, recentRows, candidates] = await Promise.all([
    db.select().from(workers).orderBy(asc(workers.id)),
    db
      .select({
        done: sql<number>`(count(*) filter (where ${t.status} in ('done', 'none')))::int`,
        todayCount: sql<number>`(count(*) filter (where ${t.status} in ('done', 'none') and ${t.updatedAt} >= ${dayStart}::timestamptz))::int`,
        todayDurationMs: sql<string>`coalesce(sum(${t.durationMs}) filter (where ${t.status} in ('done', 'none') and ${t.updatedAt} >= ${dayStart}::timestamptz), 0)`,
        failed: sql<number>`(count(*) filter (where ${t.status} = 'failed'))::int`,
      })
      .from(t),
    db
      .select({
        recordingId: t.recordingId,
        error: t.error,
        programName: programs.name,
        channelName: channels.name,
        startAt: programs.startAt,
        durationMs: programs.durationMs,
      })
      .from(t)
      .innerJoin(recordings, eq(recordings.id, t.recordingId))
      .innerJoin(programs, eq(programs.id, recordings.programId))
      .innerJoin(channels, eq(channels.id, programs.channelId))
      .where(eq(t.status, 'failed'))
      .orderBy(desc(programs.startAt), desc(t.recordingId))
      .limit(TRANSCRIPT_FAILURE_LIMIT),
    db
      .select({
        recordingId: t.recordingId,
        lineCount: t.lineCount,
        programName: programs.name,
        channelName: channels.name,
        startAt: programs.startAt,
        durationMs: programs.durationMs,
      })
      .from(t)
      .innerJoin(recordings, eq(recordings.id, t.recordingId))
      .innerJoin(programs, eq(programs.id, recordings.programId))
      .innerJoin(channels, eq(channels.id, programs.channelId))
      .where(finished)
      .orderBy(desc(t.updatedAt), desc(t.recordingId))
      .limit(recentLimit + 1),
    settings.enabled ? listTelopCandidates(db) : Promise.resolve([]),
  ]);

  // 今読んでいる録画の番組名（キーのcurrentは録画の番号のみ）
  const statuses = fromRedis?.statuses ?? [];
  const currentIds = statuses.flatMap(({ status }) =>
    status.current === null ? [] : [status.current.recordingId],
  );
  const currentRows = await programsOf(db, currentIds);

  // 次に読み取る順（積む順と同じ問い合わせ）。いま読んでいる録画は待ちに数えない
  const runningIds = new Set(currentIds);
  const waitingRows = candidates.filter(
    (row) =>
      !runningIds.has(row.recordingId) &&
      needsTelop(row) &&
      isTelopTarget(parseProgramGenres(row.genres), settings.genres),
  );
  const shownWaiting = waitingRows.slice(0, TRANSCRIPT_WAITING_SHOWN);
  const waitingNameOf = new Map(
    (
      await programsOf(
        db,
        shownWaiting.map((r) => r.recordingId),
      )
    ).map((r) => [r.recordingId, r]),
  );
  const waiting: TelopRow[] = shownWaiting.flatMap((row) => {
    const name = waitingNameOf.get(row.recordingId);
    return name === undefined
      ? []
      : [
          {
            recordingId: row.recordingId,
            programName: name.programName,
            channelName: name.channelName,
            startAt: name.startAt.toISOString(),
            programDurationMs: name.durationMs,
            // 候補は読めるファイルのある実体なので、そのまま再生できる
            playMediaId: row.id,
          },
        ];
  });

  // 完了した番組と、今読んでいる番組の、再生できる実体（変換済みが先、なければ放送画質）
  const shownRecent = recentRows.slice(0, recentLimit);
  const playIds = [...shownRecent.map((r) => r.recordingId), ...currentIds];
  const playRows =
    playIds.length === 0
      ? []
      : await db.select().from(programMedia).where(inArray(programMedia.recordingId, playIds));
  const playOf = (recordingId: number): number | null => {
    const mine = playRows.filter((m) => m.recordingId === recordingId);
    return (mine.find(isPlayableConverted) ?? mine.find(isPlayableBroadcastRow))?.id ?? null;
  };
  const recent: TelopDoneRow[] = shownRecent.map((row) => ({
    recordingId: row.recordingId,
    programName: row.programName,
    channelName: row.channelName,
    startAt: row.startAt.toISOString(),
    programDurationMs: row.durationMs,
    playMediaId: playOf(row.recordingId),
    lineCount: row.lineCount,
  }));

  const labels = new Map(
    workerRows.map((w, index) => [w.name, { row: w, label: workerLabel(w, index) }]),
  );
  const workerStatuses: TelopWorker[] = statuses.map(({ worker, status }) => {
    const known = labels.get(worker);
    const window =
      known?.row.encodeWindowStart != null && known.row.encodeWindowEnd != null
        ? { start: known.row.encodeWindowStart, end: known.row.encodeWindowEnd }
        : null;
    let current: TelopCurrent | null = null;
    if (status.current !== null) {
      const program = currentRows.find((r) => r.recordingId === status.current?.recordingId);
      if (program !== undefined) {
        current = {
          recordingId: status.current.recordingId,
          playMediaId: playOf(status.current.recordingId),
          programName: program.programName,
          channelName: program.channelName,
          startAt: program.startAt.toISOString(),
          programDurationMs: program.durationMs,
          doneMs: status.current.doneMs,
          totalMs: status.current.totalMs,
        };
      }
    }
    return {
      label: known?.label ?? worker,
      state: status.state,
      provider: status.provider,
      error: status.error,
      blocked: status.blocked,
      window,
      current,
    };
  });

  const failures: TelopFailure[] = failureRows.map((row) => ({
    recordingId: row.recordingId,
    programName: row.programName,
    channelName: row.channelName,
    startAt: row.startAt.toISOString(),
    programDurationMs: row.durationMs,
    error: row.error,
  }));

  return {
    readable: fromRedis !== null,
    settings,
    workers: workerStatuses,
    backlog: fromRedis?.backlog ?? null,
    doneTotal: counts?.done ?? 0,
    today: {
      count: counts?.todayCount ?? 0,
      durationMs: Number(counts?.todayDurationMs ?? 0),
    },
    failedCount: counts?.failed ?? 0,
    failures,
    waiting,
    waitingMore: Math.max(0, waitingRows.length - waiting.length),
    recent,
    recentMore: recentRows.length > recentLimit,
    generatedAt: now.toISOString(),
  };
}

/**
 * 「処理の状況」の1行（待ちの数と、今読んでいるマシンの数）を読む
 *
 * @param redis Redisの読み取り用の操作
 * @returns 1行ぶんの値。Redisを読めなければ`readable: false`
 */
export async function loadTelopLine(redis: RedisReader): Promise<TelopLine> {
  const read = await withTimeout(readRedis(redis)).catch(() => null);
  if (read === null) return { visible: true, readable: false, waiting: 0, running: 0 };
  const added = read.statuses.filter(({ status }) => status.state !== 'absent');
  return {
    // 状態のキーがない（workerが止まっている）、またはテロップの読み取りを追加していないときは、隠す
    visible: added.length > 0,
    readable: true,
    waiting: read.backlog ?? 0,
    running: added.filter(({ status }) => status.current !== null).length,
    current: added.flatMap(({ status }) =>
      status.current === null
        ? []
        : [{ recordingId: status.current.recordingId, percent: runningPercent(status.current) }],
    ),
  };
}

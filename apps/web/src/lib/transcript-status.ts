/**
 * 設定「音声の文字起こし」の状況の読み出し。
 *
 * webはasrに聞かない。encoderがasrから聞いてRedisに置いた状態（キー`mirune:worker:<名前>:asr`）と、coordinatorが置いた
 * 待ちの数、DBの`recording_transcripts`を読むだけ。Redisを読めなくても設定とDBの数は返す（`readable: false`）。
 * 画面の最初の描画と、取り直しのAPI（/api/status/transcripts）が同じものを使う。
 *
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
import { asc, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  type Database,
  channels,
  listTranscriptCandidates,
  needsTranscribe,
  programMedia,
  programs,
  readTranscriptSettings,
  recordingTranscripts,
  recordings,
  workers,
} from '@mirune/shared/db';
import {
  isTranscriptTarget,
  parseProgramGenres,
  startOfJstDay,
  workerLabel,
} from '@mirune/shared/domain';
import { readAsrStatuses, redisKeys, transcriptBacklogSchema } from '@mirune/shared/queue';
import { isPlayableBroadcastRow, isPlayableConverted } from './program-timeline';
import {
  TRANSCRIPT_RECENT_FIRST,
  type TranscriptCurrent,
  type TranscriptDoneRow,
  type TranscriptFailure,
  type TranscriptLine,
  type TranscriptRow,
  type TranscriptStatus,
  type TranscriptWorker,
  runningPercent,
} from './transcript-status-wire';

/** 失敗した番組の一覧に出す上限 */
export const TRANSCRIPT_FAILURE_LIMIT = 20;

/** 待ちの一覧に出す件数 */
export const TRANSCRIPT_WAITING_SHOWN = 3;
/** 最近完了した番組の件数で要求できる上限 */
export const TRANSCRIPT_RECENT_MAX = 500;

/** Redisが落ちているとき、つながるまで返らないのを避ける時間（ミリ秒） */
const REDIS_TIMEOUT_MS = 2_000;

/** 日本時間の今日の0時 */
export const jstDayStart = startOfJstDay;

/** 読みに使うRedisの操作（ioredisのscanとget。webはioredisを直接は持たない） */
type RedisReader = Parameters<typeof readAsrStatuses>[0];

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
    readAsrStatuses(redis),
    redis.get(redisKeys.transcriptsBacklog),
  ]);
  let backlog: number | null = null;
  if (rawBacklog !== null) {
    try {
      const parsed = transcriptBacklogSchema.safeParse(JSON.parse(rawBacklog));
      if (parsed.success) backlog = parsed.data.count;
    } catch {
      // 壊れた値は、数えていないものとして扱う
    }
  }
  return { statuses, backlog };
}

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
export async function loadTranscriptStatus(
  db: Database,
  redis: RedisReader,
  now: Date = new Date(),
  recentLimit: number = TRANSCRIPT_RECENT_FIRST,
): Promise<TranscriptStatus> {
  const settings = await readTranscriptSettings(db);
  const fromRedis = await withTimeout(readRedis(redis)).catch(() => null);

  const dayStart = jstDayStart(now).toISOString();
  const [workerRows, [counts], failureRows] = await Promise.all([
    db.select().from(workers).orderBy(asc(workers.id)),
    db
      .select({
        done: sql<number>`(count(*) filter (where ${recordingTranscripts.status} = 'done'))::int`,
        todayCount: sql<number>`(count(*) filter (where ${recordingTranscripts.status} = 'done' and ${recordingTranscripts.updatedAt} >= ${dayStart}::timestamptz))::int`,
        todayDurationMs: sql<string>`coalesce(sum(${recordingTranscripts.durationMs}) filter (where ${recordingTranscripts.status} = 'done' and ${recordingTranscripts.updatedAt} >= ${dayStart}::timestamptz), 0)`,
        failed: sql<number>`(count(*) filter (where ${recordingTranscripts.status} = 'failed'))::int`,
      })
      .from(recordingTranscripts),
    db
      .select({
        recordingId: recordingTranscripts.recordingId,
        error: recordingTranscripts.error,
        programName: programs.name,
        channelName: channels.name,
        startAt: programs.startAt,
        durationMs: programs.durationMs,
      })
      .from(recordingTranscripts)
      .innerJoin(recordings, eq(recordings.id, recordingTranscripts.recordingId))
      .innerJoin(programs, eq(programs.id, recordings.programId))
      .innerJoin(channels, eq(channels.id, programs.channelId))
      .where(eq(recordingTranscripts.status, 'failed'))
      .orderBy(desc(programs.startAt), desc(recordingTranscripts.recordingId))
      .limit(TRANSCRIPT_FAILURE_LIMIT),
  ]);

  const [recentRows, waitingAll] = await Promise.all([
    db
      .select({
        recordingId: recordingTranscripts.recordingId,
        lineCount: recordingTranscripts.lineCount,
        programName: programs.name,
        channelName: channels.name,
        startAt: programs.startAt,
        durationMs: programs.durationMs,
      })
      .from(recordingTranscripts)
      .innerJoin(recordings, eq(recordings.id, recordingTranscripts.recordingId))
      .innerJoin(programs, eq(programs.id, recordings.programId))
      .innerJoin(channels, eq(channels.id, programs.channelId))
      .where(inArray(recordingTranscripts.status, ['done', 'none']))
      .orderBy(desc(recordingTranscripts.updatedAt), desc(recordingTranscripts.recordingId))
      .limit(recentLimit + 1),
    settings.enabled ? listTranscriptCandidates(db) : Promise.resolve([]),
  ]);

  // 今起こしている録画の番組名（キーのcurrentは録画の番号のみ）
  const statuses = fromRedis?.statuses ?? [];
  const currentIds = statuses.flatMap(({ status }) =>
    status.current === null ? [] : [status.current.recordingId],
  );
  const currentRows =
    currentIds.length === 0
      ? []
      : await db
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
          .where(inArray(recordings.id, currentIds));

  // 次に文字起こしする順（積む順と同じ問い合わせ）。いま起こしている録画は待ちに数えない
  const runningIds = new Set(currentIds);
  const waitingRows = waitingAll.filter(
    (row) =>
      !runningIds.has(row.recordingId) &&
      needsTranscribe(row) &&
      isTranscriptTarget(parseProgramGenres(row.genres), settings.genres),
  );
  const shownWaiting = waitingRows.slice(0, TRANSCRIPT_WAITING_SHOWN);
  const waitingNames =
    shownWaiting.length === 0
      ? []
      : await db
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
          .where(
            inArray(
              recordings.id,
              shownWaiting.map((r) => r.recordingId),
            ),
          );
  const waitingNameOf = new Map(waitingNames.map((r) => [r.recordingId, r]));
  const waiting: TranscriptRow[] = shownWaiting.flatMap((row) => {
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

  // 完了した番組と、今起こしている番組の、再生できる実体（変換済みが先、なければ放送画質）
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
  const recent: TranscriptDoneRow[] = shownRecent.map((row) => ({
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
  const workerStatuses: TranscriptWorker[] = statuses.map(({ worker, status }) => {
    const known = labels.get(worker);
    const window =
      known?.row.encodeWindowStart != null && known.row.encodeWindowEnd != null
        ? { start: known.row.encodeWindowStart, end: known.row.encodeWindowEnd }
        : null;
    let current: TranscriptCurrent | null = null;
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
      configured: status.configured,
      state: status.state,
      device: status.device,
      download: status.download,
      error: status.error,
      blocked: status.blocked,
      window,
      nvidia: known?.row.flavor === 'nvidia',
      current,
    };
  });

  const failures: TranscriptFailure[] = failureRows.map((row) => ({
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
 * 「処理の状況」の1行（待ちの数と、今起こしているマシンの数）を読む
 *
 * @param redis Redisの読み取り用の操作
 * @returns 1行ぶんの値。Redisを読めなければ`readable: false`
 */
export async function loadTranscriptLine(redis: RedisReader): Promise<TranscriptLine> {
  const read = await withTimeout(readRedis(redis)).catch(() => null);
  if (read === null) return { visible: true, readable: false, waiting: 0, running: 0 };
  const added = read.statuses.filter(
    ({ status }) => status.configured && status.state !== 'absent',
  );
  return {
    // 状態のキーがない（workerが止まっている）ときは、足していない扱いで隠す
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

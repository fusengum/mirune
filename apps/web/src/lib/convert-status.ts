/**
 * 設定画面「処理の状況」の変換の区画。
 *
 * いま変換している番組とその進み、変換待ちの数と先頭の何本か、最近完了した変換、失敗した数を読む。
 * 進み具合はencoderが5秒おきに書いた値をcoordinatorが`jobs.metrics`にコピーしたもの
 * （`{ progress: { percent, etaSec, at, redecoding? } }`。coordinatorのjobs-mirror.ts）。
 *
 * @see docs/design/settings.md §12
 * @module
 */
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  type Database,
  channels,
  jobs,
  keeps,
  programMedia,
  programs,
  workers,
} from '@mirune/shared/db';
import { isUrgentPriority, jstHourOf } from '@mirune/shared/domain';
import { listCancelledConverts, type CancelledConvert } from './convert-cancel';
import { listConvertFailures } from './convert-failures';
import { isWorkerAlive } from './encode-plan';
import { workerLabel } from './host-label';
import { CONVERTING } from './media-states';

/** 変換待ちの先頭として出す数 */
export const QUEUE_PREVIEW_LIMIT = 5;
/** 最近完了した変換として出す数 */
export const RECENT_LIMIT = 5;

/** 変換の段階。切り出し・変換・確認 */
export type ConvertStage = 'extracting' | 'encoding' | 'verifying';

/** 変換の対象の番組 */
export interface ConvertProgram {
  /** 変換の行（`program_media`）のID */
  mediaId: number;
  /** 番組名 */
  programName: string;
  /** 局の名前 */
  channelName: string;
  /** 番組の開始時刻 */
  startAt: Date;
  /** 番組の長さ（ミリ秒）。分からなければnull */
  durationMs: number | null;
}

/** 取り消せる変換（変換中、変換待ち） */
export interface CancellableConvert extends ConvertProgram {
  /** 同じ記録のDR（放送画質）が上書きされる見込みの時刻。取り消しの確認に添える。DRがない・分からなければnull */
  overwriteAt: Date | null;
  /** 残した番組（取り消しの確認に添える） */
  kept: boolean;
}

/** いま変換している番組 */
export interface ActiveConvert extends CancellableConvert {
  /** 変換の段階 */
  stage: ConvertStage;
  /** 0〜100。切り出し（extracting。100は切り出しが済んで元の映像を確かめている間）と変換（encoding）の間のみ。求められなければnull */
  percent: number | null;
  /** 残りの目安（秒）。求められなければnull */
  etaSec: number | null;
  /** 暗号のまま録られた録画を解き直している間のみtrue（`stage`は`extracting`） */
  redecoding?: true;
  /** 変換しているマシンの呼び名。変換マシンが1台のときは出さない */
  machine: string | null;
}

/** 変換待ちの番組 */
export interface QueuedConvert extends CancellableConvert {
  /** DR（放送画質）がまもなく上書きされる番組、または残した番組（時間帯に関係なく先に変換する） */
  urgent: boolean;
}

/** 最近完了した変換 */
export interface RecentConvert extends ConvertProgram {
  /** 完了した時刻 */
  finishedAt: Date;
  /** 変換にかかった時間（秒）。記録がなければnull */
  totalSeconds: number | null;
}

/** 変換を行うマシン */
export interface ConvertMachine {
  /** マシンの呼び名 */
  label: string;
  /** 心拍が新しく、変換の役割を持つ */
  available: boolean;
  /** 同時に変換できる本数 */
  concurrency: number;
  /** 変換を行う時間帯の始まり（日本時間の時）。時間帯を決めていなければnull */
  windowStart: number | null;
  /** 変換を行う時間帯の終わり（日本時間の時）。時間帯を決めていなければnull */
  windowEnd: number | null;
}

/** 「処理の状況」の変換の区画 */
export interface ConvertStatus {
  /** いま変換している番組 */
  active: ActiveConvert[];
  /** 変換待ちの数 */
  queuedCount: number;
  /** 変換待ちのうち、急ぎの数 */
  queuedUrgentCount: number;
  /** 変換待ちの先頭（最大{@link QUEUE_PREVIEW_LIMIT}本） */
  queuedTop: QueuedConvert[];
  /** 最近完了した変換（最大{@link RECENT_LIMIT}本） */
  recent: RecentConvert[];
  /** 取り消した変換のうち、DR（放送画質）が残っていて、変換を始め直せるもの */
  cancelled: CancelledConvert[];
  /** DR（放送画質）が残っている失敗の数（「全録の状態」の一覧と同じ数え方） */
  failedCount: number;
  /** 変換を行うマシン（役割に変換を持つもの） */
  machines: ConvertMachine[];
  /** 日本時間の時（0〜23） */
  hour: number;
  /** この状況を読んだ時刻 */
  generatedAt: Date;
}

/** `jobs.metrics`から読んだ進み具合 */
interface ProgressMetrics {
  /** 0〜100。求められなければnull */
  percent: number | null;
  /** 残りの目安（秒）。求められなければnull */
  etaSec: number | null;
  /** 暗号のまま録られた録画を解き直している間のみtrue */
  redecoding?: true;
}

/**
 * `jobs.metrics`から、変換中の進み具合を読む
 *
 * @param metrics `jobs.metrics`の値
 * @returns 進み具合。完了後の値（`stageSeconds`など）や空ならnull
 */
export function readProgress(metrics: unknown): ProgressMetrics | null {
  if (typeof metrics !== 'object' || metrics === null) return null;
  const progress = (metrics as { progress?: unknown }).progress;
  if (typeof progress !== 'object' || progress === null) return null;
  const { percent, etaSec, redecoding } = progress as {
    percent?: unknown;
    etaSec?: unknown;
    redecoding?: unknown;
  };
  return {
    percent: typeof percent === 'number' && Number.isFinite(percent) ? percent : null,
    etaSec: typeof etaSec === 'number' && Number.isFinite(etaSec) ? etaSec : null,
    ...(redecoding === true ? { redecoding: true as const } : {}),
  };
}

/**
 * 状態が変換の段階か判定する
 *
 * @param status `program_media.status`
 * @returns 変換の段階ならtrue
 */
function isStage(status: string): status is ConvertStage {
  return (CONVERTING as readonly string[]).includes(status);
}

/**
 * 「処理の状況」の変換の区画を読む
 *
 * @param db DBの接続
 * @param now 今の時刻
 * @returns 変換の区画
 */
export async function loadConvertStatus(
  db: Database,
  now: Date = new Date(),
): Promise<ConvertStatus> {
  // 番組の持つ変換のジョブ（jobs）の優先度。変換待ちの並びと「急ぎ」の判定に使う
  const priority = sql<
    number | null
  >`(select j.priority from jobs as j where j.media_id = ${programMedia.id} and j.kind = 'convert' and j.state in ('queued', 'active') order by j.created_at desc limit 1)`;
  const converted = and(eq(programMedia.kind, 'converted'), isNull(programMedia.deletedAt));
  // 取り消しの確認に添える、同じ記録のDR（放送画質）と、残した番組かどうか
  const dr = alias(programMedia, 'dr');
  const programColumns = {
    mediaId: programMedia.id,
    programName: programs.name,
    channelName: channels.name,
    startAt: programs.startAt,
    durationMs: programs.durationMs,
  };
  const cancelColumns = { overwriteAt: dr.estimatedOverwriteAt, kept: keeps.programId };
  const joinDr = and(eq(dr.kind, 'broadcast'), eq(programMedia.recordingId, dr.recordingId));

  const [activeRows, queuedRows, queuedCounts, recentRows, workerRows, failures, cancelled] =
    await Promise.all([
      db
        .select({ ...programColumns, ...cancelColumns, status: programMedia.status })
        .from(programMedia)
        .innerJoin(programs, eq(programMedia.programId, programs.id))
        .innerJoin(channels, eq(programs.channelId, channels.id))
        .leftJoin(dr, joinDr)
        .leftJoin(keeps, eq(keeps.programId, programs.id))
        .where(and(converted, inArray(programMedia.status, [...CONVERTING])))
        .orderBy(asc(programMedia.id)),
      db
        .select({ ...programColumns, ...cancelColumns, priority })
        .from(programMedia)
        .innerJoin(programs, eq(programMedia.programId, programs.id))
        .innerJoin(channels, eq(programs.channelId, channels.id))
        .leftJoin(dr, joinDr)
        .leftJoin(keeps, eq(keeps.programId, programs.id))
        .where(and(converted, eq(programMedia.status, 'queued')))
        .orderBy(sql`${priority} asc nulls last`, asc(programs.startAt), asc(programMedia.id))
        .limit(QUEUE_PREVIEW_LIMIT),
      db
        .select({
          total: sql<number>`count(*)::int`,
          // 優先度が小さいほど先。0は残した番組、1は上書きまで6時間未満（conversion.tsのcomputePriority）
          urgent: sql<number>`count(*) filter (where ${priority} <= 1)::int`,
        })
        .from(programMedia)
        .where(and(converted, eq(programMedia.status, 'queued'))),
      db
        .select({
          ...programColumns,
          finishedAt: jobs.finishedAt,
          totalSeconds: sql<string | null>`${jobs.metrics} ->> 'totalSeconds'`,
        })
        .from(jobs)
        .innerJoin(programMedia, eq(jobs.mediaId, programMedia.id))
        .innerJoin(programs, eq(programMedia.programId, programs.id))
        .innerJoin(channels, eq(programs.channelId, channels.id))
        .where(and(eq(jobs.kind, 'convert'), eq(jobs.state, 'completed')))
        .orderBy(desc(jobs.finishedAt))
        .limit(RECENT_LIMIT),
      db.select().from(workers).orderBy(asc(workers.id)),
      listConvertFailures(db),
      listCancelledConverts(db),
    ]);

  // 変換中の番組ごとの、いまのジョブ（進み具合と担当のマシン）
  const activeIds = activeRows.map((row) => row.mediaId);
  const jobRows =
    activeIds.length === 0
      ? []
      : await db
          .select({ mediaId: jobs.mediaId, workerId: jobs.workerId, metrics: jobs.metrics })
          .from(jobs)
          .where(
            and(
              eq(jobs.kind, 'convert'),
              inArray(jobs.mediaId, activeIds),
              inArray(jobs.state, ['queued', 'active']),
            ),
          )
          .orderBy(asc(jobs.createdAt));
  const jobByMedia = new Map(jobRows.map((row) => [row.mediaId, row]));

  // 変換マシンの呼び名は設定の「変換」の画面と同じ番号の振り方（workersの並び順）
  const labels = new Map(workerRows.map((w, index) => [w.id, workerLabel(w, index)]));
  const encoders = workerRows.filter((w) => w.roles.includes('encoder'));
  const showMachine = encoders.length > 1;

  const active: ActiveConvert[] = activeRows.flatMap((row) => {
    if (!isStage(row.status)) return [];
    const job = jobByMedia.get(row.mediaId);
    // 切り出し（取り出し）と変換は割合を持つ。確認の段は短いので持たない
    const progress = row.status === 'verifying' ? null : readProgress(job?.metrics);
    const machine =
      job?.workerId === null || job?.workerId === undefined ? null : labels.get(job.workerId);
    return [
      {
        mediaId: row.mediaId,
        programName: row.programName,
        channelName: row.channelName,
        startAt: row.startAt,
        durationMs: row.durationMs,
        overwriteAt: row.overwriteAt,
        kept: row.kept !== null,
        stage: row.status,
        percent: progress?.percent ?? null,
        etaSec: progress?.etaSec ?? null,
        ...(row.status === 'extracting' && progress?.redecoding === true
          ? { redecoding: true as const }
          : {}),
        machine: showMachine ? (machine ?? null) : null,
      },
    ];
  });

  return {
    active,
    queuedCount: queuedCounts[0]?.total ?? 0,
    queuedUrgentCount: queuedCounts[0]?.urgent ?? 0,
    queuedTop: queuedRows.map(({ priority: p, kept, ...row }) => ({
      ...row,
      kept: kept !== null,
      urgent: p !== null && isUrgentPriority(p),
    })),
    recent: recentRows.flatMap(({ finishedAt, totalSeconds, ...row }) =>
      finishedAt === null
        ? []
        : [
            {
              ...row,
              finishedAt,
              totalSeconds: totalSeconds === null ? null : Number(totalSeconds),
            },
          ],
    ),
    cancelled,
    // DRを保存先に残せた失敗は数えない（一覧には出る）
    failedCount: failures.filter((f) => f.fallback !== 'kept').length,
    machines: encoders.map((w) => ({
      label: labels.get(w.id) ?? '',
      available: isWorkerAlive(w, now),
      concurrency: w.concurrency,
      windowStart: w.encodeWindowStart,
      windowEnd: w.encodeWindowEnd,
    })),
    hour: jstHourOf(now),
    generatedAt: now,
  };
}

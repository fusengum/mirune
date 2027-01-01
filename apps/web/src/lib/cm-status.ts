/**
 * 「処理の状況」のCMスキップの区画。
 *
 * ロゴの解析（cm-logoキュー）と、番組ごとにCMの位置を調べる処理（cm-detectキュー）の、実行中のジョブ・待ちの数・
 * 最近7日間に位置が分からなかった番組・始めない理由の材料を集める。実行中のジョブと進み具合はキュー（Redis）にしかないので、
 * cm-queue.tsで読んだものとDBを合わせる。`cm_analyses`のrunningは使っていない（encoderはDBに書かない）ので、
 * 調べている番組はqueuedのまま数えられている。
 *
 * @see docs/design/settings.md §12.4
 * @module
 */
import { and, asc, desc, eq, inArray, isNotNull, notInArray, or, sql } from 'drizzle-orm';
import {
  type Database,
  channels,
  cmAnalyses,
  cmLogos,
  programs,
  recordings,
  workers,
} from '@mirune/shared/db';
import { CM_COPY_UNREADABLE_ERROR, jstHourOf } from '@mirune/shared/domain';
import type { CmQueueSnapshot } from './cm-queue';
import { isWorkerAlive } from './encode-plan';
import { workerLabel } from './host-label';

/** 位置が分からなかった番組として数える期間（日） */
export const CM_FAILURE_DAYS = 7;
/** 位置が分からなかった番組として名前を出す数 */
export const CM_FAILURE_LIST_LIMIT = 5;

/**
 * 位置が分からなかった理由。`failed`は再試行してもツールが失敗した。skipped（`logo_absent`・`implausible`・`size_mismatch`・
 * `overwritten`）は調べたが結果を使わない、または調べる前にDRが上書きされた。`copy_unreadable`は「残す」でコピーしたDRも読めなかった。
 * `logo_retired`（局がロゴをやめた）は数えない
 */
export const CM_FAILURE_REASONS = [
  'failed',
  'logo_absent',
  'implausible',
  'size_mismatch',
  'overwritten',
  'copy_unreadable',
] as const;
/** 位置が分からなかった理由 */
export type CmFailureReason = (typeof CM_FAILURE_REASONS)[number];

/** CMの位置を調べられるマシン（変換の役割を持ち、CMのツールが揃っている） */
export interface CmMachine {
  /** 内部の名前（workers.name）。視聴のトランスコードの数をRedisから読むのに使う */
  name: string;
  /** 画面に出すマシンの呼び名（設定の「変換」と同じ番号の振り方） */
  label: string;
  /** 心拍が新しい */
  available: boolean;
  /** 変換を行う時間帯の開始（時）。時間帯を決めていなければnull */
  windowStart: number | null;
  /** 変換を行う時間帯の終了（時）。時間帯を決めていなければnull */
  windowEnd: number | null;
}

/** 実行中のロゴの解析 */
export interface CmLogoWork {
  /** ロゴのID */
  logoId: number;
  /** 局のID */
  channelId: number;
  /** 局の名前 */
  channelName: string;
  /** ジョブの種類（logo-frames、logo-scan、logo-check） */
  kind: string;
  /** 進み具合（0〜100 %）。まだ届いていなければnull */
  percent: number | null;
  /** 残りの時間（秒）。分からなければnull */
  etaSec: number | null;
  /** 場面の数。分からなければnull */
  scenes: number | null;
  /** 周りが単色の場面の数。分からなければnull */
  uniformScenes: number | null;
  /** 何本目の録画か。分からなければnull */
  recording: number | null;
  /** 録画の本数。分からなければnull */
  recordings: number | null;
  /** ツールの段階。まだ届いていなければnull */
  stage: string | null;
  /** 解析しているマシンの呼び名。CMの位置を調べられるマシンが1台のときは出さない */
  machine: string | null;
}

/** 実行中の番組ごとの検出 */
export interface CmDetectWork {
  /** 解析のID */
  analysisId: number;
  /** 番組の情報がなければnull */
  programName: string | null;
  /** 局の名前 */
  channelName: string;
  /** 番組の開始時刻。番組の情報がなければnull */
  startAt: Date | null;
  /** 番組の長さ（ミリ秒）。番組の情報がなければnull */
  durationMs: number | null;
  /** ツールの段階。まだ届いていなければnull */
  stage: string | null;
  /** 調べているマシンの呼び名。マシンが1台のときはnull */
  machine: string | null;
}

/** 位置が分からなかった番組 */
export interface CmDetectFailure {
  /** 解析のID */
  analysisId: number;
  /** 番組名。番組の情報がなければnull */
  programName: string | null;
  /** 局の名前 */
  channelName: string;
  /** 番組の開始時刻。番組の情報がなければnull */
  startAt: Date | null;
  /** 番組の長さ（ミリ秒）。番組の情報がなければnull */
  durationMs: number | null;
  /** 分からなかった理由 */
  reason: CmFailureReason;
  /** 解析が終わった（または更新された）時刻 */
  at: Date;
}

/** 「処理の状況」のCMスキップの区画に出す内容 */
export interface CmStatus {
  /** CMスキップを使っている（使用中・作成中・確かめ済みのロゴがある） */
  used: boolean;
  /** キュー（Redis）を読めた。読めなければ実行中のジョブは空で、待ちの数はDBから求める */
  queueReadable: boolean;
  /** ロゴが合わなくなった疑いのある局 */
  mismatch: { channelId: number; name: string }[];
  /** ロゴの解析の実行中と待ちの数 */
  logo: { active: CmLogoWork[]; waiting: number };
  /** 番組ごとの検出の実行中と待ちの数 */
  detect: { active: CmDetectWork[]; waiting: number };
  /** 最近7日間に位置が分からなかった番組の数と、新しい順の一覧（最大5件） */
  failures: { count: number; items: CmDetectFailure[] };
  /** CMの位置を調べられるマシン */
  machines: CmMachine[];
  /** 番組ごとの検出を始めない理由の材料（キューを読めなければnull） */
  gate: CmQueueSnapshot['gate'] | null;
  /** 日本時間の時（0〜23） */
  hour: number;
}

/**
 * マシンがCMのツールを持っているか判定する
 *
 * @param capabilities マシンの`capabilities`
 * @returns 持っていればtrue
 */
const hasCm = (capabilities: unknown): boolean =>
  typeof capabilities === 'object' && capabilities !== null && 'cm' in capabilities;

/**
 * undefinedをnullにする
 *
 * @param value 値
 * @returns 値。なければnull
 */
const num = (value: number | undefined): number | null => value ?? null;

/**
 * 「処理の状況」のCMスキップの区画に出す内容を読む。キューを読めなければ実行中のジョブは空で、待ちの数はDBから求める
 *
 * @param db DBの接続
 * @param readQueue キューの様子を読む関数。引数はCMの位置を調べられるマシンの名前
 * @param now 現在時刻
 * @returns 区画に出す内容
 */
export async function loadCmStatus(
  db: Database,
  readQueue: (workerNames: readonly string[]) => Promise<CmQueueSnapshot>,
  now: Date = new Date(),
): Promise<CmStatus> {
  const since = new Date(now.getTime() - CM_FAILURE_DAYS * 86_400_000);
  const at = sql<Date>`coalesce(${cmAnalyses.finishedAt}, ${cmAnalyses.updatedAt})`;
  // 同じ録画を、別のロゴで調べられた・調べ直している最中なら、分からなかったとは数えない
  // （大きさの違うロゴを順に試すとき、size_mismatchのあとに別のロゴで調べる。docs/design/cm-detection.md §4.7）
  const other = sql`exists (select 1 from cm_analyses as o where o.recording_id = ${cmAnalyses.recordingId} and o.id <> ${cmAnalyses.id} and o.status in ('done', 'queued'))`;
  // 「残す」でコピーしたDRのファイルがあるのに「上書きされた」で終わった番組は、まだ分からなかったとは数えない
  // （コピーを読んで調べ直す。コピーも読めなかった行はCM_COPY_UNREADABLE_ERRORで残る。docs/design/cm-detection.md §4.26）
  const copied = sql`(${cmAnalyses.skipReason} = 'overwritten' and ${cmAnalyses.error} is distinct from ${CM_COPY_UNREADABLE_ERROR}::text and exists (select 1 from program_media as m where m.kind = 'broadcast' and m.status = 'copied' and m.deleted_at is null and m.path is not null and m.recording_id = ${cmAnalyses.recordingId}))`;
  const failureWhere = and(
    or(
      eq(cmAnalyses.status, 'failed'),
      and(
        eq(cmAnalyses.status, 'skipped'),
        inArray(cmAnalyses.skipReason, [
          'logo_absent',
          'implausible',
          'size_mismatch',
          'overwritten',
        ]),
      ),
    ),
    sql`${at} >= ${since.toISOString()}::timestamptz`,
    sql`not ${other}`,
    sql`not coalesce(${copied}, false)`,
  );

  const [usedRows, mismatchRows, workerRows, failureRows, failureCount] = await Promise.all([
    db
      .select({ id: cmLogos.id })
      .from(cmLogos)
      .where(inArray(cmLogos.status, ['draft', 'scanning', 'checking', 'ready', 'active']))
      .limit(1),
    db
      .select({ channelId: channels.id, name: channels.name })
      .from(cmLogos)
      .innerJoin(channels, eq(cmLogos.channelId, channels.id))
      .where(and(eq(cmLogos.status, 'active'), isNotNull(cmLogos.mismatchSince)))
      .orderBy(asc(channels.sortOrder), asc(channels.id)),
    db.select().from(workers).orderBy(asc(workers.id)),
    db
      .select({
        analysisId: cmAnalyses.id,
        status: cmAnalyses.status,
        skipReason: cmAnalyses.skipReason,
        error: cmAnalyses.error,
        at,
        programName: programs.name,
        startAt: programs.startAt,
        durationMs: programs.durationMs,
        channelName: channels.name,
      })
      .from(cmAnalyses)
      .innerJoin(cmLogos, eq(cmAnalyses.logoId, cmLogos.id))
      .innerJoin(channels, eq(cmLogos.channelId, channels.id))
      .innerJoin(recordings, eq(cmAnalyses.recordingId, recordings.id))
      .leftJoin(programs, eq(recordings.programId, programs.id))
      .where(failureWhere)
      .orderBy(desc(at), desc(cmAnalyses.id))
      .limit(CM_FAILURE_LIST_LIMIT),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(cmAnalyses)
      .where(failureWhere),
  ]);

  // マシンの呼び名は設定の「変換」と同じ番号の振り方（workersの並び順）
  const labels = new Map(workerRows.map((w, index) => [w.name, workerLabel(w, index)]));
  const machines: CmMachine[] = workerRows
    .filter((w) => w.roles.includes('encoder') && hasCm(w.capabilities))
    .map((w) => ({
      name: w.name,
      label: labels.get(w.name) ?? '',
      available: isWorkerAlive(w, now),
      windowStart: w.encodeWindowStart,
      windowEnd: w.encodeWindowEnd,
    }));
  const showMachine = machines.length > 1;
  const machineOf = (name: string | null | undefined): string | null =>
    showMachine && name !== null && name !== undefined ? (labels.get(name) ?? null) : null;

  let snapshot: CmQueueSnapshot | null = null;
  try {
    snapshot = await readQueue(machines.map((m) => m.name));
  } catch {
    // Redisが落ちていても画面は出す（実行中のジョブと進み具合は出せない）
    snapshot = null;
  }

  const logoActive = snapshot?.logo.active ?? [];
  const detectActive = snapshot?.detect.active ?? [];
  const logoIds = logoActive.map((job) => job.logoId);
  const programIds = detectActive.flatMap((job) => (job.programId === null ? [] : [job.programId]));
  const channelIds = detectActive.map((job) => job.channelId);
  const activeAnalysisIds = detectActive.map((job) => job.analysisId);

  const [logoRows, programRows, channelRows, queuedRows] = await Promise.all([
    logoIds.length === 0
      ? []
      : db
          .select({ id: cmLogos.id, channelId: channels.id, channelName: channels.name })
          .from(cmLogos)
          .innerJoin(channels, eq(cmLogos.channelId, channels.id))
          .where(inArray(cmLogos.id, logoIds)),
    programIds.length === 0
      ? []
      : db
          .select({
            id: programs.id,
            name: programs.name,
            startAt: programs.startAt,
            durationMs: programs.durationMs,
          })
          .from(programs)
          .where(inArray(programs.id, programIds)),
    channelIds.length === 0
      ? []
      : db
          .select({ id: channels.id, name: channels.name })
          .from(channels)
          .where(inArray(channels.id, channelIds)),
    // 待ちの数：queuedの行のうち、調べている最中のもの（キューのactive）を除く
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(cmAnalyses)
      .where(
        and(
          eq(cmAnalyses.status, 'queued'),
          activeAnalysisIds.length === 0 ? undefined : notInArray(cmAnalyses.id, activeAnalysisIds),
        ),
      ),
  ]);
  const logoById = new Map(logoRows.map((row) => [row.id, row]));
  const programById = new Map(programRows.map((row) => [row.id, row]));
  const channelById = new Map(channelRows.map((row) => [row.id, row.name]));

  const failures: CmDetectFailure[] = failureRows.map((row) => ({
    analysisId: row.analysisId,
    programName: row.programName,
    channelName: row.channelName,
    startAt: row.startAt,
    durationMs: row.durationMs,
    reason:
      row.status === 'failed'
        ? 'failed'
        : row.skipReason === 'overwritten' && row.error === CM_COPY_UNREADABLE_ERROR
          ? 'copy_unreadable'
          : ((row.skipReason ?? 'failed') as CmFailureReason),
    at: new Date(row.at),
  }));

  return {
    used: usedRows.length > 0 || logoActive.length > 0,
    queueReadable: snapshot !== null,
    mismatch: mismatchRows.filter(
      (row, index, list) => list.findIndex((r) => r.channelId === row.channelId) === index,
    ),
    logo: {
      active: logoActive.flatMap((job) => {
        const logo = logoById.get(job.logoId);
        if (logo === undefined) return [];
        const p = job.progress;
        return [
          {
            logoId: job.logoId,
            channelId: logo.channelId,
            channelName: logo.channelName,
            kind: job.kind,
            percent: num(p?.percent),
            etaSec: num(p?.etaSec),
            scenes: num(p?.scenes),
            uniformScenes: num(p?.uniformScenes),
            recording: num(p?.recording),
            recordings: num(p?.recordings),
            stage: p?.stage ?? null,
            machine: machineOf(p?.worker),
          },
        ];
      }),
      waiting: snapshot?.logo.waiting ?? 0,
    },
    detect: {
      active: detectActive.map((job) => {
        const program = job.programId === null ? undefined : programById.get(job.programId);
        return {
          analysisId: job.analysisId,
          programName: program?.name ?? null,
          channelName: channelById.get(job.channelId) ?? '',
          startAt: program?.startAt ?? null,
          durationMs: program?.durationMs ?? null,
          stage: job.stage,
          machine: machineOf(job.worker),
        };
      }),
      waiting: queuedRows[0]?.count ?? 0,
    },
    failures: { count: failureCount[0]?.count ?? 0, items: failures },
    machines,
    gate: snapshot?.gate ?? null,
    hour: jstHourOf(now),
  };
}

/**
 * 録画の書き出し先（`export_targets`）と書き出しの記録（`export_files`）の読み書き。
 *
 * 管理コマンド（`mirune admin export`）、設定の画面のAPI、coordinator（突き合わせと追加の作業）が同じ処理を使う。
 * 書き出し先のフォルダーには触らない（目印の確認と書き込みはworkerの子プロセスが行う）。
 *
 * @see docs/design/export.md §3、§7、§8
 * @module
 */
import { and, asc, count, eq, gt, inArray, isNull, max, sql, sum } from 'drizzle-orm';
import { type ExportFileState, planExports } from '../domain/export';
import type { ExportTargetCreate, ExportTargetUpdate } from '../domain/export-target';
import type { Queryable } from './keep-copy';
import {
  channels,
  exportFiles,
  exportTargets,
  jobs,
  keeps,
  programMedia,
  programs,
  series,
  storages,
} from './schema';

type Target = typeof exportTargets.$inferSelect;
type Media = typeof programMedia.$inferSelect;

/** 直近の本数を数える期間（ミリ秒） */
const RECENT_MS = 30 * 86_400_000;

/** 録画1回分の実体と、名前と判定に使う行 */
export interface ExportCandidate {
  program: typeof programs.$inferSelect;
  channelName: string;
  seriesName: string | null;
  keep: typeof keeps.$inferSelect | null;
  broadcast: (Media & { storagePath: string | null }) | null;
  converted: (Media & { storagePath: string | null }) | null;
}

/** 書き出し先が書き出すべき実体 */
export interface WantedExport {
  candidate: ExportCandidate;
  media: Media & { storagePath: string | null };
  /** 「書き出す映像がありません」とする */
  skip: boolean;
}

/**
 * 削除されていない実体を、録画ごとにまとめて読む。
 *
 * @param db DB
 * @returns 録画ごとの実体
 */
export async function loadExportCandidates(db: Queryable): Promise<ExportCandidate[]> {
  const rows = await db
    .select({
      media: programMedia,
      program: programs,
      channelName: channels.name,
      seriesName: series.name,
      keep: keeps,
      storagePath: storages.path,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(series, eq(series.id, programs.seriesId))
    .leftJoin(keeps, eq(keeps.programId, programMedia.programId))
    .leftJoin(storages, eq(storages.id, programMedia.storageId))
    .where(isNull(programMedia.deletedAt));
  const byRecording = new Map<number, ExportCandidate>();
  for (const row of rows) {
    const found = byRecording.get(row.media.recordingId) ?? {
      program: row.program,
      channelName: row.channelName,
      seriesName: row.seriesName,
      keep: row.keep,
      broadcast: null,
      converted: null,
    };
    found[row.media.kind] = { ...row.media, storagePath: row.storagePath };
    byRecording.set(row.media.recordingId, found);
  }
  return [...byRecording.values()];
}

/**
 * 書き出し先が書き出すべき実体を選ぶ（`start_from`より前の番組は除く）。
 *
 * @param target 書き出し先の設定
 * @param candidates {@link loadExportCandidates}の結果
 * @param storeMode 番組の残し方
 * @returns 書き出す実体と、書き出す映像がないとする実体
 */
export function selectWanted(
  target: Pick<Target, 'scope' | 'content' | 'fallback' | 'startFrom'>,
  candidates: readonly ExportCandidate[],
  storeMode: 'convert' | 'dr',
): WantedExport[] {
  const wanted: WantedExport[] = [];
  for (const candidate of candidates) {
    const { keep, broadcast, converted } = candidate;
    if (target.startFrom !== null) {
      const at =
        target.scope === 'kept'
          ? keep?.createdAt
          : (broadcast?.recordedTo ?? converted?.recordedTo);
      if (at === undefined || at === null || at <= target.startFrom) continue;
    }
    // リングにだけあるDRが、これから保存先へコピーされるか
    const willCopy =
      broadcast !== null &&
      ((keep?.keepBroadcast === true &&
        ['pending', 'copying', 'failed'].includes(keep.broadcastCopy ?? '')) ||
        ((broadcast.fallbackCopyAt !== null ||
          (storeMode === 'dr' && broadcast.convertSkipReason === 'dr_store')) &&
          broadcast.storeCopy !== 'missed'));
    const plan = planExports(target, {
      kept: keep !== null,
      broadcast:
        broadcast === null ? null : { id: broadcast.id, status: broadcast.status, willCopy },
      converted: converted === null ? null : { id: converted.id, status: converted.status },
      convertSkipped: broadcast !== null && broadcast.convertSkipReason !== null,
    });
    for (const media of [broadcast, converted]) {
      if (media === null) continue;
      if (plan.export.includes(media.id)) wanted.push({ candidate, media, skip: false });
      else if (plan.skip.includes(media.id)) wanted.push({ candidate, media, skip: true });
    }
  }
  return wanted;
}

/** すでにある番組をコピーするときの見積もり */
export interface ExportEstimate {
  /** 番組の本数（両方を書き出す番組も1本） */
  programs: number;
  /** 大きさの合計（バイト）。まだ大きさの分からない映像は数えない */
  bytes: number;
}

/**
 * 書き出し先を追加したとき、すでにある番組のうちコピーするものの本数と大きさを見積もる（docs/design/export.md D7）。
 * 変換待ち・コピー待ちで、まだ映像がそろっていない番組は数えない。
 *
 * @param db DB
 * @param target 対象、中身、ある方で代えるか
 * @param storeMode 番組の残し方
 * @returns 本数と大きさ
 */
export async function estimateExportCopy(
  db: Queryable,
  target: Pick<Target, 'scope' | 'content' | 'fallback'>,
  storeMode: 'convert' | 'dr',
): Promise<ExportEstimate> {
  const wanted = selectWanted(
    { ...target, startFrom: null },
    await loadExportCandidates(db),
    storeMode,
  ).filter((item) => !item.skip);
  return {
    programs: new Set(wanted.map((item) => item.candidate.program.id)).size,
    bytes: wanted.reduce((total, item) => total + (item.media.sizeBytes ?? 0), 0),
  };
}

/** フォルダーを確かめた結果のうち、行に書くもの */
export interface ExportTargetSpace {
  free: number;
  total: number;
}

/**
 * 書き出し先の行を作る。目印は呼び出し側が書く（書けなければ{@link deleteExportTarget}で戻す）。
 * すでにある番組を対象にしないときは、`start_from`を今にする。
 *
 * @param db DB
 * @param input 追加の入力（検査済み）
 * @param space フォルダーの空きと全体の大きさ
 * @param now 現在時刻
 * @returns 作った行
 * @throws 行を作れなかったとき（同じフォルダーが登録済みなど）
 */
export async function insertExportTarget(
  db: Queryable,
  input: Pick<
    ExportTargetCreate,
    'name' | 'dir' | 'scope' | 'content' | 'fallback' | 'layout' | 'existing'
  >,
  space: ExportTargetSpace,
  now: Date,
): Promise<Target> {
  const [target] = await db
    .insert(exportTargets)
    .values({
      name: input.name,
      dir: input.dir,
      scope: input.scope,
      content: input.content,
      fallback: input.fallback,
      layout: input.layout,
      startFrom: input.existing ? null : now,
      freeBytes: space.free,
      totalBytes: space.total,
      measuredAt: now,
    })
    .returning();
  if (target === undefined) throw new Error('書き出し先の行を作れなかった');
  return target;
}

/**
 * フォルダー名から書き出し先を探す。
 *
 * @param db DB
 * @param dir 置き場所の直下のフォルダー名
 * @returns 書き出し先。なければnull
 */
export async function findExportTargetByDir(db: Queryable, dir: string): Promise<Target | null> {
  const [target] = await db.select().from(exportTargets).where(eq(exportTargets.dir, dir));
  return target ?? null;
}

/**
 * 番号から書き出し先を読む。
 *
 * @param db DB
 * @param id 書き出し先の番号
 * @returns 書き出し先。なければnull
 */
export async function getExportTarget(db: Queryable, id: number): Promise<Target | null> {
  const [target] = await db.select().from(exportTargets).where(eq(exportTargets.id, id));
  return target ?? null;
}

/**
 * 書き出し先の設定を変える。省いた欄は変えない。反映は次の突き合わせ（呼び出し側が合図を送る）。
 *
 * @param db DB
 * @param id 書き出し先の番号
 * @param changes 変える欄（検査済み）
 * @returns 変えた行。なければnull
 */
export async function updateExportTarget(
  db: Queryable,
  id: number,
  changes: ExportTargetUpdate,
): Promise<Target | null> {
  const values = Object.fromEntries(
    Object.entries(changes).filter(([, value]) => value !== undefined),
  );
  const [target] = await db
    .update(exportTargets)
    .set(values)
    .where(eq(exportTargets.id, id))
    .returning();
  return target ?? null;
}

/**
 * 書き出し先を削除する。記録（`export_files`）も消える。書き出し先のファイルと目印は残る。
 *
 * @param db DB
 * @param id 書き出し先の番号
 * @returns 削除したらtrue、なければfalse
 */
export async function deleteExportTarget(db: Queryable, id: number): Promise<boolean> {
  const rows = await db
    .delete(exportTargets)
    .where(eq(exportTargets.id, id))
    .returning({ id: exportTargets.id });
  return rows.length > 0;
}

/**
 * 書き出しの記録を待ちに戻す（もう一度コピーする）。同じIDで積み直せるよう、呼び出し側が戻した行のジョブを消す。
 *
 * @param db DB
 * @param targetId 書き出し先の番号
 * @param options 戻す行の状態と、番組（nullなら書き出し先の番組すべて）
 * @returns 戻した行の実体の番号
 */
export async function resetExportFiles(
  db: Queryable,
  targetId: number,
  options: { states: readonly ExportFileState[]; programId: number | null },
): Promise<number[]> {
  const rows = await db
    .update(exportFiles)
    .set({ state: 'pending', attempts: 0, error: null })
    .where(
      and(
        eq(exportFiles.targetId, targetId),
        inArray(exportFiles.state, [...options.states]),
        ...(options.programId === null ? [] : [eq(exportFiles.programId, options.programId)]),
      ),
    )
    .returning({ mediaId: exportFiles.mediaId });
  return rows.map((row) => row.mediaId);
}

/** 書き出し先1つの本数と、確認の結果 */
export interface ExportTargetSummary {
  target: Target;
  /** 状態ごとの本数 */
  counts: Record<ExportFileState, number>;
  /** 書き出し済みの大きさの合計（バイト） */
  doneBytes: number;
  /** 最後にコピーした時刻。なければnull */
  lastExportedAt: Date | null;
  /** 直近30日に、書き出す前に元が消えた（自動削除された）本数 */
  missedRecent: number;
  /** 直近30日に、書き出し先で見つからずコピーし直した本数 */
  recopiedRecent: number;
}

const zeroCounts = (): Record<ExportFileState, number> => ({
  pending: 0,
  copying: 0,
  done: 0,
  failed: 0,
  skipped: 0,
  missed: 0,
  lost: 0,
});

/**
 * 書き出し先ごとの本数と、最後にコピーした時刻・確認の結果を読む（番号の順）。
 *
 * @param db DB
 * @param now 現在時刻（直近30日の基準）
 * @returns 書き出し先ごとの要約
 */
export async function loadExportTargetSummaries(
  db: Queryable,
  now: Date,
): Promise<ExportTargetSummary[]> {
  const since = new Date(now.getTime() - RECENT_MS);
  const [targets, grouped, missed, recopied] = await Promise.all([
    db.select().from(exportTargets).orderBy(asc(exportTargets.id)),
    db
      .select({
        targetId: exportFiles.targetId,
        state: exportFiles.state,
        files: sql<number>`count(*)::int`,
        bytes: sum(exportFiles.sizeBytes).mapWith(Number),
        last: max(exportFiles.exportedAt),
      })
      .from(exportFiles)
      .groupBy(exportFiles.targetId, exportFiles.state),
    db
      .select({ targetId: exportFiles.targetId, files: count() })
      .from(exportFiles)
      .where(and(eq(exportFiles.state, 'missed'), gt(exportFiles.updatedAt, since)))
      .groupBy(exportFiles.targetId),
    db
      .select({ targetId: exportFiles.targetId, files: count() })
      .from(exportFiles)
      .where(gt(exportFiles.recopiedAt, since))
      .groupBy(exportFiles.targetId),
  ]);
  return targets.map((target) => {
    const counts = zeroCounts();
    let doneBytes = 0;
    let lastExportedAt: Date | null = null;
    for (const row of grouped) {
      if (row.targetId !== target.id) continue;
      counts[row.state] = row.files;
      if (row.state === 'done') {
        doneBytes = row.bytes;
        lastExportedAt = row.last;
      }
    }
    return {
      target,
      counts,
      doneBytes,
      lastExportedAt,
      missedRecent: missed.find((row) => row.targetId === target.id)?.files ?? 0,
      recopiedRecent: recopied.find((row) => row.targetId === target.id)?.files ?? 0,
    };
  });
}

/** コピー中の1本 */
export interface ExportActiveCopy {
  targetId: number;
  targetName: string;
  mediaId: number;
  programId: number;
  programName: string;
  channelName: string;
  startAt: Date;
  durationMs: number | null;
  /** DR（放送画質）のコピーか */
  broadcast: boolean;
  /** 0〜100。まだ届いていなければnull */
  percent: number | null;
}

/**
 * コピー中の書き出しを読む。実行中のジョブ（`jobs`の`active`）のある行のみを数える。ジョブが終わってから記録が
 * 書き換わるまでの間の行は数えない（docs/design/export.md §14の「コピー中」の数え方）。
 *
 * @param db DB
 * @returns コピー中の書き出し（放送の順）
 */
export async function loadActiveExports(db: Queryable): Promise<ExportActiveCopy[]> {
  const rows = await db
    .select({
      targetId: exportFiles.targetId,
      targetName: exportTargets.name,
      mediaId: exportFiles.mediaId,
      programId: programs.id,
      programName: programs.name,
      channelName: channels.name,
      startAt: programs.startAt,
      durationMs: programs.durationMs,
      kind: programMedia.kind,
      metrics: jobs.metrics,
    })
    .from(exportFiles)
    .innerJoin(exportTargets, eq(exportTargets.id, exportFiles.targetId))
    .innerJoin(programMedia, eq(programMedia.id, exportFiles.mediaId))
    .innerJoin(programs, eq(programs.id, exportFiles.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .innerJoin(
      jobs,
      and(
        eq(jobs.kind, 'export'),
        eq(jobs.state, 'active'),
        eq(
          jobs.bullmqJobId,
          sql`'export-' || ${exportFiles.targetId} || '-' || ${exportFiles.mediaId}`,
        ),
      ),
    )
    .where(eq(exportFiles.state, 'copying'))
    .orderBy(asc(programs.startAt), asc(exportFiles.id));
  return rows.map(({ kind, metrics, ...row }) => {
    const percent = (metrics as { progress?: { percent?: unknown } } | null)?.progress?.percent;
    return {
      ...row,
      broadcast: kind === 'broadcast',
      percent: typeof percent === 'number' ? Math.max(0, Math.min(100, Math.floor(percent))) : null,
    };
  });
}

/** 番組1本の書き出しの状態。書き出し先ごと */
export interface ProgramExportState {
  targetName: string;
  /** done：済み、waiting：待ち・コピー中、failed：失敗 */
  state: 'done' | 'waiting' | 'failed';
}

/**
 * 番組の書き出しの状態を、書き出し先ごとに読む（番組の詳細の1行）。書き出し先が1つもなければnull。
 * 書き出し先に、DRと変換済みの両方の行があるときは、待ち・失敗を先に見せる。
 *
 * @param db DB
 * @param programId 番組の番号
 * @returns 書き出し先ごとの状態（行のない書き出し先は除く）。書き出し先がなければnull
 */
export async function loadProgramExportStates(
  db: Queryable,
  programId: number,
): Promise<ProgramExportState[] | null> {
  const [targets, rows] = await Promise.all([
    db.select({ id: exportTargets.id }).from(exportTargets).limit(1),
    db
      .select({
        targetId: exportFiles.targetId,
        targetName: exportTargets.name,
        state: exportFiles.state,
      })
      .from(exportFiles)
      .innerJoin(exportTargets, eq(exportTargets.id, exportFiles.targetId))
      .where(eq(exportFiles.programId, programId))
      .orderBy(asc(exportFiles.targetId)),
  ]);
  if (targets.length === 0) return null;
  const rank = { failed: 0, waiting: 1, done: 2 } as const;
  const byTarget = new Map<number, ProgramExportState>();
  for (const row of rows) {
    const state =
      row.state === 'done'
        ? 'done'
        : row.state === 'failed'
          ? 'failed'
          : row.state === 'pending' || row.state === 'copying'
            ? 'waiting'
            : null;
    if (state === null) continue;
    const before = byTarget.get(row.targetId);
    if (before === undefined || rank[state] < rank[before.state]) {
      byTarget.set(row.targetId, { targetName: row.targetName, state });
    }
  }
  return [...byTarget.values()];
}

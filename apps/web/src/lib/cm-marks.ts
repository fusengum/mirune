/**
 * 録画一覧の行と番組の詳細に出す「CMスキップ」のマーカーと、CMの位置を調べている途中の案内の判定。
 *
 * 副作用なし（DBを読むだけ。調べている途中かどうかはキューを1回だけ見る）。マーカーを出すのは、再生画面に区間が渡る記録
 * （cm-playback.tsの{@link usableCmAnalysis}と同じ判定、録画中は除く）。
 * 番組ごとに問い合わせを足さないよう、番組の並びの分を1回の問い合わせで引く。
 *
 * @see docs/design/cm-detection.md §4.18
 * @module
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  type Database,
  channels,
  cmAnalyses,
  cmLogos,
  programMedia,
  programs,
  readCmGenres,
} from '@mirune/shared/db';
import { isCmDetectionTarget, parseProgramGenres } from '@mirune/shared/domain';
import { usableCmAnalysis } from './cm-playback';
import { PLAYABLE_BROADCAST, isRecordingBroadcast } from './media-states';

/** 番組の詳細に出すCMの状態。ロゴのない局・対象外・使わない結果はnull（何も出さない） */
export type ProgramCmMark = 'ready' | 'detecting' | 'waiting';

/** 録画の実体（再生できるもの）と、その録画の解析の1行 */
export interface CmMarkRow {
  /** 実体（`program_media`）のID */
  mediaId: number;
  /** 番組のID */
  programId: number;
  /** 実体の種類。`broadcast`はDR（放送画質） */
  kind: 'broadcast' | 'converted';
  /** 実体の状態 */
  mediaStatus: string;
  /** 録画のID */
  recordingId: number;
  /** 解析のID */
  analysisId: number;
  /** 解析の試行の番号 */
  attempt: number;
  /** 解析の状態 */
  status: string;
  /** 結果を使わない理由。使うならnull */
  skipReason: string | null;
  /** 区間の原点のPTS。なければnull */
  originPts: number | null;
  /** 区間（保存してある形のまま） */
  segments: unknown;
  /** ロゴのID */
  logoId: number;
  /** ロゴのバージョン */
  logoVersion: number;
  /** ロゴの状態 */
  logoStatus: string;
  /** 局に使用中のロゴがある */
  channelHasActiveLogo: boolean;
}

/** 調べる順番を待っている（または調べている）解析。キューのジョブを引くのに使う */
export interface PendingCmAnalysis {
  /** 番組のID */
  programId: number;
  /** 解析のID */
  analysisId: number;
  /** 解析の試行の番号 */
  attempt: number;
}

/** マーカーを出す実体と、順番を待っている解析の判定 */
export interface CmMarkJudgement {
  /** 再生に区間が渡る実体（DRと変換済みの両方のID） */
  readyMedia: Set<number>;
  /** 区間がまだなく、使用中のロゴで調べる順番を待っている解析（DRが残る記録のみ） */
  pending: PendingCmAnalysis[];
}

/**
 * DRが残っていて、CMの位置を調べられる実体の状態（coordinatorが積む条件と同じ）
 *
 * @see docs/design/cm-detection.md §4.7
 */
const DETECTABLE_BROADCAST: readonly string[] = ['available', 'copied', 'detached', 'recorded'];

/**
 * 問い合わせの行から、マーカーを出す実体と、待っている解析を決める（副作用なし）
 *
 * @param rows 再生できる実体とその記録の解析の行
 * @returns マーカーを出す実体と、待っている解析
 */
export function judgeCmMarks(rows: readonly CmMarkRow[]): CmMarkJudgement {
  const records = new Map<number, CmMarkRow[]>();
  for (const row of rows) {
    records.set(row.recordingId, [...(records.get(row.recordingId) ?? []), row]);
  }
  const readyMedia = new Set<number>();
  const pending: PendingCmAnalysis[] = [];
  for (const list of records.values()) {
    const first = list[0];
    if (first === undefined) continue;
    // 同じ記録の実体（DRと変換済み）ごとに解析の行が重なるので、解析ごとに1つにする
    const analyses = [...new Map(list.map((row) => [row.analysisId, row])).values()];
    const media = [...new Map(list.map((row) => [row.mediaId, row])).values()];
    // 録画中の番組（始めから再生）には区間を渡さない（cm-playback.tsと同じ）
    const recording = media.some(
      (m) => m.kind === 'broadcast' && isRecordingBroadcast(m.mediaStatus),
    );
    if (recording) continue;
    if (usableCmAnalysis(analyses, first.channelHasActiveLogo) !== null) {
      for (const m of media) readyMedia.add(m.mediaId);
      continue;
    }
    const detectable = media.some(
      (m) => m.kind === 'broadcast' && DETECTABLE_BROADCAST.includes(m.mediaStatus),
    );
    const waiting = analyses.find((a) => a.logoStatus === 'active' && a.status === 'queued');
    if (detectable && waiting !== undefined) {
      pending.push({
        programId: waiting.programId,
        analysisId: waiting.analysisId,
        attempt: waiting.attempt,
      });
    }
  }
  return { readyMedia, pending };
}

/**
 * 番組の並びの、再生できる実体とその記録の解析を1回で引く
 *
 * @param db DBの接続
 * @param programIds 番組のID
 * @returns 実体と解析の行
 */
async function loadCmMarkRows(db: Database, programIds: readonly number[]): Promise<CmMarkRow[]> {
  if (programIds.length === 0) return [];
  const rows = await db
    .select({
      mediaId: programMedia.id,
      programId: programMedia.programId,
      kind: programMedia.kind,
      mediaStatus: programMedia.status,
      // 録画の番号は、次の結合（実体の録画の番号との一致）で空でないことが決まっている（列はnull可）
      recordingId: sql<number>`${cmAnalyses.recordingId}`.mapWith(Number),
      analysisId: cmAnalyses.id,
      attempt: cmAnalyses.attempt,
      status: cmAnalyses.status,
      skipReason: cmAnalyses.skipReason,
      originPts: cmAnalyses.originPts,
      segments: cmAnalyses.segments,
      logoId: cmAnalyses.logoId,
      logoVersion: cmLogos.version,
      logoStatus: cmLogos.status,
      channelHasActiveLogo: sql<boolean>`exists (
        select 1 from cm_logos al where al.channel_id = ${cmLogos.channelId} and al.status = 'active'
      )`,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(cmAnalyses, eq(cmAnalyses.recordingId, programMedia.recordingId))
    .innerJoin(
      cmLogos,
      and(eq(cmLogos.id, cmAnalyses.logoId), eq(cmLogos.channelId, programs.channelId)),
    )
    .where(
      and(
        inArray(programMedia.programId, [...programIds]),
        isNull(programMedia.deletedAt),
        // 再生できる実体（playableMediaSqlと同じ分け方）
        sql`((${programMedia.kind} = 'converted' and ${programMedia.status} = 'ready' and ${programMedia.path} is not null)
          or (${programMedia.kind} = 'broadcast' and ${inArray(programMedia.status, [...PLAYABLE_BROADCAST])}))`,
      ),
    );
  return rows;
}

/**
 * 番組の並びのうち、「CMスキップ」のマーカーを出す実体のIDを読む（DRと変換済み）
 *
 * @param db DBの接続
 * @param programIds 番組のID
 * @returns 実体のID
 */
export async function loadCmSkipMedia(
  db: Database,
  programIds: readonly number[],
): Promise<Set<number>> {
  return judgeCmMarks(await loadCmMarkRows(db, programIds)).readyMedia;
}

/**
 * 番組の詳細に出すCMの状態を決める。区間が渡る実体があれば`ready`、使用中のロゴで調べる順番を待っていれば、キューの
 * ジョブが動いているか（`isRunning`）で`detecting`か`waiting`。キューを見られなければ`waiting`。順番待ちでも、
 * CM解析するジャンルから外した番組にはnull（案内を出さない）
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @param isRunning 解析のジョブが動いているか調べる関数
 * @returns CMの状態。何も出さないときはnull
 */
export async function getProgramCmMark(
  db: Database,
  programId: number,
  isRunning: (pending: PendingCmAnalysis) => Promise<boolean>,
): Promise<ProgramCmMark | null> {
  const judgement = judgeCmMarks(await loadCmMarkRows(db, [programId]));
  if (judgement.readyMedia.size > 0) return 'ready';
  const pending = judgement.pending[0];
  if (pending === undefined) return null;
  const running = await isRunning(pending).catch(() => false);
  if (running) return 'detecting';
  // CM解析するジャンルから外した番組の順番待ちは、取り消される（coordinatorの片づけまでの間も案内しない。cm-detection.md §4.23）
  return (await isCmDetectionTargetProgram(db, programId)) ? 'waiting' : null;
}

/**
 * 番組が番組ごとのCM解析の対象か判定する（通販でなく、CM解析するジャンルに当たり、局が「CM解析する」をオンにしている）
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @returns 対象ならtrue
 */
async function isCmDetectionTargetProgram(db: Database, programId: number): Promise<boolean> {
  const [row] = await db
    .select({ genres: programs.genres, cmDetection: channels.cmDetection })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(eq(programs.id, programId));
  if (!row?.cmDetection) return false;
  return isCmDetectionTarget(parseProgramGenres(row.genres), await readCmGenres(db));
}

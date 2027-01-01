/**
 * 再生画面に渡すCMの区間の判定。副作用なし（DBを読むだけ）。
 *
 * 記録の解析のうち、局の使用中のロゴでの結果（なければ最も新しいロゴでの結果）を選び、区間を再生する実体
 * （DRか変換済みか）の秒に直す。実体の再生の原点（`program_media.play_origin_pts`）が分からなければ差は0とする。
 * 調べていない・調べ中・結果を使わない・局がロゴを使うのをやめた・録画中のときはnull（プレーヤーは何も出さない）。
 *
 * @see docs/design/cm-detection.md §4.6
 * @see docs/design/cm-detection.md §4.9
 * @module
 */
import { and, eq } from 'drizzle-orm';
import { type Database, cmAnalyses, cmLogos, type programMedia, users } from '@mirune/shared/db';
import {
  type CmAnalysisChoice,
  type CmMediaSegment,
  pickCmAnalysis,
  toMediaSegments,
} from '@mirune/shared/domain';
import { cmSegmentSchema } from '@mirune/shared/queue';
import type { z } from 'zod';
import { isRecordingBroadcast } from './media-states';

/** 実体ごとのCMの区間。区間がない実体は空の配列 */
export interface WatchCmSegments {
  /** DR（放送画質）を再生するときの区間（DRの頭からの秒） */
  broadcast: CmMediaSegment[];
  /** 変換済みを再生するときの区間（変換済みの頭からの秒） */
  converted: CmMediaSegment[];
}

/** `program_media`テーブルの1行 */
type MediaRow = typeof programMedia.$inferSelect;
/** CMの区間の1つ */
type CmSegment = z.infer<typeof cmSegmentSchema>;

/**
 * 再生画面に渡すCMの区間を読む
 *
 * @param db DBの接続
 * @param input 局と、再生する実体
 * @returns 実体ごとの区間。渡す区間がなければnull
 */
export async function loadWatchCmSegments(
  db: Database,
  input: {
    /** 局のID */
    channelId: number;
    /** 同じ録画の実体（どちらかはある）。DR（放送画質）。なければnull */
    broadcast:
      (Pick<MediaRow, 'recordingId' | 'playOriginPts' | 'status'> & { durationMs: number }) | null;
    /** 変換済みの実体。なければnull */
    converted: (Pick<MediaRow, 'recordingId' | 'playOriginPts'> & { durationMs: number }) | null;
  },
): Promise<WatchCmSegments | null> {
  // 録画中の番組（始めから再生）には付けない
  if (input.broadcast !== null && isRecordingBroadcast(input.broadcast.status)) return null;
  const key = input.broadcast ?? input.converted;
  if (key?.recordingId == null) return null;
  const [rows, active] = await Promise.all([
    db
      .select({
        analysis: cmAnalyses,
        logoVersion: cmLogos.version,
        logoStatus: cmLogos.status,
      })
      .from(cmAnalyses)
      .innerJoin(cmLogos, eq(cmAnalyses.logoId, cmLogos.id))
      .where(
        and(eq(cmAnalyses.recordingId, key.recordingId), eq(cmLogos.channelId, input.channelId)),
      ),
    db
      .select({ id: cmLogos.id })
      .from(cmLogos)
      .where(and(eq(cmLogos.channelId, input.channelId), eq(cmLogos.status, 'active')))
      .limit(1),
  ]);
  const usable = usableCmAnalysis(
    rows.map((row) => ({
      logoVersion: row.logoVersion,
      logoStatus: row.logoStatus,
      logoId: row.analysis.logoId,
      status: row.analysis.status,
      skipReason: row.analysis.skipReason,
      originPts: row.analysis.originPts,
      segments: row.analysis.segments,
    })),
    active.length > 0,
  );
  if (usable === null) return null;
  const { originPts, segments } = usable;
  const toSegments = (media: { playOriginPts: number | null; durationMs: number } | null) =>
    media === null
      ? []
      : toMediaSegments(segments, originPts, media.playOriginPts, media.durationMs / 1000);
  return { broadcast: toSegments(input.broadcast), converted: toSegments(input.converted) };
}

/** 記録の1つの解析（再生に区間を渡すかの判定の材料） */
export interface CmAnalysisCandidate extends CmAnalysisChoice {
  /** 区間の原点のPTS。なければnull */
  originPts: number | null;
  /** 保存してある形のまま（jsonb） */
  segments: unknown;
}

/**
 * 記録の解析のうち、再生に区間を渡すものを選ぶ（副作用なし）。選び方は`pickCmAnalysis`、そのうえで原点があり、区間が
 * 1つ以上読めること。再生画面（{@link loadWatchCmSegments}）と、録画一覧・番組の詳細の「CMスキップ」のマーカー（cm-marks.ts）が
 * 同じ判定を使う。録画中かどうかは呼び出し側が見る
 *
 * @param analyses 記録の解析
 * @param channelHasActiveLogo 局に使用中のロゴがあるか
 * @returns 選んだ解析と、原点・区間。渡すものがなければnull
 */
export function usableCmAnalysis<T extends CmAnalysisCandidate>(
  analyses: readonly T[],
  channelHasActiveLogo: boolean,
): { analysis: T; originPts: number; segments: CmSegment[] } | null {
  const picked = pickCmAnalysis(analyses, channelHasActiveLogo);
  if (picked?.originPts == null) return null;
  const segments = cmSegmentSchema.array().safeParse(picked.segments);
  if (!segments.success || segments.data.length === 0) return null;
  return { analysis: picked, originPts: picked.originPts, segments: segments.data };
}

/**
 * 利用者の「CMを自動でとばす」（既定オフ）を読む
 *
 * @param db DBの接続
 * @param userId ユーザーのID
 * @returns オンならtrue。行がなければオフ
 */
export async function getAutoSkipCm(db: Database, userId: number): Promise<boolean> {
  const [row] = await db
    .select({ value: users.autoSkipCm })
    .from(users)
    .where(eq(users.id, userId));
  return row?.value ?? false;
}

/**
 * 利用者の「CMを自動でとばす」を保存する
 *
 * @param db DBの接続
 * @param userId ユーザーのID
 * @param value オンならtrue
 */
export async function setAutoSkipCm(db: Database, userId: number, value: boolean): Promise<void> {
  await db.update(users).set({ autoSkipCm: value }).where(eq(users.id, userId));
}

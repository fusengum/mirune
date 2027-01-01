/**
 * 「処理の状況」の、残した番組のDR（放送画質）の区画に出す内容を読む。
 *
 * 残した番組のDRを、上書きされる前に保存先へ残している番組（`keeps.broadcast_copy`が`copying`）と進み具合、
 * 残す準備をしている番組（`pending`）の数を返す。進み具合はcoordinatorが`keeps.broadcast_copy_percent`に
 * コピーしたもの。
 *
 * @see docs/design/settings.md §12.4
 * @module
 */

import { and, asc, eq, sql } from 'drizzle-orm';
import { type Database, channels, keeps, programs } from '@mirune/shared/db';

/** 残している番組として出す数（同時に残すのはマシンごとに1本なので、ふつうは数本） */
export const KEEP_COPY_LIST_LIMIT = 10;

/** DR（放送画質）を保存先へ残している途中の番組1本 */
export interface KeepCopyWork {
  programId: number;
  programName: string;
  channelName: string;
  startAt: Date;
  durationMs: number | null;
  /** 0〜100。まだ届いていなければnull */
  percent: number | null;
}

/** 残した番組のDR（放送画質）の区画に出す内容 */
export interface KeepCopyStatus {
  /** 残している途中の番組（放送の順。`KEEP_COPY_LIST_LIMIT`本まで） */
  copying: KeepCopyWork[];
  /** 残す準備をしている番組の数 */
  pendingCount: number;
}

/**
 * 残した番組のDR（放送画質）を残している状況を読む。
 *
 * @param db DBの接続
 * @returns 残している途中の番組と、準備中の番組の数
 */
export async function loadKeepCopyStatus(db: Database): Promise<KeepCopyStatus> {
  const [copying, pending] = await Promise.all([
    db
      .select({
        programId: programs.id,
        programName: programs.name,
        channelName: channels.name,
        startAt: programs.startAt,
        durationMs: programs.durationMs,
        percent: keeps.broadcastCopyPercent,
      })
      .from(keeps)
      .innerJoin(programs, eq(keeps.programId, programs.id))
      .innerJoin(channels, eq(programs.channelId, channels.id))
      .where(and(eq(keeps.keepBroadcast, true), eq(keeps.broadcastCopy, 'copying')))
      // 進み具合を書くたびにupdated_atが変わるので、並びは放送の順（読み直しで行が入れ替わらないように）
      .orderBy(asc(programs.startAt), asc(programs.id))
      .limit(KEEP_COPY_LIST_LIMIT),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(keeps)
      .where(and(eq(keeps.keepBroadcast, true), eq(keeps.broadcastCopy, 'pending'))),
  ]);
  return { copying, pendingCount: pending[0]?.count ?? 0 };
}

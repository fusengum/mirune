/**
 * 変換の取り消し。「処理の状況」から、変換中・変換待ちの番組の変換を取り消す（`program_media`の状態`cancelled`）。
 *
 * 取り消した変換はcoordinatorの突き合わせが積み直さない（待ち（`queued`）の行しか積まず、終わった記録に変換の行があれば
 * 新しく作らない）。DR（放送画質）が残っているあいだは、「変換を始める」で待ちに戻せる。
 * ここはDBの行を変えるまで。BullMQのジョブの取り除きと、実行中の変換を止めるシグナルはcoordinatorとencoderが行う
 * （signals.tsの`signalConvertCancel`）。
 *
 * @module
 */
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { type Database, channels, jobs, programMedia, programs } from '@mirune/shared/db';
import { CONVERT_FAILURE_LIMIT, IN_PROGRESS, drRemainsCondition } from './convert-failures';

/** {@link cancelConvert}の結果 */
export type CancelConvertResult =
  /** 取り消した。`running`は、変換が動き出していた（切り出し・変換・検証のどれか）こと */
  | { status: 'cancelled'; programId: number; running: boolean }
  /** すでに取り消してある（二重に押された）。何も変えない */
  | { status: 'already' }
  | { status: 'not_found' }
  /** 変換の途中ではない（変換済み、失敗、削除済みなど） */
  | { status: 'not_cancellable' };

/**
 * 変換中か変換待ちの番組の変換を、取り消し（`cancelled`）にする。行をFOR UPDATEで押さえるので、
 * 変換の登録や突き合わせとは行の順に直列になる。変換のジョブの履歴（`jobs`）も取り消しにそろえる。
 *
 * @param db DBの接続
 * @param mediaId 変換の行（`program_media`、`kind = 'converted'`）のID
 * @param now 取り消した時刻
 * @returns 取り消しの結果
 */
export async function cancelConvert(
  db: Database,
  mediaId: number,
  now: Date = new Date(),
): Promise<CancelConvertResult> {
  return db.transaction(async (tx): Promise<CancelConvertResult> => {
    const [media] = await tx
      .select({ programId: programMedia.programId, status: programMedia.status })
      .from(programMedia)
      .where(
        and(
          eq(programMedia.id, mediaId),
          eq(programMedia.kind, 'converted'),
          isNull(programMedia.deletedAt),
        ),
      )
      .for('update');
    if (media === undefined) return { status: 'not_found' };
    if (media.status === 'cancelled') return { status: 'already' };
    if (!IN_PROGRESS.includes(media.status)) return { status: 'not_cancellable' };

    await tx.update(programMedia).set({ status: 'cancelled' }).where(eq(programMedia.id, mediaId));
    await tx
      .update(jobs)
      .set({ state: 'cancelled', finishedAt: now, metrics: null })
      .where(
        and(
          eq(jobs.mediaId, mediaId),
          eq(jobs.kind, 'convert'),
          inArray(jobs.state, ['queued', 'active']),
        ),
      );
    return { status: 'cancelled', programId: media.programId, running: media.status !== 'queued' };
  });
}

/** 取り消した変換（やり直せるもの）の1行 */
export interface CancelledConvert {
  /** 変換の行のID */
  mediaId: number;
  /** 番組のID */
  programId: number;
  /** 番組名 */
  programName: string;
  /** 局の名前 */
  channelName: string;
  /** 番組の開始時刻 */
  startAt: Date;
  /** 番組の長さ（ミリ秒） */
  durationMs: number;
}

/**
 * 取り消した変換のうち、DR（放送画質）が残っているもの（やり直せるもの）を、新しい順に読む
 *
 * @param db DBの接続
 * @returns 取り消した変換（最大{@link CONVERT_FAILURE_LIMIT}件）
 */
export async function listCancelledConverts(db: Database): Promise<CancelledConvert[]> {
  return db
    .select({
      mediaId: programMedia.id,
      programId: programs.id,
      programName: programs.name,
      channelName: channels.name,
      startAt: programs.startAt,
      durationMs: programs.durationMs,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programMedia.programId, programs.id))
    .innerJoin(channels, eq(programs.channelId, channels.id))
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        eq(programMedia.status, 'cancelled'),
        isNull(programMedia.deletedAt),
        drRemainsCondition(),
      ),
    )
    .orderBy(desc(programs.startAt), desc(programMedia.id))
    .limit(CONVERT_FAILURE_LIMIT);
}

/** {@link restartConvert}の結果 */
export type RestartConvertResult =
  /** 変換待ちに戻した。coordinatorが次の突き合わせでキューに積む */
  | { status: 'requeued'; programId: number }
  /** すでに変換待ちか変換中（二重に押された）。何も変えない */
  | { status: 'already' }
  | { status: 'not_found' }
  /** 取り消した状態ではない（変換済み、失敗など） */
  | { status: 'not_cancelled' }
  /** DR（放送画質）がすでに上書きされている。切り出せない */
  | { status: 'gone' };

/**
 * 取り消した変換を、変換待ち（`queued`）に戻す。キューへの積み直しはcoordinatorの突き合わせ（`syncQueuedJobs`）が行う。
 * 行をFOR UPDATEで押さえてからDRの有無を読むので、自動削除や突き合わせとは行の順に直列になる。
 *
 * @param db DBの接続
 * @param mediaId 変換の行のID
 * @returns 戻した結果
 */
export async function restartConvert(db: Database, mediaId: number): Promise<RestartConvertResult> {
  return db.transaction(async (tx): Promise<RestartConvertResult> => {
    const [media] = await tx
      .select({ programId: programMedia.programId, status: programMedia.status })
      .from(programMedia)
      .where(
        and(
          eq(programMedia.id, mediaId),
          eq(programMedia.kind, 'converted'),
          isNull(programMedia.deletedAt),
        ),
      )
      .for('update');
    if (media === undefined) return { status: 'not_found' };
    if (IN_PROGRESS.includes(media.status)) return { status: 'already' };
    if (media.status !== 'cancelled') return { status: 'not_cancelled' };

    const [remains] = await tx
      .select({ ok: sql<boolean>`${drRemainsCondition()}` })
      .from(programMedia)
      .where(eq(programMedia.id, mediaId));
    if (remains?.ok !== true) return { status: 'gone' };

    await tx.update(programMedia).set({ status: 'queued' }).where(eq(programMedia.id, mediaId));
    return { status: 'requeued', programId: media.programId };
  });
}

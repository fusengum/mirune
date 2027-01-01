/**
 * 予約で録った番組の手での削除。
 *
 * webが受け付けた依頼（`retention`キューの`delete-reserved`。ペイロードは`@mirune/shared/queue`の`retentionPayloadSchema`）を
 * coordinatorが行う。ファイルの削除は自動削除と同じ{@link deleteConverted}（行を押さえて読み直す、保存先と
 * `MIRUNE_ARCHIVE_ROOT`の両方の下の通常ファイルのみ）を通すので、ここに新しい削除の経路はない。流れは次のとおり。
 *
 * 1. 判定（`@mirune/shared/domain`の`judgeManualDelete`。webの受付と同じ）。録画中・全録の番組は何もしない
 * 2. 変換の途中（待ち・切り出し・変換・検証）を取り消す（行を`cancelled`にして、{@link cancelStaleConverts}でジョブを片づける）
 * 3. 変換済み、DR（放送画質）の順に消す（行は`deleted`、`deleted_at`付き。`storages.used_bytes`を引く）
 * 4. 予約で録った実体をすべて消せたら、残しているのもやめる（`keeps`の行を消す）
 *
 * 視聴の位置・CM解析の行は、自動削除で消したときと同じく番組に付いたまま残す（番組は残るため）。
 * 途中で止まっても、やり直すと同じ結果になる（ファイルがなければ成功扱い）ので、再試行してよい。
 *
 * @module
 */
import { and, eq, inArray } from 'drizzle-orm';
import {
  channels,
  jobs,
  keeps,
  programMedia,
  programs,
  recordings,
  reservations,
} from '@mirune/shared/db';
import {
  MANUAL_DELETE_CONVERTING,
  type ManualDeleteVerdict,
  isManuallyDeletableOrigin,
  judgeManualDelete,
} from '@mirune/shared/domain';
import { cancelStaleConverts } from './convert-jobs';
import type { Deps } from './deps';
import { pathRejectedMessage } from './notify-messages';
import { raiseNotification } from './notify';
import { deleteConverted } from './retention';

/** {@link deleteReservedProgram}の結果 */
export type DeleteReservedResult =
  /** 判定で断った（録画中、全録の番組、すでにない） */
  | { status: 'refused'; reason: Exclude<ManualDeleteVerdict['kind'], 'ok'> }
  | {
      status: 'done' | 'incomplete';
      deleted: number;
      freedBytes: number;
      /** 取り消した変換の数 */
      cancelled: number;
      /** 保存先の外などで消さなかった、消せなかった、状態が変わっていた実体の数 */
      notDeleted: number;
      /** 残しているのをやめたか（`keeps`の行を消したか） */
      unkept: boolean;
    };

/**
 * 予約で録った番組の実体（変換済みとDR）を手で削除する。
 *
 * @param deps - coordinatorの依存
 * @param programId - 番組のID
 * @returns 削除の結果。判定で断ったときは`refused`、すべて消せたら`done`、消せなかった実体があれば`incomplete`
 */
export async function deleteReservedProgram(
  deps: Deps,
  programId: number,
): Promise<DeleteReservedResult> {
  const { db, log, now } = deps;
  const load = () =>
    db
      .select({
        id: programMedia.id,
        kind: programMedia.kind,
        status: programMedia.status,
        origin: recordings.origin,
        deletedAt: programMedia.deletedAt,
      })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(eq(programMedia.programId, programId));

  const rows = await load();
  const [recordingReservation] = await db
    .select({ id: reservations.id })
    .from(reservations)
    .where(and(eq(reservations.programId, programId), eq(reservations.status, 'recording')))
    .limit(1);
  const verdict = judgeManualDelete(rows, {
    reservationRecording: recordingReservation !== undefined,
  });
  if (verdict.kind !== 'ok') {
    log.info(
      { programId, reason: verdict.kind },
      '予約で録った番組の手での削除は、対象でないので断った',
    );
    return { status: 'refused', reason: verdict.kind };
  }

  // 変換の途中を取り消す。行の状態の条件を付けた更新なので、終わりかけの変換とは行の順に直列になる
  let cancelled = 0;
  const converting = rows.filter(
    (row) =>
      row.deletedAt === null &&
      row.kind === 'converted' &&
      isManuallyDeletableOrigin(row.origin) &&
      (MANUAL_DELETE_CONVERTING as readonly string[]).includes(row.status),
  );
  if (converting.length > 0) {
    const ids = converting.map((row) => row.id);
    const changed = await db
      .update(programMedia)
      .set({ status: 'cancelled' })
      .where(
        and(
          inArray(programMedia.id, ids),
          inArray(programMedia.status, [...MANUAL_DELETE_CONVERTING]),
        ),
      )
      .returning({ id: programMedia.id });
    cancelled = changed.length;
    await db
      .update(jobs)
      .set({ state: 'cancelled', finishedAt: now(), metrics: null })
      .where(
        and(
          inArray(jobs.mediaId, ids),
          eq(jobs.kind, 'convert'),
          inArray(jobs.state, ['queued', 'active']),
        ),
      );
    await cancelStaleConverts(deps);
  }

  // 変換済み → DR。途中で止まっても、やり直すと同じ結果になる（ファイルがなければ成功扱い）
  const targets = (await load())
    .filter(
      (row) =>
        row.deletedAt === null &&
        isManuallyDeletableOrigin(row.origin) &&
        (row.kind === 'converted' ? row.status === 'ready' : row.status === 'recorded'),
    )
    .sort((a, b) => (a.kind === b.kind ? a.id - b.id : a.kind === 'converted' ? -1 : 1));

  let deleted = 0;
  let freedBytes = 0;
  let notDeleted = 0;
  for (const target of targets) {
    const outcome = await deleteConverted(deps, { mediaId: target.id, reason: 'manual' });
    if (outcome.kind === 'deleted') {
      deleted += 1;
      freedBytes += outcome.freedBytes;
      log.info({ mediaId: target.id, programId }, '予約で録った実体を手で削除した');
      continue;
    }
    notDeleted += 1;
    if (outcome.kind === 'rejected') {
      log.error(
        { mediaId: target.id, reason: outcome.message },
        '置き場の外などのため、消さなかった',
      );
      const [program] = await db
        .select({ programName: programs.name, channelName: channels.name })
        .from(programs)
        .innerJoin(channels, eq(channels.id, programs.channelId))
        .where(eq(programs.id, programId));
      await raiseNotification(deps, {
        kind: 'retention_path_rejected',
        severity: 'error',
        message: pathRejectedMessage({
          channelName: program?.channelName ?? '',
          programName: program?.programName ?? '',
          converted: target.kind === 'converted',
        }),
        payload: { mediaId: target.id, programId },
        dedupeKey: `retention_path_rejected:${target.id}`,
        once: true,
      });
    } else if (outcome.kind === 'failed') {
      log.error({ err: outcome.error, mediaId: target.id }, '予約で録った実体を消せなかった');
    } else if (outcome.reason === 'storage_missing') {
      log.warn(
        { mediaId: target.id },
        '録画用のディスクが見つからないので、消さなかった（変換済みの保存先）',
      );
    } else {
      log.info({ mediaId: target.id, reason: outcome.reason }, '状態が変わったので、消さなかった');
    }
  }

  // 予約で録った実体をすべて消せたら、残すのもやめる（残したままだと、番組のない「残す」だけが残る）
  let unkept = false;
  if (notDeleted === 0) {
    const removed = await db
      .delete(keeps)
      .where(eq(keeps.programId, programId))
      .returning({ programId: keeps.programId });
    unkept = removed.length > 0;
  }
  log.info(
    { programId, deleted, cancelled, notDeleted, freedBytes, unkept },
    '予約で録った番組を手で削除した',
  );
  return {
    status: notDeleted === 0 ? 'done' : 'incomplete',
    deleted,
    freedBytes,
    cancelled,
    notDeleted,
    unkept,
  };
}

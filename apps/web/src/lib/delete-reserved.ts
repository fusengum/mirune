/**
 * 予約で録った番組の手での削除。
 *
 * webは「消してよいか」を確かめて依頼を積むところまで。変換の取り消しとファイルの削除はcoordinatorが行う
 * （webからファイルを直接消さない）。判定は共有の`judgeManualDelete`で、coordinatorの実行と同じ。
 *
 * @module
 */
import { and, eq } from 'drizzle-orm';
import { type Database, programMedia, recordings, reservations } from '@mirune/shared/db';
import { type ManualDeleteVerdict, judgeManualDelete } from '@mirune/shared/domain';

/**
 * 番組の実体と予約の状態から、いま手で削除できるかを決める。
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @returns 判定の結果（削除できるか、できないときはその理由）
 */
export async function judgeDeleteReserved(
  db: Database,
  programId: number,
): Promise<ManualDeleteVerdict> {
  const rows = await db
    .select({
      kind: programMedia.kind,
      status: programMedia.status,
      origin: recordings.origin,
      deletedAt: programMedia.deletedAt,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .where(eq(programMedia.programId, programId));
  const [recording] = await db
    .select({ id: reservations.id })
    .from(reservations)
    .where(and(eq(reservations.programId, programId), eq(reservations.status, 'recording')))
    .limit(1);
  return judgeManualDelete(rows, { reservationRecording: recording !== undefined });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * coordinatorが削除を終えるのを待つ（予約で録った実体が残っていなければ終わり）。
 * 削除は数秒で終わるので、押した人には終わってから答える（待ち切れなければ「受け付けた」と答え、画面が読み直す）。
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @param options 待ち方。`timeoutMs`は待つ上限（ミリ秒、既定10秒）、`intervalMs`は確かめる間隔（ミリ秒、既定250）
 * @returns 終われば`true`、待ち切れなければ`false`
 */
export async function waitForDeleted(
  db: Database,
  programId: number,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 250;
  const until = Date.now() + timeoutMs;
  for (;;) {
    if ((await judgeDeleteReserved(db, programId)).kind !== 'ok') return true;
    if (Date.now() >= until) return false;
    await sleep(intervalMs);
  }
}

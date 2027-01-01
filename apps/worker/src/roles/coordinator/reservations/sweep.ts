/**
 * 予約で録ったDRの保存先の走査。
 *
 * coordinatorが15時間を超えて止まっていたなどで、録画の仕組みの予約の一覧からもう結果を読めないとき、
 * archiveの`reserve/`にあるファイルのうち、まだ実体（program_media）に結びついていないものを、予約の行（content_path）から
 * 探して取り込む。予約の行がないファイルは取り込まず、警告のログだけ。維持の時刻に1回。何度呼んでも同じ結果になる。
 *
 * @see docs/design/reservation.md §7.3
 * @module
 */
import { readdir, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { and, desc, eq, notInArray } from 'drizzle-orm';
import { activeStatuses, programMedia, reservations, storages } from '@mirune/shared/db';
import type { Deps } from '../deps';
import { importRecording } from './import';

/** {@link sweepReserveFiles}の結果 */
export interface SweepSummary {
  /** 見つけたファイルの数 */
  files: number;
  /** 取り込んだ数 */
  imported: number;
  /** 予約の行がない・有効な予約の途中（同期に任せる）など */
  skipped: number;
}

/**
 * ディレクトリの下の`.ts`ファイルを再帰的に集める。読めないディレクトリは飛ばす。
 *
 * @param dir 探すディレクトリ
 * @param out 見つけたファイルのパスを追加する配列
 */
async function walk(dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path, out);
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(path);
  }
}

/**
 * 予約で録ったDRのファイルのうち、取り込まれていないものを取り込む。
 *
 * @param deps coordinatorの依存
 * @returns 見つけた数、取り込んだ数、飛ばした数
 */
export async function sweepReserveFiles(deps: Deps): Promise<SweepSummary> {
  const { db, log } = deps;
  const summary: SweepSummary = { files: 0, imported: 0, skipped: 0 };
  // 変換済みの保存先のディスクが外れているあいだは、走査しない（ファイルが見えないだけ）
  if (deps.storageGuard !== undefined && !(await deps.storageGuard.check('archive'))) {
    log.warn('録画用のディスクが見つからないので、予約の録画の走査を飛ばした（変換済みの保存先）');
    return summary;
  }
  // 録画中に作った再生用の行（recording_file）が、予約が終わったあとも残っているもの：取り込みに回す
  // （ファイルがなければ、取り込みがその行を消す。docs/design/reservation.md §16.2）
  const stuck = await db
    .select({ reservation: reservations })
    .from(reservations)
    .innerJoin(programMedia, eq(programMedia.id, reservations.mediaId))
    .where(
      and(
        eq(programMedia.status, 'recording_file'),
        notInArray(reservations.status, [...activeStatuses]),
      ),
    );
  for (const { reservation } of stuck) {
    const mtime = await stat(join(deps.archiveRoot, reservation.contentPath ?? ''))
      .then((info) => info.mtime)
      .catch(() => deps.now());
    const outcome = await importRecording(deps, {
      reservation,
      stoppedAt: mtime,
      failedReason:
        reservation.status === 'failed' ? (reservation.failedReason ?? 'interrupted') : null,
      cancelled: reservation.status === 'cancelled',
    }).catch((error: unknown) => {
      log.error({ err: error, reservationId: reservation.id }, '録画中の行を取り込めなかった');
      return null;
    });
    if (outcome?.kind === 'imported') summary.imported += 1;
  }
  const archives = await db
    .select({ id: storages.id, path: storages.path })
    .from(storages)
    .where(and(eq(storages.kind, 'archive'), eq(storages.enabled, true)));
  const root = resolve(deps.archiveRoot);
  for (const archive of archives) {
    const files: string[] = [];
    await walk(join(archive.path, 'reserve'), files);
    for (const file of files) {
      summary.files += 1;
      const contentPath = relative(root, resolve(file));
      if (contentPath.startsWith('..')) {
        summary.skipped += 1;
        continue;
      }
      const [reservation] = await db
        .select()
        .from(reservations)
        .where(eq(reservations.contentPath, contentPath))
        .orderBy(desc(reservations.id))
        .limit(1);
      if (reservation === undefined) {
        log.warn({ file }, '予約の行のない録画のファイルがある（取り込まない）');
        summary.skipped += 1;
        continue;
      }
      // 取り込み済み、または有効な予約（同期が結果を取り込む）は触らない
      if (
        reservation.mediaId !== null ||
        (activeStatuses as string[]).includes(reservation.status)
      ) {
        summary.skipped += 1;
        continue;
      }
      const mtime = await stat(file)
        .then((info) => info.mtime)
        .catch(() => deps.now());
      const outcome = await importRecording(deps, {
        reservation,
        stoppedAt: mtime,
        failedReason:
          reservation.status === 'failed' ? (reservation.failedReason ?? 'interrupted') : null,
        cancelled: reservation.status === 'cancelled',
      }).catch((error: unknown) => {
        log.error(
          { err: error, file, reservationId: reservation.id },
          '走査で見つけた録画を取り込めなかった',
        );
        return null;
      });
      if (outcome?.kind === 'imported') summary.imported += 1;
      else summary.skipped += 1;
    }
  }
  if (summary.imported > 0) log.info({ ...summary }, '予約で録ったDRの置き場を走査して取り込んだ');
  else log.debug({ ...summary }, '予約で録ったDRの置き場を走査した');
  return summary;
}

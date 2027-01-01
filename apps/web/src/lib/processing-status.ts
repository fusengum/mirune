/**
 * 「処理の状況」のデータをサーバーでまとめて読む。DBとRedisを読む。
 *
 * @see docs/design/settings.md §12
 * @module
 */
import { eq, inArray } from 'drizzle-orm';
import { type Database, programs, recordings } from '@mirune/shared/db';
import { loadCaptionStatus } from './caption-status';
import { readCmQueueSnapshot } from './cm-queue';
import { loadCmStatus } from './cm-status';
import { loadConvertStatus } from './convert-status';
import { loadExportStatus } from './export-status';
import { loadKeepCopyStatus } from './keep-copy-status';
import type { ProcessingStatus } from './processing-status-wire';
import { captionQueueReader, cmQueueSources, storeCopyHeld, webRedis } from './signals';
import { EMPTY_STORE_COPY_STATUS, loadStoreCopyStatus } from './store-copy-status';
import { loadStoreMode } from './store-mode';
import { loadTelopLine } from './telop-status';
import { loadTranscriptLine } from './transcript-status';

/**
 * 「処理の状況」のデータ（変換・CMスキップ・残した番組のDR・DRのまま残す処理・字幕の取り出し・録画のバックアップ）をまとめて読む。
 * DRのまま残す処理の区画は、DR（放送画質）のまま残す間のみ読む（変換して残す間は空）。
 * 画面の最初の描画（app/settings/processing/page.tsx）と、取り直しのAPI（/api/status/processing）が同じものを使う
 *
 * @param db DB
 * @param now いまの時刻
 * @returns 処理の状況
 */
export async function loadProcessingStatus(
  db: Database,
  now: Date = new Date(),
): Promise<ProcessingStatus> {
  const storeMode = await loadStoreMode(db);
  const [convert, cm, keepCopy, storeCopy, caption, transcript, telop, exports] = await Promise.all(
    [
      loadConvertStatus(db, now),
      loadCmStatus(db, (names) => readCmQueueSnapshot(cmQueueSources(), names), now),
      loadKeepCopyStatus(db),
      storeMode === 'dr' ? loadStoreCopyStatus(db, now) : Promise.resolve(EMPTY_STORE_COPY_STATUS),
      loadCaptionStatus(captionQueueReader()),
      loadTranscriptLine(webRedis()),
      loadTelopLine(webRedis()),
      loadExportStatus(db, storeCopyHeld, now),
    ],
  );
  return {
    storeMode,
    recordingNames: await loadRecordingNames(db, [
      ...(caption.current ?? []),
      ...(transcript.current ?? []),
      ...(telop.current ?? []),
    ]),
    convert,
    cm,
    keepCopy,
    storeCopy,
    caption,
    transcript,
    telop,
    export: exports,
  };
}

/**
 * 処理中の録画（字幕の取り出し・音声の文字起こし・テロップの読み取り）の番組名を引く。キューとRedisは録画の番号のみを持つため
 *
 * @param db DB
 * @param running 処理中の録画
 * @returns 録画の番号から番組名への対応。番組のない録画は含めない
 */
async function loadRecordingNames(
  db: Database,
  running: readonly { recordingId: number }[],
): Promise<Record<number, string>> {
  const ids = [...new Set(running.map((r) => r.recordingId))];
  if (ids.length === 0) return {};
  const rows = await db
    .select({ id: recordings.id, name: programs.name })
    .from(recordings)
    .innerJoin(programs, eq(programs.id, recordings.programId))
    .where(inArray(recordings.id, ids));
  return Object.fromEntries(rows.map((row) => [row.id, row.name]));
}

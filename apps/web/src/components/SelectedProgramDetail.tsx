/**
 * 一覧の画面（検索・予約・おすすめ）の上に開く、番組の詳細。サーバーコンポーネント。
 *
 * @module
 */
import { channels as channelsTable } from '@mirune/shared/db';
import { eq } from 'drizzle-orm';
import { getProgramCmMark } from '../lib/cm-marks';
import { getDb } from '../lib/db';
import { getEnv } from '../lib/env';
import { getProgramBackupNote } from '../lib/export-status';
import { getGuideProgram, getProgramInfo } from '../lib/guide';
import { decideProgramState } from '../lib/guide-status';
import { getMaintenanceTime } from '../lib/keeps';
import { getProgramGapNote } from '../lib/program-timeline';
import { getProgramReservationView } from '../lib/reservations';
import { getProgramSeriesCard } from '../lib/series';
import { cmDetectRunningOf } from '../lib/signals';
import { getProgramWatch } from '../lib/watch-states';
import { GuideDetail } from './GuideDetail';

/**
 * 一覧の画面（検索・予約・おすすめ）の上に開く、URLの`?program=`の番組の詳細。閉じると`program`だけを外し、元の一覧に戻る。
 * PCは中央に浮かせたカード（GuideDetailの形）、スマホは下のタブの上の枠。番組がなければ何も出さない
 */
export async function SelectedProgramDetail({
  programId,
  userId,
  now,
}: {
  /** 開く番組のid（URLの`?program=`） */
  programId: number;
  /** 見ているユーザーのid */
  userId: number;
  /** いまの時刻 */
  now: Date;
}) {
  const db = getDb();
  const [selected, maintenanceTime] = await Promise.all([
    getGuideProgram(db, programId, userId),
    getMaintenanceTime(db),
  ]);
  if (selected === null) return null;
  const [info, series, watch, channel, cm, reservation, gapNote, backupNote] = await Promise.all([
    getProgramInfo(db, selected.id),
    getProgramSeriesCard(db, selected.id, userId),
    getProgramWatch(db, userId, selected),
    db
      .select({ name: channelsTable.name })
      .from(channelsTable)
      .where(eq(channelsTable.id, selected.channelId))
      .then((rows) => rows[0]?.name ?? ''),
    getProgramCmMark(db, selected.id, cmDetectRunningOf),
    getProgramReservationView(db, selected.id, now, getEnv().MIRUNE_ARCHIVE_ROOT),
    getProgramGapNote(db, selected),
    getProgramBackupNote(db, selected.id),
  ]);
  return (
    <div className="max-pc:fixed max-pc:inset-x-0 max-pc:bottom-[var(--size-tabbar)] max-pc:z-40 max-pc:flex max-pc:max-h-[60dvh] max-pc:flex-col max-pc:overflow-hidden max-pc:rounded-t-card max-pc:shadow-[0_-8px_24px_rgb(20_30_50/18%)] max-pc:[&>*]:min-h-0 max-pc:[&>*]:flex-[1_1_auto]">
      <GuideDetail
        program={selected}
        channelName={channel}
        state={decideProgramState({ media: selected.media, startAt: selected.startAt, now })}
        info={info}
        seriesCard={series}
        watch={watch}
        cm={cm}
        gapNote={gapNote}
        backupNote={backupNote}
        reservation={reservation}
        maintenanceTime={maintenanceTime}
      />
    </div>
  );
}

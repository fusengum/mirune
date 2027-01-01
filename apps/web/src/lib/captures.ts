/**
 * キャプチャの行の読み書き。
 *
 * 撮った人ごと（`user_id`。NULLはこのMirune共通）で、見える・消せるのは自分のものと共通のもの。
 * ファイルはarchiveの`captures/<file_name>`で、書くのも消すのもstreamer（webはarchiveを読み取りだけでつなぐ）。
 *
 * @see docs/design/capture.md §5
 * @see docs/design/users.md §9
 * @module
 */
import { and, count, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { downloadFileName } from '@mirune/shared/download';
import { type Database, captures, channels, programMedia, programs } from '@mirune/shared/db';
import { displayText } from '@mirune/shared/domain';
import { isPlayableBroadcastRow, isPlayableConverted } from './program-timeline';

/** `captures`テーブルの1行 */
export type CaptureRow = typeof captures.$inferSelect;

/** 一覧と大きく出す面に渡す1枚 */
export interface CaptureItem {
  /** キャプチャのID */
  id: number;
  /** 番組名 */
  title: string;
  /** 局の名前 */
  channelName: string;
  /** 番組の開始時刻 */
  programStartAt: Date;
  /** 番組のタイムライン上の秒（場面の時刻） */
  lineSec: number;
  /** 字幕を重ねたか */
  withCaptions: boolean;
  /** 画像の幅（ピクセル） */
  width: number;
  /** 画像の高さ（ピクセル） */
  height: number;
  /** 撮った時刻 */
  createdAt: Date;
  /** 「この場面から再生」で開く実体。録画が削除されて再生できなければnull */
  playMediaId: number | null;
}

/** 1ページの枚数 */
export const CAPTURES_PER_PAGE = 60;

/**
 * 撮る実体の番組の情報（行にコピーする）を読む
 *
 * @param db DBの接続
 * @param mediaId 撮る実体（`program_media`）のID
 * @returns 番組の情報。実体がなければnull
 */
export async function getCaptureProgram(
  db: Database,
  mediaId: number,
): Promise<{
  programId: number;
  kind: 'broadcast' | 'converted';
  title: string;
  channelName: string;
  startAt: Date;
} | null> {
  const [row] = await db
    .select({
      programId: programs.id,
      kind: programMedia.kind,
      title: programs.name,
      channelName: channels.name,
      startAt: programs.startAt,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(eq(programMedia.id, mediaId));
  return row ?? null;
}

/**
 * キャプチャの行を足す
 *
 * @param db DBの接続
 * @param values 足す行
 * @returns 足した行
 * @throws {@link Error} 行を足せなかったとき
 */
export async function insertCapture(
  db: Database,
  values: typeof captures.$inferInsert,
): Promise<CaptureRow> {
  const [row] = await db.insert(captures).values(values).returning();
  if (row === undefined) throw new Error('キャプチャの行を足せなかった');
  return row;
}

/**
 * 自分のものと共通のものに絞る条件
 *
 * @param userId ユーザーのID
 * @returns where句の条件
 */
const visibleTo = (userId: number) => or(eq(captures.userId, userId), isNull(captures.userId));

/**
 * キャプチャの行を1つ読む（自分のものと共通のもの）
 *
 * @param db DBの接続
 * @param id キャプチャのID
 * @param userId ユーザーのID
 * @returns 行。なければnull
 */
export async function getCapture(
  db: Database,
  id: number,
  userId: number,
): Promise<CaptureRow | null> {
  const [row] = await db
    .select()
    .from(captures)
    .where(and(eq(captures.id, id), visibleTo(userId)));
  return row ?? null;
}

/**
 * キャプチャの行を削除する（自分のものと共通のもの）。ファイルは消さない
 *
 * @param db DBの接続
 * @param id キャプチャのID
 * @param userId ユーザーのID
 * @returns 削除した行。なければnull
 */
export async function deleteCaptureRow(
  db: Database,
  id: number,
  userId: number,
): Promise<CaptureRow | null> {
  const [row] = await db
    .delete(captures)
    .where(and(eq(captures.id, id), visibleTo(userId)))
    .returning();
  return row ?? null;
}

/**
 * 番組ごとの、いま再生できる実体を選ぶ（変換済みを先に。series-episodes.tsのepisodeTargetと同じ順）
 *
 * @param db DBの接続
 * @param programIds 番組のID
 * @returns 番組のIDから実体のIDへの対応
 */
async function playableMediaOf(db: Database, programIds: number[]): Promise<Map<number, number>> {
  if (programIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(programMedia)
    .where(inArray(programMedia.programId, programIds));
  const out = new Map<number, number>();
  for (const pick of [isPlayableConverted, isPlayableBroadcastRow]) {
    for (const row of rows) {
      if (!out.has(row.programId) && pick(row)) out.set(row.programId, row.id);
    }
  }
  return out;
}

/**
 * 新しい順の1ページと、全体の枚数を読む（自分のものと共通のもの）
 *
 * @param db DBの接続
 * @param page ページの番号（1から）
 * @param userId ユーザーのID
 * @returns そのページの一覧と、全体の枚数
 */
export async function listCaptures(
  db: Database,
  page: number,
  userId: number,
): Promise<{ items: CaptureItem[]; total: number }> {
  const [rows, [totals]] = await Promise.all([
    db
      .select()
      .from(captures)
      .where(visibleTo(userId))
      .orderBy(desc(captures.createdAt), desc(captures.id))
      .limit(CAPTURES_PER_PAGE)
      .offset((Math.max(1, page) - 1) * CAPTURES_PER_PAGE),
    db.select({ total: count() }).from(captures).where(visibleTo(userId)),
  ]);
  const playable = await playableMediaOf(db, [
    ...new Set(rows.flatMap((row) => (row.programId === null ? [] : [row.programId]))),
  ]);
  return {
    total: totals?.total ?? 0,
    items: rows.map((row) => ({
      id: row.id,
      title: displayText(row.title),
      channelName: displayText(row.channelName),
      programStartAt: row.programStartAt,
      lineSec: row.lineSec,
      withCaptions: row.withCaptions,
      width: row.width,
      height: row.height,
      createdAt: row.createdAt,
      playMediaId: row.programId === null ? null : (playable.get(row.programId) ?? null),
    })),
  };
}

/**
 * 場面の時刻を、ファイル名の部分にする
 *
 * @param lineSec 番組のタイムライン上の秒
 * @returns `_12m05s`。1時間を超えれば`_1h02m05s`
 */
export function sceneStamp(lineSec: number): string {
  const total = Math.max(0, Math.floor(lineSec));
  const h = Math.floor(total / 3600);
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `_${h}h${m}m${s}s` : `_${m}m${s}s`;
}

/**
 * ダウンロードのファイル名を組み立てる
 *
 * @param row キャプチャの行
 * @returns `放送日_局_番組名_12m05s.jpg`
 */
export function captureFileName(
  row: Pick<CaptureRow, 'title' | 'channelName' | 'programStartAt' | 'lineSec'>,
): string {
  return downloadFileName({
    startAt: row.programStartAt,
    channelName: displayText(row.channelName),
    programName: displayText(row.title),
    ext: '.jpg',
    suffix: sceneStamp(row.lineSec),
  });
}

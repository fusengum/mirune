/**
 * 変換に失敗した番組（`program_media`の`kind = 'converted'`、`status = 'failed'`）を扱う。
 *
 * DR（放送画質）がまだ残っている失敗のみを「失敗」と数え、画面に出し、やり直せる。DRが上書きされたあとの失敗は、
 * どうやってもやり直せないので数えない（行は消さない）。「DRが残っている」は、番組表・保存と同じく
 * 同じ録画（録画のIDが同じ）の放送画質の行が、まだ消えていない状態（`LIVE_BROADCAST`）にあること。
 * 記録がmirakcから消えると、突き合わせが放送画質の行を`overwritten`にするので、上書きの判定はその状態に任せる。
 *
 * @see docs/design/convert-failed-dr.md
 * @module
 */
import { type SQL, and, desc, eq, isNull, sql } from 'drizzle-orm';
import { type Database, channels, programMedia, programs } from '@mirune/shared/db';
import { LIVE_BROADCAST } from './media-states';

/**
 * 「変換の行（メインの`program_media`）と同じ記録の、DR（放送画質）が残っている」の条件を作る。
 * `programMedia`をFROMに持つ問い合わせに、そのまま当てる
 *
 * @returns where句の条件
 */
export function drRemainsCondition(): SQL {
  const statuses = sql.join(
    LIVE_BROADCAST.map((status) => sql`${status}`),
    sql`, `,
  );
  return sql`exists (
    select 1 from program_media as dr
    where dr.kind = 'broadcast'
      and dr.deleted_at is null
      and dr.status in (${statuses})
      and dr.recording_id = ${programMedia.recordingId}
  )`;
}

/**
 * 「同じ録画のDR（放送画質）を、変換の代わりに保存先へ残した（コピー済み）」の条件を作る。
 * 残せた番組は、ホームのバナーと要約の失敗の数に入れない（DRの期限まで出続けるのを避ける）
 *
 * @returns where句の条件
 */
export function drFallbackKeptCondition(): SQL {
  return sql`exists (
    select 1 from program_media as dr
    where dr.kind = 'broadcast'
      and dr.deleted_at is null
      and dr.status = 'copied'
      and dr.fallback_copy_at is not null
      and dr.recording_id = ${programMedia.recordingId}
  )`;
}

/** 変換の代わりにDR（放送画質）を残す処理の状態。`copying`はコピー中、`kept`は残せた、`failed`は残せなかった */
export type FallbackDrState = 'copying' | 'kept' | 'failed';

/** 変換に失敗した番組の1行 */
export interface ConvertFailure {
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
  /** 最後に失敗した変換のエラー。画面にそのまま出さない（言い換えて出す） */
  error: string | null;
  /** 変換の代わりに残すDR（放送画質）の状態。残す対象でなければnull */
  fallback: FallbackDrState | null;
}

/** 一覧に出す上限。これを超えたら新しい順に切る（数は別に数える） */
export const CONVERT_FAILURE_LIMIT = 100;

/**
 * DRが残っている失敗を、新しい順に読む
 *
 * @param db DBの接続
 * @returns 失敗した番組（最大{@link CONVERT_FAILURE_LIMIT}件）
 */
export async function listConvertFailures(db: Database): Promise<ConvertFailure[]> {
  const rows = await db
    .select({
      mediaId: programMedia.id,
      programId: programs.id,
      programName: programs.name,
      channelName: channels.name,
      startAt: programs.startAt,
      durationMs: programs.durationMs,
      error: sql<
        string | null
      >`(select j.error from jobs as j where j.media_id = ${programMedia.id} and j.kind = 'convert' order by j.created_at desc limit 1)`,
      fallback: sql<FallbackDrState | null>`(
        select case
          when dr.fallback_copy_at is null then null
          when dr.status = 'copied' then 'kept'
          when dr.store_copy = 'failed' then 'failed'
          else 'copying'
        end
        from program_media as dr
        where dr.kind = 'broadcast' and dr.deleted_at is null and dr.recording_id = ${programMedia.recordingId}
        order by dr.id limit 1
      )`,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programMedia.programId, programs.id))
    .innerJoin(channels, eq(programs.channelId, channels.id))
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        eq(programMedia.status, 'failed'),
        isNull(programMedia.deletedAt),
        drRemainsCondition(),
      ),
    )
    .orderBy(desc(programs.startAt), desc(programMedia.id))
    .limit(CONVERT_FAILURE_LIMIT);
  return rows;
}

/** {@link retryConvert}の結果 */
export type RetryConvertResult =
  /** 変換待ちに戻した。coordinatorが次の突き合わせでキューに積む */
  | { status: 'requeued'; programId: number }
  /** すでに変換待ちか変換中（二重に押された）。何も変えない */
  | { status: 'already' }
  /** 変換の行がない */
  | { status: 'not_found' }
  /** 失敗した状態ではない（変換済みなど） */
  | { status: 'not_failed' }
  /** DR（放送画質）がすでに上書きされている。やり直しても切り出せない */
  | { status: 'gone' };

/** 変換の途中（変換待ちを含む）の状態の一覧 */
export const IN_PROGRESS = ['queued', 'extracting', 'encoding', 'verifying'];

/**
 * 失敗した変換を、変換待ち（`queued`）に戻す。キューへの積み直しはcoordinatorの突き合わせ（`syncQueuedJobs`）が行う。
 * 待ちの行にジョブがなければ、通常の変換と同じジョブID（`convert-<mediaId>`）、同じ優先度の決め方で積む。
 * 行をFOR UPDATEで押さえてからDRの有無を読むので、自動削除や突き合わせとは行の順に直列になる。
 *
 * @param db DBの接続
 * @param mediaId 変換の行のID
 * @returns 戻した結果
 */
export async function retryConvert(db: Database, mediaId: number): Promise<RetryConvertResult> {
  return db.transaction(async (tx): Promise<RetryConvertResult> => {
    const [media] = await tx
      .select({
        programId: programMedia.programId,
        status: programMedia.status,
      })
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
    if (media.status !== 'failed') return { status: 'not_failed' };

    const [remains] = await tx
      .select({ ok: sql<boolean>`${drRemainsCondition()}` })
      .from(programMedia)
      .where(eq(programMedia.id, mediaId));
    if (remains?.ok !== true) return { status: 'gone' };

    await tx.update(programMedia).set({ status: 'queued' }).where(eq(programMedia.id, mediaId));
    return { status: 'requeued', programId: media.programId };
  });
}

/**
 * URLの変換の行のIDを読む
 *
 * @param value URLの値
 * @returns ID。数字以外・範囲外はnull
 */
export function parseMediaId(value: string): number | null {
  if (!/^\d{1,15}$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

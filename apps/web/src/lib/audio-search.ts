/**
 * 音声の文字起こしの検索の、画面の側の判定。
 *
 * 検索の「音声」「テロップ」を探す場所に出すか、再生画面の「場面を探す」のカードを出すか・何を伝えるかを決める。
 * DB（番組・録画・文字起こし・テロップ）とRedis（文字起こしの追加の状態）を読む。
 *
 * @see docs/design/transcript-search.md §4
 * @module
 */
import { and, eq, gt, sql } from 'drizzle-orm';
import {
  type Database,
  channels,
  programMedia,
  programs,
  readTelopSettings,
  readTranscriptSettings,
  recordingTelops,
  recordingTranscripts,
  recordings,
} from '@mirune/shared/db';
import { isTranscriptTarget, parseProgramGenres } from '@mirune/shared/domain';
import { hasProgramCaptions } from './caption-search';
import { webRedis } from './signals';
import { loadTranscriptLine } from './transcript-status';

/**
 * 文字起こしを追加している環境か判定する（設定の画面「音声の文字起こし」が「追加していません」と出さない環境）。
 * 追加していなければ、検索に「音声」を出さず、音声の行も探さない。Redisを読めないときは、追加している扱い
 *
 * @returns 追加していればtrue
 */
export async function audioSearchAvailable(): Promise<boolean> {
  return (await loadTranscriptLine(webRedis())).visible;
}

/**
 * 探す場所に「テロップ」を出すか判定する。文字起こしと同じasrを追加している環境で、テロップの読み取りがオン、
 * またはテロップの行がある録画が1つでもあれば出す（オフにしても、読み取り済みは探せる）
 *
 * @param db DBの接続
 * @param audioAvailable {@link audioSearchAvailable}の結果
 * @returns 出すならtrue
 */
export async function telopSearchAvailable(
  db: Database,
  audioAvailable: boolean,
): Promise<boolean> {
  if (!audioAvailable) return false;
  if ((await readTelopSettings(db)).enabled) return true;
  const rows = await db
    .select({ id: recordingTelops.recordingId })
    .from(recordingTelops)
    .where(gt(recordingTelops.lineCount, 0))
    .limit(1);
  return rows.length > 0;
}

/**
 * 再生画面の「場面を探す」のカードの状態。字幕・音声・テロップの場面を探せる（search）、
 * 字幕がなく文字起こし待ち（waiting。入力欄は押せない）、出さない（none）
 */
export type SceneCardState =
  | { kind: 'search'; captions: boolean; audio: boolean; telop: boolean }
  | { kind: 'waiting' }
  | { kind: 'none' };

/**
 * 音声の行がある録画を持つ番組か判定する（文字起こしの結果が空のものは数えない）
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @returns あればtrue
 */
async function hasProgramAudio(db: Database, programId: number): Promise<boolean> {
  const rows = await db
    .select({ id: recordingTranscripts.recordingId })
    .from(recordingTranscripts)
    .innerJoin(recordings, eq(recordings.id, recordingTranscripts.recordingId))
    .where(and(eq(recordings.programId, programId), gt(recordingTranscripts.lineCount, 0)))
    .limit(1);
  return rows.length > 0;
}

/**
 * テロップの行がある録画を持つ番組か判定する
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @returns あればtrue
 */
async function hasProgramTelops(db: Database, programId: number): Promise<boolean> {
  const rows = await db
    .select({ id: recordingTelops.recordingId })
    .from(recordingTelops)
    .innerJoin(recordings, eq(recordings.id, recordingTelops.recordingId))
    .where(and(eq(recordings.programId, programId), gt(recordingTelops.lineCount, 0)))
    .limit(1);
  return rows.length > 0;
}

/**
 * 文字起こし待ちか判定する。設定がオンで、録画のどれかが、待ち（queued）か、対象のジャンルで未着手（行がなく、読めるファイルがある）であれば待ち。
 * 読むファイルの条件は`listTranscriptCandidates`と同じ（全録のリングだけにあるDRは読まない）
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @returns 待ちならtrue
 */
async function isWaitingForTranscript(db: Database, programId: number): Promise<boolean> {
  const settings = await readTranscriptSettings(db);
  if (!settings.enabled) return false;
  const rows = await db
    .select({
      status: recordingTranscripts.status,
      genres: programs.genres,
      readable: sql<boolean>`exists (
        select 1 from ${programMedia} m
        where m.recording_id = ${recordings.id} and m.deleted_at is null
          and m.path is not null and m.storage_id is not null
          and ((m.kind = 'converted' and m.status = 'ready')
            or (m.kind = 'broadcast' and m.status in ('recorded', 'copied')))
      )`,
    })
    .from(recordings)
    .innerJoin(programs, eq(programs.id, recordings.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(recordingTranscripts, eq(recordingTranscripts.recordingId, recordings.id))
    .where(eq(recordings.programId, programId));
  return rows.some(
    (row) =>
      row.status === 'queued' ||
      (row.status === null &&
        row.readable &&
        isTranscriptTarget(parseProgramGenres(row.genres), settings.genres)),
  );
}

/**
 * 再生画面の「場面を探す」のカードの出し方を決める。`audioAvailable`が偽なら、音声は数えない
 *
 * @param db DBの接続
 * @param programId 番組のID
 * @param audioAvailable {@link audioSearchAvailable}の結果
 * @returns カードの状態
 */
export async function loadSceneCardState(
  db: Database,
  programId: number,
  audioAvailable: boolean,
): Promise<SceneCardState> {
  const [captions, audio, telop] = await Promise.all([
    hasProgramCaptions(db, programId),
    audioAvailable ? hasProgramAudio(db, programId) : Promise.resolve(false),
    audioAvailable ? hasProgramTelops(db, programId) : Promise.resolve(false),
  ]);
  if (captions || audio || telop) return { kind: 'search', captions, audio, telop };
  if (audioAvailable && (await isWaitingForTranscript(db, programId))) return { kind: 'waiting' };
  return { kind: 'none' };
}

/**
 * POST /api/captures：いま再生している場面のキャプチャを作る。
 *
 * 呼び出せる人：ユーザーを選択した人（管理者・標準ユーザーとも）。
 *
 * @see docs/design/capture.md §1、§6
 * @module
 */
import { z } from 'zod';
import { CAPTURE_OVERLAY_MAX_BASE64 } from '@mirune/shared/playback';
import { getCurrentUser } from '../../../lib/current-user';
import { json, viewerRequired } from '../../../lib/api';
import { getCaptureProgram, insertCapture } from '../../../lib/captures';
import { getDb } from '../../../lib/db';
import { getEnv } from '../../../lib/env';
import { isInsideRoot } from '../../../lib/paths';
import { getPlaybackSource } from '../../../lib/programs';
import {
  StreamerError,
  captureStreamer,
  deleteStreamerCapture,
  streamerSourceOf,
} from '../../../lib/streamer';

export const dynamic = 'force-dynamic';

/** 記録の頭からの秒（0〜48時間） */
const position = z
  .number()
  .min(0)
  .max(48 * 3600);

/** 要求の本文 */
const bodySchema = z.object({
  /** 再生している実体（放送画質または変換済み）の番号 */
  mediaId: z.number().int().positive(),
  /** 実体の記録の頭からの秒（セッションのoriginSec + 映像のcurrentTime） */
  recordSec: position,
  /** タイムラインの秒（場面の時刻と「この場面から再生」に使う） */
  lineSec: position,
  /** 字幕の絵（透明なPNGのbase64）。字幕を表示していて、字幕文が出ていたときのみ */
  captionsPng: z.base64().min(1).max(CAPTURE_OVERLAY_MAX_BASE64).optional(),
});

/**
 * いま再生している場面をキャプチャする。再生元はDBの値だけを使い、
 * 利用者からは番号と位置（と字幕の絵）しか受け取らない。1枚を取り出してファイルを書くのはstreamer
 *
 * @param request 要求（本文は`{ mediaId, recordSec, lineSec, captionsPng? }`）
 * @returns 201 `{ capture: { id, withCaptions } }`。400 `{ error: 'bad_request' }`。
 * 401 `{ error: 'viewer_required' }`。404 `{ error: 'not_found' }`（再生元がない、保存先の外）。
 * 502 `{ error: 'capture_failed' }`。503 `{ error: 'capture_busy' }`
 */
export async function POST(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const env = getEnv();
  const db = getDb();
  const [source, program] = await Promise.all([
    getPlaybackSource(db, body.data.mediaId),
    getCaptureProgram(db, body.data.mediaId),
  ]);
  if (source === null || program === null) return json(404, { error: 'not_found' });
  if (
    (source.kind === 'converted' || source.kind === 'broadcast_copy') &&
    !isInsideRoot(env.MIRUNE_ARCHIVE_ROOT, source.path)
  ) {
    return json(404, { error: 'not_found' });
  }

  let shot;
  try {
    shot = await captureStreamer(env.MIRUNE_STREAMER_URL, {
      mediaId: source.mediaId,
      atSec: body.data.recordSec,
      ...(body.data.captionsPng === undefined ? {} : { overlayPng: body.data.captionsPng }),
      ...streamerSourceOf(source),
    });
  } catch (error) {
    if (error instanceof StreamerError) {
      if (error.code === 'capture_busy') return json(503, { error: 'capture_busy' });
      if (error.code === 'invalid_request') return json(400, { error: 'bad_request' });
      console.error(`キャプチャできなかった（media ${source.mediaId}）：${error.message}`);
      return json(502, { error: 'capture_failed' });
    }
    throw error;
  }

  try {
    const row = await insertCapture(db, {
      userId: user.id,
      programId: program.programId,
      mediaId: source.mediaId,
      lineSec: body.data.lineSec,
      recordSec: body.data.recordSec,
      variant: program.kind,
      withCaptions: body.data.captionsPng !== undefined,
      fileName: shot.file,
      width: shot.width,
      height: shot.height,
      sizeBytes: shot.sizeBytes,
      title: program.title,
      channelName: program.channelName,
      programStartAt: program.startAt,
    });
    return json(201, { capture: { id: row.id, withCaptions: row.withCaptions } });
  } catch (error) {
    // 行を足せなければ、書いたファイルを残さない
    await deleteStreamerCapture(env.MIRUNE_STREAMER_URL, shot.file).catch(() => undefined);
    throw error;
  }
}

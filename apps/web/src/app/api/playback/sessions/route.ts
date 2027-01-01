/**
 * POST /api/playback/sessions。再生のセッションを始める。
 *
 * 呼び出せる人：標準ユーザーを含む、
 * ユーザーを選択した利用者（既定の解像度と互換性の設定は自分の分を使う）。
 *
 * @module
 */
import { getCurrentUser } from '../../../../lib/current-user';
import { z } from 'zod';
import {
  MASTER_PLAYLIST_FILE,
  audioSelectionSchema,
  resolutionSchema,
  sessionIdSchema,
  streamCodecSchema,
} from '@mirune/shared/playback';
import { json, viewerRequired } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { getEnv } from '../../../../lib/env';
import { isInsideRoot } from '../../../../lib/paths';
import { chooseResolution } from '../../../../lib/playback-start';
import { getPlaybackSource } from '../../../../lib/programs';
import { startTimer } from '../../../../lib/route-timing';
import { StreamerError, startStreamerSession, streamerSourceOf } from '../../../../lib/streamer';
import { applyCompatibility } from '../../../../lib/player-codecs';
import { getDefaultResolution, getPreferCompatibility } from '../../../../lib/users';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  /** 再生する実体（放送画質または変換済み）の番号 */
  mediaId: z.number().int().positive(),
  /** 選んだ解像度。なければ利用者の既定の解像度 */
  resolution: resolutionSchema.optional(),
  /** 記録の頭からの位置（秒）。解像度や実体の切り替え、離れた位置への移動で使う */
  startSec: z
    .number()
    .min(0)
    .max(48 * 3600)
    .optional(),
  /** この端末が再生できる映像のコーデック（ブラウザに問い合わせた結果）。なければH.264のみとする */
  codecs: z.array(streamCodecSchema).min(1).max(2).optional(),
  /** これを終えてから始める（同時数の上限を超えないように） */
  replaceSessionId: sessionIdSchema.optional(),
  /** 送る音声（副音声、二か国語の主／副）。なければ主音声をそのまま */
  audio: audioSelectionSchema.optional(),
  /** 音声のフィルターを作り直さない（音声の形式の変化で止まった位置からの作り直し） */
  keepAudioFilters: z.boolean().optional(),
});

/**
 * 再生を始める。再生元（変換済みのファイル、放送画質の記録）はDBの値だけを使う
 * （利用者からは番号と、解像度・位置しか受け取らない）。
 *
 * @returns 201 セッションの情報（streamerの応答に、`playlistUrl`、`masterPlaylistUrl`、
 *   `resolution`、`variant`（`converted`または`broadcast`）を加えたもの）、
 *   400 `{ error: 'bad_request' }`、401 `{ error: 'viewer_required' }`、
 *   404 `{ error: 'not_found' | 'ring_unreadable' | 'source_unavailable' }`
 *   （再生元がない・読めない）、
 *   503 `{ error: 'too_many_sessions' | 'transcode_busy' }`（同時数の上限）、
 *   502 `{ error: 'unavailable' }`（streamerに届かない）
 */
export async function POST(request: Request): Promise<Response> {
  const timer = startTimer('sessions');
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  timer.lap('auth');

  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });

  const env = getEnv();
  const db = getDb();
  timer.lap('body');
  const source = await getPlaybackSource(db, body.data.mediaId);
  timer.lap('source');
  if (source === null) return json(404, { error: 'not_found' });
  if (
    (source.kind === 'converted' || source.kind === 'broadcast_copy') &&
    !isInsideRoot(env.MIRUNE_ARCHIVE_ROOT, source.path)
  ) {
    console.error(
      `変換版の場所が置き場の外にある（media ${source.mediaId}）：${source.path}（置き場 ${env.MIRUNE_ARCHIVE_ROOT}）`,
    );
    return json(404, { error: 'not_found' });
  }

  const [defaultResolution, preferCompatibility] = await Promise.all([
    getDefaultResolution(db, user.id),
    getPreferCompatibility(db, user.id),
  ]);
  const wanted = body.data.resolution ?? defaultResolution;
  timer.lap('resolution');
  // 「互換性を優先する」の利用者には、端末がHEVCを再生できてもH.264で送る
  const codecs = applyCompatibility(body.data.codecs ?? ['h264'], preferCompatibility);
  const resolution = chooseResolution(source, wanted);
  const common = {
    mediaId: source.mediaId,
    resolution,
    sourceHeight: source.sourceHeight,
    startSec: body.data.startSec ?? 0,
    codecs,
    ...(body.data.replaceSessionId === undefined ? {} : { replaces: body.data.replaceSessionId }),
    ...(body.data.audio === undefined ? {} : { audio: body.data.audio }),
    ...(body.data.keepAudioFilters === true ? { keepAudioFilters: true } : {}),
    // 音声は変換し直す。番組の主音声が5.1chなら6chのまま、それ以外は2chで送る
    audioChannels: source.audioChannels,
  };

  try {
    const started = await startStreamerSession(env.MIRUNE_STREAMER_URL, {
      ...common,
      ...streamerSourceOf(source),
    });
    // streamerの中の時間（前のセッションを終える、位置を決める、最初のセグメントまで）はその側のログにある。ここでは
    // streamerへの往復全体を1つの段階として数え、ブラウザが測った応答の時間との差から、経路の待ちを見分ける
    timer.lap('streamer');
    timer.done({ replace: body.data.replaceSessionId !== undefined, source: source.kind });
    return json(
      201,
      {
        ...started,
        playlistUrl: `/api/playback/hls/${started.sessionId}/index.m3u8`,
        // Safariのそのままの再生はこちらを読む（CODECSつきのマスター。docs/design/playback.md §12.6）
        masterPlaylistUrl: `/api/playback/hls/${started.sessionId}/${MASTER_PLAYLIST_FILE}`,
        resolution,
        variant: source.kind === 'converted' ? 'converted' : 'broadcast',
      },
      { 'server-timing': timer.serverTiming() },
    );
  } catch (error) {
    if (error instanceof StreamerError) {
      if (error.code === 'too_many_sessions') return json(503, { error: 'too_many_sessions' });
      if (error.code === 'transcode_busy') return json(503, { error: 'transcode_busy' });
      // 全録から外した局のリングは、同じマシンで読めるときのみ再生できる
      if (error.code === 'ring_unreadable') return json(404, { error: 'ring_unreadable' });
      if (error.code === 'source_unavailable') {
        console.error(`再生元が読めない（media ${source.mediaId}）：${error.message}`);
        return json(404, { error: 'source_unavailable' });
      }
      if (error.code === 'file_not_found' || error.code === 'invalid_path') {
        console.error(
          `再生を始められない（media ${source.mediaId}）：${error.code} ${error.message}`,
        );
        return json(404, { error: 'not_found' });
      }
      console.error(
        `再生を始められない（media ${source.mediaId}）：${error.code} ${error.message}`,
      );
    } else {
      console.error('再生を始められない', error);
    }
    return json(502, { error: 'unavailable' });
  }
}

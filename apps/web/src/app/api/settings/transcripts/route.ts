/**
 * 音声の文字起こしの設定。
 *
 * GET・PUT /api/settings/transcripts。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import {
  countTranscriptsRemovedBy,
  loadTranscriptSettings,
  saveTranscriptSettings,
  transcriptSettingsSaveSchema,
} from '../../../../lib/settings-transcripts';
import { signalReconcile } from '../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * 音声の文字起こしの設定`{enabled, genres}`を返す。
 * `?genres=1,2,3`を付けると、そのジャンルだけを選んだときに文字起こしの結果が消える番組の数`removeCount`を添える（ジャンルを外すときの確認の文に使う）。
 *
 * @returns 次の応答。
 * - 200 `{ enabled, genres }`（`genres`を付けたときは`removeCount`も）
 * - 400 `{ error: 'bad_request' }`（`genres`に整数でない値がある）
 */
export async function GET(request: Request): Promise<Response> {
  const db = getDb();
  const settings = await loadTranscriptSettings(db);
  const query = new URLSearchParams(request.url.split('?')[1] ?? '').get('genres');
  if (query === null) return json(200, settings);
  const genres = query === '' ? [] : query.split(',').map(Number);
  if (genres.some((value) => !Number.isInteger(value))) return json(400, { error: 'bad_request' });
  return json(200, { ...settings, removeCount: await countTranscriptsRemovedBy(db, genres) });
}

/**
 * 保存する（オン・オフとジャンルのどちらか、または両方）。選べない番号が混じっていれば何も書かない。
 * 通れば、外したジャンルの文字起こしを消し、足したジャンルの番組を新しい順に積んでもらうため、突き合わせのシグナルを出す（数秒で片づく。シグナルが届かなくても、5分ごとの突き合わせが行う）。
 *
 * @returns 次の応答。
 * - 200 `{ saved: true, ... }`（保存した設定）
 * - 400 `{ error: 'bad_request' }`（本文が不正）
 */
export async function PUT(request: Request): Promise<Response> {
  const body = transcriptSettingsSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const saved = await saveTranscriptSettings(getDb(), body.data);
  signalReconcile();
  return json(200, { saved: true, ...saved });
}

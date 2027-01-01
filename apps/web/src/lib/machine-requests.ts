/**
 * マシンの追加、チューナーの検出、保存先の確認と追加の依頼の処理。
 *
 * 初期設定のAPI（`/api/setup/*`。完了後は受け付けない）と、設定画面のAPI（`/api/settings/machines/*`）が
 * 同じ処理を使う。初期設定が完了しているかの確認は呼び出し側が行う。
 *
 * @see docs/design/settings.md §10.6
 * @module
 */

import { z } from 'zod';
import { json } from './api';
import { getDb } from './db';
import {
  addStorage,
  createHost,
  createSetupTask,
  hostCreateSchema,
  storageAddSchema,
} from './setup';
import { signalSetupTask } from './signals';

const probeSchema = z.object({
  kind: z.enum(['ring', 'archive']),
  path: z.string().startsWith('/').max(300),
});

/**
 * URLのIDを読む。
 *
 * @param value URLのIDの文字列
 * @returns ID。正の整数でなければnull
 */
export const parseId = (value: string): number | null => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
};

/**
 * チューナーのあるマシンを登録する。
 *
 * @param request 登録の要求（本文は`hostCreateSchema`のJSON）
 * @returns 201（`{ id }`）、400（`bad_request`、または登録できない理由の`error`）
 */
export async function handleHostCreate(request: Request): Promise<Response> {
  const body = hostCreateSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await createHost(getDb(), body.data);
  if (!result.ok) return json(400, { error: result.error });
  return json(201, { id: result.id });
}

/**
 * ネットワーク越しのマシンのチューナーの検出を頼む。結果は作業（tasks）を読む。
 *
 * @param userId 頼んだユーザーのID
 * @param hostId URLのマシンのID
 * @returns 202（`{ taskId, enqueued }`）、404（`not_found`）、キューに積めなかったときは502（同じ本文）
 */
export async function handleDetect(userId: number | null, hostId: string): Promise<Response> {
  const id = parseId(hostId);
  if (id === null) return json(404, { error: 'not_found' });
  const created = await createSetupTask(
    getDb(),
    userId,
    { kind: 'detect-tuners', hostId: id },
    { enqueue: signalSetupTask },
  );
  return json(created.enqueued ? 202 : 502, { taskId: created.id, enqueued: created.enqueued });
}

// source：このマシンの局の読み方（auto：調べられれば調べる、last：前の結果から。省けばauto）
const channelSourceSchema = z.enum(['auto', 'last']).default('auto');
const channelReadSchema = z.object({ source: channelSourceSchema });
const channelImportSchema = z.object({
  types: z.array(z.enum(['GR', 'BS', 'CS'])).min(1),
  source: channelSourceSchema,
});

/**
 * マシンが受けられる局の数を読む作業を頼む（何も書かない）。結果は作業（tasks）を読む。
 *
 * @param request 作業の要求（本文は`{ source }`。省いてよく、省けば`auto`）
 * @param userId 頼んだユーザーのID
 * @param hostId URLのマシンのID
 * @returns 202（`{ taskId, enqueued }`）、400（`bad_request`）、404（`not_found`）、キューに積めなかったときは502（同じ本文）
 */
export async function handleChannelsRead(
  request: Request,
  userId: number | null,
  hostId: string,
): Promise<Response> {
  const id = parseId(hostId);
  if (id === null) return json(404, { error: 'not_found' });
  // 本文は省ける（省けばauto）
  const body = channelReadSchema.safeParse((await request.json().catch(() => null)) ?? {});
  if (!body.success) return json(400, { error: 'bad_request' });
  const created = await createSetupTask(
    getDb(),
    userId,
    { kind: 'read-channels', hostId: id, source: body.data.source },
    { enqueue: signalSetupTask },
  );
  return json(created.enqueued ? 202 : 502, { taskId: created.id, enqueued: created.enqueued });
}

/**
 * マシンが受けられる局のうち、選んだ放送の種類の局を取り込む作業を頼む。結果は作業（tasks）を読む。
 *
 * @param request 作業の要求（本文は`{ types, source }`）
 * @param userId 頼んだユーザーのID
 * @param hostId URLのマシンのID
 * @returns 202（`{ taskId, enqueued }`）、400（`bad_request`）、404（`not_found`）、キューに積めなかったときは502（同じ本文）
 */
export async function handleChannelsImport(
  request: Request,
  userId: number | null,
  hostId: string,
): Promise<Response> {
  const id = parseId(hostId);
  if (id === null) return json(404, { error: 'not_found' });
  const body = channelImportSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const created = await createSetupTask(
    getDb(),
    userId,
    {
      kind: 'import-channels',
      hostId: id,
      types: [...new Set(body.data.types)],
      source: body.data.source,
    },
    { enqueue: signalSetupTask },
  );
  return json(created.enqueued ? 202 : 502, { taskId: created.id, enqueued: created.enqueued });
}

/**
 * 保存先のディレクトリの確認（作って容量を測る）を頼む。
 *
 * @param request 確認の要求（本文は`{ kind, path }`）
 * @param userId 頼んだユーザーのID
 * @returns 202（`{ taskId, enqueued }`）、400（`bad_request`）、キューに積めなかったときは502（同じ本文）
 */
export async function handleStorageProbe(
  request: Request,
  userId: number | null,
): Promise<Response> {
  const body = probeSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const created = await createSetupTask(
    getDb(),
    userId,
    {
      kind: 'probe-storage',
      storageKind: body.data.kind,
      path: body.data.path.replace(/(?<=.)\/+$/, ''),
    },
    { enqueue: signalSetupTask },
  );
  return json(created.enqueued ? 202 : 502, { taskId: created.id, enqueued: created.enqueued });
}

/**
 * 確認の済んだディレクトリを保存先として登録する。
 *
 * @param request 登録の要求（本文は`storageAddSchema`のJSON）
 * @returns 201（`{ id }`）、400（`bad_request`、または登録できない理由の`error`）
 */
export async function handleStorageAdd(request: Request): Promise<Response> {
  const body = storageAddSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await addStorage(getDb(), body.data);
  if (!result.ok) return json(400, { error: result.error });
  return json(201, { id: result.id });
}

/**
 * B-CASのカードリーダーの確認を頼む（設定「マシンとチューナー」。初期設定のあとでも使える）。結果は作業（tasks）を読む。
 *
 * @param userId 頼んだユーザーのID
 * @returns 202（`{ taskId, enqueued }`）、キューに積めなかったときは502（同じ本文）
 */
export async function handleCardReaderCheck(userId: number | null): Promise<Response> {
  const created = await createSetupTask(
    getDb(),
    userId,
    { kind: 'check-card-reader' },
    { enqueue: signalSetupTask },
  );
  return json(created.enqueued ? 202 : 502, { taskId: created.id, enqueued: created.enqueued });
}

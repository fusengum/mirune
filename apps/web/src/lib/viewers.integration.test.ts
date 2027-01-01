import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  type Database,
  captures,
  createDb,
  createViewer,
  insertKeep,
  keepOwners,
  keeps,
  listViewers,
  runMigrations,
  seed,
  settings,
  users,
} from '@mirune/shared/db';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';

/*
 * ユーザー（docs/design/users.md §3〜§5）を、本物のPostgresで確かめる：足す・選ぶ（PIN）・変える・忘れる、
 * 端末の印で今の人が決まること、PINの間違いの回数の制限（人ごとに5回で1分）、鍵がなければ印は合わないこと。
 */

const holder = vi.hoisted((): { db: Database | undefined; deleted: string[] } => ({
  db: undefined,
  deleted: [],
}));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./env', () => ({ getEnv: () => ({ MIRUNE_STREAMER_URL: 'http://worker:9100' }) }));
vi.mock('./streamer', () => ({
  deleteStreamerCapture: (_url: string, file: string) => {
    holder.deleted.push(file);
    return Promise.resolve();
  },
}));

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  holder.db = db;
  await runMigrations(db, migrationsFolder);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

const { currentUserFromToken, forgetCurrentUser } = await import('./current-user');
const { checkViewerPin, forgetViewerKey, viewerPinLimiter } = await import('./viewers');
const api = await import('./viewers-api');
const { viewerTokenFromHeader } = await import('./viewer-cookie');

const request = (body: unknown, cookie?: string, method = 'POST'): Request =>
  new Request('http://192.0.2.10:8730/api/viewers', {
    method,
    headers: { 'content-type': 'application/json', ...(cookie === undefined ? {} : { cookie }) },
    body: JSON.stringify(body),
  });

/** 応答のSet-Cookieから、次の要求のCookieヘッダーを作る */
const cookieOf = (response: Response): string | undefined => {
  const header = response.headers.get('set-cookie');
  const token = viewerTokenFromHeader(header?.split(';')[0] ?? null);
  return token === undefined ? undefined : `mirune-viewer=${token}`;
};
const tokenOf = (cookie: string | undefined): string | undefined =>
  viewerTokenFromHeader(cookie ?? null);

beforeEach(async () => {
  await db.delete(users);
  await db.delete(settings);
  await seed(db);
  forgetCurrentUser();
  forgetViewerKey();
  // PINの回数の制限を作り直す
  delete (globalThis as { miruneViewerLimiter?: unknown }).miruneViewerLimiter;
  holder.deleted = [];
});

describe('ユーザーの追加と、端末が覚えた人', () => {
  it('最初の人は管理者でPINが必須。作ると、その人をこの端末が覚える（HttpOnly、SameSite=Lax）', async () => {
    const noPin = await api.handleCreateViewer(request({ name: 'はるか', color: 'red' }));
    expect(noPin.status).toBe(400);
    expect(await noPin.json()).toEqual({ error: 'pin_required' });
    const created = await api.handleCreateViewer(
      request({ name: 'はるか', color: 'red', pin: '1234' }),
    );
    expect(created.status).toBe(201);
    expect((await listViewers(db))[0]?.role).toBe('admin');
    const header = created.headers.get('set-cookie') ?? '';
    expect(header).toMatch(/^mirune-viewer=\d+\.\d+\./);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Lax');
    expect(header).not.toContain('Secure');
    const cookie = cookieOf(created);
    expect((await currentUserFromToken(tokenOf(cookie)))?.displayName).toBe('はるか');
  });

  it('PINのない1人は印がなくてもその人。PINのある管理者は、印がなければPINを入力する', async () => {
    await createViewer(db, { name: 'ひとり', color: 'blue', pinHash: null });
    forgetCurrentUser();
    expect((await currentUserFromToken(undefined))?.displayName).toBe('ひとり');
    await db.delete(users);
    forgetCurrentUser();
    await api.handleCreateViewer(request({ name: 'はるか', color: 'red', pin: '1234' }));
    expect(await currentUserFromToken(undefined)).toBeNull();
  });

  it('2人目からは管理者だけが足せる。足した端末は今の人を覚え、印のない端末は選び直しになる', async () => {
    const first = await api.handleCreateViewer(
      request({ name: 'はるか', color: 'red', pin: '1234' }),
    );
    // 印のない要求と、標準ユーザーの印では足せない
    const anonymous = await api.handleCreateViewer(request({ name: 'そら', color: 'purple' }));
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({ error: 'viewer_required' });
    const second = await api.handleCreateViewer(
      request({ name: 'そら', color: 'purple' }, cookieOf(first)),
    );
    expect(second.status).toBe(201);
    expect((await listViewers(db)).map((v) => v.role)).toEqual(['admin', 'standard']);
    // 足した端末は、足したときの今の人（はるか）を覚えた
    const cookie = cookieOf(second);
    expect(cookie).toBeDefined();
    expect((await currentUserFromToken(tokenOf(cookie)))?.displayName).toBe('はるか');
    // ほかの端末（印なし）は選び直し
    expect(await currentUserFromToken(undefined)).toBeNull();
    const standard = await api.handleSelectViewer(
      request({}),
      String((await listViewers(db))[1]?.id),
    );
    const forbidden = await api.handleCreateViewer(
      request({ name: 'あおい', color: 'gray' }, cookieOf(standard)),
    );
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: 'admin_required' });
  });

  it('名前の問題は400、9人目は409', async () => {
    const first = await api.handleCreateViewer(
      request({ name: 'はるか', color: 'red', pin: '1234' }),
    );
    const cookie = cookieOf(first);
    const dup = await api.handleCreateViewer(request({ name: 'はるか', color: 'blue' }, cookie));
    expect(dup.status).toBe(400);
    expect(await dup.json()).toEqual({ error: 'duplicate' });
    expect(
      (await api.handleCreateViewer(request({ name: 'x', color: 'pink' }, cookie))).status,
    ).toBe(400);
    expect(
      (await api.handleCreateViewer(request({ name: 'x', color: 'blue', pin: '12' }, cookie)))
        .status,
    ).toBe(400);
    for (let i = 1; i < 8; i += 1) {
      await api.handleCreateViewer(request({ name: `人${i}`, color: 'gray' }, cookie));
    }
    const ninth = await api.handleCreateViewer(request({ name: '9人目', color: 'gray' }, cookie));
    expect(ninth.status).toBe(409);
    expect(await ninth.json()).toEqual({ error: 'limit' });
  });

  it('書き換えた印・消えた人の印は合わない', async () => {
    const first = await api.handleCreateViewer(
      request({ name: 'はるか', color: 'red', pin: '1234' }),
    );
    await api.handleCreateViewer(request({ name: 'そら', color: 'purple' }, cookieOf(first)));
    const token = tokenOf(cookieOf(first));
    expect(token).toBeDefined();
    const [haruka, sora] = await listViewers(db);
    const forged = (token ?? '').replace(new RegExp(`^${haruka?.id}\\.`), `${sora?.id}.`);
    expect(await currentUserFromToken(forged)).toBeNull();
    expect((await currentUserFromToken(token))?.id).toBe(haruka?.id);
  });
});

describe('PIN', () => {
  async function twoWithPin() {
    const first = await api.handleCreateViewer(
      request({ name: 'はるか', color: 'red', pin: '1234' }),
    );
    await api.handleCreateViewer(request({ name: 'そら', color: 'purple' }, cookieOf(first)));
    const [haruka, sora] = await listViewers(db);
    if (haruka === undefined || sora === undefined) throw new Error('人がいない');
    return { first, haruka, sora };
  }

  it('PINのある人は、PINが合うときのみ選べる。PINのない人はそのまま選べる', async () => {
    const { haruka, sora } = await twoWithPin();
    const idParam = String(haruka.id);
    const none = await api.handleSelectViewer(request({}), idParam);
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: 'wrong_pin' });
    const wrong = await api.handleSelectViewer(request({ pin: '0000' }), idParam);
    expect(wrong.status).toBe(401);
    const right = await api.handleSelectViewer(request({ pin: '1234' }), idParam);
    expect(right.status).toBe(200);
    expect((await currentUserFromToken(tokenOf(cookieOf(right))))?.id).toBe(haruka.id);
    expect((await api.handleSelectViewer(request({}), String(sora.id))).status).toBe(200);
    expect((await api.handleSelectViewer(request({}), '999999')).status).toBe(404);
  });

  it('PINのハッシュは画面とAPIの応答に出ない', async () => {
    const created = await api.handleCreateViewer(
      request({ name: 'はるか', color: 'red', pin: '1234' }),
    );
    const text = JSON.stringify(await created.json());
    expect(text).not.toContain('scrypt');
    expect(text).toContain('"hasPin":true');
  });

  it('5回続けて間違えると1分待たせ、待っている間は合っていても通さない。ほかの人は影響を受けない', async () => {
    const { haruka } = await twoWithPin();
    const t0 = 1_000_000;
    for (let i = 1; i <= 4; i += 1) {
      expect(await checkViewerPin(db, haruka.id, '0000', t0)).toEqual({
        ok: false,
        reason: 'wrong_pin',
      });
    }
    expect(await checkViewerPin(db, haruka.id, '0000', t0)).toEqual({
      ok: false,
      reason: 'too_many_attempts',
      retryAfterSec: 60,
    });
    expect(await checkViewerPin(db, haruka.id, '1234', t0 + 30_000)).toMatchObject({
      reason: 'too_many_attempts',
      retryAfterSec: 30,
    });
    // 待ったあと、合えば通り、数え直す
    expect(await checkViewerPin(db, haruka.id, '1234', t0 + 61_000)).toEqual({ ok: true });
    expect(await checkViewerPin(db, haruka.id, '0000', t0 + 62_000)).toMatchObject({
      reason: 'wrong_pin',
    });
  });

  it('429にはRetry-Afterが付く。待ちの2回目からは倍になる', async () => {
    const { haruka } = await twoWithPin();
    let last: Response | undefined;
    for (let i = 0; i < 5; i += 1) {
      last = await api.handleSelectViewer(request({ pin: '0000' }), String(haruka.id));
    }
    expect(last?.status).toBe(429);
    expect(last?.headers.get('retry-after')).toBe('60');
    const limiter = viewerPinLimiter();
    const key = `viewer:${haruka.id}`;
    limiter.fail(key, Date.now() + 120_000);
    expect(limiter.check(key, Date.now() + 120_000)).toEqual({ ok: false, retryAfterSec: 120 });
  });

  it('変更：PINのある人は今のPINが必要。PINを変えると印の世代が替わり、この端末は新しい印になる', async () => {
    const { first, haruka } = await twoWithPin();
    const cookie = cookieOf(first);
    const idParam = String(haruka.id);
    // 今のPINなしでは変えられない
    const denied = await api.handleUpdateViewer(
      request({ name: 'はるちゃん' }, cookie, 'PATCH'),
      idParam,
    );
    expect(denied.status).toBe(401);
    // 名前と色の変更（PINの世代は変わらない）
    const renamed = await api.handleUpdateViewer(
      request({ name: 'はるちゃん', color: 'green', currentPin: '1234' }, cookie, 'PATCH'),
      idParam,
    );
    expect(renamed.status).toBe(200);
    expect(renamed.headers.get('set-cookie')).toMatch(/^mirune-viewer=\d+\.\d+\./);
    expect((await currentUserFromToken(tokenOf(cookie)))?.displayName).toBe('はるちゃん');
    // PINを変えると世代が替わり、古い印は合わなくなる。変えた端末は新しい印を受け取る
    await new Promise((resolve) => setTimeout(resolve, 5));
    const changed = await api.handleUpdateViewer(
      request({ pin: '5678', currentPin: '1234' }, cookie, 'PATCH'),
      idParam,
    );
    expect(changed.status).toBe(200);
    expect(await currentUserFromToken(tokenOf(cookie))).toBeNull();
    expect((await currentUserFromToken(tokenOf(cookieOf(changed))))?.id).toBe(haruka.id);
  });

  it('PINが合うかだけの確認は、変えずに200か401', async () => {
    const { haruka } = await twoWithPin();
    expect((await api.handleVerifyPin(request({ pin: '1234' }), String(haruka.id))).status).toBe(
      200,
    );
    expect((await api.handleVerifyPin(request({ pin: '9999' }), String(haruka.id))).status).toBe(
      401,
    );
  });
});

describe('ユーザーを切り替える', () => {
  it('忘れるAPIは印を消すSet-Cookieを返す', () => {
    const response = api.handleForgetViewer(request({}));
    expect(response.headers.get('set-cookie')).toMatch(/^mirune-viewer=; .*Max-Age=0/);
  });

  it('HTTPSで開いているときのみSecure', async () => {
    const response = await api.handleCreateViewer(
      new Request('https://mirune.example.ts.net/api/viewers', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
        body: JSON.stringify({ name: 'はるか', color: 'red', pin: '1234' }),
      }),
    );
    expect(response.headers.get('set-cookie')).toContain('; Secure');
  });
});

describe('ユーザーを消す', () => {
  /** はるか（PINあり、今の端末が覚えている）、そら。はるかは番組1・2とキャプチャ1枚を持ち、そらも番組2を残している */
  async function setUp() {
    await db.execute(
      sql`truncate table captures, keeps, programs, channels restart identity cascade`,
    );
    const first = await api.handleCreateViewer(
      request({ name: 'はるか', color: 'red', pin: '1234' }),
    );
    // そらも管理者（最後の管理者は消せないので、はるかを消す試験のために）
    await api.handleCreateViewer(
      request({ name: 'そら', color: 'purple', role: 'admin', pin: '5678' }, cookieOf(first)),
    );
    const [haruka, sora] = await listViewers(db);
    if (haruka === undefined || sora === undefined) throw new Error('人がいない');
    const soraSession = await api.handleSelectViewer(request({ pin: '5678' }), String(sora.id));
    const [channel] = await db.execute(
      sql`INSERT INTO channels (network_id, service_id, mirakc_service_id, name, transport_group, channel, type)
          VALUES (32738, 1040, 3273800000 + 1040, 'テスト局', 'gr', '27', 'GR') RETURNING id`,
    );
    for (const id of [1, 2]) {
      await db.execute(
        sql`INSERT INTO programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
            OVERRIDING SYSTEM VALUE VALUES (${id}, ${id}, ${channel?.id}, ${id},
              '2026-11-10T10:00:00Z'::timestamptz, '2026-11-10T11:00:00Z'::timestamptz, 3600000, ${`番組${id}`})`,
      );
    }
    await insertKeep(db, { programId: 1, userId: haruka.id });
    await insertKeep(db, { programId: 2, userId: haruka.id });
    await insertKeep(db, { programId: 2, userId: sora.id });
    await db.insert(captures).values({
      userId: haruka.id,
      lineSec: 1,
      recordSec: 1,
      variant: 'converted',
      fileName: '00000000-0000-4000-8000-000000000001.jpg',
      width: 1,
      height: 1,
      sizeBytes: 1,
      title: 't',
      channelName: 'c',
      programStartAt: new Date(),
    });
    return { cookie: cookieOf(first), soraCookie: cookieOf(soraSession), haruka, sora };
  }

  it('管理者だけが消せる（印なしは401、標準ユーザーは403）。選ぶ値が違えば400', async () => {
    const { cookie, haruka, sora } = await setUp();
    const del = (body: unknown, c?: string) =>
      api.handleDeleteViewer(request(body, c, 'DELETE'), String(haruka.id));
    expect((await del({ how: 'move' })).status).toBe(401);
    // そらを標準ユーザーに下げると、消せなくなる
    const demote = await api.handleUpdateViewer(
      request({ role: 'standard' }, cookie, 'PATCH'),
      String(sora.id),
    );
    expect(demote.status).toBe(200);
    const standard = await api.handleSelectViewer(request({ pin: '5678' }), String(sora.id));
    const forbidden = await del({ how: 'move' }, cookieOf(standard));
    expect(forbidden.status).toBe(403);
    expect((await del({ how: 'さよなら' }, cookie)).status).toBe(400);
    expect(await listViewers(db)).toHaveLength(2);
  });

  it('共通に移動する：番組もキャプチャも残り、持ち主が共通になる。覚えていた端末は印が消える', async () => {
    const { cookie, haruka } = await setUp();
    const response = await api.handleDeleteViewer(
      request({ how: 'move' }, cookie, 'DELETE'),
      String(haruka.id),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toMatch(/^mirune-viewer=; .*Max-Age=0/);
    expect((await listViewers(db)).map((v) => v.displayName)).toEqual(['そら']);
    expect((await db.select().from(keepOwners)).map((o) => [o.programId, o.userId]).sort()).toEqual(
      [
        [1, null],
        [2, null],
        [2, expect.any(Number)],
      ].sort(),
    );
    expect(await db.select().from(keeps)).toHaveLength(2);
    expect((await db.select().from(captures))[0]?.userId).toBeNull();
    expect(holder.deleted).toEqual([]);
  });

  it('一緒に消す：ほかの人が残していない番組は自動削除に戻り、キャプチャはファイルごと消す', async () => {
    const { soraCookie, haruka } = await setUp();
    const response = await api.handleDeleteViewer(
      request({ how: 'delete' }, soraCookie, 'DELETE'),
      String(haruka.id),
    );
    expect(response.status).toBe(200);
    // 別の端末の削除：今の端末の印は消さない（Set-Cookieなし）
    expect(response.headers.get('set-cookie')).toBeNull();
    // 番組1は持ち主がいなくなって消え、番組2はそらが残しているので守られたまま
    expect((await db.select().from(keeps)).map((k) => k.programId)).toEqual([2]);
    expect(await db.select().from(captures)).toEqual([]);
    expect(holder.deleted).toEqual(['00000000-0000-4000-8000-000000000001.jpg']);
  });

  it('1人のときは消せない（409）。いない人は404', async () => {
    const created = await api.handleCreateViewer(
      request({ name: 'ひとり', color: 'blue', pin: '1234' }),
    );
    const [only] = await listViewers(db);
    const response = await api.handleDeleteViewer(
      request({ how: 'move' }, cookieOf(created), 'DELETE'),
      String(only?.id),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'last' });
    expect(
      (
        await api.handleDeleteViewer(
          request({ how: 'move' }, cookieOf(created), 'DELETE'),
          '999999',
        )
      ).status,
    ).toBe(404);
  });
});

import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  createDb,
  runMigrations,
  seed,
  setupTasks,
  writeSetting,
} from '@mirune/shared/db';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';
import { POST as apply, GET as applyGet } from '../app/api/settings/update/apply/route';
import { POST as plan, GET as planGet } from '../app/api/settings/update/plan/route';
import { POST as rollback } from '../app/api/settings/update/rollback/route';
import { POST as skipConvertWait } from '../app/api/settings/update/skip-convert-wait/route';
import {
  UPDATE_OUTCOME_NOTICE_MS,
  loadLastUpdateOutcome,
  loadUpdateState,
} from './update-requests';

// APP_VERSIONは読み込みのときに決まるので、読み込みの前に入れる
vi.hoisted(() => {
  process.env.MIRUNE_VERSION = '0.11.0';
});

/*
 * 画面からの更新のAPI（/api/settings/update/plan・apply・rollback。docs/design/release-update.md §7.2・§7.4・§7.5）。
 * routeの関数を本物のPostgresで呼ぶ。管理者のみに限ること（標準ユーザーは403）と、別のサイトからの要求の拒否は
 * proxy.tsが/api/settings/配下に対して行う（proxy.test.ts、admin.integration.test.ts）。
 * 作業の実行はguard（deploy/install/guard-update.test.ts）。ここでは行を作るまで。
 */

const holder = vi.hoisted((): { db: Database | undefined } => ({ db: undefined }));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./current-user', () => ({ getActorId: () => Promise.resolve(null) }));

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
  await seed(db);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

const latest = (version: string, minUpdateFrom = '0.10.0') => ({
  checkedAt: '2026-12-31T00:00:00.000Z',
  ok: true,
  error: null,
  version,
  tag: `v${version}`,
  manifest: {
    minUpdateFrom,
    hashes: { mirakc: 'a', tunerPc: 'b', windowsHost: 'c' },
    beforeUpdate: '',
  },
});

beforeEach(async () => {
  await db.execute(sql`truncate table setup_tasks restart identity cascade`);
  await writeSetting(db, 'release.source', { provider: 'github', id: 'x' });
  await writeSetting(db, 'release.latest', latest('0.12.0'));
  await writeSetting(db, 'release.rollback', null);
});

const post = (body: unknown) =>
  new Request('http://192.0.2.10:8730/api/settings/update/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? '' : JSON.stringify(body),
  });

async function rowOf(id: number) {
  const [row] = await db.select().from(setupTasks).where(eq(setupTasks.id, id));
  return row;
}

/** 見込みを作り、guardが完了させたことにする */
async function donePlan(version = '0.12.0') {
  const res = await plan(post({ version }));
  const { taskId } = (await res.json()) as { taskId: number };
  await db
    .update(setupTasks)
    .set({
      status: 'done',
      finishedAt: new Date(),
      result: { kind: 'update-plan', outcome: 'done' },
    })
    .where(eq(setupTasks.id, taskId));
  return taskId;
}

describe('見込みの依頼', () => {
  it('行を作るのみで、更新先は確認で見つかった新しいバージョン。同じ見込みが待ちなら同じ番号を返す', async () => {
    const res = await plan(post(undefined));
    expect(res.status).toBe(202);
    const { taskId, version } = (await res.json()) as { taskId: number; version: string };
    expect(version).toBe('0.12.0');
    const row = await rowOf(taskId);
    expect(row).toMatchObject({ kind: 'update-plan', status: 'queued' });
    expect(row?.params).toEqual({ version: '0.12.0', fromVersion: '0.11.0' });
    const again = (await (await plan(post({ version: '0.12.0' }))).json()) as { taskId: number };
    expect(again.taskId).toBe(taskId);
  });

  it('新しいバージョンでも今のバージョンでもない更新先と、形の違う値は断る', async () => {
    expect((await plan(post({ version: '0.13.0' }))).status).toBe(409);
    expect((await plan(post({ version: 'v0.12.0' }))).status).toBe(400);
    expect((await plan(post({ version: 'https://example.com/x' }))).status).toBe(400);
    // 全録のみの再作成は、今のバージョンに対して見込みを作る
    expect((await plan(post({ version: '0.11.0' }))).status).toBe(202);
  });

  it('画面から更新できない古さ（minUpdateFrom）と、取得元が未設定のときは409', async () => {
    await writeSetting(db, 'release.latest', latest('0.12.0', '0.11.5'));
    expect(await (await plan(post(undefined))).json()).toEqual({ error: 'min_update_from' });
    await writeSetting(db, 'release.source', null);
    expect(await (await plan(post(undefined))).json()).toEqual({ error: 'not_configured' });
  });

  it('GETは、番号の見込みか、最後の見込みを返す', async () => {
    const id = await donePlan();
    const res = await planGet(new NextRequest(`http://192.0.2.10:8730/x?id=${String(id)}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id, kind: 'update-plan', status: 'done' });
    expect((await planGet(new NextRequest('http://192.0.2.10:8730/x?id=999'))).status).toBe(404);
  });
});

describe('実行の依頼', () => {
  it('見込みが完了していなければ409（plan_required）', async () => {
    const res = await apply(
      post({ version: '0.12.0', includeRecording: false, waitConvert: true }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'plan_required' });
  });

  it('真偽値以外の選択は400。全録を含めるときは、確認のチェックがなければ400', async () => {
    await donePlan();
    for (const bad of [
      { version: '0.12.0', includeRecording: 'true', waitConvert: true },
      { version: '0.12.0', includeRecording: 1, waitConvert: true },
      { version: '0.12.0', includeRecording: false },
      { version: '0.12.0', includeRecording: true, waitConvert: true, recordingConfirmed: 'yes' },
    ]) {
      expect((await apply(post(bad))).status, JSON.stringify(bad)).toBe(400);
    }
    const noConsent = await apply(
      post({ version: '0.12.0', includeRecording: true, waitConvert: true }),
    );
    expect(noConsent.status).toBe(400);
    expect(await noConsent.json()).toEqual({ error: 'recording_not_confirmed' });
    const count = await db.execute(
      sql`select count(*)::int as n from setup_tasks where kind = 'update-apply'`,
    );
    expect(count[0]?.n).toBe(0);
  });

  it('本体のみの更新は、includeRecordingをfalseのまま書く。ほかの更新が待ちか実行中なら409', async () => {
    await donePlan();
    const res = await apply(
      post({ version: '0.12.0', includeRecording: false, waitConvert: false }),
    );
    expect(res.status).toBe(202);
    const { taskId } = (await res.json()) as { taskId: number };
    expect((await rowOf(taskId))?.params).toEqual({
      version: '0.12.0',
      includeRecording: false,
      waitConvert: false,
      fromVersion: '0.11.0',
    });
    const busy = await apply(
      post({
        version: '0.12.0',
        includeRecording: true,
        waitConvert: true,
        recordingConfirmed: true,
      }),
    );
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: 'busy' });
    // 実行中は、見込みも作らない
    expect((await plan(post(undefined))).status).toBe(409);
    // 実行中の作業は、画面の状態とGETで読める
    expect((await loadUpdateState(db)).active?.id).toBe(taskId);
    const got = await applyGet(new NextRequest('http://192.0.2.10:8730/x'));
    expect(await got.json()).toMatchObject({ id: taskId, kind: 'update-apply' });

    await db.update(setupTasks).set({ status: 'running' }).where(eq(setupTasks.id, taskId));
    expect(
      (await apply(post({ version: '0.12.0', includeRecording: false, waitConvert: true }))).status,
    ).toBe(409);
  });

  it('同時の依頼でも、実行の行は1件のみ作る', async () => {
    await donePlan();
    const body = { version: '0.12.0', includeRecording: false, waitConvert: true };
    const results = await Promise.all([apply(post(body)), apply(post(body)), apply(post(body))]);
    expect(results.map((r) => r.status).sort()).toEqual([202, 409, 409]);
  });

  it('全録を含めるのは、includeRecordingがtrueで確認のチェックがあるときのみ', async () => {
    await donePlan();
    const res = await apply(
      post({
        version: '0.12.0',
        includeRecording: true,
        waitConvert: true,
        recordingConfirmed: true,
      }),
    );
    expect(res.status).toBe(202);
    const { taskId } = (await res.json()) as { taskId: number };
    expect((await rowOf(taskId))?.params).toMatchObject({ includeRecording: true });
  });
});

describe('残っている全録の更新', () => {
  it('最後の実行が今のバージョンへの更新で、全録を再作成しなかったときのみ', async () => {
    const [row] = await db
      .insert(setupTasks)
      .values({
        kind: 'update-apply',
        status: 'done',
        params: { version: '0.11.0', includeRecording: false, waitConvert: true },
        result: { kind: 'update-apply', outcome: 'done', recordingPending: true },
        finishedAt: new Date(),
      })
      .returning({ id: setupTasks.id });
    expect((await loadUpdateState(db)).recordingPending).toBe(true);
    await db
      .update(setupTasks)
      .set({ params: { version: '0.10.0', includeRecording: false, waitConvert: true } })
      .where(eq(setupTasks.id, row!.id));
    expect((await loadUpdateState(db)).recordingPending).toBe(false);
  });
});

describe('元のバージョンへの復元の依頼', () => {
  const state = (databaseRestore: boolean) => ({
    available: true,
    version: '0.11.0',
    toVersion: '0.12.0',
    databaseRestore,
    backupAt: '2026-12-31T03:00:00Z',
    failedUpdate: false,
    recordedAt: '2026-12-31T03:10:00Z',
  });

  it('復元できる記録がなければ409（no_rollback）。形の違う記録も復元できないと読む', async () => {
    const res = await rollback(post({ restoreDatabase: false }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'no_rollback' });
    await db.execute(
      sql`insert into settings (key, value) values ('release.rollback', '{"available":"yes"}'::jsonb)
        on conflict (key) do update set value = excluded.value`,
    );
    expect((await loadUpdateState(db)).rollback).toBeNull();
    expect((await rollback(post({ restoreDatabase: false }))).status).toBe(409);
    await writeSetting(db, 'release.rollback', { ...state(false), available: false });
    expect((await rollback(post({ restoreDatabase: false }))).status).toBe(409);
  });

  it('データベースを戻す必要がなければ、データベースには触れない行を作る', async () => {
    await writeSetting(db, 'release.rollback', state(false));
    expect((await loadUpdateState(db)).rollback).toMatchObject({ version: '0.11.0' });
    // 戻す必要がないときに戻すと頼まれても、戻さない
    const res = await rollback(post({ restoreDatabase: true, databaseConfirmed: true }));
    expect(res.status).toBe(202);
    const { taskId } = (await res.json()) as { taskId: number };
    const row = await rowOf(taskId);
    expect(row).toMatchObject({ kind: 'update-rollback', status: 'queued' });
    expect(row?.params).toEqual({
      restoreDatabase: false,
      waitConvert: true,
      version: '0.11.0',
      fromVersion: '0.11.0',
    });
  });

  it('waitConvert: falseなら、変換の完了を待機しない行を作る。真偽値でなければ400', async () => {
    await writeSetting(db, 'release.rollback', state(false));
    expect((await rollback(post({ restoreDatabase: false, waitConvert: 'false' }))).status).toBe(
      400,
    );
    const res = await rollback(post({ restoreDatabase: false, waitConvert: false }));
    expect(res.status).toBe(202);
    const { taskId } = (await res.json()) as { taskId: number };
    expect((await rowOf(taskId))?.params).toMatchObject({ waitConvert: false });
  });

  it('データベースを戻す必要があるときは、restoreDatabaseと確認のチェックがなければ400', async () => {
    await writeSetting(db, 'release.rollback', state(true));
    for (const body of [
      { restoreDatabase: false },
      { restoreDatabase: true },
      { restoreDatabase: true, databaseConfirmed: false },
    ]) {
      const res = await rollback(post(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await rollback(post({ restoreDatabase: 'true' }))).status).toBe(400);
    expect((await rollback(post(undefined))).status).toBe(400);
    const ok = await rollback(post({ restoreDatabase: true, databaseConfirmed: true }));
    expect(ok.status).toBe(202);
    const { taskId } = (await ok.json()) as { taskId: number };
    expect((await rowOf(taskId))?.params).toMatchObject({ restoreDatabase: true });
  });

  it('ほかの更新か復元が待ちか実行中なら409（busy）。復元の間は、更新の見込みも作らない', async () => {
    await writeSetting(db, 'release.rollback', state(false));
    await donePlan();
    const applied = await apply(
      post({ version: '0.12.0', includeRecording: false, waitConvert: true }),
    );
    expect(applied.status).toBe(202);
    const busy = await rollback(post({ restoreDatabase: false }));
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: 'busy' });

    await db.execute(sql`truncate table setup_tasks restart identity cascade`);
    const results = await Promise.all([
      rollback(post({ restoreDatabase: false })),
      rollback(post({ restoreDatabase: false })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([202, 409]);
    expect((await plan(post(undefined))).status).toBe(409);
    const got = await applyGet(new NextRequest('http://192.0.2.10:8730/x'));
    expect(await got.json()).toMatchObject({ kind: 'update-rollback' });
  });
});

describe('待機せずに続行する（docs/design/release-update.md §7.3）', () => {
  /** 実行中の更新の行。段の最後をlastにする */
  async function running(last: { key: string; state: 'running' | 'done' }) {
    const [row] = await db
      .insert(setupTasks)
      .values({
        kind: 'update-apply',
        status: 'running',
        params: { version: '0.12.0', includeRecording: false, waitConvert: true },
        progress: { steps: [{ key: 'db-migrate', state: 'done' }, last] },
      })
      .returning({ id: setupTasks.id });
    return row?.id ?? 0;
  }

  it('変換の完了を待機している間のみ、行の入力に印を追加する。入力のほかの値は変えない', async () => {
    const id = await running({ key: 'convert-wait', state: 'running' });
    const res = await skipConvertWait(post({ taskId: id }));
    expect(res.status).toBe(202);
    expect((await rowOf(id))?.params).toEqual({
      version: '0.12.0',
      includeRecording: false,
      waitConvert: true,
      skipConvertWait: true,
    });
    // 依頼済みでも同じ応答
    expect((await skipConvertWait(post({ taskId: id }))).status).toBe(202);
    const got = await applyGet(new NextRequest(`http://192.0.2.10:8730/x?id=${String(id)}`));
    expect(await got.json()).toMatchObject({ skipConvertWait: true });
  });

  it('待機の段でない、終わった、見込みの作業と、形の違う本文は断る', async () => {
    const other = await running({ key: 'recreate', state: 'running' });
    expect((await skipConvertWait(post({ taskId: other }))).status).toBe(409);
    expect((await rowOf(other))?.params).not.toHaveProperty('skipConvertWait');
    const waiting = await running({ key: 'convert-wait', state: 'running' });
    await db.update(setupTasks).set({ status: 'done' }).where(eq(setupTasks.id, waiting));
    expect((await skipConvertWait(post({ taskId: waiting }))).status).toBe(409);
    expect((await skipConvertWait(post({ taskId: 999 }))).status).toBe(409);
    expect((await skipConvertWait(post({ taskId: 'x' }))).status).toBe(400);
    expect((await skipConvertWait(post(undefined))).status).toBe(400);
  });
});

describe('最後に終わった更新の結果（管理者の知らせ）', () => {
  it('最後の実行か復元が終わっていれば結果を返し、実行中か、古い結果ならnull', async () => {
    expect(await loadLastUpdateOutcome(db)).toBeNull();
    const finishedAt = new Date();
    const [done] = await db
      .insert(setupTasks)
      .values({
        kind: 'update-apply',
        status: 'failed',
        params: { version: '0.12.0', includeRecording: false, waitConvert: true },
        result: {
          kind: 'update-apply',
          outcome: 'failed',
          rolledBack: true,
          rolledBackTo: '0.11.0',
          warnings: [],
        },
        finishedAt,
      })
      .returning({ id: setupTasks.id });
    // 見込みは数えない
    await db.insert(setupTasks).values({ kind: 'update-plan', status: 'done', finishedAt });
    expect(await loadLastUpdateOutcome(db)).toEqual({
      taskId: done?.id,
      kind: 'update-apply',
      outcome: 'failed',
      version: '0.12.0',
      warningCount: 0,
      autoRolledBackTo: '0.11.0',
    });
    expect(
      await loadLastUpdateOutcome(db, finishedAt.getTime() + UPDATE_OUTCOME_NOTICE_MS + 1),
    ).toBeNull();
    await db.insert(setupTasks).values({ kind: 'update-rollback', status: 'running' });
    expect(await loadLastUpdateOutcome(db)).toBeNull();
  });
});

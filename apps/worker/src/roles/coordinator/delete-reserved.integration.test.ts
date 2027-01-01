import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  jobs,
  keeps,
  notifications,
  programMedia,
  programs,
  reservations,
  storages,
  users,
} from '@mirune/shared/db';
import { retentionPayloadSchema } from '@mirune/shared/queue';
import { DAY, GB, type World, startWorld } from '../../testing/world';
import { deleteReservedProgram } from './delete-reserved';
import { deleteConverted } from './retention';
import { withRecording } from '@mirune/shared/testing';

/*
 * 予約で録った番組の手での削除の結合テスト：本物のPostgres・Redisと、実ファイル。
 * 全録の番組は消さない、録画中は消さない、保存先の外のファイルは消さない、残している番組は残すのもやめる。
 */

let world: World;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  await world.db.delete(reservations);
});

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
const row = async (mediaId: number) => {
  const [media] = await world.db.select().from(programMedia).where(eq(programMedia.id, mediaId));
  if (media === undefined) throw new Error('行がない');
  return media;
};

let sequence = 100;

interface ReservedFixture {
  programId: number;
  drId: number;
  convertedId: number;
  drPath: string;
  convertedPath: string;
  thumbnailPath: string;
}

/** 予約で録った番組：DR（recorded）と変換済み（既定ready）。ファイルも置く */
async function addReserved(
  options: {
    origin?: 'reservation' | 'timeshift' | 'edcb';
    convertedStatus?: 'ready' | 'encoding' | 'queued';
    drStatus?: 'recorded' | 'recording';
    outside?: boolean;
  } = {},
): Promise<ReservedFixture> {
  sequence += 1;
  const programId = 327380105010000 + sequence;
  const startAt = new Date(Date.now() - 3 * DAY);
  const endAt = new Date(startAt.getTime() + 3_600_000);
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId: world.channelId,
      eventId: sequence,
      startAt,
      endAt,
      durationMs: 3_600_000,
      name: `予約の番組${sequence}`,
    });
  const dir = options.outside === true ? world.outsideRoot : join(world.storageDir, 'reserve');
  await mkdir(dir, { recursive: true });
  const drPath = join(dir, `${programId}.ts`);
  const convertedPath = join(dir, `${programId}-c.ts`);
  const thumbnailPath = join(dir, `${programId}-c.jpg`);
  await Promise.all([
    writeFile(drPath, 'dr'),
    writeFile(convertedPath, 'converted'),
    writeFile(thumbnailPath, 'jpg'),
  ]);
  const origin = options.origin ?? 'reservation';
  const convertedStatus = options.convertedStatus ?? 'ready';
  const [dr] = await world.db
    .insert(programMedia)
    .values(
      await withRecording(world.db, {
        programId,
        kind: 'broadcast',
        status: options.drStatus ?? 'recorded',
        origin,
        storageId: world.archiveId,
        path: drPath,
        sizeBytes: 7 * GB,
        recordedFrom: startAt,
        recordedTo: endAt,
      }),
    )
    .returning();
  const [converted] = await world.db
    .insert(programMedia)
    .values(
      await withRecording(world.db, {
        programId,
        kind: 'converted',
        status: convertedStatus,
        origin,
        quality: 'standard',
        storageId: world.archiveId,
        path: convertedStatus === 'ready' ? convertedPath : null,
        thumbnailPath: convertedStatus === 'ready' ? thumbnailPath : null,
        sizeBytes: 2 * GB,
        recordedFrom: startAt,
        recordedTo: endAt,
      }),
    )
    .returning();
  if (dr === undefined || converted === undefined) throw new Error('行を作れなかった');
  await world.db
    .update(storages)
    .set({ usedBytes: 20 * GB })
    .where(eq(storages.id, world.archiveId));
  return {
    programId,
    drId: dr.id,
    convertedId: converted.id,
    drPath,
    convertedPath,
    thumbnailPath,
  };
}

const keep = async (programId: number) => {
  const [user] = await world.db
    .insert(users)
    .values({ login: 'house', displayName: 'House' })
    .returning();
  if (user === undefined) throw new Error('利用者を作れなかった');
  await world.db.insert(keeps).values({ programId });
};

describe('予約で録った番組の手での削除', () => {
  it('DR（放送画質）と変換済みをまとめて、サムネイルごと消し、行はdeletedで残す。使用量を引く', async () => {
    const fx = await addReserved();

    const result = await deleteReservedProgram(world.deps(), fx.programId);

    expect(result).toMatchObject({ status: 'done', deleted: 2, notDeleted: 0, unkept: false });
    expect(await exists(fx.drPath)).toBe(false);
    expect(await exists(fx.convertedPath)).toBe(false);
    expect(await exists(fx.thumbnailPath)).toBe(false);
    const dr = await row(fx.drId);
    const converted = await row(fx.convertedId);
    expect(dr.status).toBe('deleted');
    expect(dr.deletedAt).not.toBeNull();
    expect(converted.status).toBe('deleted');
    expect(converted.deletedAt).not.toBeNull();
    const [archive] = await world.db
      .select()
      .from(storages)
      .where(eq(storages.id, world.archiveId));
    expect(archive?.usedBytes).toBe(20 * GB - 9 * GB);
    // 番組そのものは残る（視聴の位置などが付いたまま）
    const [program] = await world.db.select().from(programs).where(eq(programs.id, fx.programId));
    expect(program).toBeDefined();
  });

  it('残している番組も消え、残すのもやめる', async () => {
    const fx = await addReserved();
    await keep(fx.programId);

    const result = await deleteReservedProgram(world.deps(), fx.programId);

    expect(result).toMatchObject({ status: 'done', deleted: 2, unkept: true });
    expect(await world.db.select().from(keeps)).toHaveLength(0);
    expect(await exists(fx.drPath)).toBe(false);
  });

  it('二度呼んでも同じ（すでに消えていれば何もしない）', async () => {
    const fx = await addReserved();
    await deleteReservedProgram(world.deps(), fx.programId);

    expect(await deleteReservedProgram(world.deps(), fx.programId)).toEqual({
      status: 'refused',
      reason: 'none',
    });
  });

  it('全録の番組は消さない（自動削除のみ）。残している番組でも同じ', async () => {
    const fx = await addReserved({ origin: 'timeshift' });
    await keep(fx.programId);

    const result = await deleteReservedProgram(world.deps(), fx.programId);

    expect(result).toEqual({ status: 'refused', reason: 'not_reserved' });
    expect(await exists(fx.drPath)).toBe(true);
    expect(await exists(fx.convertedPath)).toBe(true);
    expect((await row(fx.convertedId)).status).toBe('ready');
    expect(await world.db.select().from(keeps)).toHaveLength(1);
  });

  it('全録の実体は、直接呼んでも手では消さない（行を押さえたあとにも確かめる）', async () => {
    const fx = await addReserved({ origin: 'timeshift' });

    const outcome = await deleteConverted(world.deps(), {
      mediaId: fx.convertedId,
      reason: 'manual',
    });

    expect(outcome).toEqual({ kind: 'skipped', reason: 'not_reserved' });
    expect(await exists(fx.convertedPath)).toBe(true);
    expect((await row(fx.convertedId)).status).toBe('ready');
  });

  it('予約が録画中の番組は消さない', async () => {
    const fx = await addReserved();
    await world.db.insert(reservations).values({
      programId: fx.programId,
      channelId: world.channelId,
      mode: 'tuner',
      backend: 'mirakc',
      status: 'recording',
      startAt: new Date(Date.now() - 600_000),
      endAt: new Date(Date.now() + 600_000),
    });

    expect(await deleteReservedProgram(world.deps(), fx.programId)).toEqual({
      status: 'refused',
      reason: 'recording',
    });
    expect(await exists(fx.drPath)).toBe(true);
    expect((await row(fx.drId)).status).toBe('recorded');
  });

  it('実体が録画中の番組は消さない', async () => {
    const fx = await addReserved({ drStatus: 'recording' });

    expect(await deleteReservedProgram(world.deps(), fx.programId)).toEqual({
      status: 'refused',
      reason: 'recording',
    });
    expect(await exists(fx.convertedPath)).toBe(true);
  });

  it('変換の途中は取り消してから消す（行をcancelledにし、履歴も取り消しにそろえる）', async () => {
    const fx = await addReserved({ convertedStatus: 'encoding' });
    await world.db.insert(jobs).values({
      kind: 'convert',
      programId: fx.programId,
      mediaId: fx.convertedId,
      queue: 'convert',
      bullmqJobId: `convert-${fx.convertedId}`,
      state: 'active',
    });

    const result = await deleteReservedProgram(world.deps(), fx.programId);

    expect(result).toMatchObject({ status: 'done', deleted: 1, cancelled: 1 });
    expect((await row(fx.convertedId)).status).toBe('cancelled');
    expect((await row(fx.drId)).status).toBe('deleted');
    expect(await exists(fx.drPath)).toBe(false);
    const [job] = await world.db.select().from(jobs).where(eq(jobs.mediaId, fx.convertedId));
    expect(job?.state).toBe('cancelled');
  });

  it('保存先の外を指すファイルは消さず、通知を残す。残すのもやめない', async () => {
    const fx = await addReserved({ outside: true });
    await keep(fx.programId);

    const result = await deleteReservedProgram(world.deps(), fx.programId);

    expect(result).toMatchObject({ status: 'incomplete', deleted: 0, notDeleted: 2 });
    expect(await exists(fx.drPath)).toBe(true);
    expect(await exists(fx.convertedPath)).toBe(true);
    expect((await row(fx.drId)).status).toBe('recorded');
    expect(await world.db.select().from(keeps)).toHaveLength(1);
    const kinds = (await world.db.select().from(notifications)).map((n) => n.kind);
    expect(kinds).toContain('retention_path_rejected');
  });

  it('ファイルがすでになくても、成功として状態を直す', async () => {
    const fx = await addReserved();
    await Promise.all([rm(fx.drPath), rm(fx.convertedPath)]);

    const result = await deleteReservedProgram(world.deps(), fx.programId);

    expect(result).toMatchObject({ status: 'done', deleted: 2 });
    expect((await row(fx.drId)).status).toBe('deleted');
  });
});

describe('retentionキューの依頼', () => {
  it('delete-reservedの依頼を読める。番組の番号は必須', () => {
    expect(
      retentionPayloadSchema.parse({ mode: 'delete-reserved', programId: 327380105010101 }),
    ).toEqual({ mode: 'delete-reserved', programId: 327380105010101 });
    expect(() => retentionPayloadSchema.parse({ mode: 'delete-reserved' })).toThrow();
  });
});

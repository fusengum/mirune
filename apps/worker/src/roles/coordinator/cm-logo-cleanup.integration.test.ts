import { mkdir, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { channels, cmAnalyses, cmLogos } from '@mirune/shared/db';
import { redisKeys } from '@mirune/shared/queue';
import { createRecording } from '@mirune/shared/testing';
import { type World, startWorld } from '../../testing/world';
import { handleCmLogoCleanup, isCmLogoCleanupPayload, sweepCmLogos } from './cm-logo-cleanup';

/*
 * CMスキップのロゴの片づけ（docs/design/cm-detection.md §4.8）の結合テスト：本物のPostgres・Redisと、
 * 一時ディレクトリの保存先。webがロゴの行を消したあとの画像の片づけと、世代の片づけを見る。
 */

let world: World;
const NOW = new Date('2026-11-10T12:00:00+09:00');
const DAY = 24 * 3_600_000;
const RECORDER = 'ch_3273801040';

beforeAll(async () => {
  world = await startWorld();
}, 120_000);

afterAll(async () => {
  await world.stop();
});

const deps = () => world.deps({ now: () => NOW });

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

let version = 0;

/** ロゴの元の録画（同じ記録の番号なら同じ録画） */
const sourceRecording = (recordId = 1) =>
  createRecording(world.db, {
    channelId: world.channelId,
    mirakcRecorder: RECORDER,
    mirakcRecordId: recordId,
  });

async function addLogo(
  over: Partial<typeof cmLogos.$inferInsert> & { status: string },
  options: { channelId?: number } = {},
) {
  version += 1;
  const [logo] = await world.db
    .insert(cmLogos)
    .values({
      channelId: options.channelId ?? world.channelId,
      version,
      frameWidth: 1440,
      frameHeight: 1080,
      sourceRecordingId: (await sourceRecording()).recordingId,
      lgd: Buffer.from('x'),
      lgdSha256: 'a'.repeat(64),
      storageId: world.archiveId,
      updatedAt: NOW,
      ...over,
    })
    .returning();
  if (logo === undefined) throw new Error('ロゴの行を作れなかった');
  return logo;
}

/** そのロゴの画像の置き場を作って、画像を置く */
async function putImages(channelId: number, logoId: number): Promise<string> {
  const dir = join(world.storageDir, 'cm-logos', String(channelId), String(logoId));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'frame-r0-00.jpg'), 'x');
  await writeFile(join(dir, 'logo-a1.png'), 'x');
  return dir;
}

beforeEach(async () => {
  await world.reset();
  await world.db.delete(cmLogos);
  await rm(join(world.storageDir, 'cm-logos'), { recursive: true, force: true });
  version = 0;
});

describe('ロゴを消したあとの画像の片づけ', () => {
  it('行のないロゴの置き場を消し、行のあるロゴの置き場は残す', async () => {
    const kept = await addLogo({ status: 'ready' });
    const gone = await addLogo({ status: 'draft' });
    const keptDir = await putImages(world.channelId, kept.id);
    const goneDir = await putImages(world.channelId, gone.id);
    // webがロゴを消す（DELETE /api/settings/cm-skip/logos/:id）
    await world.db.delete(cmLogos).where(eq(cmLogos.id, gone.id));

    expect(isCmLogoCleanupPayload({ kind: 'cleanup-cm-logos' })).toBe(true);
    expect(await handleCmLogoCleanup(deps())).toBe('pruned:0,removed:1');
    expect(await exists(goneDir)).toBe(false);
    expect(await exists(join(keptDir, 'frame-r0-00.jpg'))).toBe(true);
    expect(await exists(join(keptDir, 'logo-a1.png'))).toBe(true);
    // 2回目は何もしない
    expect(await sweepCmLogos(deps())).toEqual({ pruned: 0, removedDirs: 0 });
  });

  it('局が違う置き場は行のないものとして消す。数字でない名前・保存先のほかのファイルには触れない', async () => {
    const logo = await addLogo({ status: 'ready' });
    const otherChannel = world.channelId + 1000;
    const wrongDir = await putImages(otherChannel, logo.id);
    const stray = join(world.storageDir, 'cm-logos', 'notes');
    await mkdir(stray, { recursive: true });
    await writeFile(join(stray, 'frame-r0-00.jpg'), 'x');
    await writeFile(join(world.storageDir, 'program.ts'), 'x');
    await sweepCmLogos(deps());
    expect(await exists(wrongDir)).toBe(false);
    expect(await exists(join(stray, 'frame-r0-00.jpg'))).toBe(true);
    expect(await exists(join(world.storageDir, 'program.ts'))).toBe(true);
  });

  it('シンボリックリンクで外を指す置き場は消さない', async () => {
    const victim = join(world.outsideRoot, 'victim');
    await mkdir(victim, { recursive: true });
    await writeFile(join(victim, 'frame-r0-00.jpg'), 'keep');
    await mkdir(join(world.storageDir, 'cm-logos', '77'), { recursive: true });
    await symlink(victim, join(world.storageDir, 'cm-logos', '77', '88'));
    await sweepCmLogos(deps());
    expect(await exists(join(victim, 'frame-r0-00.jpg'))).toBe(true);
    expect((await readdir(join(world.storageDir, 'cm-logos', '77'))).sort()).toEqual(['88']);
  });
});

describe('世代の片づけ', () => {
  it('使い終わったロゴは局ごとに新しい5つを残し、古い行（とcm_analysesの行）と画像を消す', async () => {
    const active = await addLogo({ status: 'active', activatedAt: NOW });
    const retired = [];
    for (let i = 0; i < 7; i += 1) {
      retired.push(
        await addLogo({ status: 'retired', retiredAt: new Date(NOW.getTime() - (20 - i) * DAY) }),
      );
    }
    for (const logo of [active, ...retired]) await putImages(world.channelId, logo.id);
    const [oldest, second] = retired;
    if (oldest === undefined || second === undefined) throw new Error('ロゴがない');
    await world.db.insert(cmAnalyses).values({
      recordingId: (await sourceRecording(5)).recordingId,
      logoId: oldest.id,
      status: 'done',
      methodVersion: 1,
    });
    await world.redis.set(redisKeys.cmLogoLgd(oldest.id), 'x');

    expect(await sweepCmLogos(deps())).toEqual({ pruned: 2, removedDirs: 2 });
    const left = (await world.db.select({ id: cmLogos.id }).from(cmLogos)).map((r) => r.id);
    expect(left.sort((a, b) => a - b)).toEqual(
      [active, ...retired.slice(2)].map((l) => l.id).sort((a, b) => a - b),
    );
    expect(await world.db.select().from(cmAnalyses)).toEqual([]);
    expect(await world.redis.exists(redisKeys.cmLogoLgd(oldest.id))).toBe(0);
    for (const logo of [oldest, second]) {
      expect(
        await exists(join(world.storageDir, 'cm-logos', String(world.channelId), String(logo.id))),
      ).toBe(false);
    }
    for (const logo of [active, ...retired.slice(2)]) {
      expect(
        await exists(
          join(
            world.storageDir,
            'cm-logos',
            String(world.channelId),
            String(logo.id),
            'logo-a1.png',
          ),
        ),
      ).toBe(true);
    }
  });

  it('局が違えば、別々に数える', async () => {
    const [other] = await world.db
      .insert(channels)
      .values({
        networkId: 32738,
        serviceId: 1041,
        mirakcServiceId: 32738 * 100000 + 1041,
        name: '日テレ２',
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
      })
      .returning();
    if (other === undefined) throw new Error('局を作れなかった');
    for (let i = 0; i < 5; i += 1) {
      await addLogo({ status: 'retired', retiredAt: new Date(NOW.getTime() - i * DAY) });
      await addLogo(
        { status: 'retired', retiredAt: new Date(NOW.getTime() - i * DAY) },
        { channelId: other.id },
      );
    }
    expect(await sweepCmLogos(deps())).toEqual({ pruned: 0, removedDirs: 0 });
  });

  it('失敗は1日、確かめ済みのまま使われなかったものは7日たったら消す。使用中・作業中は消さない', async () => {
    const freshFailed = await addLogo({
      status: 'failed',
      updatedAt: new Date(NOW.getTime() - 3_600_000),
    });
    const oldFailed = await addLogo({
      status: 'failed',
      updatedAt: new Date(NOW.getTime() - 2 * DAY),
    });
    const freshReady = await addLogo({
      status: 'ready',
      updatedAt: new Date(NOW.getTime() - 6 * DAY),
    });
    const oldReady = await addLogo({
      status: 'ready',
      updatedAt: new Date(NOW.getTime() - 8 * DAY),
    });
    const active = await addLogo({
      status: 'active',
      updatedAt: new Date(NOW.getTime() - 100 * DAY),
    });
    const draft = await addLogo({
      status: 'draft',
      updatedAt: new Date(NOW.getTime() - 100 * DAY),
    });
    expect(await sweepCmLogos(deps())).toMatchObject({ pruned: 2 });
    const left = (await world.db.select({ id: cmLogos.id }).from(cmLogos))
      .map((r) => r.id)
      .sort((a, b) => a - b);
    expect(left).toEqual(
      [freshFailed, freshReady, active, draft].map((l) => l.id).sort((a, b) => a - b),
    );
    expect([oldFailed.id, oldReady.id]).not.toContain(left[0]);
  });

  it('待っている検出のあるロゴは、片づけが検出を取り下げるまで残す', async () => {
    const logos = [];
    for (let i = 0; i < 6; i += 1) {
      logos.push(
        await addLogo({ status: 'retired', retiredAt: new Date(NOW.getTime() - (10 - i) * DAY) }),
      );
    }
    const [oldest] = logos;
    if (oldest === undefined) throw new Error('ロゴがない');
    await world.db.insert(cmAnalyses).values({
      recordingId: (await sourceRecording(5)).recordingId,
      logoId: oldest.id,
      status: 'queued',
      methodVersion: 1,
    });
    expect(await sweepCmLogos(deps())).toMatchObject({ pruned: 0 });
    expect(await world.db.select({ id: cmLogos.id }).from(cmLogos)).toHaveLength(6);
  });
});

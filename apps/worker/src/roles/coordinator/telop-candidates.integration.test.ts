import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  cmAnalyses,
  cmLogos,
  listTelopCandidates,
  needsTelop,
  programMedia,
  recordingTelops,
} from '@mirune/shared/db';
import { TELOP_METHOD_VERSION } from '@mirune/shared/domain';
import { type World, startWorld } from '../../testing/world';

/*
 * テロップの読み取りの候補の問い合わせ（docs/design/transcript-search.md §8.3）：本物のPostgres。
 * 読めるファイルを持つ録画が、放送の新しい順に1録画1行で返り、読み取り済みは外れ、CM解析の待ちが分かる。
 */

let world: World;
const NOW = new Date('2026-11-10T12:00:00+09:00');
const HOUR = 3_600_000;
let sequence = 0;

beforeAll(async () => {
  world = await startWorld();
}, 120_000);

afterAll(async () => {
  await world.stop();
});

beforeEach(async () => {
  await world.reset();
});

/** 変換済み（ready）を1本作る。作った順に古くなる */
async function addConverted() {
  sequence += 1;
  const fixture = await world.addConverted({
    recordedFrom: new Date(NOW.getTime() - (10 + sequence) * HOUR),
  });
  const [media] = await world.db
    .select({ recordingId: programMedia.recordingId })
    .from(programMedia)
    .where(eq(programMedia.id, fixture.mediaId));
  return { ...fixture, recordingId: media?.recordingId ?? 0 };
}

describe('listTelopCandidates', () => {
  it('行がない録画が、放送の新しい順に返る。読み取り済み（現行の手順）は外れる', async () => {
    const newest = await addConverted();
    const done = await addConverted();
    const oldest = await addConverted();
    await world.db.insert(recordingTelops).values({
      recordingId: done.recordingId,
      status: 'done',
      methodVersion: TELOP_METHOD_VERSION,
    });
    const rows = await listTelopCandidates(world.db);
    expect(rows.map((row) => row.recordingId)).toEqual([newest.recordingId, oldest.recordingId]);
    expect(rows.every((row) => needsTelop(row))).toBe(true);
  });

  it('前の手順で読んだ録画と、失敗の録画は返る。失敗して同じ実体のままのものは、待ちに数えない', async () => {
    const old = await addConverted();
    const failed = await addConverted();
    await world.db.insert(recordingTelops).values([
      { recordingId: old.recordingId, status: 'done', methodVersion: TELOP_METHOD_VERSION - 1 },
      {
        recordingId: failed.recordingId,
        status: 'failed',
        methodVersion: TELOP_METHOD_VERSION,
        sourceMediaId: failed.mediaId,
      },
    ]);
    const rows = await listTelopCandidates(world.db);
    expect(rows).toHaveLength(2);
    const byId = new Map(rows.map((row) => [row.recordingId, row]));
    expect(needsTelop(byId.get(old.recordingId)!)).toBe(true);
    expect(needsTelop(byId.get(failed.recordingId)!)).toBe(false);
  });

  it('消えた実体と、ファイルのない実体は返らない', async () => {
    const gone = await addConverted();
    await world.db
      .update(programMedia)
      .set({ deletedAt: NOW, status: 'deleted' })
      .where(eq(programMedia.id, gone.mediaId));
    expect(await listTelopCandidates(world.db)).toEqual([]);
  });

  it('CM解析が待ち・実行中の録画は、cmPendingが真。終わっていれば偽', async () => {
    const pending = await addConverted();
    const finished = await addConverted();
    const [logo] = await world.db
      .insert(cmLogos)
      .values({ channelId: world.channelId, version: 1, status: 'ready' })
      .returning({ id: cmLogos.id });
    await world.db.insert(cmAnalyses).values([
      {
        recordingId: pending.recordingId,
        logoId: logo?.id ?? 0,
        status: 'running',
        methodVersion: 1,
      },
      {
        recordingId: finished.recordingId,
        logoId: logo?.id ?? 0,
        status: 'done',
        methodVersion: 1,
      },
    ]);
    const rows = await listTelopCandidates(world.db);
    const flag = (recordingId: number) =>
      rows.find((row) => row.recordingId === recordingId)?.cmPending;
    expect(flag(pending.recordingId)).toBe(true);
    expect(flag(finished.recordingId)).toBe(false);
  });
});

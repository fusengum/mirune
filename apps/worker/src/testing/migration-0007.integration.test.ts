import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keeps, programMedia, programs, users } from '@mirune/shared/db';
import { type World, startWorld } from './world';
import { withRecording } from '@mirune/shared/testing';

/*
 * マイグレーション0007が、すでに残している番組を「放送画質も残す」にする部分（データの移行）。
 * 空のDBでは何も更新しないので、実際の行に流して確かめる。
 */

let world: World;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

describe('マイグレーション0007：すでに残している番組', () => {
  it('放送画質が残っていればコピー待ち、コピー済みならコピー済み、なければ残せなかった。keep_broadcastはtrueになる', async () => {
    await world.reset();
    const [user] = await world.db
      .insert(users)
      .values({ login: 'old@example.com', displayName: '以前の利用者' })
      .returning();
    if (user === undefined) throw new Error('準備に失敗した');

    const cases = [
      { id: 1, broadcast: 'available', expected: 'pending' },
      { id: 2, broadcast: 'recording', expected: 'pending' },
      { id: 3, broadcast: 'copied', expected: 'copied' },
      { id: 4, broadcast: 'overwritten', expected: 'missed' },
      { id: 5, broadcast: null, expected: 'missed' },
    ] as const;
    for (const c of cases) {
      const programId = 700_000_000_000 + c.id;
      await world.db
        .insert(programs)
        .overridingSystemValue()
        .values({
          id: programId,
          mirakcProgramId: programId,
          channelId: world.channelId,
          eventId: c.id,
          startAt: new Date(Date.UTC(2026, 10, 6, 10, 0)),
          endAt: new Date(Date.UTC(2026, 10, 6, 11, 0)),
          durationMs: 3_600_000,
          name: `以前の番組${c.id}`,
        });
      if (c.broadcast !== null) {
        await world.db.insert(programMedia).values(
          await withRecording(world.db, {
            programId,
            kind: 'broadcast',
            status: c.broadcast,
            mirakcRecorder: 'ch_3273801040',
            mirakcRecordId: 1_790_000_000 + c.id,
          }),
        );
      }
      // 0007より前の形：放送画質を残さない（false）、コピーの状態なし
      await world.db.insert(keeps).values({ programId, keepBroadcast: false, broadcastCopy: null });
    }

    const file = fileURLToPath(
      new URL(
        '../../../../packages/shared/src/db/migrations/0007_keep_broadcast_copy_detached.sql',
        import.meta.url,
      ),
    );
    const chunks = (await readFile(file, 'utf8')).split('--> statement-breakpoint');
    const update = chunks.find((chunk) => chunk.includes('UPDATE "keeps"'));
    if (update === undefined) throw new Error('データの移行の文がない');
    await world.db.execute(sql.raw(update));

    for (const c of cases) {
      const [row] = await world.db
        .select()
        .from(keeps)
        .where(eq(keeps.programId, 700_000_000_000 + c.id));
      expect(row, `case ${c.id}`).toMatchObject({ keepBroadcast: true, broadcastCopy: c.expected });
    }
  });
});

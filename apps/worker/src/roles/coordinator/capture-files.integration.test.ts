import { mkdir, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { captures } from '@mirune/shared/db';
import { type World, startWorld } from '../../testing/world';
import { CAPTURE_FILE_GRACE_MS, sweepOrphanCaptureFiles } from './capture-files';
import { runHousekeeping } from './housekeeping';

/*
 * 行のないキャプチャのファイルの片づけ（docs/design/users.md §12の4）：archiveのcaptures/にある、行がなく、
 * 作ってから1時間より古いファイルだけを消す。撮っている途中のもの・行のあるもの・名前の形が違うもの・
 * シンボリックリンクは消さない
 */

let world: World;
const NOW = new Date('2026-11-20T12:00:00Z');
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}.jpg`;
let dir = '';

beforeAll(async () => {
  world = await startWorld();
  dir = join(world.archiveRoot, 'captures');
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.db.delete(captures);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
});

/** ファイルを置き、更新時刻を`ageMs`だけ前にする */
async function put(name: string, ageMs: number): Promise<void> {
  await writeFile(join(dir, name), 'jpeg');
  const at = new Date(NOW.getTime() - ageMs);
  await utimes(join(dir, name), at, at);
}

const deps = () => world.deps({ now: () => NOW });

describe('行のないキャプチャのファイルの片づけ', () => {
  it('1時間より古く、行のないファイルだけを消す', async () => {
    await put(uuid(1), CAPTURE_FILE_GRACE_MS + 60_000); // 古い・行なし → 消す
    await put(uuid(2), CAPTURE_FILE_GRACE_MS + 60_000); // 古い・行あり → 残す
    await put(uuid(3), CAPTURE_FILE_GRACE_MS - 60_000); // 新しい・行なし（撮っている途中） → 残す
    await put('memo.txt', CAPTURE_FILE_GRACE_MS * 5); // 名前の形が違う → 残す
    await world.db.insert(captures).values({
      lineSec: 1,
      recordSec: 1,
      variant: 'converted',
      fileName: uuid(2),
      width: 1,
      height: 1,
      sizeBytes: 1,
      title: 't',
      channelName: 'c',
      programStartAt: NOW,
    });

    expect(await sweepOrphanCaptureFiles(deps())).toBe(1);
    expect((await readdir(dir)).sort()).toEqual([uuid(2), uuid(3), 'memo.txt'].sort());
    // 何度かけても同じ
    expect(await sweepOrphanCaptureFiles(deps())).toBe(0);
  });

  it('シンボリックリンクと置き場の外は消さない。置き場がなくても止まらない', async () => {
    const outside = join(world.outsideRoot, 'secret.jpg');
    await writeFile(outside, 'x');
    await symlink(outside, join(dir, uuid(4)));
    expect(await sweepOrphanCaptureFiles(deps())).toBe(0);
    expect(await readdir(world.outsideRoot)).toContain('secret.jpg');

    await rm(dir, { recursive: true, force: true });
    expect(await sweepOrphanCaptureFiles(deps())).toBe(0);
  });

  it('維持の片づけ（runHousekeeping）から呼ばれる', async () => {
    await put(uuid(5), CAPTURE_FILE_GRACE_MS + 60_000);
    await runHousekeeping(deps());
    expect(await readdir(dir)).toEqual([]);
  });
});

import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { channels, notifications, programs, tunerHosts, tuners } from '@mirune/shared/db';
import { UNDECODED_SOURCE_REASON } from '@mirune/shared/domain';
import { type World, startWorld } from '../../testing/world';
import { PCSCD_RESTART_REQUEST, handleUndecodedFailure, requestPcscdRestart } from './undecoded';

/*
 * 暗号を解けていない録画への対応（undecoded.ts）の結合テスト：本物のPostgres・Redisと、一時の状態ディレクトリ。
 */

let world: World;
let stateDir: string;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  stateDir = await mkdtemp(join(tmpdir(), 'mirune-undecoded-'));
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

const requestFile = () => join(stateDir, PCSCD_RESTART_REQUEST);
const failure = (mediaId: number) => ({
  mediaId,
  programId: 100 + mediaId,
  reason: `${UNDECODED_SOURCE_REASON}（映像と音声の先頭14520個のうち14435個が暗号のまま）`,
});

describe('暗号を解けていない録画への対応', () => {
  it('専用の通知を出し、全録のmirakcにpcscdの起動し直しを要求する', async () => {
    await handleUndecodedFailure(world.deps({ mirakcStateDir: stateDir }), failure(1));
    const rows = await world.db.select().from(notifications);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'undecoded_recording',
      severity: 'error',
      message: '録画の暗号を解除できていません。カードリーダーとカードを確認してください。',
    });
    expect(existsSync(requestFile())).toBe(true);
    expect(readFileSync(requestFile(), 'utf8')).toMatch(/^at=\d+\n$/);
  });

  it('続けて失敗しても、通知は1つ（30分のクールダウン）、要求も1回のみ', async () => {
    const deps = world.deps({ mirakcStateDir: stateDir });
    await handleUndecodedFailure(deps, failure(1));
    // entrypointが受けて消した
    await rm(requestFile());
    await handleUndecodedFailure(deps, failure(2));
    await handleUndecodedFailure(deps, failure(3));
    expect(await world.db.select().from(notifications)).toHaveLength(1);
    expect(existsSync(requestFile())).toBe(false);
  });

  it('状態ディレクトリがなければ、要求はせず、通知だけ出す', async () => {
    await handleUndecodedFailure(world.deps(), failure(1));
    expect(await world.db.select().from(notifications)).toHaveLength(1);
    expect(await requestPcscdRestart(world.deps())).toBe('unavailable');
  });

  it('録画の終わりから3時間より前の録画なら、通知も要求もしない（昔の録画の変換し直しで全録を止めない）', async () => {
    const deps = world.deps({ mirakcStateDir: stateDir });
    const old = new Date(deps.now().getTime() - 4 * 60 * 60 * 1000);
    await handleUndecodedFailure(deps, { ...failure(1), recordedTo: old });
    expect(await world.db.select().from(notifications)).toHaveLength(0);
    expect(existsSync(requestFile())).toBe(false);
    // 終わったばかりの録画なら、
    const recent = new Date(deps.now().getTime() - 10 * 60 * 1000);
    await handleUndecodedFailure(deps, { ...failure(2), recordedTo: recent });
    expect(await world.db.select().from(notifications)).toHaveLength(1);
    expect(existsSync(requestFile())).toBe(true);
  });

  it('要求のファイルを置けなかったときは、次の機会にやり直せる（クールダウンを残さない）', async () => {
    const missingDir = join(stateDir, 'no-such-dir');
    expect(await requestPcscdRestart(world.deps({ mirakcStateDir: missingDir }))).toBe('failed');
    expect(await requestPcscdRestart(world.deps({ mirakcStateDir: stateDir }))).toBe('requested');
  });

  describe('チューナーのあるマシンで復号している局（docs/design/tuner-pc-decode.md §3.5）', () => {
    // マシン・チューナー・局は world.reset() で消えないので、この中で片付ける
    afterEach(async () => {
      await world.db.delete(tuners);
      await world.db.delete(tunerHosts);
      await world.db.delete(programs).where(eq(programs.id, 900));
      await world.db.delete(channels).where(eq(channels.transportGroup, 'BSBS15_0'));
    });

    /** BSの番組（ID 900）と、このマシンの地デジのチューナー、マシン側で復号するチューナーPCのBS・CSのチューナー */
    async function seed(options: { localBs?: boolean } = {}) {
      const [local] = await world.db
        .insert(tunerHosts)
        .values({ name: 'local', kind: 'local' })
        .returning();
      const [pc] = await world.db
        .insert(tunerHosts)
        .values({
          name: 'tuner-pc',
          kind: 'mirakc',
          baseUrl: 'http://192.0.2.20:40772',
          displayName: 'チューナーPC',
          decodeDetected: 'upstream',
        })
        .returning();
      await world.db.insert(tuners).values([
        {
          hostId: local?.id ?? 0,
          name: 'pt3-t1',
          band: options.localBs === true ? ('any' as const) : ('gr' as const),
          role: 'timeshift' as const,
          command: 'recpt1 {{{channel}}} {{{duration}}} -',
          sortOrder: 0,
        },
        {
          hostId: pc?.id ?? 0,
          name: 't1',
          band: 'bs_cs' as const,
          role: 'timeshift' as const,
          remoteIndex: 0,
          sortOrder: 1,
        },
      ]);
      const [bs] = await world.db
        .insert(channels)
        .values({
          networkId: 4,
          serviceId: 101,
          mirakcServiceId: 4 * 100000 + 101,
          name: 'ＢＳの局',
          type: 'BS',
          channel: 'BS15_0',
          transportGroup: 'BSBS15_0',
          timeshiftEnabled: true,
        })
        .returning();
      await world.db
        .insert(programs)
        .overridingSystemValue()
        .values({
          id: 900,
          mirakcProgramId: 900,
          channelId: bs?.id ?? 0,
          eventId: 1,
          startAt: new Date('2026-11-10T21:00:00+09:00'),
          endAt: new Date('2026-11-10T22:00:00+09:00'),
          durationMs: 3_600_000,
          name: 'BSの番組',
        });
    }

    it('その種類をすべてマシン側で復号していれば、そのマシンのカードを案内し、pcscdの起動し直しを要求しない', async () => {
      await seed();
      await handleUndecodedFailure(world.deps({ mirakcStateDir: stateDir }), {
        ...failure(1),
        programId: 900,
      });
      const rows = await world.db.select().from(notifications);
      expect(rows[0]?.message).toBe(
        '録画の暗号を解除できていません。「チューナーPC」のカードリーダーとカードを確認してください。',
      );
      expect(existsSync(requestFile())).toBe(false);
    });

    it('このマシンのチューナーも受けられる種類なら、両方のカードを案内し、要求する', async () => {
      await seed({ localBs: true });
      await handleUndecodedFailure(world.deps({ mirakcStateDir: stateDir }), {
        ...failure(1),
        programId: 900,
      });
      const rows = await world.db.select().from(notifications);
      expect(rows[0]?.message).toBe(
        '録画の暗号を解除できていません。このマシン（録画サーバー）と「チューナーPC」のカードリーダーとカードを確認してください。',
      );
      expect(existsSync(requestFile())).toBe(true);
    });
  });
});

import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  channels,
  configRevisions,
  notifications,
  recordingEvents,
  writeSetting,
} from '@mirune/shared/db';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { redisKeys } from '@mirune/shared/queue';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { createCoordinator } from './coordinator';
import { runHealth } from './health';
import { tryAcquireLock } from './lock';

/*
 * healthの結合テスト：本物のPostgres・Redis（testcontainers）とモックのmirakc。
 * 時計は差し替えて、「3分続いたら」をすばやく確かめる（通知のクールダウンだけはRedisの本物の時計）。
 */

const MIN = 60_000;
const RECORDER = 'ch_3273801040';

let world: World;
let mirakc: MockMirakc;
let mirakcUrl: string;
let stateDir: string;
let clock: number;

beforeAll(async () => {
  world = await startWorld();
  mirakc = new MockMirakc();
  mirakcUrl = await mirakc.start();
}, 240_000);

afterAll(async () => {
  await mirakc.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  mirakc.reset();
  mirakc.addRecorder({
    name: RECORDER,
    serviceId: 1040,
    networkId: 32738,
    mirakcServiceId: 3273801040,
    recording: true,
  });
  stateDir = await mkdtemp(join(tmpdir(), 'mirune-health-state-'));
  clock = Date.parse('2026-11-07T12:00:00+09:00');
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
  await world.db.update(channels).set({ timeshiftEnabled: true });
});

const deps = () =>
  world.deps({
    client: createMirakcClient({ baseUrl: mirakcUrl, timeoutMs: 3_000 }),
    mirakcABaseUrl: mirakcUrl,
    now: () => new Date(clock),
    mirakcStateDir: stateDir,
  });
const advance = (minutes: number) => {
  clock += minutes * MIN;
};
const check = () => runHealth(deps());
const rows = () => world.db.select().from(notifications).orderBy(notifications.id);
const kinds = async () => (await rows()).map((row) => row.kind);
const stateExists = async () => (await world.redis.exists(redisKeys.healthRecording)) === 1;
const until = async <T>(fn: () => Promise<T | false | undefined>, what: string): Promise<T> => {
  const limit = Date.now() + 15_000;
  for (;;) {
    const value = await fn();
    if (value !== false && value !== undefined) return value;
    if (Date.now() > limit) throw new Error(`待っても起きなかった：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

/** 通知の本文の決まり：ですます調で「。」で終わり、内部用語を出さない */
function expectPlainMessage(message: string) {
  expect(message.endsWith('。')).toBe(true);
  expect(message).not.toMatch(/ring|mirakc|json|ts-file|data-file|recorder|HEVC|TS\b/i);
}

describe('録画が止まっていないかの確認', () => {
  it('予約・視聴用（B）が止まっていても、全録ではないので録画の停止にしない（通知もしない）', async () => {
    const withDeadB = () =>
      world.deps({
        client: createMirakcClient({ baseUrl: mirakcUrl, timeoutMs: 3_000 }),
        clientB: createMirakcClient({ baseUrl: 'http://127.0.0.1:9', timeoutMs: 500 }),
        mirakcABaseUrl: mirakcUrl,
        now: () => new Date(clock),
        mirakcStateDir: stateDir,
      });
    for (let i = 0; i < 6; i += 1) {
      const summary = await runHealth(withDeadB());
      expect(summary.down).toBe(false);
      advance(1);
    }
    expect(await rows()).toHaveLength(0);
    expect(await stateExists()).toBe(false);
  });

  it('録画できている間は、何も通知せず、何も覚えない', async () => {
    for (let i = 0; i < 6; i += 1) {
      const summary = await check();
      expect(summary.down).toBe(false);
      advance(1);
    }
    expect(await rows()).toHaveLength(0);
    expect(await stateExists()).toBe(false);
  });

  it('一時の切断（3分に届かない）では通知しない。戻ったときの通知も出さない', async () => {
    mirakc.apiDown = true;
    expect((await check()).down).toBe(true);
    advance(1);
    await check();
    advance(1);
    await check();
    expect(await stateExists()).toBe(true);

    mirakc.apiDown = false;
    advance(1);
    await check();
    expect(await rows()).toHaveLength(0);
    expect(await stateExists()).toBe(false);
  });

  it('読めない状態が3分続いたら通知する。その手前では通知しない', async () => {
    mirakc.apiDown = true;
    await check();
    for (let i = 0; i < 2; i += 1) {
      advance(1);
      expect((await check()).downNotified).toBe(false);
    }
    expect(await rows()).toHaveLength(0);

    advance(1);
    const summary = await check();
    expect(summary.downNotified).toBe(true);
    const [row] = await rows();
    expect(row).toMatchObject({ kind: 'recording_down', severity: 'error', sentAt: null });
    expect(row?.message).toContain('約3分');
    expectPlainMessage(row?.message ?? '');
  });

  it('recording: falseの局が3分続いたら、局の名前を添えて通知する', async () => {
    mirakc.recorders.get(RECORDER)!.recording = false;
    await check();
    advance(2);
    await check();
    expect(await rows()).toHaveLength(0);
    advance(1);
    await check();
    const [row] = await rows();
    expect(row?.kind).toBe('recording_down');
    expect(row?.message).toContain('日テレ１');
    expect(row?.message).toContain('約3分');
    expectPlainMessage(row?.message ?? '');
    expect(row?.payload).toMatchObject({ reason: 'not_recording', recorders: [RECORDER] });
  });

  it('しきい値は設定（health.recording_down_minutes）で変えられる', async () => {
    await writeSetting(world.db, 'health.recording_down_minutes', 10);
    mirakc.apiDown = true;
    await check();
    advance(9);
    await check();
    expect(await rows()).toHaveLength(0);
    advance(1);
    await check();
    expect(await kinds()).toEqual(['recording_down']);
  });

  it('止まりが続く間は、クールダウン（30分）が明けるたびに出し続ける', async () => {
    mirakc.apiDown = true;
    await check();
    advance(3);
    await check();
    // 続けて確認しても、クールダウンの間は重ならない
    for (let i = 0; i < 5; i += 1) {
      advance(1);
      await check();
    }
    expect(await kinds()).toEqual(['recording_down']);

    // 30分たったことにする（クールダウンはRedisの本物の時計なので、鍵を消す）
    const [first] = await rows();
    await world.redis.del(redisKeys.notifyCooldown(first!.dedupeKey));
    advance(30);
    await check();
    const all = await rows();
    expect(all.map((row) => row.kind)).toEqual(['recording_down', 'recording_down']);
    expect(all[1]?.message).toContain('約38分');
  });

  it('戻ったらrecording_recoveredを1回だけ出す。止まっていた長さを添える', async () => {
    mirakc.apiDown = true;
    await check();
    advance(3);
    await check();
    advance(7);
    await check();

    mirakc.apiDown = false;
    const summary = await check();
    expect(summary.recoveredNotified).toBe(true);
    const all = await rows();
    expect(all.map((row) => row.kind)).toEqual(['recording_down', 'recording_recovered']);
    expect(all[1]).toMatchObject({ severity: 'info' });
    expect(all[1]?.message).toContain('約10分');
    expectPlainMessage(all[1]?.message ?? '');
    expect(await stateExists()).toBe(false);

    // 戻ったあとは何度確認しても出ない
    for (let i = 0; i < 3; i += 1) {
      advance(1);
      await check();
    }
    expect(await kinds()).toEqual(['recording_down', 'recording_recovered']);
  });

  it('同じ止まりの2回目（別の止まり）は、30分以内でも通知する', async () => {
    mirakc.apiDown = true;
    await check();
    advance(3);
    await check();
    mirakc.apiDown = false;
    advance(1);
    await check();
    expect(await kinds()).toEqual(['recording_down', 'recording_recovered']);

    mirakc.apiDown = true;
    advance(1);
    await check();
    advance(3);
    await check();
    expect(await kinds()).toEqual(['recording_down', 'recording_recovered', 'recording_down']);
  });

  it('設定の反映中（reloadの合図がある間）は、止まっていても通知しない', async () => {
    mirakc.apiDown = true;
    await writeFile(join(stateDir, 'reload'), '');
    await check();
    for (let i = 0; i < 6; i += 1) {
      advance(1);
      await check();
    }
    expect(await rows()).toHaveLength(0);
  });

  it('合図が反映の待ちの上限（5分）を過ぎても残っていれば（mirakcが止まっていて受け取られない）、通知を止めない', async () => {
    mirakc.apiDown = true;
    const reload = join(stateDir, 'reload');
    await writeFile(reload, '');
    await utimes(reload, clock / 1000, clock / 1000);
    await check();
    advance(4);
    await check();
    expect(await rows()).toHaveLength(0);
    advance(1);
    await check();
    expect(await kinds()).toEqual(['recording_down']);
  });

  it('合図なしで置いたnext/ が残っているだけでは、通知を止めない', async () => {
    mirakc.apiDown = true;
    await mkdir(join(stateDir, 'next'));
    await check();
    advance(3);
    await check();
    expect(await kinds()).toEqual(['recording_down']);
  });

  it('反映が終わって（apply-result）から、しきい値の間は数え始めない', async () => {
    mirakc.apiDown = true;
    await check();
    advance(10);
    // 反映の結果が出た（mirakcの再起動の途中）
    await writeFile(
      join(stateDir, 'apply-result'),
      `status=started\nat=${Math.floor(clock / 1000)}\nmessage=反映した\n`,
    );
    await check();
    advance(2);
    await check();
    expect(await rows()).toHaveLength(0);

    advance(1);
    await check();
    expect(await kinds()).toEqual(['recording_down']);
  });

  it('反映のあとにすぐ戻れば、通知は出ない', async () => {
    await writeFile(join(stateDir, 'reload'), '');
    mirakc.apiDown = true;
    await check();
    await rm(join(stateDir, 'reload'));
    await writeFile(
      join(stateDir, 'apply-result'),
      `status=started\nat=${Math.floor(clock / 1000)}\nmessage=反映した\n`,
    );
    advance(1);
    await check();
    mirakc.apiDown = false;
    advance(1);
    await check();
    advance(5);
    await check();
    expect(await rows()).toHaveLength(0);
  });

  it('coordinatorが長く止まっていたあとは、止まりの数え始めからやり直す', async () => {
    mirakc.apiDown = true;
    await check();
    // 1時間、確認されなかった（coordinatorが止まっていた）
    advance(60);
    await check();
    expect(await rows()).toHaveLength(0);
    advance(3);
    await check();
    expect(await kinds()).toEqual(['recording_down']);
  });

  it('全録する局がなければ、止まっていても確認しない（設定前のmirakcはAPIに応えない）', async () => {
    await world.db.update(channels).set({ timeshiftEnabled: false });
    mirakc.apiDown = true;
    for (let i = 0; i < 6; i += 1) {
      const summary = await check();
      expect(summary.nothingToWatch).toBe(true);
      advance(1);
    }
    expect(await rows()).toHaveLength(0);
    expect(await stateExists()).toBe(false);
  });

  it('全録をやめた局のrecorderが止まっていても通知しない', async () => {
    await world.db.insert(channels).values({
      networkId: 32736,
      serviceId: 1024,
      mirakcServiceId: 3273601024,
      name: 'NHK総合１',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      timeshiftEnabled: false,
    });
    mirakc.addRecorder({
      name: 'ch_3273601024',
      serviceId: 1024,
      networkId: 32736,
      mirakcServiceId: 3273601024,
      recording: false,
    });
    await check();
    advance(10);
    await check();
    expect(await rows()).toHaveLength(0);
    await world.db.delete(channels).where(eq(channels.mirakcServiceId, 3273601024));
  });

  it('止まっている局が複数なら、本文に並べる', async () => {
    await world.db.insert(channels).values({
      networkId: 32736,
      serviceId: 1024,
      mirakcServiceId: 3273601024,
      name: 'NHK総合１',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      timeshiftEnabled: true,
    });
    mirakc.addRecorder({
      name: 'ch_3273601024',
      serviceId: 1024,
      networkId: 32736,
      mirakcServiceId: 3273601024,
      recording: false,
    });
    mirakc.recorders.get(RECORDER)!.recording = false;
    await check();
    advance(3);
    await check();
    const [row] = await rows();
    expect(row?.message).toContain('日テレ１、NHK総合１');
    await world.db.delete(channels).where(eq(channels.mirakcServiceId, 3273601024));
  });

  it('全録が有効なのにmirakcの設定にない局も、止まりに数える。反映を待っている版があるあいだは数えない', async () => {
    await world.db.insert(channels).values({
      networkId: 32736,
      serviceId: 1024,
      mirakcServiceId: 3273601024,
      name: 'NHK総合１',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      timeshiftEnabled: true,
    });
    const [revision] = await world.db
      .insert(configRevisions)
      .values({ target: 'mirakc_a', yaml: '', hash: 'x', applyMode: 'maintenance' })
      .returning({ id: configRevisions.id });
    try {
      await check();
      advance(10);
      expect((await check()).down).toBe(false);
      expect(await rows()).toHaveLength(0);

      // 反映に失敗した（版が待ちでなくなった）のに、局が設定にない
      await world.db
        .update(configRevisions)
        .set({ status: 'failed' })
        .where(eq(configRevisions.id, revision!.id));
      await check();
      advance(3);
      await check();
      expect(await kinds()).toEqual(['recording_down']);
      const [row] = await rows();
      expect(row?.message).toContain('NHK総合１');
      expect(row?.message).not.toContain('日テレ１');
    } finally {
      await world.db.delete(configRevisions).where(eq(configRevisions.id, revision!.id));
      await world.db.delete(channels).where(eq(channels.mirakcServiceId, 3273601024));
    }
  });

  it('ロックを持つ側がいれば何もしない。同時に走らせても通知は1つだけ', async () => {
    mirakc.apiDown = true;
    await check();
    advance(3);

    const held = await tryAcquireLock(world.redis, 'other', 30_000, redisKeys.healthLock);
    expect(held).not.toBeNull();
    const skipped = await check();
    expect(skipped.skippedByLock).toBe(true);
    expect(await rows()).toHaveLength(0);
    await held?.release();

    const results = await Promise.all([check(), check(), check()]);
    expect(results.some((r) => r.downNotified)).toBe(true);
    expect(await kinds()).toEqual(['recording_down']);
  });
});

describe('記録の立て直しの通知', () => {
  const resultFile = (name: string, fields: Record<string, string>) =>
    writeFile(
      join(stateDir, name),
      `${Object.entries(fields)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')}\n`,
    );
  const entries = async () => (await readdir(stateDir)).sort();

  it('戻した結果を1度だけ通知して、ファイルを片づける', async () => {
    await resultFile('repair-1794038101-3273801040.result', {
      station: '3273801040',
      method: 'restored',
      source: '1',
      at: '1794038101',
      broken: '/srv/mirune/ring/3273801040.json.broken-20261107-165501',
    });
    const summary = await check();
    expect(summary.repairedNotified).toBe(true);
    const [row] = await rows();
    expect(row).toMatchObject({ kind: 'recording_repaired', severity: 'warning' });
    expect(row?.message).toContain('日テレ１');
    expect(row?.message).toContain('少し前の状態に復元して');
    expectPlainMessage(row?.message ?? '');
    expect(await entries()).toEqual([]);

    // 2回目の確認では出ない
    advance(1);
    await check();
    expect(await rows()).toHaveLength(1);
  });

  it('作り直した結果は、過去分が見られなくなることを伝える。局が複数ならまとめて1通', async () => {
    await resultFile('repair-1794038101-3273801040.result', {
      station: '3273801040',
      method: 'reset',
      source: '-',
      at: '1794038101',
      broken: '',
    });
    await resultFile('repair-1794038102-9999.result', {
      station: '9999',
      method: 'restored',
      source: '2',
      at: '1794038102',
      broken: '',
    });
    await check();
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]?.message).toContain('作成し直して録画を再開しました');
    expect(all[0]?.message).toContain(
      'DR（放送画質）の録画は、これまでの分が視聴できなくなりました',
    );
    // 登録のない局も、番号で伝える
    expect(all[0]?.message).toContain('局9999');
    expectPlainMessage(all[0]?.message ?? '');
    expect(await entries()).toEqual([]);
  });

  it('30分以内に別の立て直しがあっても、それぞれ通知する', async () => {
    await resultFile('repair-1794038101-3273801040.result', {
      station: '3273801040',
      method: 'restored',
      source: '1',
      at: '1794038101',
    });
    await check();
    await resultFile('repair-1794038400-3273801040.result', {
      station: '3273801040',
      method: 'reset',
      source: '-',
      at: '1794038400',
    });
    await check();
    expect(await kinds()).toEqual(['recording_repaired', 'recording_repaired']);
  });

  it('読めない結果のファイルは通知せずに捨てる', async () => {
    await writeFile(join(stateDir, 'repair-1-x.result'), 'でたらめ\n');
    await resultFile('repair-2-y.result', { station: '1', method: 'unknown', at: '2' });
    await check();
    expect(await rows()).toHaveLength(0);
    expect(await entries()).toEqual([]);
  });

  it('立て直しの結果以外のファイル（apply-resultなど）は触らない', async () => {
    await writeFile(join(stateDir, 'apply-result'), 'status=ok\nat=1\n');
    await mkdir(join(stateDir, 'current'));
    await check();
    expect(await entries()).toEqual(['apply-result', 'current']);
  });

  it('状態ディレクトリがない構成（MIRUNE_MIRAKC_A_DIRを渡さない）でも、録画の確認は動く', async () => {
    mirakc.apiDown = true;
    const bare = () =>
      runHealth(
        world.deps({
          client: createMirakcClient({ baseUrl: mirakcUrl, timeoutMs: 3_000 }),
          now: () => new Date(clock),
        }),
      );
    await bare();
    advance(3);
    await bare();
    expect(await kinds()).toEqual(['recording_down']);
  });
});

describe('coordinatorの定期実行', () => {
  it('healthジョブが繰り返し走り、止まりを通知し、戻ったら知らせる', async () => {
    mirakc.apiDown = true;
    const coordinator = createCoordinator({
      databaseUrl: world.databaseUrl,
      redisUrl: world.redisUrl,
      mirakcABaseUrl: mirakcUrl,
      workerName: 'health-test',
      log: pino({ level: 'silent' }),
      mirakcStateDir: stateDir,
      now: () => new Date(clock),
      timings: {
        reconcileIntervalMs: 60 * MIN,
        epgIntervalMs: 60 * MIN,
        retentionIntervalMs: 60 * MIN,
        healthIntervalMs: 50,
        sseBackoffMinMs: 30,
        sseBackoffMaxMs: 100,
        lockTtlMs: 3_000,
      },
    });
    try {
      await coordinator.whenActive();
      // 確認が走り始めた（止まりを覚えた）
      await until(async () => (await stateExists()) || undefined, '最初の確認');
      expect((await kinds()).filter((kind) => kind.startsWith('recording_'))).toEqual([]);

      advance(4);
      await until(
        async () => (await kinds()).includes('recording_down') || undefined,
        '止まりの通知',
      );

      mirakc.apiDown = false;
      await until(
        async () => (await kinds()).includes('recording_recovered') || undefined,
        '復旧の通知',
      );
      const all = (await rows()).filter((row) => row.kind.startsWith('recording_'));
      expect(all.map((row) => row.kind)).toEqual(['recording_down', 'recording_recovered']);
    } finally {
      await coordinator.stop();
    }
  }, 60_000);
});

describe('全録の書き込みの遅れ（docs/design/dr-store.md §2.3）', () => {
  /** 局の記録の終わりを、今の時刻からlagMs前にする（録画中） */
  const writtenUpTo = (lagMs: number) => {
    const recorder = mirakc.recorders.get(RECORDER);
    if (recorder === undefined) throw new Error('recorderがない');
    const end = clock - lagMs;
    recorder.records = [
      {
        id: 1,
        program: {
          id: 1,
          eventId: 1,
          serviceId: 1040,
          networkId: 32738,
          startAt: end - MIN,
          duration: MIN,
        },
        startTime: end - MIN,
        duration: MIN,
        size: 188 * 100,
        recording: true,
      },
    ];
  };
  const events = async () =>
    (await world.db.select().from(recordingEvents)).map((row) => row.kind).sort();

  it('平常の差では何もしない。2回続けて遅れたら、コピーを止める印を立て、出来事に残す', async () => {
    writtenUpTo(20_000);
    expect((await check()).recordingLag.lagging).toBe(0);
    expect(await world.redis.exists(redisKeys.storeCopyHold)).toBe(0);

    advance(1);
    writtenUpTo(120_000);
    expect((await check()).recordingLag.lagging).toBe(0);
    advance(1);
    writtenUpTo(120_000);
    expect((await check()).recordingLag.lagging).toBe(1);
    expect(await world.redis.exists(redisKeys.storeCopyHold)).toBe(1);
    expect(await events()).toEqual(['recording_lagging']);

    advance(1);
    writtenUpTo(20_000);
    expect((await check()).recordingLag.lagging).toBe(0);
    expect(await events()).toEqual(['recording_caught_up', 'recording_lagging']);
    expect(await kinds()).toEqual([]);
  });

  it('遅れが10分続いたら通知する（続く間は30分に1回）', async () => {
    for (let i = 0; i <= 11; i += 1) {
      writtenUpTo(120_000);
      await check();
      advance(1);
    }
    const lagged = (await rows()).filter((row) => row.kind === 'recording_lag');
    expect(lagged).toHaveLength(1);
    expectPlainMessage(lagged[0]?.message ?? '');
  });
});

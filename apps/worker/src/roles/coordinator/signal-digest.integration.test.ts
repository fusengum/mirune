import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  channels,
  notifications,
  programMedia,
  programs,
  readSetting,
  settings,
  tunerHosts,
  tuners,
  writeSetting,
} from '@mirune/shared/db';
import { type World, startWorld } from '../../testing/world';
import { runSignalDigest } from './signal-digest';
import { withRecording } from '@mirune/shared/testing';

/*
 * ドロップとエラーの通知（signal-digest.ts）の結合テスト：本物のPostgres・Redis。
 * 局ごとに1日1回、翌朝（日本時間の8時以降）に前の日の分をまとめて通知する。判定は1分あたりの件数。
 * 時計は差し替える（2026-11-11 09:00 JST）。対象の日は11/10（番組の始まりの日本時間の日付）。
 */

const MIN = 60_000;
const NOW = new Date('2026-11-11T09:00:00+09:00');

let world: World;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
});

afterEach(async () => {
  await world.db.delete(tuners);
  await world.db.delete(tunerHosts);
});

const run = (now: Date = NOW) => runSignalDigest(world.deps({ now: () => now }));
const rows = () => world.db.select().from(notifications).orderBy(notifications.id);

interface Options {
  name: string;
  /** 番組の始まり（日本時間） */
  start: string;
  minutes: number;
  tei?: number;
  cc?: number;
}

/** 変換済みの番組を1本（readyで、ドロップとエラーの数を持つ） */
async function add(options: Options): Promise<number> {
  const recordedFrom = new Date(options.start);
  const fixture = await world.addConverted({ name: options.name, recordedFrom });
  await world.db
    .update(programMedia)
    .set({
      durationMs: options.minutes * MIN,
      sourceTei: options.tei ?? 0,
      sourceCcErrors: options.cc ?? 0,
    })
    .where(eq(programMedia.id, fixture.mediaId));
  return fixture.programId;
}

describe('局ごとに1日1回', () => {
  it('同じ日に基準を超えた番組が複数あっても通知は1件。数と、いちばん多かった番組を添える', async () => {
    await add({
      name: '昼の番組',
      start: '2026-11-10T11:55:00+09:00',
      minutes: 120,
      tei: 1000,
      cc: 200,
    }); // 10件/分
    await add({
      name: '夜のニュース',
      start: '2026-11-10T19:00:00+09:00',
      minutes: 30,
      tei: 1500,
      cc: 300,
    }); // 60件/分
    await add({
      name: '静かな番組',
      start: '2026-11-10T21:00:00+09:00',
      minutes: 60,
      tei: 10,
      cc: 5,
    });

    expect(await run()).toBe(1);
    const found = await rows();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: 'signal_errors', severity: 'warning' });
    expect(found[0]?.message).toContain(
      '11/10（火）の日テレ1で、エラーが多い番組が2本ありました。',
    );
    expect(found[0]?.message).toContain('いちばん多かったのは「夜のニュース」');
    expect(found[0]?.message).toContain('エラー（電波の弱さなど）1500、ドロップ300');
    expect(found[0]?.message).toContain('（1分あたり60）');
    expect(found[0]?.message).toContain('アンテナ、分配器、受信の設定を確認してください。');
    expect(found[0]?.dedupeKey).toMatch(/^signal_errors:\d+:2026-11-10$/);
    expect(found[0]?.payload).toMatchObject({ day: '2026-11-10', programs: 2, cause: 'reception' });
  });

  it('何度呼んでも同じ日の通知は増えない。知らせたあとに変換が終わった番組も、通知しない', async () => {
    await add({ name: 'A', start: '2026-11-10T19:00:00+09:00', minutes: 30, tei: 600 });
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    await add({ name: 'あとから', start: '2026-11-10T22:00:00+09:00', minutes: 30, tei: 900 });
    expect(await run(new Date('2026-11-11T12:00:00+09:00'))).toBe(0);
    expect(await rows()).toHaveLength(1);
  });

  it('Redisの印が消えても（再起動など）、同じ日の通知は重ならない', async () => {
    await add({ name: 'A', start: '2026-11-10T19:00:00+09:00', minutes: 30, tei: 600 });
    await run();
    await world.redis.flushdb();
    expect(await run()).toBe(0);
    expect(await rows()).toHaveLength(1);
  });

  it('日が違えば別の通知（2日さかのぼって知らせる）', async () => {
    await add({ name: '前々日', start: '2026-11-09T19:00:00+09:00', minutes: 30, tei: 600 });
    await add({ name: '前日', start: '2026-11-10T19:00:00+09:00', minutes: 30, tei: 600 });
    expect(await run()).toBe(2);
    const keys = (await rows()).map((row) => row.dedupeKey.split(':')[2]);
    expect(keys.sort()).toEqual(['2026-11-09', '2026-11-10']);
  });

  it('3日以上前の日は知らせない（長く止まったあとに押し寄せない）', async () => {
    await add({ name: '古い', start: '2026-11-08T19:00:00+09:00', minutes: 30, tei: 600 });
    expect(await run()).toBe(0);
  });

  it('局が違えば別の通知', async () => {
    await add({ name: '日テレの番組', start: '2026-11-10T19:00:00+09:00', minutes: 30, tei: 600 });
    const [other] = await world.db
      .insert(channels)
      .values({
        networkId: 32742,
        serviceId: 1056,
        mirakcServiceId: 32742 * 100000 + 1056,
        name: 'ＢＳ１１イレブン',
        type: 'BS',
        channel: 'BS01_0',
        transportGroup: 'BSBS01_0',
        timeshiftEnabled: true,
      })
      .returning();
    await world.db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id: 327420105610001,
        mirakcProgramId: 327420105610001,
        channelId: other?.id ?? 0,
        eventId: 1,
        startAt: new Date('2026-11-10T21:00:00+09:00'),
        endAt: new Date('2026-11-10T22:00:00+09:00'),
        durationMs: 3_600_000,
        name: 'BSの番組',
      });
    await world.db.insert(programMedia).values(
      await withRecording(world.db, {
        programId: 327420105610001,
        kind: 'converted',
        status: 'ready',
        quality: 'standard',
        durationMs: 60 * MIN,
        sizeBytes: 1,
        mirakcRecorder: 'ch_3274201056',
        mirakcRecordId: 1,
        recordedFrom: new Date('2026-11-10T21:00:00+09:00'),
        recordedTo: new Date('2026-11-10T22:00:00+09:00'),
        sourceTei: 0,
        sourceCcErrors: 398,
      }),
    );
    expect(await run()).toBe(2);
    const messages = (await rows()).map((row) => row.message);
    expect(messages.some((m) => m.includes('日テレ1で、エラーが多い'))).toBe(true);
    expect(messages.some((m) => m.includes('BS11イレブンで、ドロップが多い'))).toBe(true);
  });
});

describe('知らせる時刻', () => {
  it('日本時間の8時前は、前の日の分をまだ知らせない。8時になったら知らせる', async () => {
    await add({ name: 'A', start: '2026-11-10T19:00:00+09:00', minutes: 30, tei: 600 });
    expect(await run(new Date('2026-11-11T07:59:00+09:00'))).toBe(0);
    expect(await run(new Date('2026-11-11T08:00:00+09:00'))).toBe(1);
  });

  it('今日の番組は、その日が終わるまで知らせない', async () => {
    await add({ name: '今日', start: '2026-11-11T05:00:00+09:00', minutes: 30, tei: 600 });
    expect(await run(new Date('2026-11-11T23:00:00+09:00'))).toBe(0);
    expect(await run(new Date('2026-11-12T09:00:00+09:00'))).toBe(1);
  });
});

describe('割合での判定', () => {
  it('件数が多くても、長い番組で1分あたりが基準に届かなければ通知しない', async () => {
    // 190分で900件 = 4.7件/分（基準は5件/分）
    await add({
      name: '長い番組',
      start: '2026-11-10T09:00:00+09:00',
      minutes: 190,
      tei: 700,
      cc: 200,
    });
    // 60分で120件 = 2件/分
    await add({ name: '普通', start: '2026-11-10T20:00:00+09:00', minutes: 60, cc: 120 });
    expect(await run()).toBe(0);
    expect(await rows()).toHaveLength(0);
  });

  it('件数が少なくても、短い番組で1分あたりが基準を超えれば通知する', async () => {
    await add({ name: '短い番組', start: '2026-11-10T19:55:00+09:00', minutes: 5, tei: 40 }); // 8件/分
    expect(await run()).toBe(1);
  });

  it('数件の番組は、割合が高くても通知しない（件数の下限）', async () => {
    await add({ name: '1分の番組', start: '2026-11-10T04:29:00+09:00', minutes: 1, cc: 20 });
    expect(await run()).toBe(0);
  });

  it('基準の設定（1分あたり）を変えると、判定が変わる', async () => {
    await add({ name: 'A', start: '2026-11-10T19:00:00+09:00', minutes: 60, cc: 120 }); // 2件/分
    expect(await run()).toBe(0);
    await writeSetting(world.db, 'notify.signal_error_per_minute', 1.5);
    expect(await run()).toBe(1);
  });

  it('変換が終わっていない番組や、失敗した番組は数えない', async () => {
    const queued = await world.addConverted({
      name: '変換待ち',
      status: 'queued',
      recordedFrom: new Date('2026-11-10T19:00:00+09:00'),
    });
    await world.db
      .update(programMedia)
      .set({ sourceTei: 5000, sourceCcErrors: 0 })
      .where(eq(programMedia.id, queued.mediaId));
    expect(await run()).toBe(0);
  });
});

describe('案内の出し分け', () => {
  it('ドロップのみ（このマシンのチューナー）：マシンの負荷を案内し、エラーは書かない', async () => {
    await add({ name: '生放送', start: '2026-11-10T22:00:00+09:00', minutes: 60, cc: 398 });
    await run();
    const message = (await rows())[0]?.message ?? '';
    expect(message).toContain('ドロップが多い番組が1本ありました。');
    expect(message).toContain('ドロップ398でした');
    expect(message).not.toContain('エラー');
    expect(message).toContain(
      'チューナーのあるマシンの負荷が高くなっていないか、確認してください。',
    );
    expect(message).not.toContain('アンテナ');
  });

  it('ネットワーク越しのチューナーで録っている局：ドロップならネットワークの案内', async () => {
    await addRemoteHost();
    await add({ name: '生放送', start: '2026-11-10T22:00:00+09:00', minutes: 60, cc: 398 });
    await run();
    const message = (await rows())[0]?.message ?? '';
    expect(message).toContain(
      '「試験用のマシン」とのネットワークと、そのマシンの負荷を確認してください。',
    );
    expect(message).not.toContain('アンテナ');
    expect((await rows())[0]?.payload).toMatchObject({ remote: '試験用のマシン', cause: 'loss' });
  });

  it('ネットワーク越しのチューナーで録っている局：エラーが多ければ、そのマシン側のアンテナの案内', async () => {
    await addRemoteHost();
    await add({ name: '夜', start: '2026-11-10T22:00:00+09:00', minutes: 60, tei: 900, cc: 300 });
    await run();
    const message = (await rows())[0]?.message ?? '';
    expect(message).toContain(
      '「試験用のマシン」側のアンテナ、分配器、受信の設定を確認してください。',
    );
  });

  it('このマシンのチューナーで録っている局：マシンの名前を出さない', async () => {
    const [host] = await world.db
      .insert(tunerHosts)
      .values({ name: 'local', kind: 'local' })
      .returning();
    await world.db.insert(tuners).values({
      hostId: host?.id ?? 0,
      name: 'pt3-t1',
      band: 'gr',
      role: 'timeshift',
      command: 'recpt1 {{{channel}}} {{{duration}}} -',
      sortOrder: 0,
    });
    await add({ name: '夜', start: '2026-11-10T22:00:00+09:00', minutes: 60, tei: 900 });
    await run();
    const message = (await rows())[0]?.message ?? '';
    expect(message).toContain('アンテナ、分配器、受信の設定を確認してください。');
    expect(message).not.toContain('側のアンテナ');
  });
});

async function addRemoteHost(): Promise<void> {
  const [host] = await world.db
    .insert(tunerHosts)
    .values({
      name: 'tuner-pc',
      kind: 'mirakurun',
      baseUrl: 'http://192.0.2.20:40772',
      displayName: '試験用のマシン',
    })
    .returning();
  await world.db.insert(tuners).values({
    hostId: host?.id ?? 0,
    name: 't1',
    band: 'gr',
    role: 'timeshift',
    remoteIndex: 0,
    sortOrder: 0,
  });
}

describe('設定の移し（0020）', () => {
  const migration = readFileSync(
    fileURLToPath(
      new URL(
        '../../../../../packages/shared/src/db/migrations/0020_signal_error_per_minute.sql',
        import.meta.url,
      ),
    ),
    'utf8',
  );

  async function applyMigration(): Promise<void> {
    for (const statement of migration.split('--> statement-breakpoint')) {
      if (statement.trim() !== '') await world.db.execute(sql.raw(statement));
    }
  }

  const keyValue = async (key: string) => {
    const [row] = await world.db.select().from(settings).where(eq(settings.key, key));
    return row?.value;
  };

  it('前の設定（1番組の件数）があれば、1分あたりの既定（5）に移し、前の行は消す', async () => {
    await world.db.delete(settings);
    await world.db.insert(settings).values({ key: 'notify.signal_error_threshold', value: 1 });
    await applyMigration();
    expect(await keyValue('notify.signal_error_per_minute')).toBe(5);
    expect(await keyValue('notify.signal_error_threshold')).toBeUndefined();
    expect(await readSetting(world.db, 'notify.signal_error_per_minute')).toBe(5);
  });

  it('すでに新しい設定があれば、その値を上書きしない', async () => {
    await world.db.delete(settings);
    await world.db.insert(settings).values([
      { key: 'notify.signal_error_threshold', value: 100 },
      { key: 'notify.signal_error_per_minute', value: 12 },
    ]);
    await applyMigration();
    expect(await keyValue('notify.signal_error_per_minute')).toBe(12);
    expect(await keyValue('notify.signal_error_threshold')).toBeUndefined();
  });

  it('前の設定がなければ、何も足さない（読むときは既定の5）', async () => {
    await world.db.delete(settings);
    await applyMigration();
    expect(await keyValue('notify.signal_error_per_minute')).toBeUndefined();
    expect(await readSetting(world.db, 'notify.signal_error_per_minute')).toBe(5);
  });
});

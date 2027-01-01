import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { channels, recordingEvents, tunerHosts, tuners } from '@mirune/shared/db';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { runHealth } from './health';
import {
  RECORDING_EVENT_RETENTION_DAYS,
  importRestartResults,
  parseRestartResult,
  pruneRecordingEvents,
  recordEvent,
} from './recording-events';
import { runRetention } from './retention';

/*
 * 全録に関わる出来事の記録（recording-events.ts、docs/design/recording-report.md §3）の結合テスト：
 * 本物のPostgres・Redisとモックのmirakc。SSEの記録はcoordinator.integration.test.ts、
 * 変換しない理由の記録は同じファイルで確かめる。
 */

const MIN = 60_000;
const DAY = 86_400_000;
const RECORDER = 'ch_3273801040';

let world: World;
let local: MockMirakc;
let localUrl: string;
let remote: MockMirakc;
let remoteUrl: string;
let stateDir: string;
let clock: number;

beforeAll(async () => {
  world = await startWorld();
  local = new MockMirakc();
  localUrl = await local.start();
  remote = new MockMirakc();
  remoteUrl = await remote.start();
}, 240_000);

afterAll(async () => {
  await local.stop();
  await remote.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  local.reset();
  remote.reset();
  local.addRecorder({
    name: RECORDER,
    serviceId: 1040,
    networkId: 32738,
    mirakcServiceId: 3273801040,
    recording: true,
  });
  stateDir = await mkdtemp(join(tmpdir(), 'mirune-events-state-'));
  clock = Date.parse('2026-11-07T12:00:00+09:00');
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
  await world.db.delete(tuners);
  await world.db.delete(tunerHosts);
  await world.db.update(channels).set({ timeshiftEnabled: true });
});

const deps = () =>
  world.deps({
    client: createMirakcClient({ baseUrl: localUrl, timeoutMs: 3_000 }),
    mirakcABaseUrl: localUrl,
    now: () => new Date(clock),
    mirakcStateDir: stateDir,
  });
const advance = (minutes: number) => {
  clock += minutes * MIN;
};
const events = () => world.db.select().from(recordingEvents).orderBy(asc(recordingEvents.id));
const kinds = async () => (await events()).map((e) => e.kind);
const restartFiles = async () =>
  (await readdir(stateDir)).filter((f) => /^restart-.+\.result$/.test(f)).sort();

describe('recordEventと60日の掃除', () => {
  it('出来事を時刻つきで1行残す。時刻を省くと今', async () => {
    expect(await recordEvent(deps(), { kind: 'events_connected' })).toBe(true);
    const at = new Date(clock - 5 * MIN);
    await recordEvent(deps(), {
      kind: 'recorder_stopped',
      recorder: RECORDER,
      at,
      payload: { note: 'x' },
    });
    const [first, second] = await events();
    expect(first).toMatchObject({ kind: 'events_connected', recorder: null, hostId: null });
    expect(first?.at.getTime()).toBe(clock);
    expect(second).toMatchObject({ kind: 'recorder_stopped', recorder: RECORDER });
    expect(second?.at).toEqual(at);
    expect(second?.payload).toEqual({ note: 'x' });
  });

  it('書けなくても例外にせず、falseを返す（本来の処理を止めない）', async () => {
    const broken = {
      ...deps(),
      db: { insert: () => ({ values: () => Promise.reject(new Error('DBが落ちた')) }) },
    };
    const failing = broken as unknown as Parameters<typeof recordEvent>[0];
    expect(await recordEvent(failing, { kind: 'events_connected' })).toBe(false);
  });

  it(`${RECORDING_EVENT_RETENTION_DAYS}日を過ぎた記録だけを消す`, async () => {
    const at = (days: number) => new Date(clock - days * DAY);
    await recordEvent(deps(), { kind: 'events_connected', at: at(61) });
    await recordEvent(deps(), { kind: 'events_connected', at: at(60.1) });
    await recordEvent(deps(), { kind: 'events_connected', at: at(59) });
    await recordEvent(deps(), { kind: 'events_connected', at: at(0) });
    expect(await pruneRecordingEvents(deps())).toBe(2);
    expect(await events()).toHaveLength(2);
    expect(await pruneRecordingEvents(deps())).toBe(0);
  });

  it('維持の時刻の自動削除（maintenance）が、古い記録を消す。容量の確認（capacity）では消さない', async () => {
    await recordEvent(deps(), { kind: 'events_connected', at: new Date(clock - 90 * DAY) });
    await runRetention(deps(), 'capacity');
    expect(await events()).toHaveLength(1);
    await runRetention(deps(), 'maintenance');
    expect(await events()).toHaveLength(0);
  });
});

describe('entrypointの結果（restart-*.result）の取り込み', () => {
  const file = (reason: string, at: number, extra = '') =>
    `reason=${reason}\nexit=1\nuptime=12\nat=${at}\ninconsistent=0\nmessage=テスト\n${extra}`;

  it('読んで出来事にし、ファイルを片づける', async () => {
    const at = Math.floor(clock / 1000);
    await writeFile(join(stateDir, `restart-${at}.result`), file('reload', at));
    await writeFile(
      join(stateDir, `restart-${at + 1}.result`),
      `reason=crash\nexit=1\nuptime=7\nat=${at + 1}\ninconsistent=1\nmessage=ERROR INCONSISTENT: data-file may be broken\n`,
    );
    await writeFile(join(stateDir, `restart-${at + 2}-update.result`), file('update', at + 2));
    expect(await importRestartResults(deps(), stateDir)).toBe(3);
    expect(await restartFiles()).toEqual([]);

    const rows = await events();
    expect(rows.map((r) => r.kind)).toEqual([
      'mirakc_restarted',
      'mirakc_restarted',
      'mirakc_restarted',
    ]);
    expect(rows.map((r) => r.at.getTime())).toEqual([at * 1000, (at + 1) * 1000, (at + 2) * 1000]);
    expect(rows[0]?.payload).toMatchObject({
      reason: 'reload',
      exitCode: 1,
      uptimeSec: 12,
      inconsistent: false,
      file: `restart-${at}.result`,
    });
    expect(rows[1]?.payload).toMatchObject({ reason: 'crash', inconsistent: true });
    expect(rows[2]?.payload).toMatchObject({ reason: 'update' });
  });

  it('形が違うファイルは捨てる。出来事は増えない', async () => {
    await writeFile(join(stateDir, 'restart-1.result'), 'ごみ');
    await writeFile(join(stateDir, 'restart-2.result'), 'reason=unknown\nat=1790000000\n');
    await writeFile(join(stateDir, 'restart-3.result'), 'reason=reload\nat=abc\n');
    expect(await importRestartResults(deps(), stateDir)).toBe(0);
    expect(await restartFiles()).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it('ディレクトリがなくても、何も起きない', async () => {
    expect(await importRestartResults(deps(), join(stateDir, 'none'))).toBe(0);
  });

  it('写したあとでファイルが残っても（片づけに失敗した）、二重に記録しない', async () => {
    const at = Math.floor(clock / 1000);
    const name = `restart-${at}.result`;
    await writeFile(join(stateDir, name), file('reload', at));
    await importRestartResults(deps(), stateDir);
    await writeFile(join(stateDir, name), file('reload', at));
    expect(await importRestartResults(deps(), stateDir)).toBe(0);
    expect(await events()).toHaveLength(1);
    expect(await restartFiles()).toEqual([]);
  });

  it('healthの確認の中で取り込まれる', async () => {
    const at = Math.floor(clock / 1000);
    await writeFile(join(stateDir, `restart-${at}.result`), file('start', at));
    await runHealth(deps());
    expect(await kinds()).toEqual(['mirakc_restarted']);
    expect(await restartFiles()).toEqual([]);
  });

  it('parseRestartResult：終了コードや時間が空でも読める', () => {
    expect(
      parseRestartResult(
        'f',
        'reason=start\nexit=\nuptime=\nat=1790000000\nmessage=コンテナの起動\n',
      ),
    ).toMatchObject({
      reason: 'start',
      at: 1790000000,
      exitCode: null,
      uptimeSec: null,
      inconsistent: false,
      shard: null,
    });
    // チューナー別のmirakcの形では、起こし直したチューナー別のmirakcの名前が付く
    expect(
      parseRestartResult('f', 'reason=crash\nexit=1\nuptime=5\nat=1790000000\nmessage=\nshard=t3\n')
        ?.shard,
    ).toBe('t3');
  });
});

describe('全録の状態を読めない・読めるの変わり目', () => {
  it('変わり目だけを1行ずつ残す（しきい値の3分に届かない短い停止も）', async () => {
    await runHealth(deps());
    expect(await kinds()).toEqual([]);

    local.apiDown = true;
    advance(1);
    await runHealth(deps());
    advance(1);
    await runHealth(deps());
    expect(await kinds()).toEqual(['recording_unreadable']);

    local.apiDown = false;
    advance(1);
    await runHealth(deps());
    advance(1);
    await runHealth(deps());
    expect(await kinds()).toEqual(['recording_unreadable', 'recording_readable']);
    // 通知は出ていない（3分に届かない）
    const rows = await events();
    expect(rows[0]?.at.getTime()).toBe(Date.parse('2026-11-07T12:01:00+09:00'));
    expect(rows[1]?.at.getTime()).toBe(Date.parse('2026-11-07T12:03:00+09:00'));
  });

  it('読めないのが、録画が止まっている状態に変わったら、読めるに戻ったと残す', async () => {
    local.apiDown = true;
    await runHealth(deps());
    local.apiDown = false;
    local.recorders.get(RECORDER)!.recording = false;
    advance(1);
    await runHealth(deps());
    expect(await kinds()).toEqual(['recording_unreadable', 'recording_readable']);
  });

  it('録画が止まっているだけ（読める）では、残さない', async () => {
    local.recorders.get(RECORDER)!.recording = false;
    await runHealth(deps());
    advance(1);
    await runHealth(deps());
    expect(await kinds()).toEqual([]);
  });
});

describe('チューナーのあるマシンの応答の変わり目', () => {
  async function addRemote() {
    const [host] = await world.db
      .insert(tunerHosts)
      .values({
        name: 'tuner-pc',
        kind: 'mirakurun',
        baseUrl: remoteUrl,
        displayName: 'チューナーPC',
      })
      .returning();
    await world.db.insert(tuners).values({
      hostId: host!.id,
      name: 't1',
      band: 'gr',
      role: 'timeshift',
      remoteIndex: 0,
      sortOrder: 1,
    });
    return host!.id;
  }

  it('応答しなくなった時と戻った時を、通知のしきい値（5分）に関係なく残す', async () => {
    const hostId = await addRemote();
    await runHealth(deps());
    expect(await kinds()).toEqual([]);

    remote.apiDown = true;
    advance(1);
    await runHealth(deps());
    advance(1);
    await runHealth(deps());
    remote.apiDown = false;
    advance(1);
    await runHealth(deps());
    advance(1);
    await runHealth(deps());

    const rows = await events();
    expect(rows.map((r) => [r.kind, r.hostId])).toEqual([
      ['host_unreachable', hostId],
      ['host_reachable', hostId],
    ]);
    expect(rows[0]?.at.getTime()).toBe(Date.parse('2026-11-07T12:01:00+09:00'));
    expect(rows[1]?.at.getTime()).toBe(Date.parse('2026-11-07T12:03:00+09:00'));
  });

  it('応答しない状態が続く間は、増やさない', async () => {
    const hostId = await addRemote();
    remote.apiDown = true;
    for (let i = 0; i < 4; i += 1) {
      await runHealth(deps());
      advance(1);
    }
    const rows = await events();
    expect(rows.map((r) => [r.kind, r.hostId])).toEqual([['host_unreachable', hostId]]);
  });
});

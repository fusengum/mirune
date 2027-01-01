import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  channels,
  configRevisions,
  jobs,
  keeps,
  notifications,
  programMedia,
  programs,
  recordingEvents,
  tunerHosts,
  tuners,
  users,
} from '@mirune/shared/db';
import type { RecordingReport } from '@mirune/shared/domain';
import { type World, startWorld } from '../testing/world';
import { parseAdminArgs } from './args';
import { runCommand } from './commands';
import { withRecording } from '@mirune/shared/testing';

/*
 * 管理コマンドreport recordingの結合テスト：本物のPostgresに、期間1日分の記録・出来事・番組を置いて、
 * 数え方（docs/design/recording-report.md）どおりに出ることを確かめる。時計は差し替える。
 */

const RECORDER = 'ch_3273801040';
const SERVICE = 3273801040;
const HOUR = 3_600_000;
// 期間：日本時間の2026-11-10 0時から1日（UTCでは11-09 15:00）
const FROM = Date.parse('2026-11-09T15:00:00Z');
const NOW = Date.parse('2026-11-12T03:00:00Z'); // 日本時間2026-11-12 12:00
/** 期間の始まりからの時間（時）→ ミリ秒の時刻 */
const at = (hours: number) => FROM + hours * HOUR;

let world: World;
let output: string[];
let sequence: number;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  await world.db.delete(recordingEvents);
  await world.db.delete(configRevisions);
  await world.db.delete(tuners);
  await world.db.delete(tunerHosts);
  output = [];
  sequence = 1;
});

async function run(argv: string[]) {
  output = [];
  await runCommand(parseAdminArgs(argv), {
    db: world.db,
    mirakcADir: '/nonexistent/a',
    mirakcBDir: '/nonexistent/b',
    print: (line) => output.push(line),
    now: () => new Date(NOW),
  });
  return output.join('\n');
}

const reportJson = async (extra: string[] = []): Promise<RecordingReport> =>
  JSON.parse(
    await run([
      'report',
      'recording',
      '--from',
      '2026-11-10',
      '--to',
      '2026-11-11',
      '--json',
      ...extra,
    ]),
  ) as RecordingReport;

let recordCounter = 1_790_000_000;
/** 放送画質の記録を1つ置く（時刻は期間の始まりからの時間） */
async function addRecord(
  from: number,
  to: number,
  status: 'available' | 'overwritten' | 'recording' | 'copied' = 'overwritten',
  programId?: number,
  skipReason?: 'too_short' | 'outside_hours' | 'no_profile' | 'no_archive',
) {
  recordCounter += 1;
  const id = programId ?? (await addProgram(from, to)).id;
  await world.db.insert(programMedia).values(
    await withRecording(world.db, {
      programId: id,
      kind: 'broadcast',
      status,
      mirakcRecorder: RECORDER,
      mirakcRecordId: recordCounter,
      recordedFrom: new Date(at(from)),
      recordedTo: new Date(at(to)),
      durationMs: Math.round((to - from) * HOUR),
      convertSkipReason: skipReason ?? null,
    }),
  );
  return id;
}

async function addProgram(startHours: number, endHours: number) {
  sequence += 1;
  const id = 327380104010000 + sequence;
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId: world.channelId,
      eventId: sequence,
      startAt: new Date(at(startHours)),
      endAt: new Date(at(endHours)),
      durationMs: Math.round((endHours - startHours) * HOUR),
      name: `番組${sequence}`,
    });
  return { id };
}

/** 変換済みの行を置く。finishedHoursを渡すと、変換のジョブ（completed）も置く */
async function addConverted(
  programId: number,
  status: 'ready' | 'failed' | 'cancelled' | 'queued' | 'expired',
  finishedHours?: number,
) {
  recordCounter += 1;
  const [row] = await world.db
    .insert(programMedia)
    .values(
      await withRecording(world.db, {
        programId,
        kind: 'converted',
        status,
        mirakcRecorder: RECORDER,
        mirakcRecordId: recordCounter,
        recordedFrom: new Date(at(0)),
        recordedTo: new Date(at(1)),
      }),
    )
    .returning({ id: programMedia.id });
  if (finishedHours !== undefined && row !== undefined) {
    await world.db.insert(jobs).values({
      kind: 'convert',
      programId,
      mediaId: row.id,
      queue: 'convert',
      bullmqJobId: `convert-${row.id}`,
      state: 'completed',
      finishedAt: new Date(at(finishedHours)),
    });
  }
}

async function addEvent(
  kind: (typeof recordingEvents.$inferInsert)['kind'],
  seconds: number,
  payload: Record<string, unknown> = {},
  extra: { recorder?: string; hostId?: number } = {},
) {
  await world.db.insert(recordingEvents).values({
    at: new Date(at(0) + seconds * 1000),
    kind,
    payload,
    ...extra,
  });
}

/** 期間の全体を切れ目なく録っている（記録1本） */
async function addFullDay() {
  await addRecord(0, 24, 'available');
}

describe('report recording：切れ目と原因', () => {
  /**
   * 10:00設定の反映で8秒、15:00に記録の不整合で再起動して10秒、20:00に原因不明で5秒途切れた日。
   * 番組の切れ目（記録と記録のつなぎ目の0〜1秒）は数えない
   */
  async function addGappyDay() {
    await addRecord(0, 5);
    await addRecord(5, 10);
    await world.db.insert(configRevisions).values({
      target: 'mirakc_a',
      yaml: '',
      hash: 'x',
      applyMode: 'now',
      status: 'applied',
      appliedAt: new Date(at(10) + 60_000),
    });
    await addEvent('mirakc_restarted', 10 * 3600 + 1, { reason: 'reload', exitCode: 143 });
    // 番組の切れ目は1秒（数えない）
    await world.db.insert(programMedia).values(
      await withRecording(world.db, {
        programId: (await addProgram(10, 15)).id,
        kind: 'broadcast',
        status: 'overwritten',
        mirakcRecorder: RECORDER,
        mirakcRecordId: (recordCounter += 1),
        recordedFrom: new Date(at(10) + 8000),
        recordedTo: new Date(at(15) + 1000),
      }),
    );
    await world.db.insert(programMedia).values(
      await withRecording(world.db, {
        programId: (await addProgram(15, 20)).id,
        kind: 'broadcast',
        status: 'overwritten',
        mirakcRecorder: RECORDER,
        mirakcRecordId: (recordCounter += 1),
        recordedFrom: new Date(at(15) + 11_000),
        recordedTo: new Date(at(20)),
      }),
    );
    await addEvent('mirakc_restarted', 15 * 3600 + 2, {
      reason: 'crash',
      exitCode: 1,
      message: 'ERROR INCONSISTENT: data-file may be broken',
      inconsistent: true,
    });
    await world.db.insert(programMedia).values(
      await withRecording(world.db, {
        programId: (await addProgram(20, 24)).id,
        kind: 'broadcast',
        status: 'available',
        mirakcRecorder: RECORDER,
        mirakcRecordId: (recordCounter += 1),
        recordedFrom: new Date(at(20) + 5000),
        recordedTo: new Date(at(24)),
      }),
    );
  }

  it('記録がつながっていれば、切れ目はなく、完了条件1を満たす', async () => {
    await addFullDay();
    const report = await reportJson();
    expect(report.gaps).toEqual([]);
    expect(report.verdict.condition1).toBe(true);
    expect(report.stations.map((s) => s.name)).toEqual(['日テレ１']);
  });

  it('原因ごとに分け、アプリ側の原因（原因不明）だけを完了条件1の判定に数える', async () => {
    await addGappyDay();
    const report = await reportJson();
    expect(report.gaps.map((g) => [g.cause, g.ms])).toEqual([
      ['config_reload', 8000],
      ['inconsistent_restart', 10_000],
      ['unknown', 5000],
    ]);
    expect(report.summary).toMatchObject({
      incidents: 3,
      gaps: 3,
      appSideIncidents: 1,
      appSideGaps: 1,
    });
    expect(report.verdict.condition1).toBe(false);
    // 根拠に、記録の場所が添えられる
    expect(report.gaps[0]?.evidence.map((e) => e.ref).sort()).toEqual([
      expect.stringMatching(/^config_revisions#/),
      expect.stringMatching(/^recording_events#/),
    ]);
  });

  it('しきい値を変えられる：10秒以上だけにすると、5秒と8秒の切れ目は数えない', async () => {
    await addGappyDay();
    const report = await reportJson(['--gap-seconds', '10']);
    expect(report.gaps.map((g) => g.cause)).toEqual(['inconsistent_restart']);
    expect(report.verdict.condition1).toBe(true);
  });

  it('Markdownが既定：判定、原因別、切れ目の一覧が出る。内部の用語は出ない', async () => {
    await addGappyDay();
    const text = await run(['report', 'recording', '--from', '2026-11-10', '--to', '2026-11-11']);
    expect(text).toContain('# 全録の録りこぼしと消えた番組の確認');
    expect(text).toContain('2026-11-10 00:00:00〜2026-11-11 00:00:00');
    expect(text).toContain('**満たしていません**');
    expect(text).toContain('設定の反映');
    expect(text).toContain('録画の仕組みの再起動（受信の途切れが引き金）');
    expect(text).toContain('原因不明');
    expect(text).toContain('日テレ１');
    expect(text).toContain('| 10秒以上30秒未満 | 1 |');
    expect(text).not.toMatch(/\bring\b|\bTS\b|HEVC|data-file/);
    expect(text.trimStart().startsWith('{')).toBe(false);
  });

  it('全録していない局の記録は数えない。全録する局に記録がなければ、期間の全体が切れ目', async () => {
    await world.db.update(channels).set({ timeshiftEnabled: false });
    const none = await reportJson();
    expect(none.stations).toEqual([]);
    expect(none.gaps).toEqual([]);

    await world.db.update(channels).set({ timeshiftEnabled: true });
    const empty = await reportJson();
    expect(empty.gaps.map((g) => [g.position, g.cause])).toEqual([['whole', 'unknown']]);
  });

  it('録画中の記録は、確認の時点まで続いているものとして、期間の終わりまでの切れ目にしない', async () => {
    await addRecord(0, 23, 'overwritten');
    await addRecord(23, 23.5, 'recording');
    const report = await reportJson();
    expect(report.gaps).toEqual([]);
  });

  it('チューナーのあるマシン（ネットワーク越し）の停止と戻りが重なる切れ目は、マシンの停止', async () => {
    const [host] = await world.db
      .insert(tunerHosts)
      .values({ name: 'tuner-pc', kind: 'mirakurun', baseUrl: 'http://192.0.2.20:40772' })
      .returning();
    await world.db.insert(tuners).values({
      hostId: host!.id,
      name: 't1',
      band: 'gr',
      role: 'timeshift',
      remoteIndex: 0,
      sortOrder: 0,
    });
    await addRecord(0, 5);
    // 番組は切れ目なくつづく（番組情報に隙間がなければ、放送休止ではない）
    const next = await addProgram(5, 24);
    await addRecord(5.1, 24, 'available', next.id);
    await addEvent('host_unreachable', 5 * 3600 - 120, {}, { hostId: host!.id });
    await addEvent('host_reachable', 5 * 3600 + 360 - 1, {}, { hostId: host!.id });
    const report = await reportJson();
    expect(report.gaps.map((g) => g.cause)).toEqual(['host_down']);
    expect(report.verdict.condition1).toBe(true);
  });

  it('受信の途切れ（その局のrecorder_stopped）と、記録の立て直し（通知）を原因にする', async () => {
    await addRecord(0, 5);
    await addRecord(5 + 0.01, 10);
    await addRecord(10 + 0.01, 24, 'available');
    await addEvent('recorder_stopped', 5 * 3600 + 5, {}, { recorder: RECORDER });
    await world.db.insert(notifications).values({
      kind: 'recording_repaired',
      severity: 'warning',
      message: 'x',
      dedupeKey: 'repair',
      payload: {
        results: [{ station: String(SERVICE), method: 'reset', at: Math.floor(at(10) / 1000) + 5 }],
      },
    });
    const report = await reportJson();
    expect(report.gaps.map((g) => g.cause)).toEqual(['receive_fault', 'repair']);
    expect(report.summary.appSideGaps).toBe(1);
  });

  it('更新のコマンドの印（update）は、利用者の操作として分ける', async () => {
    await addRecord(0, 5);
    await addRecord(5 + 0.01, 24, 'available');
    await addEvent('mirakc_restarted', 5 * 3600 - 3, { reason: 'update' });
    await addEvent('mirakc_restarted', 5 * 3600 + 30, { reason: 'start' });
    const report = await reportJson();
    expect(report.gaps.map((g) => g.cause)).toEqual(['update']);
    expect(report.verdict.condition1).toBe(true);
  });
});

describe('report recording：放送休止', () => {
  /** 番組は0〜5時と6〜24時。5〜6時は番組情報に番組がない（放送休止）。休止のあいだは記録が細切れ */
  async function addBreakDay(withGap = true) {
    const before = await addProgram(0, withGap ? 5 : 6);
    const after = await addProgram(6, 24);
    await addRecord(0, 5, 'overwritten', before.id);
    await addRecord(5.1, 5.2, 'overwritten', before.id);
    await addRecord(5.3, 12, 'overwritten', after.id);
    // 休止とは関係のない、12時の5秒の切れ目
    await addRecord(12 + 5 / 3600, 24, 'available', after.id);
  }

  it('番組情報の隙間に入る切れ目は「放送休止」として、アプリ以外に数える', async () => {
    await addBreakDay();
    const report = await reportJson();
    expect(report.gaps.map((g) => [g.cause, g.side, Math.round(g.ms / 1000)])).toEqual([
      ['broadcast_break', 'other', 360],
      ['broadcast_break', 'other', 360],
      ['unknown', 'app', 5],
    ]);
    expect(report.causes.find((c) => c.cause === 'broadcast_break')?.gaps).toBe(2);
    expect(report.summary).toMatchObject({ gaps: 3, appSideGaps: 1 });
  });

  it('番組情報に隙間がなければ、休止と見なさない（同じ切れ目はすべて原因不明）', async () => {
    await addBreakDay(false);
    const report = await reportJson();
    expect(report.gaps.map((g) => g.cause)).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('Markdownに「放送休止」の行と注記が出る', async () => {
    await addBreakDay();
    const text = await run(['report', 'recording', '--from', '2026-11-10', '--to', '2026-11-11']);
    expect(text).toContain('放送休止');
    expect(text).toContain('番組情報に番組がない時間帯');
  });
});

describe('report recording：消えた番組と24時間', () => {
  /** 期間の中の10時台〜18時台に終わる番組を、状況ごとに置く */
  async function addPrograms() {
    await addFullDay();
    const make = async (
      end: number,
      options: {
        dr: 'overwritten' | 'available';
        skip?: 'outside_hours' | 'no_archive';
        kept?: boolean;
      },
    ) => {
      const { id } = await addProgram(end - 1, end);
      await world.db.insert(programMedia).values(
        await withRecording(world.db, {
          programId: id,
          kind: 'broadcast',
          status: options.dr,
          mirakcRecorder: RECORDER,
          mirakcRecordId: (recordCounter += 1),
          recordedFrom: new Date(at(end - 1)),
          recordedTo: new Date(at(end)),
          convertSkipReason: options.skip ?? null,
        }),
      );
      return id;
    };

    // 24時間以内に変換できた
    await addConverted(await make(9, { dr: 'overwritten' }), 'ready', 9 + 20);
    // 40時間かかった（遅れた番組）
    await addConverted(await make(10, { dr: 'overwritten' }), 'ready', 10 + 40);
    // 変換に失敗して放送画質が上書きされた（消えた番組・失敗）
    await addConverted(await make(11, { dr: 'overwritten' }), 'failed');
    // 変換を始める前に上書きされた（消えた番組・間に合わなかった）
    await make(12, { dr: 'overwritten' });
    // 残す時間帯の外で変換しなかった（対象外）
    await make(13, { dr: 'overwritten', skip: 'outside_hours' });
    // 残す時間帯の外だが、残した番組（対象。消えた）
    const kept = await make(14, { dr: 'overwritten', skip: 'outside_hours' });
    await world.db.insert(users).values({ login: 'a@example.com', displayName: 'A' });
    await world.db.insert(keeps).values({ programId: kept });
    // 保存先がなくて積めなかった（消えた番組・設定の不備）
    await make(15, { dr: 'overwritten', skip: 'no_archive' });
    // 変換を取り消した（消えた番組に数えない）
    await addConverted(await make(16, { dr: 'overwritten' }), 'cancelled');
    // 放送画質がまだ残っているが、24時間を過ぎても未変換（NOWは2日と12時間後）
    await make(17, { dr: 'available' });
  }

  it('消えた番組を分類し、取り消した変換と対象外を除く。24時間を超えた番組と未変換も数える', async () => {
    await addPrograms();
    const report = await reportJson();
    expect(report.missing.map((m) => [m.kind, m.convertStatus])).toEqual([
      ['failed', 'failed'],
      ['late', null],
      ['late', null], // 残した番組（時間帯の外でも対象）
      ['not_queued', null],
    ]);
    expect(report.delayed).toHaveLength(1);
    expect(report.delayed[0]?.elapsedMs).toBe(40 * HOUR);
    expect(report.pending).toHaveLength(1);
    expect(report.cancelled).toHaveLength(1);
    expect(report.summary).toMatchObject({ targetPrograms: 8, inTime: 1 });
    expect(report.verdict.condition2).toBe(false);
  });

  it('Markdown：分類の言葉と、判定が出る', async () => {
    await addPrograms();
    const text = await run(['report', 'recording', '--from', '2026-11-10', '--to', '2026-11-11']);
    expect(text).toContain('変換に失敗した');
    expect(text).toContain('変換が間に合わなかった');
    expect(text).toContain('変換を積めなかった（設定の不備）');
    expect(text).toContain('## 24時間を超えて変換できた番組');
    expect(text).toContain('## 取り消した変換');
    expect(text).toContain('利用者が変換を取り消した番組が1本');
    expect(text).toContain('変換する時間帯は絞られていません');
  });

  it('すべて24時間以内に変換できていれば、完了条件2を満たす', async () => {
    await addFullDay();
    const { id } = await addProgram(8, 9);
    await world.db.insert(programMedia).values(
      await withRecording(world.db, {
        programId: id,
        kind: 'broadcast',
        status: 'overwritten',
        mirakcRecorder: RECORDER,
        mirakcRecordId: (recordCounter += 1),
        recordedFrom: new Date(at(8)),
        recordedTo: new Date(at(9)),
      }),
    );
    await addConverted(id, 'ready', 9 + 3);
    const report = await reportJson();
    expect(report.verdict).toEqual({ condition1: true, condition2: true });
    const text = await run(['report', 'recording', '--from', '2026-11-10', '--to', '2026-11-11']);
    expect(text).not.toContain('**満たしていません**');
  });

  it('複数の記録に分かれた番組は、最後の変換の完了で数える', async () => {
    await addFullDay();
    const { id } = await addProgram(8, 9);
    for (const range of [
      [8, 8.5],
      [8.5, 9],
    ] as const) {
      await addRecord(range[0], range[1], 'overwritten', id);
    }
    await addConverted(id, 'ready', 9 + 2);
    await addConverted(id, 'ready', 9 + 30);
    const report = await reportJson();
    expect(report.delayed).toHaveLength(1);
    expect(report.delayed[0]?.elapsedMs).toBe(30 * HOUR);
  });
});

describe('report recording：期間と注記', () => {
  it('期間を省くと、いまを終わりとする直近7日', async () => {
    await addFullDay();
    const report = JSON.parse(await run(['report', 'recording', '--json'])) as RecordingReport;
    expect(new Date(report.to).getTime()).toBe(NOW);
    expect(new Date(report.from).getTime()).toBe(NOW - 7 * 24 * HOUR);
  });

  it('終わりがまだ来ていない期間は、いままでを数える', async () => {
    const report = JSON.parse(
      await run(['report', 'recording', '--from', '2026-11-11', '--to', '2026-11-20', '--json']),
    ) as RecordingReport;
    expect(new Date(report.countedUntil).getTime()).toBe(NOW);
  });

  it('変換する時間帯を絞ったワーカーがあれば、注記に出る', async () => {
    const { workers } = await import('@mirune/shared/db');
    await world.db.insert(workers).values({
      name: 'w1',
      roles: ['encoder'],
      flavor: 'cpu',
      encodeWindowStart: 1,
      encodeWindowEnd: 6,
    });
    try {
      const text = await run(['report', 'recording', '--from', '2026-11-10', '--to', '2026-11-11']);
      expect(text).toContain('変換する時間帯を絞っている変換ワーカーが1台あります（1時〜6時）');
    } finally {
      await world.db.delete(workers);
    }
  });
});

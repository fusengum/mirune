import { describe, expect, it } from 'vitest';
import {
  type RecordingReportInput,
  type ReportEvent,
  type ReportProgram,
  type ReportRecord,
  type ReportStation,
  analyzePrograms,
  buildRecordingReport,
  causeInfo,
  findGaps,
  groupIncidents,
  lengthDistribution,
} from './recording-report';
import { formatRecordingReport, formatSpan } from './recording-report-format';

const BASE = Date.UTC(2026, 10, 10, 0, 0, 0); // 2026-11-10 09:00 JST
const at = (seconds: number) => new Date(BASE + seconds * 1000);

const A: ReportStation = { recorder: 'ch_1', name: '局A', hostId: null };
const B: ReportStation = { recorder: 'ch_2', name: '局B', hostId: 7 };

let eventId = 0;
const event = (
  kind: ReportEvent['kind'],
  seconds: number,
  extra: Partial<Pick<ReportEvent, 'recorder' | 'hostId' | 'payload'>> = {},
): ReportEvent => ({
  id: ++eventId,
  at: at(seconds),
  kind,
  recorder: extra.recorder ?? null,
  hostId: extra.hostId ?? null,
  payload: extra.payload ?? {},
});
const restart = (seconds: number, payload: Record<string, unknown>) =>
  event('mirakc_restarted', seconds, { payload });

const record = (recorder: string, from: number, to: number, recording = false): ReportRecord => ({
  recorder,
  recordedFrom: at(from),
  recordedTo: at(to),
  recording,
});

/** 期間0〜1000秒、全期間を切れ目なく録っている局 */
const full = (recorder: string): ReportRecord[] => [
  record(recorder, 0, 400),
  record(recorder, 400, 1000),
];

function input(over: Partial<RecordingReportInput> = {}): RecordingReportInput {
  return {
    from: at(0),
    to: at(1000),
    now: at(2000),
    gapMs: 2000,
    stations: [A],
    records: full('ch_1'),
    events: [],
    repairs: [],
    reloads: [],
    health: [],
    programs: [],
    ...over,
  };
}

describe('findGaps', () => {
  const find = (records: ReportRecord[], gapMs = 2000, until = 1000) =>
    findGaps(A, records, at(0), at(until), gapMs);

  it('記録がつながっていれば（差が0〜1秒）、切れ目はない', () => {
    expect(find([record('ch_1', 0, 400), record('ch_1', 401, 1000)])).toEqual([]);
  });

  it('しきい値以上の差を切れ目にする。しきい値ちょうども含む', () => {
    const gaps = find([record('ch_1', 0, 400), record('ch_1', 402, 1000)]);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ ms: 2000, position: 'middle', station: '局A' });
    expect(find([record('ch_1', 0, 400), record('ch_1', 401.9, 1000)])).toEqual([]);
  });

  it('しきい値を変えられる', () => {
    const records = [record('ch_1', 0, 400), record('ch_1', 405, 1000)];
    expect(find(records, 10_000)).toEqual([]);
    expect(find(records, 5000)).toHaveLength(1);
  });

  it('期間の始まりから最初の記録まで、最後の記録から期間の終わりまでも切れ目にする', () => {
    const gaps = find([record('ch_1', 30, 400), record('ch_1', 400, 900)]);
    expect(gaps.map((g) => [g.position, g.ms])).toEqual([
      ['start', 30_000],
      ['end', 100_000],
    ]);
  });

  it('録画中の記録は、期間の終わり（または確認の時点）まで続いているものとする', () => {
    expect(find([record('ch_1', 0, 400), record('ch_1', 400, 500, true)])).toEqual([]);
    // 確認の時点が期間の終わりより前なら、そこまで
    expect(find([record('ch_1', 0, 400), record('ch_1', 400, 500, true)], 2000, 600)).toEqual([]);
  });

  it('記録が1つもなければ、期間の全体が1つの切れ目', () => {
    const gaps = find([]);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ position: 'whole', ms: 1_000_000 });
  });

  it('重なる記録、含まれる記録があっても、これまでで最も遅い終わりを基準にする', () => {
    const records = [
      record('ch_1', 0, 600),
      record('ch_1', 100, 200), // 含まれる
      record('ch_1', 500, 700), // 重なる
      record('ch_1', 700, 1000),
    ];
    expect(find(records)).toEqual([]);
  });

  it('順不同の入力でも同じ結果になり、ほかの局の記録は見ない', () => {
    const records = [record('ch_2', 0, 1000), record('ch_1', 402, 1000), record('ch_1', 0, 400)];
    expect(find(records)).toHaveLength(1);
  });

  it('期間の終わりより後に始まる記録は無視する', () => {
    expect(find([record('ch_1', 0, 1000), record('ch_1', 1500, 1800)])).toEqual([]);
  });
});

describe('原因の決め方', () => {
  /** 局Aに100〜108秒の切れ目がある */
  const withGap = (over: Partial<RecordingReportInput> = {}) =>
    buildRecordingReport(
      input({ records: [record('ch_1', 0, 100), record('ch_1', 108, 1000)], ...over }),
    );

  it('切れ目がなければ、完了条件1を満たす', () => {
    const report = buildRecordingReport(input());
    expect(report.gaps).toEqual([]);
    expect(report.verdict.condition1).toBe(true);
    expect(report.summary).toMatchObject({ incidents: 0, appSideIncidents: 0 });
  });

  it('根拠がなければ原因不明で、アプリ側に数える', () => {
    const report = withGap();
    expect(report.gaps[0]).toMatchObject({ cause: 'unknown', side: 'app' });
    expect(report.verdict.condition1).toBe(false);
    expect(report.summary.appSideIncidents).toBe(1);
  });

  it('設定の反映：config_revisionsの反映の時刻（切れ目の終わりの少し後でもよい）', () => {
    const report = withGap({ reloads: [{ id: 5, appliedAt: at(150) }] });
    expect(report.gaps[0]?.cause).toBe('config_reload');
    expect(report.gaps[0]?.evidence[0]?.ref).toBe('config_revisions#5');
    expect(report.verdict.condition1).toBe(true);
  });

  it('設定の反映：再起動の理由reload', () => {
    const report = withGap({ events: [restart(101, { reason: 'reload' })] });
    expect(report.gaps[0]?.cause).toBe('config_reload');
  });

  it('更新のコマンド：理由update（あとから起動の記録startが来ても、更新を採る）', () => {
    const report = withGap({
      events: [restart(95, { reason: 'update' }), restart(107, { reason: 'start' })],
    });
    expect(report.gaps[0]?.cause).toBe('update');
    expect(report.gaps[0]?.side).toBe('other');
  });

  it('放送休止：番組情報に番組がない時間帯に入る切れ目は、アプリ以外に数える', () => {
    // 局Aの50〜700秒が休止。切れ目100〜108秒（休止の中）
    const breaks = [{ recorder: 'ch_1', from: at(50), to: at(700) }];
    const report = withGap({ breaks });
    expect(report.gaps[0]).toMatchObject({ cause: 'broadcast_break', side: 'other' });
    expect(report.gaps[0]?.evidence[0]?.text).toContain('番組情報に番組がない時間帯');
    expect(report.verdict.condition1).toBe(true);
    expect(report.causes.find((c) => c.cause === 'broadcast_break')).toMatchObject({
      gaps: 1,
      incidents: 1,
    });
  });

  it('放送休止：休止が明けてから録画が戻るまでの少しの間（2分以内）も休止に含める', () => {
    // 休止は50〜100秒。切れ目は100〜108秒で、休止の終わりのすぐ後まで
    const breaks = [{ recorder: 'ch_1', from: at(50), to: at(100) }];
    expect(withGap({ breaks }).gaps[0]?.cause).toBe('broadcast_break');
    // 休止の終わりから2分を過ぎて戻った切れ目は、休止では説明できない
    const late = buildRecordingReport(
      input({
        records: [record('ch_1', 0, 100), record('ch_1', 100 + 121, 1000)],
        breaks,
      }),
    );
    expect(late.gaps[0]?.cause).toBe('unknown');
  });

  it('放送休止：別の局の休止、休止と関係のない時間の切れ目、休止の情報がないときは当たらない', () => {
    expect(
      withGap({ breaks: [{ recorder: 'ch_2', from: at(50), to: at(700) }] }).gaps[0]?.cause,
    ).toBe('unknown');
    expect(
      withGap({ breaks: [{ recorder: 'ch_1', from: at(500), to: at(900) }] }).gaps[0]?.cause,
    ).toBe('unknown');
    expect(withGap().gaps[0]?.cause).toBe('unknown');
  });

  it('放送休止：設定の反映が当たるときは、反映を採る（利用者の操作を先に見る）', () => {
    const report = withGap({
      breaks: [{ recorder: 'ch_1', from: at(50), to: at(700) }],
      reloads: [{ id: 5, appliedAt: at(150) }],
    });
    expect(report.gaps[0]?.cause).toBe('config_reload');
  });

  it('出来事が切れ目の前後2分より離れていれば当たらない', () => {
    const near = withGap({ events: [restart(100 - 120, { reason: 'reload' })] });
    expect(near.gaps[0]?.cause).toBe('config_reload');
    const far = withGap({ events: [restart(100 - 121, { reason: 'reload' })] });
    expect(far.gaps[0]?.cause).toBe('unknown');
  });

  it('チューナーのあるマシンの停止：その局を録っているマシンが応答しなかった間', () => {
    const records = [record('ch_2', 0, 100), record('ch_2', 400, 1000)];
    const events = [
      event('host_unreachable', 90, { hostId: 7 }),
      event('host_reachable', 410, { hostId: 7 }),
    ];
    const hit = buildRecordingReport(input({ stations: [B], records, events }));
    expect(hit.gaps[0]).toMatchObject({ cause: 'host_down', side: 'other' });
    // 別のマシンの停止は当たらない
    const other = buildRecordingReport(
      input({
        stations: [B],
        records,
        events: [
          event('host_unreachable', 90, { hostId: 8 }),
          event('host_reachable', 410, { hostId: 8 }),
        ],
      }),
    );
    expect(other.gaps[0]?.cause).toBe('unknown');
    // このマシンの局（hostIdなし）には、マシンの停止の記録があっても当たらない
    const local = buildRecordingReport(
      input({ records: [record('ch_1', 0, 100), record('ch_1', 400, 1000)], events }),
    );
    expect(local.gaps[0]?.cause).toBe('unknown');
  });

  it('応答が戻らないまま（reachableがない）でも、始まりが切れ目の前なら当たる', () => {
    const report = buildRecordingReport(
      input({
        stations: [B],
        records: [record('ch_2', 0, 100), record('ch_2', 400, 1000)],
        events: [event('host_unreachable', 99, { hostId: 7 })],
      }),
    );
    expect(report.gaps[0]?.cause).toBe('host_down');
  });

  it('受信の途切れ：その局のrecorder_stopped。ほかの局のstoppedは当たらない', () => {
    const hit = withGap({ events: [event('recorder_stopped', 100, { recorder: 'ch_1' })] });
    expect(hit.gaps[0]?.cause).toBe('receive_fault');
    const other = withGap({ events: [event('recorder_stopped', 100, { recorder: 'ch_9' })] });
    expect(other.gaps[0]?.cause).toBe('unknown');
    // recorder_startedだけでは当たらない（再起動のあとにも出るため）
    const started = withGap({ events: [event('recorder_started', 108, { recorder: 'ch_1' })] });
    expect(started.gaps[0]?.cause).toBe('unknown');
  });

  it('記録の不整合による再起動（crashでINCONSISTENT）：アプリ以外の別の行', () => {
    const report = withGap({
      events: [
        restart(101, { reason: 'crash', message: 'ERROR INCONSISTENT: data-file may be broken' }),
      ],
    });
    expect(report.gaps[0]).toMatchObject({ cause: 'inconsistent_restart', side: 'other' });
    expect(report.verdict.condition1).toBe(true);
    const flagged = withGap({ events: [restart(101, { reason: 'crash', inconsistent: true })] });
    expect(flagged.gaps[0]?.cause).toBe('inconsistent_restart');
  });

  it('INCONSISTENTでないcrashは、録画の仕組みの停止（アプリ側）', () => {
    const report = withGap({ events: [restart(101, { reason: 'crash', message: 'panic' })] });
    expect(report.gaps[0]).toMatchObject({ cause: 'recording_down', side: 'app' });
  });

  it('同じ局に録画データの修復があれば、INCONSISTENTの再起動より修復を採る（アプリ側）', () => {
    const report = withGap({
      events: [restart(101, { reason: 'crash', message: 'INCONSISTENT' })],
      repairs: [{ id: 3, recorder: 'ch_1', at: at(103), method: 'reset' }],
    });
    expect(report.gaps[0]).toMatchObject({ cause: 'repair', side: 'app' });
    // 別の局の修復は当たらない
    const other = withGap({
      events: [restart(101, { reason: 'crash', message: 'INCONSISTENT' })],
      repairs: [{ id: 3, recorder: 'ch_9', at: at(103), method: 'reset' }],
    });
    expect(other.gaps[0]?.cause).toBe('inconsistent_restart');
  });

  it('録画の仕組みが読めなかった間、イベントの接続が切れていた間は、アプリ側', () => {
    const unreadable = withGap({
      events: [event('recording_unreadable', 100), event('recording_readable', 110)],
    });
    expect(unreadable.gaps[0]?.cause).toBe('recording_down');
    const disconnected = withGap({
      events: [event('events_disconnected', 100), event('events_connected', 110)],
    });
    expect(disconnected.gaps[0]).toMatchObject({ cause: 'recording_down', side: 'app' });
    // 切れる前に閉じた区間は、切れ目と離れていれば当たらない
    const past = withGap({
      events: [event('events_disconnected', -500), event('events_connected', -490)],
    });
    expect(past.gaps[0]?.cause).toBe('unknown');
  });

  it('原因不明でも、起動の記録（start）があれば根拠に添える', () => {
    const report = withGap({ events: [restart(107, { reason: 'start' })] });
    expect(report.gaps[0]?.cause).toBe('unknown');
    expect(report.gaps[0]?.evidence).toHaveLength(1);
  });

  it('先に当たったものを採る：設定の反映と受信の途切れが重なれば、設定の反映', () => {
    const report = withGap({
      reloads: [{ id: 1, appliedAt: at(110) }],
      events: [event('recorder_stopped', 100, { recorder: 'ch_1' })],
    });
    expect(report.gaps[0]?.cause).toBe('config_reload');
  });

  it('causeInfo：アプリ側は 修復・停止・原因不明 の3つだけ', () => {
    const app = Object.entries(causeInfo)
      .filter(([, info]) => info.side === 'app')
      .map(([id]) => id);
    expect(app.sort()).toEqual(['recording_down', 'repair', 'unknown']);
  });
});

describe('出来事へのまとめ', () => {
  const stations: ReportStation[] = Array.from({ length: 8 }, (_, i) => ({
    recorder: `ch_${i + 1}`,
    name: `局${i + 1}`,
    hostId: null,
  }));

  it('同じ時刻（10秒以内）に全局で始まる切れ目は1つの出来事。局ごとの切れ目は8件', () => {
    const records = stations.flatMap((s, i) => [
      record(s.recorder, 0, 100 + i),
      record(s.recorder, 108 + i, 1000),
    ]);
    const report = buildRecordingReport(
      input({ stations, records, events: [restart(100, { reason: 'reload' })] }),
    );
    expect(report.summary).toMatchObject({ incidents: 1, gaps: 8, appSideIncidents: 0 });
    expect(report.incidents[0]?.causes).toEqual(['config_reload']);
    expect(report.causes.find((c) => c.cause === 'config_reload')).toMatchObject({
      incidents: 1,
      gaps: 8,
    });
  });

  it('10秒より離れれば別の出来事。アプリ側の原因を含む出来事はappSide', () => {
    const records = [
      record('ch_1', 0, 100),
      record('ch_1', 108, 500),
      record('ch_1', 520, 1000),
      record('ch_2', 0, 1000),
    ];
    const report = buildRecordingReport(
      input({
        stations: stations.slice(0, 2),
        records,
        events: [restart(101, { reason: 'reload' })],
      }),
    );
    expect(report.incidents).toHaveLength(2);
    expect(report.incidents.map((i) => i.appSide)).toEqual([false, true]);
    expect(report.summary).toMatchObject({ incidents: 2, appSideIncidents: 1, appSideGaps: 1 });
  });

  it('groupIncidents：空なら空', () => {
    expect(groupIncidents([])).toEqual([]);
  });
});

describe('長さの分布', () => {
  it('区切りごとに数える', () => {
    const lengths = [2000, 4999, 5000, 9999, 10_000, 30_000, 119_999, 120_000, 599_999, 600_000];
    const buckets = lengthDistribution(lengths.map((ms) => ({ ms })));
    expect(buckets.map((b) => b.gaps)).toEqual([2, 2, 1, 2, 2, 1]);
  });
});

describe('消えた番組と24時間の判定', () => {
  const HOUR = 3600;
  const from = at(0);
  const to = at(48 * HOUR);
  const now = at(100 * HOUR);

  const program = (over: Partial<ReportProgram> = {}): ReportProgram => ({
    id: 1,
    recorder: 'ch_1',
    name: '番組',
    startAt: at(HOUR),
    endAt: at(2 * HOUR),
    kept: false,
    broadcast: [{ status: 'overwritten', deleted: false, skipReason: null }],
    converted: [],
    ...over,
  });
  const run = (programs: ReportProgram[], nowAt = now) =>
    analyzePrograms(programs, [{ recorder: 'ch_1', name: '局A' }], from, to, nowAt);
  const done = (hoursAfterEnd: number) => ({
    status: 'ready',
    finishedAt: at(2 * HOUR + hoursAfterEnd * HOUR),
  });

  it('24時間以内に変換できた番組は、問題にしない', () => {
    const r = run([program({ converted: [done(23)] })]);
    expect(r).toMatchObject({ targetPrograms: 1, inTime: 1 });
    expect(r.missing).toEqual([]);
    expect(r.delayed).toEqual([]);
  });

  it('24時間を超えて変換できた番組は遅れた番組。放送終了からの時間の長い順', () => {
    const r = run([
      program({ id: 1, converted: [done(25)] }),
      program({ id: 2, converted: [done(30)] }),
      program({ id: 3, converted: [done(24)] }), // ちょうど 24 時間は間に合った
    ]);
    expect(r.delayed.map((d) => d.programId)).toEqual([2, 1]);
    expect(r.delayed[0]?.elapsedMs).toBe(30 * 3600_000);
    expect(r.inTime).toBe(1);
    expect(r.maxElapsedMs).toBe(30 * 3600_000);
  });

  it('DR（放送画質）のまま残す番組は、コピーの完了を変換の完了の代わりに数える。コピー前に上書きされたら消えた番組', () => {
    const copied = (hoursAfterEnd: number) => ({
      status: 'copied',
      deleted: false,
      skipReason: 'dr_store',
      copiedAt: at(2 * HOUR + hoursAfterEnd * HOUR),
    });
    const r = run(
      [
        program({ id: 1, broadcast: [copied(1)] }),
        program({ id: 2, broadcast: [copied(30)] }),
        program({
          id: 3,
          broadcast: [{ status: 'overwritten', deleted: false, skipReason: 'dr_store' }],
        }),
        // コピーのあとに自動削除された（行は上書き済みになるが、コピーの完了は残る）
        program({ id: 4, broadcast: [{ ...copied(2), status: 'overwritten', deleted: true }] }),
        // まだコピーしていない（放送終了から24時間の内）
        program({
          id: 5,
          broadcast: [{ status: 'available', deleted: false, skipReason: 'dr_store' }],
        }),
      ],
      at(20 * HOUR),
    );
    expect(r).toMatchObject({ targetPrograms: 5, inTime: 2, withinGrace: 1 });
    expect(r.delayed.map((d) => d.programId)).toEqual([2]);
    expect(r.missing.map((m) => m.programId)).toEqual([3]);
  });

  it('複数の記録に分かれた番組は、最後の変換の完了で数える', () => {
    const r = run([program({ converted: [done(3), done(26)] })]);
    expect(r.delayed).toHaveLength(1);
    expect(r.delayed[0]?.elapsedMs).toBe(26 * 3600_000);
  });

  it('期限切れ・削除されても、変換はできたものとして数える', () => {
    const r = run([
      program({
        converted: [{ status: 'expired', finishedAt: at(3 * HOUR) }],
      }),
      program({
        id: 2,
        converted: [{ status: 'deleted', finishedAt: at(3 * HOUR) }],
      }),
    ]);
    expect(r.inTime).toBe(2);
    expect(r.missing).toEqual([]);
  });

  it('完了の時刻が分からない変換済みは、別に数える', () => {
    const r = run([program({ converted: [{ status: 'ready', finishedAt: null }] })]);
    expect(r.unknownTime).toBe(1);
    expect(r.inTime).toBe(0);
  });

  it('放送画質がすべて上書きされ、変換済みがなければ消えた番組。状態で分類する', () => {
    const r = run([
      program({ id: 1 }),
      program({ id: 2, converted: [{ status: 'queued', finishedAt: null }] }),
      program({ id: 3, converted: [{ status: 'encoding', finishedAt: null }] }),
      program({ id: 4, converted: [{ status: 'failed', finishedAt: null }] }),
      program({
        id: 5,
        broadcast: [{ status: 'overwritten', deleted: false, skipReason: 'no_archive' }],
      }),
      program({
        id: 6,
        broadcast: [{ status: 'overwritten', deleted: false, skipReason: 'no_profile' }],
      }),
    ]);
    expect(r.missing.map((m) => [m.programId, m.kind, m.convertStatus])).toEqual([
      [1, 'late', null],
      [2, 'late', 'queued'],
      [3, 'late', 'encoding'],
      [4, 'failed', 'failed'],
      [5, 'not_queued', null],
      [6, 'not_queued', null],
    ]);
  });

  it('変換に失敗した行と変換中の行があれば、失敗に分ける', () => {
    const r = run([
      program({
        converted: [
          { status: 'encoding', finishedAt: null },
          { status: 'failed', finishedAt: null },
        ],
      }),
    ]);
    expect(r.missing[0]?.kind).toBe('failed');
  });

  it('取り消した変換は、消えた番組から除いて別に数える', () => {
    const r = run([program({ converted: [{ status: 'cancelled', finishedAt: null }] })]);
    expect(r.missing).toEqual([]);
    expect(r.cancelled).toHaveLength(1);
    expect(r.pending).toEqual([]);
  });

  it('取り消したあと、積み直して変換できた番組は、取り消しに数えない', () => {
    const r = run([
      program({
        converted: [
          { status: 'cancelled', finishedAt: null },
          { status: 'ready', finishedAt: at(3 * HOUR) },
        ],
      }),
    ]);
    expect(r.cancelled).toEqual([]);
    expect(r.inTime).toBe(1);
  });

  it('残す時間帯の外（outside_hours）の記録しかない番組は、対象外。残した番組は対象', () => {
    const outside = [{ status: 'overwritten', deleted: false, skipReason: 'outside_hours' }];
    const r = run([
      program({ id: 1, broadcast: outside }),
      program({ id: 2, broadcast: outside, kept: true }),
    ]);
    expect(r.targetPrograms).toBe(1);
    expect(r.missing.map((m) => m.programId)).toEqual([2]);
  });

  it('5秒未満の記録（too_short）しかない番組は、対象外。ほかの記録があれば対象', () => {
    const tiny = { status: 'overwritten', deleted: false, skipReason: 'too_short' };
    const r = run([
      program({ id: 1, broadcast: [tiny] }),
      program({
        id: 2,
        broadcast: [tiny, { status: 'overwritten', deleted: false, skipReason: null }],
      }),
    ]);
    expect(r.targetPrograms).toBe(1);
    expect(r.missing.map((m) => m.programId)).toEqual([2]);
  });

  it('放送画質が残っている番組は、まだ消えていない（コピー済み・全録から外した局・リングにある）', () => {
    const live = (status: string, deleted = false) => ({ status, deleted, skipReason: null });
    const r = run([
      program({ id: 1, broadcast: [live('copied')] }),
      program({ id: 2, broadcast: [live('detached')] }),
      program({ id: 3, broadcast: [live('available')] }),
      // コピーを削除したあとは、リングにも残っていなければ消えている
      program({ id: 4, broadcast: [live('copied', true)] }),
      // 一部の記録だけが上書きされた番組は、残りの記録がある間は消えていない
      program({ id: 5, broadcast: [live('overwritten'), live('available')] }),
    ]);
    expect(r.missing.map((m) => m.programId)).toEqual([4]);
    expect(r.pending.map((m) => m.programId).sort()).toEqual([1, 2, 3, 5]);
  });

  it('放送画質が残っていて24時間を過ぎても未変換なら、未変換の番組。24時間前なら猶予', () => {
    const live = [{ status: 'available', deleted: false, skipReason: null }];
    const p = program({ broadcast: live });
    // 放送終了（2時間）から24時間後は26時間
    expect(run([p], at(25 * HOUR)).withinGrace).toBe(1);
    expect(run([p], at(25 * HOUR)).pending).toEqual([]);
    const late = run([p], at(30 * HOUR));
    expect(late.pending).toHaveLength(1);
    expect(late.pending[0]).toMatchObject({ completedAt: null, elapsedMs: 28 * 3600_000 });
  });

  it('放送終了が期間の外の番組、全録でない局の番組は数えない。終わりは含まない', () => {
    const r = run([
      program({ id: 1, endAt: at(-1) }),
      program({ id: 2, endAt: at(48 * HOUR) }),
      program({ id: 3, recorder: 'ch_9' }),
      program({ id: 4, endAt: at(48 * HOUR - 1) }),
    ]);
    expect(r.missing.map((m) => m.programId)).toEqual([4]);
  });
});

describe('結果のまとめ', () => {
  it('完了条件2：消えた番組も遅れた番組も未変換もなければ満たす', () => {
    const ok = buildRecordingReport(input());
    expect(ok.verdict.condition2).toBe(true);
    const lost = buildRecordingReport(
      input({
        programs: [
          {
            id: 1,
            recorder: 'ch_1',
            name: '消えた',
            startAt: at(100),
            endAt: at(200),
            kept: false,
            broadcast: [{ status: 'overwritten', deleted: false, skipReason: null }],
            converted: [],
          },
        ],
      }),
    );
    expect(lost.verdict.condition2).toBe(false);
    expect(lost.missing).toHaveLength(1);
  });

  it('24時間を超えて変換できた番組が1本でもあれば、完了条件2を満たさない', () => {
    const report = buildRecordingReport(
      input({
        to: at(10 * 3600),
        now: at(100 * 3600),
        records: [record('ch_1', 0, 10 * 3600)],
        programs: [
          {
            id: 1,
            recorder: 'ch_1',
            name: '遅れた',
            startAt: at(100),
            endAt: at(200),
            kept: false,
            broadcast: [{ status: 'overwritten', deleted: false, skipReason: null }],
            converted: [{ status: 'ready', finishedAt: at(200 + 25 * 3600) }],
          },
        ],
      }),
    );
    expect(report.delayed).toHaveLength(1);
    expect(report.verdict.condition2).toBe(false);
  });

  it('期間の終わりがまだ来ていなければ、いままでを数える', () => {
    const report = buildRecordingReport(
      input({ to: at(5000), now: at(1000), records: [record('ch_1', 0, 1000)] }),
    );
    expect(report.countedUntil).toEqual(at(1000));
    expect(report.gaps).toEqual([]);
  });

  it('受信の乱れを局ごとに合計する', () => {
    const report = buildRecordingReport(
      input({
        health: [
          { recorder: 'ch_1', tei: 3, ccErrors: 2, scrambled: 7 },
          { recorder: 'ch_1', tei: 0, ccErrors: 0, scrambled: 0 },
          { recorder: 'ch_2', tei: 9, ccErrors: 9, scrambled: 9 },
        ],
      }),
    );
    expect(report.disturbances).toEqual([
      {
        recorder: 'ch_1',
        station: '局A',
        errors: 5,
        scrambled: 7,
        recordsWithErrors: 1,
        records: 2,
      },
    ]);
  });
});

describe('Markdown', () => {
  it('formatSpan', () => {
    expect(formatSpan(2000)).toBe('2秒');
    expect(formatSpan(3500)).toBe('3.5秒');
    expect(formatSpan(130_000)).toBe('2分10秒');
    expect(formatSpan(3_900_000)).toBe('1時間5分');
    expect(formatSpan(7_200_000)).toBe('2時間');
  });

  it('要約に完了条件の判定が出て、内部の用語は出ない', () => {
    const report = buildRecordingReport(
      input({
        records: [record('ch_1', 0, 100), record('ch_1', 108, 1000)],
        events: [restart(101, { reason: 'crash', message: 'INCONSISTENT' })],
      }),
    );
    const text = formatRecordingReport(report);
    expect(text).toContain('## 要約');
    expect(text).toContain('**満たしています**');
    expect(text).toContain('録画の仕組みの再起動（受信の途切れが引き金）');
    expect(text).toContain('局A');
    expect(text).not.toMatch(/\bring\b|\bTS\b|HEVC/);
  });

  it('アプリ側の原因があれば、満たしていないと出す', () => {
    const report = buildRecordingReport(
      input({ records: [record('ch_1', 0, 100), record('ch_1', 108, 1000)] }),
    );
    const text = formatRecordingReport(report);
    expect(text).toContain('**満たしていません**');
    expect(text).toContain('原因不明');
  });

  it('追加の注記を最後に添える', () => {
    const text = formatRecordingReport(buildRecordingReport(input()), {
      extraNotes: ['追加の注記'],
    });
    expect(text.trimEnd().endsWith('- 追加の注記')).toBe(true);
  });
});

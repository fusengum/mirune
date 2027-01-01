import { describe, expect, it } from 'vitest';
import type { CmStatus } from './cm-status';
import type { ConvertStatus } from './convert-status';
import {
  type ProcessingStatus,
  convertRowKey,
  recentRowKey,
  reviveProcessingStatus,
} from './processing-status-wire';

/* 取り直した状況（JSON）を画面で使う形に戻す。差し替えで行のkeyが変わらないこと */

const at = (iso: string) => new Date(iso);

function sample(): ProcessingStatus {
  const program = (mediaId: number) => ({
    mediaId,
    programName: `番組${mediaId}`,
    channelName: 'テスト局',
    startAt: at('2026-11-10T12:00:00Z'),
    durationMs: 1_800_000,
  });
  const convert: ConvertStatus = {
    active: [
      {
        ...program(1),
        overwriteAt: at('2026-11-12T00:00:00Z'),
        kept: false,
        stage: 'encoding',
        percent: 40,
        etaSec: 120,
        machine: null,
      },
    ],
    queuedCount: 2,
    queuedUrgentCount: 0,
    queuedTop: [
      { ...program(2), overwriteAt: null, kept: true, urgent: false },
      { ...program(3), overwriteAt: null, kept: false, urgent: true },
    ],
    recent: [
      { ...program(4), finishedAt: at('2026-11-10T13:00:00Z'), totalSeconds: 300 },
      { ...program(4), finishedAt: at('2026-11-10T14:00:00Z'), totalSeconds: null },
    ],
    cancelled: [{ ...program(5), programId: 50, durationMs: 1_800_000 }],
    failedCount: 0,
    machines: [],
    hour: 21,
    generatedAt: at('2026-11-10T15:00:00Z'),
  };
  const cm: CmStatus = {
    used: true,
    queueReadable: true,
    mismatch: [],
    logo: { active: [], waiting: 0 },
    detect: {
      active: [
        {
          analysisId: 7,
          programName: null,
          channelName: 'テスト局',
          startAt: null,
          durationMs: null,
          stage: null,
          machine: null,
        },
        {
          analysisId: 8,
          programName: '番組8',
          channelName: 'テスト局',
          startAt: at('2026-11-10T10:00:00Z'),
          durationMs: 600_000,
          stage: null,
          machine: null,
        },
      ],
      waiting: 0,
    },
    failures: {
      count: 1,
      items: [
        {
          analysisId: 9,
          programName: null,
          channelName: 'テスト局',
          startAt: null,
          durationMs: null,
          reason: 'failed',
          at: at('2026-11-10T09:00:00Z'),
        },
      ],
    },
    machines: [],
    gate: null,
    hour: 21,
  };
  return {
    storeMode: 'dr',
    recordingNames: { 5: '朝のニュース' },
    convert,
    cm,
    keepCopy: {
      copying: [{ ...program(6), programId: 60, percent: null }],
      pendingCount: 1,
    },
    storeCopy: {
      active: [{ ...program(11), programId: 110, percent: 42 }],
      activeCount: 1,
      pendingCount: 3,
      failures: [
        { ...program(12), programId: 120, retryable: true },
        { ...program(13), programId: 130, retryable: false },
      ],
      failedCount: 2,
    },
    caption: { readable: true, waiting: 3, active: 1 },
    transcript: { visible: true, readable: true, waiting: 132, running: 1 },
    telop: { visible: true, readable: true, waiting: 14, running: 0 },
    export: {
      visible: true,
      held: true,
      active: [
        {
          targetId: 1,
          targetName: 'NAS',
          mediaId: 21,
          programName: '番組21',
          channelName: 'テスト局',
          startAt: at('2026-11-10T08:00:00Z'),
          durationMs: 1_800_000,
          broadcast: false,
          percent: 30,
        },
      ],
      pendingCount: 4,
      failedCount: 1,
      failures: [{ targetId: 1, targetName: 'NAS', count: 1 }],
    },
  };
}

describe('reviveProcessingStatus', () => {
  it('JSONを通しても、時刻がDateに戻り、中身が同じになる', () => {
    const original = sample();
    const revived = reviveProcessingStatus(JSON.parse(JSON.stringify(original)));
    expect(revived).toEqual(original);
    expect(revived?.convert.generatedAt).toBeInstanceOf(Date);
    expect(revived?.cm.detect.active[0]?.startAt).toBeNull();
    expect(revived?.cm.detect.active[1]?.startAt).toBeInstanceOf(Date);
    expect(revived?.storeCopy.failures[0]?.startAt).toBeInstanceOf(Date);
    expect(revived?.export.active[0]?.startAt).toBeInstanceOf(Date);
  });

  it('古いAPIの応答（番組の残し方とDRを残す処理がない）は、変換して残すとして読む', () => {
    const original = sample();
    const wire = JSON.parse(JSON.stringify(original)) as Record<string, unknown>;
    delete wire.storeMode;
    delete wire.storeCopy;
    delete wire.export;
    delete wire.recordingNames;
    const revived = reviveProcessingStatus(wire);
    expect(revived?.storeMode).toBe('convert');
    expect(revived?.recordingNames).toEqual({});
    expect(revived?.export.visible).toBe(false);
    expect(revived?.storeCopy).toEqual({
      active: [],
      activeCount: 0,
      pendingCount: 0,
      failures: [],
      failedCount: 0,
    });
  });

  it('差し替えても行のkeyは変わらない（同じ番組なら同じkey）', () => {
    const original = sample();
    const revived = reviveProcessingStatus(JSON.parse(JSON.stringify(original)));
    if (revived === null) throw new Error('読めなかった');
    const keys = (s: ProcessingStatus) => [
      ...s.convert.active.map(convertRowKey),
      ...s.convert.queuedTop.map(convertRowKey),
      ...s.convert.recent.map(recentRowKey),
    ];
    expect(keys(revived)).toEqual(keys(original));
    // 同じ番組を2回変換した記録は、別のkeyになる
    expect(new Set(keys(revived).slice(-2)).size).toBe(2);
  });

  it('進み具合が変わっても、同じ番組の行のkeyは同じ', () => {
    const before = sample();
    const after = sample();
    const row = after.convert.active[0];
    if (row === undefined) throw new Error('行がない');
    row.percent = 55;
    expect(convertRowKey(row)).toBe(convertRowKey(before.convert.active[0] ?? row));
  });

  it('形が違えばnull', () => {
    expect(reviveProcessingStatus(null)).toBeNull();
    expect(reviveProcessingStatus({ convert: {} })).toBeNull();
    expect(reviveProcessingStatus('x')).toBeNull();
  });
});

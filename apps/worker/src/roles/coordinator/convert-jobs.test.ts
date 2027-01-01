import type { Queue } from 'bullmq';
import { describe, expect, it } from 'vitest';
import type { ConvertPayload } from '@mirune/shared/queue';
import type { Deps } from './deps';
import { type ConvertContext, buildConvertPayload, isStaleFailed } from './convert-jobs';

const NOW = new Date('2026-11-08T12:00:00Z');
const deps = { now: () => NOW } as Pick<Deps, 'now'> as Deps;

/** getJobだけを持つ偽のキュー。返すジョブはfinishedOnだけを見られる */
const queueOf = (job: { finishedOn?: number } | undefined) =>
  ({ getJob: () => Promise.resolve(job) }) as unknown as Queue<ConvertPayload>;

describe('isStaleFailed（失敗したジョブを取り除いてよいか）', () => {
  it('失敗から30秒以上たっていれば取り除いてよい', async () => {
    const finishedOn = NOW.getTime() - 31_000;
    expect(await isStaleFailed(deps, queueOf({ finishedOn }), 'convert-1')).toBe(true);
  });

  it('失敗したばかりなら取り除かない（jobs-mirrorが行をfailedにするまで待つ）', async () => {
    const finishedOn = NOW.getTime() - 1_000;
    expect(await isStaleFailed(deps, queueOf({ finishedOn }), 'convert-1')).toBe(false);
  });

  it('終わった時刻がまだ読めないジョブは取り除かない（読んだ時点では実行中だったものが、そのあとで失敗した）', async () => {
    expect(await isStaleFailed(deps, queueOf({}), 'convert-1')).toBe(false);
  });

  it('読み直す間にジョブが消えていれば取り除かない', async () => {
    expect(await isStaleFailed(deps, queueOf(undefined), 'convert-1')).toBe(false);
  });
});

describe('buildConvertPayload（残すの写しを元に足すか）', () => {
  const ctxOf = (broadcast: Record<string, unknown>): ConvertContext =>
    ({
      media: {
        id: 9,
        recordingId: 5,
        quality: 'standard',
        recordedFrom: new Date('2026-11-06T16:42:47Z'),
        recordedTo: new Date('2026-11-06T17:29:00Z'),
        durationMs: 2_773_000,
        profileSnapshot: {
          id: 5,
          name: 'その他',
          fpsMode: 'cfr60',
          deinterlace: 'bwdif',
          qualityParams: { high: { qvbr: 32 }, standard: { qvbr: 36 }, long: { qvbr: 40 } },
          extraArgs: [],
        },
      },
      recording: {
        mirakcRecorder: 'ch_3273801040',
        mirakcRecordId: 1793983367,
        reservationId: null,
      },
      broadcast: {
        status: 'copied',
        deletedAt: null,
        storageId: 3,
        path: '/archive/main/日テレ１/2026/11/1-2-broadcast.ts',
        sizeBytes: 1000,
        durationMs: 2_773_000,
        ...broadcast,
      },
      broadcastStorage: { id: 3, path: '/archive/main' },
      program: {
        id: 1,
        startAt: new Date('2026-11-06T16:29:00Z'),
        endAt: new Date('2026-11-06T17:29:00Z'),
      },
      channel: { name: '日テレ１' },
      storage: { id: 2, path: '/archive/main' },
      kept: 1,
    }) as unknown as ConvertContext;
  const build = (broadcast: Record<string, unknown>) =>
    buildConvertPayload(ctxOf(broadcast), 'http://mirakc.test:40772');

  it('写しがそろっていれば、全録の記録を元にしたまま、写しをもうひとつの元として付ける', () => {
    const payload = build({});
    expect(payload.recorder).toBe('ch_3273801040');
    expect(payload.source).toBeUndefined();
    expect(payload.archiveCopy).toEqual({
      kind: 'file',
      storageId: 3,
      storagePath: '/archive/main',
      relPath: '日テレ１/2026/11/1-2-broadcast.ts',
      expectedSizeBytes: 1000,
    });
  });

  it('写しが欠けている（コピー前、消された、ファイルの印がない）ときは付けない', () => {
    expect(build({ status: 'available' }).archiveCopy).toBeUndefined();
    expect(build({ deletedAt: new Date() }).archiveCopy).toBeUndefined();
    expect(build({ path: null }).archiveCopy).toBeUndefined();
    expect(build({ sizeBytes: 0 }).archiveCopy).toBeUndefined();
  });

  it('データ放送を残す設定は、既定（残す）ではペイロードに付けず、オフのときだけfalseを付ける', () => {
    expect(build({}).keepDataBroadcast).toBeUndefined();
    const off = buildConvertPayload(ctxOf({}), 'http://mirakc.test:40772', false, undefined, false);
    expect(off.keepDataBroadcast).toBe(false);
  });
});

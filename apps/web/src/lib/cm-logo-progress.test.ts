import { afterEach, describe, expect, it } from 'vitest';
import { jobIds, redisKeys } from '@mirune/shared/queue';
import { cmLogoProgress } from './signals';

/*
 * ロゴ作りの進み具合と、待っている理由（docs/design/cm-detection.md §4.7「ロゴ作りの順番」）。キューとRedisは
 * 作り物。解析・確かめが始まらずに待っているとき、何の後ろで待っているか（ほかのロゴ、急ぎの変換、更新）を返す。
 * 番組ごとの検出（cm-detect）の待ちは見ない（ロゴ作りは検出を待たない）。
 */

interface FakeJob {
  id: string;
  state: string;
  data: { kind: string; logoId: number };
  progress?: unknown;
}

function install(options: { jobs: FakeJob[]; urgent?: number; drain?: boolean }) {
  const asJob = (job: FakeJob) => ({
    ...job,
    progress: job.progress ?? 0,
    getState: () => Promise.resolve(job.state),
  });
  const queue = (filter: (job: FakeJob) => boolean) => ({
    getJob: (id: string) => {
      const job = options.jobs.find((j) => j.id === id && filter(j));
      return Promise.resolve(job === undefined ? undefined : asJob(job));
    },
    getJobs: (states: string[]) =>
      Promise.resolve(options.jobs.filter((j) => filter(j) && states.includes(j.state)).map(asJob)),
  });
  (globalThis as unknown as { miruneSignals?: unknown }).miruneSignals = {
    queues: {
      cmLogo: queue((j) => j.data.kind !== 'logo-frames'),
      cmLogoFrame: queue((j) => j.data.kind === 'logo-frames'),
      convertUrgent: { getJobCountByTypes: () => Promise.resolve(options.urgent ?? 0) },
      cmDetect: {
        getJobCountByTypes: () => {
          throw new Error('ロゴ作りは番組ごとの検出を見ない');
        },
      },
    },
    redis: {
      exists: (key: string) =>
        Promise.resolve(key === redisKeys.convertDrain && options.drain === true ? 1 : 0),
    },
  };
}

afterEach(() => {
  delete (globalThis as unknown as { miruneSignals?: unknown }).miruneSignals;
});

const scanJob = (logoId: number, state: string): FakeJob => ({
  id: jobIds.cmLogo(logoId, 'logo-scan', 1),
  state,
  data: { kind: 'logo-scan', logoId },
});

describe('ロゴ作りの待っている理由', () => {
  it('ほかのロゴの解析・確かめが動いていれば、そのロゴの後ろで待っていると返す', async () => {
    install({
      jobs: [
        { id: 'x', state: 'active', data: { kind: 'logo-check', logoId: 1 } },
        scanJob(2, 'delayed'),
      ],
      urgent: 3,
    });
    expect(await cmLogoProgress(2, 'logo-scan', 1)).toEqual({
      state: 'delayed',
      progress: null,
      blocker: { kind: 'logo', logoId: 1, step: 'logo-check' },
    });
  });

  it('動いている本人と、場面の1枚には理由を付けない', async () => {
    install({
      jobs: [
        scanJob(1, 'active'),
        {
          id: jobIds.cmLogo(2, 'logo-frames', 1),
          state: 'waiting',
          data: { kind: 'logo-frames', logoId: 2 },
        },
      ],
      urgent: 1,
    });
    expect((await cmLogoProgress(1, 'logo-scan', 1))?.blocker).toBeNull();
    expect((await cmLogoProgress(2, 'logo-frames', 1))?.blocker).toBeNull();
  });

  it('ほかのロゴがなければ、急ぎの変換、更新の合図の順に理由を返す', async () => {
    install({ jobs: [scanJob(3, 'waiting')] });
    expect((await cmLogoProgress(3, 'logo-scan', 1))?.blocker).toBeNull();
    install({ jobs: [scanJob(3, 'waiting')], urgent: 1 });
    expect((await cmLogoProgress(3, 'logo-scan', 1))?.blocker).toEqual({ kind: 'urgent' });
    install({ jobs: [scanJob(3, 'waiting')], drain: true });
    expect((await cmLogoProgress(3, 'logo-scan', 1))?.blocker).toEqual({ kind: 'update' });
  });
});

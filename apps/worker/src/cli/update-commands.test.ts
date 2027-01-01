import { describe, expect, it } from 'vitest';
import type { ConvertContext } from './convert-commands';
import { readUpdateInfo, updateInfo } from './update-commands';

/* 管理コマンドupdate info（更新の見込みが読む状況。docs/design/release-update.md §6.2） */

const queue = (active: { etaSec?: number }[], waiting = 0) => ({
  getActive: () =>
    Promise.resolve(
      active.map((a, i) => ({
        data: { mediaId: i + 1, programId: i + 10, channelLabel: 'NHK' },
        progress:
          a.etaSec === undefined
            ? undefined
            : { stage: 'encoding', percent: 50, etaSec: a.etaSec, worker: 'w1' },
      })),
    ),
  getJobCounts: () => Promise.resolve({ waiting, prioritized: 0, delayed: 0 }),
});

const convertCtx = (normal: ReturnType<typeof queue>, urgent = queue([])) =>
  ({
    redis: {},
    queues: { convert: normal, convertUrgent: urgent, convertRing: queue([]) },
  }) as unknown as ConvertContext;

/** マシンごとのトランスコードの数を持つ作り物のRedis（scanは2回に分けて返す） */
const redis = (values: Record<string, string>) => {
  const keys = Object.keys(values);
  return {
    scan: (cursor: string) =>
      Promise.resolve<[string, string[]]>(
        cursor === '0' ? ['1', keys.slice(0, 1)] : ['0', keys.slice(1)],
      ),
    get: (key: string) => Promise.resolve(values[key] ?? null),
  };
};

const base = {
  reserveBusy: () => Promise.resolve(false),
  appliedMigrations: () => Promise.resolve(64),
  print: () => undefined,
};

describe('readUpdateInfo', () => {
  it('変換中の数と最も長い残りの目安、変換待ち、視聴中の再生の合計、予約録画中、マイグレーション、バックアップを返す', async () => {
    const info = await readUpdateInfo({
      ...base,
      convert: convertCtx(queue([{ etaSec: 300 }, { etaSec: 1500 }, {}], 2), queue([], 1)),
      redis: redis({
        'mirune:worker:a:transcodes': '1',
        'mirune:worker:b:transcodes': '2',
        'mirune:worker:c:transcodes': 'x',
      }),
      reserveBusy: () => Promise.resolve(true),
      backupAvailable: () => Promise.resolve(true),
    });
    expect(info).toEqual({
      convert: { active: 3, queued: 3, etaSec: 1500 },
      playback: { active: 3 },
      reserveRecording: true,
      migrations: { applied: 64 },
      backup: { available: true },
    });
  });

  it('つなげない項目と、読み取りに失敗した項目はnull', async () => {
    const info = await readUpdateInfo({
      ...base,
      reserveBusy: () => Promise.reject(new Error('db')),
      appliedMigrations: () => Promise.resolve(null),
    });
    expect(info).toEqual({
      convert: null,
      playback: null,
      reserveRecording: null,
      migrations: { applied: null },
      backup: { available: null },
    });
  });

  it('変換中の番組に残りの目安がなければetaSecはnull', async () => {
    const info = await readUpdateInfo({ ...base, convert: convertCtx(queue([{}])) });
    expect(info.convert).toEqual({ active: 1, queued: 0, etaSec: null });
  });
});

describe('updateInfo', () => {
  it('--jsonは1行のJSON、それ以外は人が読む行', async () => {
    const lines: string[] = [];
    const ctx = {
      ...base,
      convert: convertCtx(queue([{ etaSec: 1500 }])),
      print: (l: string) => lines.push(l),
    };
    await updateInfo(ctx, { json: true });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ convert: { active: 1, etaSec: 1500 } });
    lines.length = 0;
    await updateInfo(ctx, { json: false });
    expect(lines).toEqual([
      '変換中：1本（残りの目安 約25分）、変換待ち：0本',
      '視聴中の再生：調べられなかった',
      '予約録画中か：いいえ',
      '適用済みのマイグレーション：64',
      'バックアップの保存先：調べられなかった',
    ]);
  });
});

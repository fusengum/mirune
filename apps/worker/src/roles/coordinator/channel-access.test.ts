import { describe, expect, it } from 'vitest';
import { redisKeys } from '@mirune/shared/queue';
import {
  hostCanReceive,
  noteCardReaderResult,
  parseContractResult,
  weeklyAccessCron,
} from './channel-access';

describe('有料の局の確かめ', () => {
  it('毎週の時刻は月曜の、メンテナンス時刻の30分後', () => {
    expect(weeklyAccessCron('04:00')).toBe('30 4 * * 1');
    expect(weeklyAccessCron('03:45')).toBe('15 4 * * 1');
    // 日をまたぐときは火曜
    expect(weeklyAccessCron('23:40')).toBe('10 0 * * 2');
  });

  it('カードの結果を読む（頼んだidのみ）', () => {
    const text = 'id=a-1\nat=1\ntool=1\ncard=ok\nunpurchased=218:8\nunpurchased=318:3\n';
    expect(parseContractResult(text, 'a-1')).toEqual({
      tool: true,
      card: true,
      unpurchased: new Map([
        [218, 8],
        [318, 3],
      ]),
    });
    expect(parseContractResult(text, 'b-2')).toBeNull();
    expect(parseContractResult('id=a-1\ntool=1\ncard=error\n', 'a-1')?.card).toBe(false);
  });

  it('相手のマシンのチューナーがふさがっていれば、同じ電波のほかは頼まない（503を十数秒待たない）', () => {
    // 1本のチューナーで、全録がBS11の電波を優先度0で受けている
    const busy = [
      {
        types: ['GR', 'BS', 'CS'],
        users: [{ priority: 0, url: '/api/channels/BS/S1203000_16528/stream?decode=1' }],
      },
    ];
    expect(hostCanReceive(busy, 'BS', 'S1203000_16528', 0)).toBe(true);
    expect(hostCanReceive(busy, 'CS', 'S1733000_24704', 0)).toBe(false);
    // 物理チャンネルの一部だけが同じものは相乗りできない
    expect(hostCanReceive(busy, 'BS', 'S1203000_1652', 0)).toBe(false);
    // 優先度を上げれば（管理コマンドの--priority）奪える
    expect(hostCanReceive(busy, 'CS', 'S1733000_24704', 1)).toBe(true);
    // 空いているチューナーがある、一覧が分からないときは頼む
    expect(hostCanReceive([...busy, { types: ['CS'], users: [] }], 'CS', 'S1733000_24704', 0)).toBe(
      true,
    );
    expect(hostCanReceive(null, 'CS', 'S1733000_24704', 0)).toBe(true);
    // その型を受けられるチューナーがなければ頼まない
    expect(hostCanReceive([{ types: ['GR'], users: [] }], 'CS', 'S1733000_24704', 0)).toBe(false);
  });

  it('カードリーダーの確認で、最後に確かめたときとカードの印が違えば、確かめを積む', async () => {
    const store = new Map<string, string>();
    const added: unknown[] = [];
    const deps = {
      redis: { get: (key: string) => Promise.resolve(store.get(key) ?? null) },
      queues: { channelAccess: { add: (...args: unknown[]) => Promise.resolve(added.push(args)) } },
      log: { info: () => undefined, warn: () => undefined },
    } as unknown as Parameters<typeof noteCardReaderResult>[0];
    const local = { card: 'present', readerNames: ['Reader'], remote: null };
    // まだ確かめたことがなければ積む
    await noteCardReaderResult(deps, local);
    expect(added).toHaveLength(1);
    // 同じカードなら積まない
    store.set(redisKeys.channelAccessCard, JSON.stringify({ remote: null, readers: ['Reader'] }));
    await noteCardReaderResult(deps, local);
    expect(added).toHaveLength(1);
    // LAN越しに替えたら積む。理由は card
    await noteCardReaderResult(deps, { ...local, remote: '192.0.2.10', readerNames: ['Remote'] });
    expect(added).toHaveLength(2);
    expect((added[1] as unknown[])[1]).toEqual({ reason: 'card' });
    // カードが応答しなければ積まない
    await noteCardReaderResult(deps, { ...local, card: 'absent', readerNames: ['Other'] });
    expect(added).toHaveLength(2);
  });
});

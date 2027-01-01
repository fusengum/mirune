import { describe, expect, it } from 'vitest';
import type { MirakcService } from '../mirakc/schema';
import { selectTvServices } from './channel-import';

const service = (serviceId: number, type: string, channel: string): MirakcService => ({
  id: 32736 * 100000 + serviceId,
  serviceId,
  networkId: 32736,
  type: 1,
  channel: { type, channel },
});

describe('取り込む局の物理チャンネル', () => {
  it('受信コマンドに入れられない形の局は取り込まない', () => {
    const valid = [service(1, 'GR', '27'), service(2, 'BS', 'BS15_0'), service(3, 'CS', 'CS2')];
    const invalid = [
      service(4, 'GR', "27'"),
      service(5, 'GR', '27;id'),
      service(6, 'GR', '$(id)'),
      service(7, 'GR', '27 28'),
      service(8, 'GR', '-x'),
      service(9, 'GR', ''),
    ];
    expect(selectTvServices([...valid, ...invalid]).map((s) => s.serviceId)).toEqual([1, 2, 3]);
  });
});

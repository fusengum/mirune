import { describe, expect, it } from 'vitest';
import {
  cmOriginPayloadSchema,
  convertBackoffDelayMs,
  jobIds,
  registryPayloadSchema,
} from './index';

describe('queue', () => {
  it('変換の再試行は1分 → 5分 → 25分', () => {
    expect([1, 2, 3].map((n) => convertBackoffDelayMs(n))).toEqual([60_000, 300_000, 1_500_000]);
    expect(convertBackoffDelayMs(2, 10)).toBe(50);
  });

  it('jobIdは : を含まない（BullMQが拒否する）', () => {
    for (const id of [
      jobIds.convert(1),
      jobIds.reconcile(null),
      jobIds.epg(3),
      jobIds.registry(2),
      jobIds.notify(4),
      jobIds.cmOrigin(5),
      jobIds.registryCmOrigin(5, 1_700_000_000_000),
    ]) {
      expect(id).not.toContain(':');
    }
    expect(jobIds.reconcile('ch_1')).toBe('reconcile-ch_1');
  });

  it('CMスキップの片づけと変換済みの原点の依頼を読める。原点は負の値や小数を受けない', () => {
    expect(registryPayloadSchema.parse({ kind: 'cleanup-cm-logos' })).toEqual({
      kind: 'cleanup-cm-logos',
    });
    expect(
      registryPayloadSchema.parse({ kind: 'register-cm-origin', mediaId: 3, playOriginPts: 90 }),
    ).toMatchObject({ mediaId: 3, playOriginPts: 90 });
    for (const playOriginPts of [-1, 1.5]) {
      expect(
        registryPayloadSchema.safeParse({ kind: 'register-cm-origin', mediaId: 3, playOriginPts })
          .success,
      ).toBe(false);
    }
    expect(
      cmOriginPayloadSchema.safeParse({ kind: 'converted-origin', mediaId: 3, path: 'rel.ts' })
        .success,
    ).toBe(false);
  });
});

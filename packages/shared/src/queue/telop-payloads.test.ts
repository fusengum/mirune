import { describe, expect, it } from 'vitest';
import { jobIds, queueNames } from './names';
import { registryPayloadSchema } from './payloads';
import { telopOcrPayloadSchema } from './telop-payloads';

/* テロップの読み取りのペイロード（docs/design/transcript-search.md §8.3） */

const payload = {
  recordingId: 5,
  attempt: 0,
  mediaId: 9,
  file: { storageId: 1, path: '/srv/archive/a.ts' },
  expectedSizeBytes: 123,
  cm: { originPts: 900_000, ranges: [[1000, 2000]] },
};

describe('telop-ocrのペイロード', () => {
  it('読める。CM解析がなければnull', () => {
    expect(telopOcrPayloadSchema.parse(payload)).toEqual(payload);
    expect(telopOcrPayloadSchema.parse({ ...payload, cm: null }).cm).toBeNull();
  });

  it('cmの省略、相対パス、負のattempt、番号0、負のCM区間は断る', () => {
    const withoutCm: Partial<typeof payload> = { ...payload };
    delete withoutCm.cm;
    expect(() => telopOcrPayloadSchema.parse(withoutCm)).toThrow();
    expect(() =>
      telopOcrPayloadSchema.parse({ ...payload, file: { storageId: 1, path: 'a.ts' } }),
    ).toThrow();
    expect(() => telopOcrPayloadSchema.parse({ ...payload, attempt: -1 })).toThrow();
    expect(() => telopOcrPayloadSchema.parse({ ...payload, recordingId: 0 })).toThrow();
    expect(() =>
      telopOcrPayloadSchema.parse({ ...payload, cm: { originPts: 0, ranges: [[-1, 5]] } }),
    ).toThrow();
  });
});

describe('registryのテロップの登録', () => {
  const register = {
    kind: 'register-telop',
    recordingId: 5,
    attempt: 1,
    mediaId: 9,
    outcome: 'done',
    originPts: 900_000,
    lines: [[1000, '本日の特集']],
  };
  const progress = { kind: 'telop-progress', recordingId: 5, attempt: 1, progressMs: 60_000 };

  it('register-telopとtelop-progressを読める', () => {
    expect(registryPayloadSchema.parse(register)).toMatchObject({ metrics: {} });
    expect(registryPayloadSchema.parse(progress)).toMatchObject({ progressMs: 60_000 });
  });

  it('知らない結果と、負の進みは断る', () => {
    expect(() => registryPayloadSchema.parse({ ...register, outcome: 'queued' })).toThrow();
    expect(() => registryPayloadSchema.parse({ ...progress, progressMs: -1 })).toThrow();
  });
});

describe('名前', () => {
  it('キューの名前、jobId、Redisの鍵', () => {
    expect(queueNames.telopOcr).toBe('telop-ocr');
    expect(jobIds.telopOcr(5, 2)).toBe('telop-ocr-5-2');
    expect(jobIds.registryTelop(5, 2)).toBe('registry-telop-5-2');
  });
});

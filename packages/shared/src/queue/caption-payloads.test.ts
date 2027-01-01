import { describe, expect, it } from 'vitest';
import { CAPTION_MAX_LINES, captionExtractPayloadSchema } from './caption-payloads';
import { jobIds } from './names';
import { registryPayloadSchema } from './payloads';

/* 字幕の取り出しのペイロード（docs/design/caption-search.md §2.3） */

const extract = {
  recordingId: 5,
  attempt: 0,
  mediaId: 9,
  file: { storageId: 1, path: '/srv/archive/a.ts' },
  expectedSizeBytes: 123,
};

describe('caption-extractのペイロード', () => {
  it('読める', () => {
    expect(captionExtractPayloadSchema.parse(extract)).toEqual(extract);
  });

  it('相対パス、負のattempt、番号0は断る', () => {
    expect(() =>
      captionExtractPayloadSchema.parse({ ...extract, file: { storageId: 1, path: 'a.ts' } }),
    ).toThrow();
    expect(() => captionExtractPayloadSchema.parse({ ...extract, attempt: -1 })).toThrow();
    expect(() => captionExtractPayloadSchema.parse({ ...extract, recordingId: 0 })).toThrow();
  });
});

describe('register-captionsのペイロード', () => {
  const register = {
    kind: 'register-captions',
    recordingId: 5,
    attempt: 1,
    mediaId: 9,
    outcome: 'done',
    originPts: 900_000,
    lines: [[1000, 'こんにちは']],
  };

  it('registryの依頼として読める。metricsは省略できる', () => {
    expect(registryPayloadSchema.parse(register)).toMatchObject({
      metrics: {},
      lines: [[1000, 'こんにちは']],
    });
  });

  it('知らない結果と、行数の上限を超える依頼は断る', () => {
    expect(() => registryPayloadSchema.parse({ ...register, outcome: 'skipped' })).toThrow();
    expect(() =>
      registryPayloadSchema.parse({
        ...register,
        lines: Array.from({ length: CAPTION_MAX_LINES + 1 }, (_, i) => [i, 'あ']),
      }),
    ).toThrow();
  });
});

describe('jobId', () => {
  it('録画とattemptで決まり、`:`を含まない', () => {
    expect(jobIds.captionExtract(5, 2)).toBe('caption-extract-5-2');
    expect(jobIds.registryCaptions(5, 2)).toBe('registry-captions-5-2');
  });
});

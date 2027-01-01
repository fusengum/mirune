import { describe, expect, it } from 'vitest';
import { jobIds, queueNames } from './names';
import { registryPayloadSchema } from './payloads';
import { transcribePayloadSchema } from './transcribe-payloads';

/* 音声の文字起こしのペイロード（docs/design/transcript-search.md §7.3） */

const payload = {
  recordingId: 5,
  attempt: 0,
  mediaId: 9,
  file: { storageId: 1, path: '/srv/archive/a.ts' },
  expectedSizeBytes: 123,
  captions: { attempt: 2, originPts: 900_000, lines: [[1000, 'こんにちは']] },
};

describe('transcribeのペイロード', () => {
  it('読める。字幕がなければnull', () => {
    expect(transcribePayloadSchema.parse(payload)).toEqual(payload);
    expect(transcribePayloadSchema.parse({ ...payload, captions: null }).captions).toBeNull();
  });

  it('字幕の欄の省略、相対パス、負のattempt、番号0は断る', () => {
    const withoutCaptions: Partial<typeof payload> = { ...payload };
    delete withoutCaptions.captions;
    expect(() => transcribePayloadSchema.parse(withoutCaptions)).toThrow();
    expect(() =>
      transcribePayloadSchema.parse({ ...payload, file: { storageId: 1, path: 'a.ts' } }),
    ).toThrow();
    expect(() => transcribePayloadSchema.parse({ ...payload, attempt: -1 })).toThrow();
    expect(() => transcribePayloadSchema.parse({ ...payload, recordingId: 0 })).toThrow();
  });
});

describe('registryの文字起こしの登録', () => {
  const register = {
    kind: 'register-transcript',
    recordingId: 5,
    attempt: 1,
    mediaId: 9,
    outcome: 'done',
    originPts: 900_000,
    captionsAttempt: null,
    lines: [[1000, 'こんにちは']],
  };
  const progress = { kind: 'transcript-progress', recordingId: 5, attempt: 1, progressMs: 295_000 };

  it('register-transcriptとtranscript-progressを読める', () => {
    expect(registryPayloadSchema.parse(register)).toMatchObject({ metrics: {} });
    expect(registryPayloadSchema.parse(progress)).toMatchObject({ progressMs: 295_000 });
  });

  it('知らない結果と、負の進みは断る', () => {
    expect(() => registryPayloadSchema.parse({ ...register, outcome: 'queued' })).toThrow();
    expect(() => registryPayloadSchema.parse({ ...progress, progressMs: -1 })).toThrow();
  });
});

describe('名前', () => {
  it('キューの名前とjobId', () => {
    expect(queueNames.transcribe).toBe('transcribe');
    expect(jobIds.transcribe(5, 2)).toBe('transcribe-5-2');
    expect(jobIds.registryTranscript(5, 2)).toBe('registry-transcript-5-2');
  });
});

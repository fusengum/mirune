import { describe, expect, it } from 'vitest';
import { summarizeRow } from './program-row';
import type { BroadcastPart, MediaPart } from './programs';

const media = (id: number, extra: Partial<MediaPart> = {}): MediaPart => ({
  id,
  quality: '1080p',
  durationMs: 600_000,
  recordedFrom: null,
  recordedTo: null,
  expiresAt: null,
  hasThumbnail: true,
  cmSkip: false,
  ...extra,
});
const broadcast = (id: number, extra: Partial<BroadcastPart> = {}): BroadcastPart => ({
  id,
  status: 'available',
  recordedFrom: null,
  durationMs: 600_000,
  cmSkip: false,
  origin: 'timeshift',
  hasThumbnail: false,
  ...extra,
});
const day = (d: number) => new Date(`2026-11-${String(d).padStart(2, '0')}T03:00:00Z`);

describe('録画一覧の行の印のまとめ方', () => {
  it('録画が1つなら、その録画の値のまま', () => {
    expect(
      summarizeRow({
        durationMs: 1_800_000,
        media: [media(1, { expiresAt: day(20), cmSkip: true, durationMs: 1_750_000 })],
        broadcast: [broadcast(2)],
      }),
    ).toEqual({
      target: { mediaId: 1, hasThumbnail: true },
      drOnly: false,
      recording: false,
      quality: '1080p',
      expiresAt: day(20),
      cmSkip: true,
      headMissing: false,
      durationMs: 1_750_000,
    });
  });

  it('録画の始まりが番組の始まりより1分以上遅ければ、番組の頭が欠けているとする', () => {
    const startAt = new Date('2026-11-10T10:00:00Z');
    const row = (recordedFrom: Date) => ({
      startAt,
      durationMs: 1_800_000,
      media: [media(1, { recordedFrom })],
      broadcast: [],
    });
    expect(summarizeRow(row(new Date('2026-11-10T10:00:30Z'))).headMissing).toBe(false);
    expect(summarizeRow(row(new Date('2026-11-10T09:59:50Z'))).headMissing).toBe(false);
    expect(summarizeRow(row(new Date('2026-11-10T10:05:00Z'))).headMissing).toBe(true);
  });

  it('分かれた番組：2つ目以降の録画が遅く始まっても、最初の録画が頭からあれば欠けていない', () => {
    const startAt = new Date('2026-11-10T10:00:00Z');
    const split = {
      startAt,
      durationMs: 1_800_000,
      media: [
        media(1, { recordedFrom: new Date('2026-11-10T10:00:00Z') }),
        media(2, { recordedFrom: new Date('2026-11-10T10:12:00Z') }),
      ],
      broadcast: [],
    };
    expect(summarizeRow(split).headMissing).toBe(false);
    // 変換済みが遅く始まっても、DRが頭からあれば欠けていない
    const drHead = {
      ...split,
      media: [media(2, { recordedFrom: new Date('2026-11-10T10:12:00Z') })],
      broadcast: [broadcast(3, { recordedFrom: new Date('2026-11-10T10:00:00Z') })],
    };
    expect(summarizeRow(drHead).headMissing).toBe(false);
  });

  it('分かれた番組：画質は最初の録画、期限は最も早いもの、CMスキップはどれかにあれば出す、長さは番組の長さ', () => {
    const summary = summarizeRow({
      durationMs: 1_800_000,
      media: [
        media(1, { quality: '720p', expiresAt: day(25) }),
        media(3, { quality: '1080p', expiresAt: day(20), cmSkip: true }),
        media(5, { expiresAt: null }),
      ],
      broadcast: [],
    });
    expect(summary).toMatchObject({
      target: { mediaId: 1 },
      quality: '720p',
      expiresAt: day(20),
      cmSkip: true,
      durationMs: 1_800_000,
    });
  });

  it('DRの録画だけにCMの区間があっても出す。どれにもなければ出さない', () => {
    const base = { durationMs: 1_800_000, media: [media(1), media(3)] };
    expect(
      summarizeRow({ ...base, broadcast: [broadcast(2), broadcast(4, { cmSkip: true })] }),
    ).toMatchObject({ cmSkip: true });
    expect(summarizeRow({ ...base, broadcast: [broadcast(2)] })).toMatchObject({ cmSkip: false });
  });

  it('変換済みがなければDRのみ。画質と期限は出さず、押すとDRの最初の録画を開く', () => {
    expect(
      summarizeRow({
        durationMs: 1_800_000,
        media: [],
        broadcast: [broadcast(2), broadcast(4, { cmSkip: true })],
      }),
    ).toEqual({
      target: { mediaId: 2, hasThumbnail: false },
      drOnly: true,
      recording: false,
      quality: null,
      expiresAt: null,
      cmSkip: true,
      headMissing: false,
      durationMs: 1_800_000,
    });
  });

  it('再生できる実体がなければ行き先はnull', () => {
    expect(summarizeRow({ durationMs: 60_000, media: [], broadcast: [] }).target).toBeNull();
  });

  it('DRが録画中（全録の録画中・録画中の予約）なら録画中。ふつうのDRは違う', () => {
    const row = (status: string) =>
      summarizeRow({ durationMs: 1_800_000, media: [], broadcast: [broadcast(1, { status })] });
    expect(row('recording_file')).toMatchObject({ recording: true, drOnly: true });
    expect(row('recording').recording).toBe(true);
    expect(row('recorded').recording).toBe(false);
    expect(row('available').recording).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { type ManualDeleteMedia, judgeManualDelete } from './manual-delete';

const media = (overrides: Partial<ManualDeleteMedia>): ManualDeleteMedia => ({
  kind: 'broadcast',
  status: 'recorded',
  origin: 'reservation',
  deletedAt: null,
  ...overrides,
});
const idle = { reservationRecording: false };

describe('judgeManualDelete', () => {
  it('予約で録ったDRと変換済みは消せる', () => {
    expect(
      judgeManualDelete([media({}), media({ kind: 'converted', status: 'ready' })], idle),
    ).toEqual({ kind: 'ok', files: 2, converting: 0 });
  });

  it('変換の途中は取り消す対象に数える', () => {
    expect(
      judgeManualDelete([media({}), media({ kind: 'converted', status: 'encoding' })], idle),
    ).toEqual({ kind: 'ok', files: 1, converting: 1 });
  });

  it('録画中は消せない（実体が録画中でも、予約が録画中でも）', () => {
    expect(judgeManualDelete([media({ status: 'recording' })], idle)).toEqual({
      kind: 'recording',
    });
    expect(judgeManualDelete([media({ status: 'recording_file' })], idle)).toEqual({
      kind: 'recording',
    });
    expect(judgeManualDelete([], { reservationRecording: true })).toEqual({ kind: 'recording' });
  });

  it('全録の番組は対象にしない', () => {
    expect(
      judgeManualDelete(
        [
          media({ origin: 'timeshift', status: 'available' }),
          media({ origin: 'timeshift', kind: 'converted', status: 'ready' }),
        ],
        idle,
      ),
    ).toEqual({ kind: 'not_reserved' });
  });

  it('EDCBの予約は対象にしない', () => {
    expect(judgeManualDelete([media({ origin: 'edcb' })], idle)).toEqual({ kind: 'not_reserved' });
  });

  it('消えている実体だけの番組と、実体がない番組はnone', () => {
    expect(judgeManualDelete([media({ status: 'deleted', deletedAt: new Date() })], idle)).toEqual({
      kind: 'none',
    });
    expect(judgeManualDelete([], idle)).toEqual({ kind: 'none' });
  });

  it('全録の実体と予約の実体が混ざる番組は、予約の分だけを数える', () => {
    expect(
      judgeManualDelete([media({}), media({ origin: 'timeshift', status: 'available' })], idle),
    ).toEqual({ kind: 'ok', files: 1, converting: 0 });
  });
});

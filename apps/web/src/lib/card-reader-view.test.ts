import { describe, expect, it } from 'vitest';
import type { SetupTaskResult, SetupTaskView } from '@mirune/shared/domain';
import { cardReaderView } from './card-reader-view';
import { CARD_DECODED_ELSEWHERE_NOTE, CARD_NONE_NOTE } from './machines-messages';
import { CARD_READER_HINTS, cardReaderHint } from './setup-messages';

type Result = Extract<SetupTaskResult, { kind: 'check-card-reader' }>;
const done = (patch: Partial<Result>): SetupTaskView => ({
  id: 1,
  kind: 'check-card-reader',
  status: 'done',
  progress: {},
  result: {
    kind: 'check-card-reader',
    configured: true,
    readerCount: 1,
    readerNames: ['Reader'],
    card: 'present',
    ...patch,
  },
  error: null,
  createdAt: '2026-11-15T01:00:00.000Z',
  finishedAt: '2026-11-15T01:00:05.000Z',
});

describe('設定のカードリーダーの見え方', () => {
  it('このマシンにつないでいるとき', () => {
    expect(cardReaderView(done({}))).toEqual({
      place: 'local',
      state: 'ok',
      checkedAt: '2026-11-15T01:00:05.000Z',
    });
  });

  it('見つからなければ no_reader', () => {
    expect(cardReaderView(done({ readerCount: 0, readerNames: [], card: 'none' }))).toMatchObject({
      place: 'local',
      state: 'no_reader',
    });
  });

  it('使わない設定（デバイスなし）は none', () => {
    expect(cardReaderView(done({ configured: false })).place).toBe('none');
  });

  it('確認の結果がなければ unknown', () => {
    expect(cardReaderView(null).place).toBe('unknown');
  });
});

describe('カードリーダーの文言', () => {
  it('困ったときの案内は、状態ごとの文のまま（LAN越しの案内は出さない）', () => {
    expect(cardReaderHint('no_reader')).toBe(CARD_READER_HINTS.no_reader);
    expect(cardReaderHint('no_reader')).not.toContain('LAN');
  });

  it('ですます調で「。」で閉じ、内部用語を出さない', () => {
    for (const text of [CARD_NONE_NOTE, CARD_DECODED_ELSEWHERE_NOTE]) {
      expect(text).toMatch(/。$/);
      expect(text).not.toMatch(/usbip|pcscd|ATR|コンテナ/i);
    }
  });
});

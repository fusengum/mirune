import { describe, expect, it } from 'vitest';
import type { GuideMedia } from './guide-status';
import {
  DELETE_RESERVED_ACCEPTED,
  canDeleteByHand,
  deleteReservedLines,
  deleteReservedMessageFor,
  deleteReservedMessages,
} from './delete-reserved-messages';

const media = (overrides: Partial<GuideMedia>): GuideMedia => ({
  id: 1,
  kind: 'broadcast',
  status: 'recorded',
  deleted: false,
  hasPath: true,
  expiresAt: null,
  origin: 'reservation',
  ...overrides,
});

describe('deleteReservedLines', () => {
  it('取り消せないことを書く。残している番組は、残すのもやめることを足す', () => {
    expect(deleteReservedLines(false)).toEqual([
      'DR（放送画質）と変換済みの番組を削除します。削除すると取り消しできません。',
    ]);
    expect(deleteReservedLines(true)).toEqual([
      'DR（放送画質）と変換済みの番組を削除します。削除すると取り消しできません。',
      'この番組は残しています。削除すると、残すのもやめます。',
    ]);
  });
});

describe('deleteReservedMessageFor', () => {
  it('APIのコードを利用者の言葉にする。知らないコードは失敗の文言', () => {
    expect(deleteReservedMessageFor('recording')).toBe(deleteReservedMessages.recording);
    expect(deleteReservedMessageFor('not_reserved')).toBe(deleteReservedMessages.not_reserved);
    expect(deleteReservedMessageFor('bogus')).toBe(deleteReservedMessages.failed);
    expect(deleteReservedMessageFor(undefined)).toBe(deleteReservedMessages.failed);
  });

  it('文言に内部の言葉を出さない', () => {
    for (const message of [...Object.values(deleteReservedMessages), DELETE_RESERVED_ACCEPTED]) {
      expect(message).not.toMatch(/ring|TS|HEVC|mirakc|origin|reservation|coordinator/i);
    }
  });
});

describe('canDeleteByHand', () => {
  it('予約で録った番組は出す。変換済みだけが残っていても出す', () => {
    expect(canDeleteByHand([media({})], false)).toBe(true);
    expect(canDeleteByHand([media({ kind: 'converted', status: 'ready' })], false)).toBe(true);
  });

  it('全録の番組、録画中、削除済みは出さない', () => {
    expect(canDeleteByHand([media({ origin: 'timeshift', status: 'available' })], false)).toBe(
      false,
    );
    expect(canDeleteByHand([media({})], true)).toBe(false);
    expect(canDeleteByHand([media({ status: 'recording' })], false)).toBe(false);
    expect(canDeleteByHand([media({ status: 'deleted', deleted: true })], false)).toBe(false);
    expect(canDeleteByHand([], false)).toBe(false);
  });
});

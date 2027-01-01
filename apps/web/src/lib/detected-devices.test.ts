import { describe, expect, it } from 'vitest';
import { readDetectedDevices } from './detected-devices';

describe('インストーラーが検出したカードリーダー', () => {
  it('カードリーダーの有無を読む', () => {
    expect(readDetectedDevices({ MIRUNE_DETECTED_CARD_READER: 'yes' })).toEqual({
      cardReader: true,
    });
    expect(readDetectedDevices({ MIRUNE_DETECTED_CARD_READER: 'NO' })).toEqual({
      cardReader: false,
    });
  });

  it('値がない、知らない値は見当なし（null）にする', () => {
    expect(readDetectedDevices({})).toEqual({ cardReader: null });
    expect(readDetectedDevices({ MIRUNE_DETECTED_CARD_READER: 'maybe' })).toEqual({
      cardReader: null,
    });
  });
});

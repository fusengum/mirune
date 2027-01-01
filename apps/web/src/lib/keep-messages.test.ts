import { describe, expect, it } from 'vitest';
import { keepCopyStates } from '@mirune/shared/domain';
import {
  keptRowStatus,
  BROADCAST_COPY_BADGE,
  BROADCAST_STOP_CONFIRM,
  broadcastCopyBadge,
  broadcastCopyNote,
  isBroadcastCopyInProgress,
  isBroadcastCopyProblem,
  keepMessageFor,
  keepMessages,
} from './keep-messages';

describe('keepMessageFor', () => {
  it('APIのコードを利用者の言葉にする。知らないコードは失敗の文言', () => {
    expect(keepMessageFor('gone')).toBe(keepMessages.gone);
    expect(keepMessageFor('bogus')).toBe(keepMessages.failed);
    expect(keepMessageFor(undefined)).toBe(keepMessages.failed);
  });

  it('文言に内部の言葉を出さない', () => {
    for (const message of Object.values(keepMessages)) {
      expect(message).not.toMatch(/ring|TS|HEVC|mirakc|keeps/i);
    }
  });
});

describe('DR（放送画質）を残す案内', () => {
  it('すべての状態に案内がある。放送画質を残さない番組（null）や知らない値は案内なし', () => {
    for (const state of keepCopyStates) expect(broadcastCopyNote(state, 40)).not.toBeNull();
    expect(broadcastCopyNote(null)).toBeNull();
    expect(broadcastCopyNote('bogus')).toBeNull();
  });

  it('決まった文言', () => {
    expect(broadcastCopyNote('pending')).toBe('DR（放送画質）を残す準備中です。');
    expect(broadcastCopyNote('copying', 42)).toBe('DR（放送画質）を残す処理中です（42 %）。');
    expect(broadcastCopyNote('copied')).toBe('DR（放送画質）も残しました。');
    expect(broadcastCopyNote('missed')).toBe(
      'DR（放送画質）はすでに上書きされていたため、変換済みの番組のみを残しました。',
    );
    expect(BROADCAST_STOP_CONFIRM).toBe('DR（放送画質）を残すのを中止します。よろしいですか？');
    expect(BROADCAST_COPY_BADGE).toBe('DRも');
  });

  it('進行中は進み具合を整数で出す。まだ届かなければ数字を出さない', () => {
    expect(broadcastCopyNote('copying', 0)).toBe('DR（放送画質）を残す処理中です（0 %）。');
    expect(broadcastCopyNote('copying', 99.6)).toBe('DR（放送画質）を残す処理中です（100 %）。');
    expect(broadcastCopyNote('copying', null)).toBe('DR（放送画質）を残す処理中です。');
    expect(broadcastCopyNote('copying')).toBe('DR（放送画質）を残す処理中です。');
  });

  it('ですます調で「。」「？」で閉じ、内部の言葉を出さない。「コピー」「保存」も使わない', () => {
    const texts = [
      ...keepCopyStates.map((state) => broadcastCopyNote(state, 10)),
      BROADCAST_STOP_CONFIRM,
      BROADCAST_COPY_BADGE,
    ];
    for (const text of texts) {
      expect(text).not.toBeNull();
      expect(text).not.toMatch(/ring|TS\b|HEVC|mirakc|keeps|コピー|保存/i);
    }
    for (const text of texts.filter((t) => t !== BROADCAST_COPY_BADGE)) {
      expect(text).toMatch(/[。？]$/);
    }
  });

  it('残せなかった・失敗は注意の表示にする。準備中と進行中は中止の確認を出す', () => {
    expect(isBroadcastCopyProblem('missed')).toBe(true);
    expect(isBroadcastCopyProblem('failed')).toBe(true);
    for (const state of ['pending', 'copying', 'copied', null]) {
      expect(isBroadcastCopyProblem(state)).toBe(false);
    }
    expect(isBroadcastCopyInProgress('pending')).toBe(true);
    expect(isBroadcastCopyInProgress('copying')).toBe(true);
    for (const state of ['copied', 'missed', 'failed', null]) {
      expect(isBroadcastCopyInProgress(state)).toBe(false);
    }
  });

  it('短い印は、DRを残している（進行中を含む）ときのみ', () => {
    expect(broadcastCopyBadge('copied')).toBe('DRも');
    expect(broadcastCopyBadge('copying')).toBe('DRも');
    for (const state of ['pending', 'missed', 'failed', null]) {
      expect(broadcastCopyBadge(state)).toBeNull();
    }
  });

  it('変換済みのない番組（DRのまま残した番組）は、完了の文と「DRも」を出さず、変換済みに触れない', () => {
    expect(broadcastCopyNote('copied', null, true)).toBeNull();
    expect(broadcastCopyBadge('copied', true)).toBeNull();
    expect(broadcastCopyNote('copying', 40, true)).toBe('DR（放送画質）を残す処理中です（40 %）。');
    for (const state of ['missed', 'failed']) {
      expect(broadcastCopyNote(state, null, true)).not.toContain('変換済み');
    }
    expect(
      keptRowStatus({ mine: true, common: false, copy: 'missed', alwaysKeep: false, drOnly: true })
        ?.text,
    ).toBe('DRを残すことができませんでした');
  });
});

describe('keptRowStatus', () => {
  const base = { mine: true, common: false, copy: null, alwaysKeep: false };
  it('残していなければ出さない（毎回残すシリーズは一言）', () => {
    expect(keptRowStatus({ ...base, mine: false })).toBeNull();
    expect(keptRowStatus({ ...base, mine: false, alwaysKeep: true })?.text).toBe(
      '毎回残すシリーズです',
    );
  });
  it('持ち主とDR（放送画質）の状態で文を変える', () => {
    expect(keptRowStatus(base)?.text).toBe('削除対象外');
    expect(keptRowStatus({ ...base, mine: false, common: true })?.text).toBe('削除対象外（共通）');
    expect(keptRowStatus({ ...base, alwaysKeep: true })?.text).toBe('毎回残すシリーズ');
    expect(keptRowStatus({ ...base, copy: 'copied' })?.text).toBe('削除対象外');
    expect(keptRowStatus({ ...base, mine: false, common: true, copy: 'copied' })?.text).toBe(
      '削除対象外（共通）',
    );
    expect(keptRowStatus({ ...base, copy: 'pending' })?.text).toBe('DRを残す準備中です');
    expect(keptRowStatus({ ...base, copy: 'failed' })).toEqual({
      text: 'DRを残すことができませんでした',
      problem: true,
    });
  });
});

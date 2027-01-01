import { describe, expect, it } from 'vitest';
import {
  MAX_AUTO_NUDGES,
  NUDGE_SEC,
  REPORT_TEXT_MAX,
  canAutoNudge,
  decideAudioRestart,
  isUnrecoverableDetails,
  rememberFailure,
  retryStartSec,
  sanitizeReportText,
} from './player-recovery';

describe('isUnrecoverableDetails', () => {
  it('初期化ファイルの形をブラウザが扱えないエラーは、立て直しでは直らない', () => {
    expect(isUnrecoverableDetails('bufferAddCodecError')).toBe(true);
    expect(isUnrecoverableDetails('bufferIncompatibleCodecsError')).toBe(true);
  });

  it('ほかのエラーは、まず立て直しを試す', () => {
    expect(isUnrecoverableDetails('bufferAppendError')).toBe(false);
    expect(isUnrecoverableDetails('fragParsingError')).toBe(false);
    expect(isUnrecoverableDetails(undefined)).toBe(false);
  });
});

describe('rememberFailure と canAutoNudge', () => {
  it('近い位置で続けて失敗すると回数が重なり、上限を超えたら自動では作り直さない', () => {
    let memory = rememberFailure(null, 5275);
    expect(memory).toEqual({ positionSec: 5275, count: 1 });
    expect(canAutoNudge(memory)).toBe(true);
    for (let k = 2; k <= MAX_AUTO_NUDGES; k += 1) {
      memory = rememberFailure(memory, memory.positionSec + NUDGE_SEC);
      expect(memory.count).toBe(k);
      expect(canAutoNudge(memory)).toBe(true);
    }
    memory = rememberFailure(memory, memory.positionSec + NUDGE_SEC);
    expect(memory.count).toBe(MAX_AUTO_NUDGES + 1);
    expect(canAutoNudge(memory)).toBe(false);
  });

  it('離れた位置の失敗は、数え直す', () => {
    const first = rememberFailure(rememberFailure(null, 100), 103);
    expect(first.count).toBe(2);
    expect(rememberFailure(first, 900)).toEqual({ positionSec: 900, count: 1 });
    expect(rememberFailure(first, 50)).toEqual({ positionSec: 50, count: 1 });
  });

  it('自動の作り直しは、何度失敗が続いても上限の回数で止まる', () => {
    let memory = null as ReturnType<typeof rememberFailure> | null;
    let position = 6172;
    let nudges = 0;
    for (let k = 0; k < 50; k += 1) {
      memory = rememberFailure(memory, position);
      if (!canAutoNudge(memory)) break;
      nudges += 1;
      position += NUDGE_SEC;
    }
    expect(nudges).toBe(MAX_AUTO_NUDGES);
  });
});

describe('retryStartSec（「もう一度再生する」の位置）', () => {
  it('直前の失敗の近くから始め直すときは、少し先へずらす', () => {
    expect(retryStartSec({ positionSec: 5275, count: 3 }, 5275)).toBe(5275 + NUDGE_SEC);
    // 覚えている位置のほうが先なら、そこから先へ
    expect(retryStartSec({ positionSec: 5281, count: 3 }, 5275)).toBe(5281 + NUDGE_SEC);
  });

  it('失敗の覚えがない（通信の失敗、中断）ときと、離れた位置から始めるときは、そのまま', () => {
    expect(retryStartSec(null, 5275)).toBe(5275);
    expect(retryStartSec({ positionSec: 5275, count: 3 }, 120)).toBe(120);
  });
});

describe('sanitizeReportText', () => {
  it('URLのホスト名とクエリを落とす（待ち受けの名前をログに残さない）', () => {
    expect(
      sanitizeReportText(
        "Failed to load https://example.test:8730/api/playback/hls/abc/seg_00001.m4s?token=1 ('x')",
      ),
    ).toBe("Failed to load /api/playback/hls/abc/seg_00001.m4s ('x')");
  });

  it('長さを切り、制御文字を空白にする。文字列でなければ空', () => {
    expect(sanitizeReportText('a\nb\tc')).toBe('a b c');
    expect(sanitizeReportText('x'.repeat(1000))).toHaveLength(REPORT_TEXT_MAX);
    expect(sanitizeReportText(undefined)).toBe('');
    expect(sanitizeReportText({ message: 'x' })).toBe('');
  });
});

describe('decideAudioRestart', () => {
  const base = { failed: true, keepAudioFilters: false, positionSec: 1430, lastRestartSec: null };

  it('止まっていなければ作り直さない', () => {
    expect(decideAudioRestart({ ...base, failed: false })).toBeNull();
  });

  it('止まったら、音声のフィルターを作り直さない指定を反対にして作り直す', () => {
    expect(decideAudioRestart(base)).toEqual({ keepAudioFilters: true });
    expect(decideAudioRestart({ ...base, keepAudioFilters: true })).toEqual({
      keepAudioFilters: false,
    });
  });

  it('前の作り直しの位置から進まずにまた止まったら、作り直さない', () => {
    expect(decideAudioRestart({ ...base, lastRestartSec: 1429 })).toBeNull();
    expect(decideAudioRestart({ ...base, lastRestartSec: 1400 })).toEqual({
      keepAudioFilters: true,
    });
  });
});

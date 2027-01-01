import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  copyDurationWarnLine,
  isCopyDurationSuspicious,
  warnIfCopyDurationShort,
} from './copy-duration';

const THIRTY_MIN = 1_800_000;

describe('DRのコピーの長さの見張り', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('番組の長さの半分に満たなければ、明らかに短い（今回の1分23秒 / 30分）', () => {
    expect(isCopyDurationSuspicious(83_181, THIRTY_MIN)).toBe(true);
    expect(isCopyDurationSuspicious(THIRTY_MIN * 0.49, THIRTY_MIN)).toBe(true);
  });

  it('半分以上なら警告しない。途中までの記録（数分欠けた）や、わずかな差は正常', () => {
    expect(isCopyDurationSuspicious(THIRTY_MIN * 0.5, THIRTY_MIN)).toBe(false);
    expect(isCopyDurationSuspicious(THIRTY_MIN - 60_000, THIRTY_MIN)).toBe(false);
    expect(isCopyDurationSuspicious(THIRTY_MIN + 701, THIRTY_MIN)).toBe(false);
  });

  it('どちらかが分からないときは判定しない', () => {
    expect(isCopyDurationSuspicious(null, THIRTY_MIN)).toBe(false);
    expect(isCopyDurationSuspicious(83_181, null)).toBe(false);
    expect(isCopyDurationSuspicious(0, THIRTY_MIN)).toBe(false);
    expect(isCopyDurationSuspicious(83_181, 0)).toBe(false);
  });

  it('警告は1行のJSONで、番組と実体の番号、両方の長さが分かる', () => {
    const line = JSON.parse(
      copyDurationWarnLine(
        { mediaId: 1, programId: 2, copyDurationMs: 83_181, programDurationMs: THIRTY_MIN },
        new Date('2026-11-09T00:00:00Z'),
      ),
    ) as Record<string, unknown>;
    expect(line).toMatchObject({
      level: 'warn',
      event: 'broadcast_copy_duration_short',
      mediaId: 1,
      programId: 2,
      copyDurationMs: 83_181,
      programDurationMs: THIRTY_MIN,
    });
  });

  it('短いときだけconsole.warnを呼ぶ', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    warnIfCopyDurationShort({
      mediaId: 1,
      programId: 2,
      copyDurationMs: THIRTY_MIN,
      programDurationMs: THIRTY_MIN,
    });
    expect(warn).not.toHaveBeenCalled();
    warnIfCopyDurationShort({
      mediaId: 1,
      programId: 2,
      copyDurationMs: 83_181,
      programDurationMs: THIRTY_MIN,
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

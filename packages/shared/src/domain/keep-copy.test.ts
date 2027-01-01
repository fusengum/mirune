import { describe, expect, it } from 'vitest';
import {
  COPY_NO_WAIT_WITHIN_MS,
  COPY_PRIORITY_UNKNOWN,
  COPY_RISK_WITHIN_MS,
  computeCopyPriority,
  copyStartWaitMs,
  decideFallbackCopy,
  decideKeepCopyState,
  UNDECODED_SOURCE_REASON,
  isCopyRisk,
  shouldStartCopy,
} from './index';

const HOUR = 3_600_000;
const now = new Date('2026-11-07T12:00:00+09:00');
const inHours = (hours: number) => new Date(now.getTime() + hours * HOUR);

describe('decideKeepCopyState：放送画質のコピーの状態', () => {
  it('録画中・残っている・全録から外した局のリングにある放送画質は、コピー待ち', () => {
    expect(decideKeepCopyState([{ status: 'recording' }])).toBe('pending');
    // 録画中の予約のファイルは、コピーを積まない（archiveに実体がある。COPY_SOURCEにしない）
    expect(decideKeepCopyState([{ status: 'recording_file' }])).toBe('copied');
    expect(decideKeepCopyState([{ status: 'available' }])).toBe('pending');
    expect(decideKeepCopyState([{ status: 'detached' }])).toBe('pending');
  });

  it('コピー済みだけならcopied', () => {
    expect(decideKeepCopyState([{ status: 'copied' }])).toBe('copied');
    expect(decideKeepCopyState([{ status: 'copied' }, { status: 'overwritten' }])).toBe('copied');
  });

  it('上書き済みだけ、または放送画質がなければ、残せなかった（missed）', () => {
    expect(decideKeepCopyState([{ status: 'overwritten' }])).toBe('missed');
    expect(decideKeepCopyState([])).toBe('missed');
  });

  it('途中で分かれた番組は、1つでもコピーの元が残っていればコピー待ち', () => {
    expect(decideKeepCopyState([{ status: 'copied' }, { status: 'available' }])).toBe('pending');
    expect(decideKeepCopyState([{ status: 'overwritten' }, { status: 'recording' }])).toBe(
      'pending',
    );
  });

  it('進行中の印も、元が残っている間は保つ（コピーが終わるか、元がなくなるまで）', () => {
    expect(decideKeepCopyState([{ status: 'available' }], 'copying')).toBe('copying');
    expect(decideKeepCopyState([{ status: 'overwritten' }], 'copying')).toBe('missed');
    expect(decideKeepCopyState([{ status: 'copied' }], 'copying')).toBe('copied');
  });

  it('失敗した印は、元が残っていても保つ。元がなくなればmissedかcopiedに変わる', () => {
    expect(decideKeepCopyState([{ status: 'available' }], 'failed')).toBe('failed');
    expect(decideKeepCopyState([{ status: 'overwritten' }], 'failed')).toBe('missed');
    expect(decideKeepCopyState([{ status: 'copied' }], 'failed')).toBe('copied');
    expect(decideKeepCopyState([{ status: 'available' }], 'pending')).toBe('pending');
    expect(decideKeepCopyState([{ status: 'available' }], 'missed')).toBe('pending');
  });
});

describe('computeCopyPriority：上書きまでの残り時間で決める', () => {
  it('残りが短いほど小さい（先に処理する）', () => {
    expect(computeCopyPriority(inHours(3), now)).toBeLessThan(
      computeCopyPriority(inHours(30), now),
    );
  });

  it('1時間未満・すでに過ぎた見込みは最も先（1）', () => {
    expect(computeCopyPriority(inHours(0.5), now)).toBe(1);
    expect(computeCopyPriority(inHours(-5), now)).toBe(1);
    expect(computeCopyPriority(now, now)).toBe(1);
  });

  it('時間（切り上げ）で数える', () => {
    expect(computeCopyPriority(inHours(1.2), now)).toBe(2);
    expect(computeCopyPriority(inHours(24), now)).toBe(24);
  });

  it('見込みが分からなければ最も後', () => {
    expect(computeCopyPriority(null, now)).toBe(COPY_PRIORITY_UNKNOWN);
    expect(computeCopyPriority(inHours(100), now)).toBeLessThan(COPY_PRIORITY_UNKNOWN);
  });
});

describe('isCopyRisk：間に合わないおそれ', () => {
  it('上書きまで2時間以内（すでに過ぎた見込みを含む）なら真', () => {
    expect(isCopyRisk(inHours(1), now)).toBe(true);
    expect(isCopyRisk(new Date(now.getTime() + COPY_RISK_WITHIN_MS), now)).toBe(true);
    expect(isCopyRisk(inHours(-1), now)).toBe(true);
  });

  it('それより先、または見込みが分からなければ偽', () => {
    expect(isCopyRisk(inHours(2.1), now)).toBe(false);
    expect(isCopyRisk(null, now)).toBe(false);
  });
});

describe('shouldStartCopy：残してから少し待つ', () => {
  const keptAt = now;
  const delayMs = 5 * 60_000;
  const far = inHours(40);

  it('待つ時間が過ぎるまでは始めない。過ぎたら始める（ちょうどの時刻から）', () => {
    const at = (minutes: number) => new Date(keptAt.getTime() + minutes * 60_000);
    expect(shouldStartCopy({ keptAt, delayMs, deadline: far, now: keptAt })).toBe(false);
    expect(shouldStartCopy({ keptAt, delayMs, deadline: far, now: at(4.9) })).toBe(false);
    expect(shouldStartCopy({ keptAt, delayMs, deadline: far, now: at(5) })).toBe(true);
    expect(shouldStartCopy({ keptAt, delayMs, deadline: far, now: at(60) })).toBe(true);
  });

  it('待ち時間が0なら、すぐ始める', () => {
    expect(shouldStartCopy({ keptAt, delayMs: 0, deadline: far, now: keptAt })).toBe(true);
  });

  it('上書きまでの残り時間が短ければ、待たずに始める。見込みが分からなければ待つ', () => {
    expect(shouldStartCopy({ keptAt, delayMs, deadline: inHours(5), now: keptAt })).toBe(true);
    expect(shouldStartCopy({ keptAt, delayMs, deadline: inHours(-1), now: keptAt })).toBe(true);
    expect(
      shouldStartCopy({
        keptAt,
        delayMs,
        deadline: new Date(now.getTime() + COPY_NO_WAIT_WITHIN_MS),
        now: keptAt,
      }),
    ).toBe(false);
    expect(shouldStartCopy({ keptAt, delayMs, deadline: null, now: keptAt })).toBe(false);
  });

  it('始めてよくなるまでの待ち', () => {
    expect(copyStartWaitMs({ keptAt, delayMs, deadline: far, now: keptAt })).toBe(delayMs);
    expect(
      copyStartWaitMs({ keptAt, delayMs, deadline: far, now: new Date(keptAt.getTime() + 60_000) }),
    ).toBe(delayMs - 60_000);
    expect(copyStartWaitMs({ keptAt, delayMs, deadline: inHours(1), now: keptAt })).toBe(0);
  });
});

describe('decideFallbackCopy：変換の代わりにDRを残すか', () => {
  const base = { error: null, attempt: 0, deadline: inHours(20), now };

  it('最終失敗（failed）は、すぐ残す。試行の回数や上書きまでの時間は問わない', () => {
    expect(decideFallbackCopy({ ...base, convertStatus: 'failed', error: '失敗' })).toBe('final');
    expect(decideFallbackCopy({ ...base, convertStatus: 'failed' })).toBe('final');
  });

  it('取り消しと、失敗していない変換は対象にしない（遅れていても）', () => {
    expect(decideFallbackCopy({ ...base, convertStatus: 'cancelled' })).toBeNull();
    expect(decideFallbackCopy({ ...base, convertStatus: 'ready' })).toBeNull();
    expect(
      decideFallbackCopy({ ...base, convertStatus: 'queued', deadline: inHours(1) }),
    ).toBeNull();
    // 試行が始まっただけ（attempt = 1）で、失敗の文がないものも失敗ではない
    expect(
      decideFallbackCopy({ ...base, convertStatus: 'encoding', attempt: 1, deadline: inHours(1) }),
    ).toBeNull();
  });

  it('暗号を解除できていない録画は、最終失敗でも先回りでも対象にしない', () => {
    const error = `${UNDECODED_SOURCE_REASON}（暗号のまま）`;
    expect(decideFallbackCopy({ ...base, convertStatus: 'failed', error })).toBeNull();
    expect(
      decideFallbackCopy({
        ...base,
        convertStatus: 'queued',
        error,
        attempt: 1,
        deadline: inHours(1),
      }),
    ).toBeNull();
  });

  it('先回り：1回でも失敗した変換が、上書きまで2時間を切ったら（境を含む）', () => {
    const retrying = { ...base, convertStatus: 'queued', error: '失敗', attempt: 1 };
    expect(decideFallbackCopy({ ...retrying, deadline: inHours(2) })).toBe('ahead');
    expect(decideFallbackCopy({ ...retrying, deadline: inHours(0.5) })).toBe('ahead');
    expect(decideFallbackCopy({ ...retrying, deadline: inHours(-1) })).toBe('ahead');
    expect(
      decideFallbackCopy({ ...retrying, deadline: new Date(now.getTime() + 2 * HOUR + 1) }),
    ).toBeNull();
    expect(decideFallbackCopy({ ...retrying, deadline: null })).toBeNull();
    expect(
      decideFallbackCopy({ ...retrying, convertStatus: 'encoding', deadline: inHours(1) }),
    ).toBe('ahead');
  });
});

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIGNAL_ERRORS_PER_MINUTE,
  SIGNAL_MIN_ERRORS,
  type SignalSample,
  countScrambledPrograms,
  errorsPerMinute,
  exceedsScrambleThreshold,
  exceedsSignalThreshold,
  jstDateLabel,
  signalDigestKey,
  signalDigestWindow,
  summarizeSignalDay,
} from './signal-errors';
import { jstDateKey } from './jst';

const MIN = 60_000;

const sample = (over: Partial<SignalSample> & { minutes?: number } = {}): SignalSample => ({
  programId: 1,
  programName: '番組',
  tei: 0,
  ccErrors: 0,
  durationMs: (over.minutes ?? 60) * MIN,
  ...over,
});

describe('1分あたりの件数', () => {
  it('ドロップとエラーの合計を、録画の長さ（分）で割る', () => {
    expect(errorsPerMinute(sample({ tei: 200, ccErrors: 100, minutes: 60 }))).toBe(5);
    expect(errorsPerMinute(sample({ tei: 0, ccErrors: 30, minutes: 15 }))).toBe(2);
  });

  it('長さが0以下なら0（割り算を避ける）', () => {
    expect(errorsPerMinute(sample({ tei: 100, durationMs: 0 }))).toBe(0);
  });
});

describe('基準を超えた番組', () => {
  it('同じ件数でも、長い番組は基準に届かず、短い番組は届く（割合で判定する）', () => {
    // 100件：30分なら3.3件/分、10分なら10件/分
    expect(exceedsSignalThreshold(sample({ tei: 100, minutes: 30 }), 5)).toBe(false);
    expect(exceedsSignalThreshold(sample({ tei: 100, minutes: 10 }), 5)).toBe(true);
  });

  it('基準ちょうどは超えたとみなす（以上）', () => {
    expect(exceedsSignalThreshold(sample({ tei: 300, minutes: 60 }), 5)).toBe(true);
    expect(exceedsSignalThreshold(sample({ tei: 299, minutes: 60 }), 5)).toBe(false);
  });

  it('件数が下限に満たなければ、割合が高くても数えない（数分の番組の数件）', () => {
    expect(SIGNAL_MIN_ERRORS).toBeGreaterThan(20); // 録画の再起動の継ぎ目は20ほど
    expect(exceedsSignalThreshold(sample({ ccErrors: SIGNAL_MIN_ERRORS - 1, minutes: 1 }), 5)).toBe(
      false,
    );
    expect(exceedsSignalThreshold(sample({ ccErrors: SIGNAL_MIN_ERRORS, minutes: 1 }), 5)).toBe(
      true,
    );
  });

  // 実測：エラーが多かった番組は8〜100件/分、乱れのない番組は1.4件/分以下。
  // BS11（ネットワーク越し）は平常でも0.6〜1.0件/分のドロップがあり、多い日でも7件/分ほど
  it('既定の基準は、平常（BS11の1.0件/分、日テレの1.4件/分）より上で、乱れた番組（8.2件/分）より下', () => {
    expect(DEFAULT_SIGNAL_ERRORS_PER_MINUTE).toBe(5);
    const normalBs = sample({ ccErrors: 60, minutes: 60 });
    const normalGr = sample({ tei: 52, ccErrors: 41, minutes: 64 });
    const badGr = sample({ tei: 69, ccErrors: 54, minutes: 15 });
    expect(exceedsSignalThreshold(normalBs, DEFAULT_SIGNAL_ERRORS_PER_MINUTE)).toBe(false);
    expect(exceedsSignalThreshold(normalGr, DEFAULT_SIGNAL_ERRORS_PER_MINUTE)).toBe(false);
    expect(exceedsSignalThreshold(badGr, DEFAULT_SIGNAL_ERRORS_PER_MINUTE)).toBe(true);
  });
});

describe('1日分のまとめ', () => {
  it('基準を超えた番組がなければnull', () => {
    expect(summarizeSignalDay([], 5)).toBeNull();
    expect(summarizeSignalDay([sample({ tei: 10 })], 5)).toBeNull();
  });

  it('基準を超えた番組の数と、1分あたりがいちばん多い番組を返す', () => {
    const summary = summarizeSignalDay(
      [
        sample({ programId: 1, programName: 'A', tei: 400, minutes: 60 }), // 6.7件/分
        sample({ programId: 2, programName: 'B', tei: 1000, minutes: 60 }), // 16.7件/分
        sample({ programId: 3, programName: 'C', tei: 40, minutes: 60 }), // 基準未満
        sample({ programId: 4, programName: 'D', tei: 900, minutes: 60 }), // 15件/分
      ],
      5,
    );
    expect(summary?.programs).toBe(3);
    expect(summary?.worst.programName).toBe('B');
    expect(summary?.worst.perMinute).toBeCloseTo(16.67, 1);
    expect(summary?.tei).toBe(400 + 1000 + 900);
  });

  it('いちばん多かった番組は、件数ではなく割合で決める（長い番組の件数に引きずられない）', () => {
    const summary = summarizeSignalDay(
      [
        sample({ programId: 1, programName: '長い', tei: 1500, minutes: 190 }), // 7.9件/分
        sample({ programId: 2, programName: '短い', tei: 200, minutes: 10 }), // 20件/分
      ],
      5,
    );
    expect(summary?.worst.programName).toBe('短い');
  });

  it('割合が同じなら件数の多い方', () => {
    const summary = summarizeSignalDay(
      [
        sample({ programId: 1, programName: '少', tei: 300, minutes: 30 }), // 10件/分
        sample({ programId: 2, programName: '多', tei: 600, minutes: 60 }), // 10件/分
      ],
      5,
    );
    expect(summary?.worst.programName).toBe('多');
  });

  it('同じ番組が複数の録画に分かれていても、番組は1本と数える', () => {
    const summary = summarizeSignalDay(
      [
        sample({ programId: 7, tei: 400, minutes: 30 }),
        sample({ programId: 7, tei: 400, minutes: 30 }),
      ],
      5,
    );
    expect(summary?.programs).toBe(1);
  });

  it('原因の見立て：エラーがドロップ以上なら受信、ドロップの方が多ければドロップ', () => {
    // 日テレの実測：ドロップはエラーの2〜5割
    expect(summarizeSignalDay([sample({ tei: 4500, ccErrors: 2300 })], 5)?.cause).toBe('reception');
    // BS11の実測：エラーは0
    expect(summarizeSignalDay([sample({ tei: 0, ccErrors: 398 })], 5)?.cause).toBe('loss');
    expect(summarizeSignalDay([sample({ tei: 100, ccErrors: 100, minutes: 20 })], 5)?.cause).toBe(
      'reception',
    );
    expect(summarizeSignalDay([sample({ tei: 99, ccErrors: 100, minutes: 20 })], 5)?.cause).toBe(
      'loss',
    );
  });

  it('スクランブルは合計するだけで、基準の判定には入らない', () => {
    const base = sample({ tei: 2, ccErrors: 1, minutes: 1 });
    expect(exceedsSignalThreshold({ ...base, scrambled: 100000 }, 5)).toBe(false);
    const hit = sample({ tei: 200, ccErrors: 100, minutes: 15 });
    const summary = summarizeSignalDay(
      [
        { ...hit, scrambled: 7 },
        { ...hit, programId: 9, scrambled: 3 },
      ],
      5,
    );
    expect(summary?.scrambled).toBe(10);
    expect(summarizeSignalDay([hit], 5)?.scrambled).toBe(0);
  });

  it('基準を変えると、数える番組が変わる', () => {
    const samples = [sample({ tei: 100, minutes: 60 })]; // 1.7件/分
    expect(summarizeSignalDay(samples, 5)).toBeNull();
    expect(summarizeSignalDay(samples, 1)?.programs).toBe(1);
  });
});

describe('日付', () => {
  it('日本時間の日付で数える（UTCの15時が日付の替わり）', () => {
    expect(jstDateKey(new Date('2026-11-10T14:59:59Z'))).toBe('2026-11-10');
    expect(jstDateKey(new Date('2026-11-10T15:00:00Z'))).toBe('2026-11-11');
  });

  it('本文の日付は「月/日（曜日）」', () => {
    expect(jstDateLabel('2026-11-09')).toBe('11/9（月）');
    expect(jstDateLabel('2026-11-10')).toBe('11/10（火）');
    expect(jstDateLabel('2026-12-31')).toBe('12/31（木）');
  });

  it('通知の鍵は局×日', () => {
    expect(signalDigestKey(3, '2026-11-10')).toBe('signal_errors:3:2026-11-10');
  });
});

describe('知らせる日の範囲', () => {
  const window = (iso: string) => {
    const { from, to } = signalDigestWindow(new Date(iso));
    return [jstDateKey(from), jstDateKey(to)];
  };

  it('日本時間の8時以降は、前の日まで（前の日を含み、今日を含まない）。2日分さかのぼる', () => {
    // 11/11 08:00 JST：対象は11/9と11/10（toは11/11 0時で含まない）
    expect(window('2026-11-11T08:00:00+09:00')).toEqual(['2026-11-09', '2026-11-11']);
    expect(window('2026-11-11T23:59:00+09:00')).toEqual(['2026-11-09', '2026-11-11']);
  });

  it('8時前は、前の日はまだ知らせない（前々日まで）', () => {
    expect(window('2026-11-11T07:59:59+09:00')).toEqual(['2026-11-08', '2026-11-10']);
    expect(window('2026-11-11T00:00:00+09:00')).toEqual(['2026-11-08', '2026-11-10']);
  });
});

describe('スクランブルが残った番組', () => {
  it('1分あたりの件数が基準以上で、件数が下限以上なら数える', () => {
    expect(exceedsScrambleThreshold(sample({ scrambled: 300, minutes: 60 }), 5)).toBe(true);
    expect(exceedsScrambleThreshold(sample({ scrambled: 299, minutes: 60 }), 5)).toBe(false);
  });

  it('下限に満たなければ、割合が高くても数えない（録画の頭の少しの分）', () => {
    expect(
      exceedsScrambleThreshold(sample({ scrambled: SIGNAL_MIN_ERRORS - 1, minutes: 1 }), 5),
    ).toBe(false);
    expect(exceedsScrambleThreshold(sample({ scrambled: SIGNAL_MIN_ERRORS, minutes: 1 }), 5)).toBe(
      true,
    );
  });

  it('エラー・ドロップは数に入れず、長さが0なら数えない', () => {
    expect(exceedsScrambleThreshold(sample({ tei: 5000, ccErrors: 5000, minutes: 1 }), 5)).toBe(
      false,
    );
    expect(exceedsScrambleThreshold({ scrambled: 100, durationMs: 0 }, 5)).toBe(false);
  });

  it('同じ番組が複数の録画に分かれていても1本', () => {
    const a = sample({ programId: 1, scrambled: 100, minutes: 10 });
    const b = sample({ programId: 1, scrambled: 100, minutes: 10 });
    const c = sample({ programId: 2, scrambled: 100, minutes: 10 });
    expect(countScrambledPrograms([a, b, c], 5)).toBe(2);
  });
});

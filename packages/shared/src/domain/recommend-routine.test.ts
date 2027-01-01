import { describe, expect, it } from 'vitest';
import { isRoutineProgram } from './recommend-routine';

const MIN = 60_000;
const p = (genres: { lv1: number; lv2?: number }[], name = '番組', durationMs = 30 * MIN) => ({
  genres,
  name,
  durationMs,
});

describe('毎日のニュースと通販の番組', () => {
  it('報道の定時・総合、天気、交通は外す', () => {
    expect(isRoutineProgram(p([{ lv1: 0, lv2: 0 }]))).toBe(true);
    expect(isRoutineProgram(p([{ lv1: 0, lv2: 1 }]))).toBe(true);
    expect(isRoutineProgram(p([{ lv1: 0, lv2: 10 }]))).toBe(true);
  });
  it('報道の15分未満（速報や市況）は外す。経済・市況、特集・ドキュメント、報道特番の15分以上は外さない', () => {
    expect(isRoutineProgram(p([{ lv1: 0, lv2: 4 }], '市況', 5 * MIN))).toBe(true);
    expect(isRoutineProgram(p([{ lv1: 0, lv2: 4 }], 'WBS', 60 * MIN))).toBe(false);
    expect(isRoutineProgram(p([{ lv1: 0, lv2: 2 }], 'ガイアの夜明け', 54 * MIN))).toBe(false);
    expect(isRoutineProgram(p([{ lv1: 0, lv2: 8 }], '報道特番', 120 * MIN))).toBe(false);
  });
  it('ジャンルにショッピング・通販を含む番組は外す（1番目が報道でも）', () => {
    expect(isRoutineProgram(p([{ lv1: 2, lv2: 4 }]))).toBe(true);
    expect(
      isRoutineProgram(
        p(
          [
            { lv1: 0, lv2: 2 },
            { lv1: 2, lv2: 4 },
          ],
          '特集',
          60 * MIN,
        ),
      ),
    ).toBe(true);
  });
  it('ジャンルがないか1番目が情報で、名前に通販の語を含む番組は外す。バラエティの「〜ショッピング」は外さない', () => {
    expect(isRoutineProgram(p([], 'ショップチャンネル 朝の特選'))).toBe(true);
    expect(isRoutineProgram(p([{ lv1: 2, lv2: 0 }], '[新]ジャパネットたかた'))).toBe(true);
    expect(isRoutineProgram(p([{ lv1: 5, lv2: 0 }], 'ご当地ショッピング対決'))).toBe(false);
    expect(isRoutineProgram(p([], 'めざましどうでしょう'))).toBe(false);
  });
});

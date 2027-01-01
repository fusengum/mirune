import { describe, expect, it } from 'vitest';
import { hasDistinctProgramming } from './guide-sub';

const jst = (text: string): Date => new Date(`2026-11-07T${text}:00+09:00`);
const p = (start: string, name: string) => ({ startAt: jst(start), name });

const main = [p('19:00', 'ニュース'), p('20:00', 'ドラマ'), p('21:00', '映画')];

describe('hasDistinctProgramming（サブチャンネルを出すか）', () => {
  it('番組情報がなければ出さない', () => {
    expect(hasDistinctProgramming([], main)).toBe(false);
    expect(hasDistinctProgramming([], null)).toBe(false);
  });

  it('主チャンネルと同じ番組（同じ時刻・同じ番組名）だけなら出さない', () => {
    const same = [p('19:00', 'ニュース'), p('20:00', 'ドラマ'), p('21:00', '映画')];
    expect(hasDistinctProgramming(same, main)).toBe(false);
    // 名前の前後の空白の違いは同じとみなす
    expect(hasDistinctProgramming([p('19:00', ' ニュース ')], main)).toBe(false);
  });

  it('一部の時間だけ違う番組があれば出す（番組名が違う、時刻が違う）', () => {
    const partly = [p('19:00', 'ニュース'), p('20:00', '野球中継'), p('21:00', '映画')];
    expect(hasDistinctProgramming(partly, main)).toBe(true);
    expect(hasDistinctProgramming([p('19:30', 'ニュース')], main)).toBe(true);
  });

  it('主チャンネルの番組情報を比べられないときは、サブチャンネルに番組情報があれば出す', () => {
    expect(hasDistinctProgramming([p('19:00', 'ニュース')], null)).toBe(true);
  });

  it('主チャンネルに番組情報がなく、サブチャンネルにあれば出す', () => {
    expect(hasDistinctProgramming([p('19:00', 'ニュース')], [])).toBe(true);
  });

  it('番組名のない番組（主チャンネルと同じ番組を流している時間）だけなら出さない', () => {
    const unnamed = [p('19:00', '(番組名なし)'), p('20:00', '(番組名なし)'), p('21:00', '')];
    expect(hasDistinctProgramming(unnamed, main)).toBe(false);
    expect(hasDistinctProgramming(unnamed, null)).toBe(false);
  });

  it('番組名のない番組に混じって違う番組があれば出す', () => {
    const mixed = [p('19:00', '(番組名なし)'), p('20:00', '野球中継')];
    expect(hasDistinctProgramming(mixed, main)).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import {
  A_BYTES,
  FRAME_BYTES,
  ROW_BYTES,
  ahRow,
  expectedFrames,
  frameMs,
  ocrBody,
  telopFrameArgs,
} from './frames';

describe('コマの取り出し（引数と切り方）', () => {
  it('1枚は1920×2160のbgr24で、段ごとにつながる', () => {
    expect(FRAME_BYTES).toBe(12_441_600);
    expect(A_BYTES).toBe(6_220_800);
    expect(ROW_BYTES).toBe(3_110_400);
  });

  it('頭からは-ssを付けず、途中からは入力の前に付ける', () => {
    const head = telopFrameArgs('/r/a.ts');
    expect(head).not.toContain('-ss');
    expect(head.slice(head.indexOf('-i'), head.indexOf('-i') + 2)).toEqual(['-i', '/r/a.ts']);
    expect(head).toContain('-threads');
    const mid = telopFrameArgs('/r/a.ts', 63.7);
    expect(mid.slice(mid.indexOf('-ss'), mid.indexOf('-ss') + 4)).toEqual([
      '-ss',
      '63.700',
      '-i',
      '/r/a.ts',
    ]);
    expect(mid.at(-1)).toBe('pipe:1');
    expect(mid[mid.indexOf('-filter_complex') + 1]).toContain('vstack=inputs=3[out]');
  });

  it('時刻は3n+1.5秒、コマの数の見込みは長さから出す', () => {
    expect(frameMs(0)).toBe(1500);
    expect(frameMs(20)).toBe(61_500);
    expect(expectedFrames(1000)).toBe(0);
    expect(expectedFrames(1500)).toBe(1);
    expect(expectedFrames(60_000)).toBe(20);
  });

  it('本体の切り方：頭は前を、終わりは次を省く', () => {
    const marked = (fill: number) => {
      const f = Buffer.alloc(FRAME_BYTES, fill);
      f.fill(fill + 100, A_BYTES + ROW_BYTES); // Ahの段
      return f;
    };
    const f = marked(1);
    expect(ahRow(f).length).toBe(ROW_BYTES);
    const prev = ahRow(marked(2));
    const next = ahRow(marked(3));
    const full = ocrBody(f, prev, next);
    expect(full.length).toBe(A_BYTES + 3 * ROW_BYTES);
    expect(full[0]).toBe(1);
    expect(full[A_BYTES]).toBe(1); // B|Cの段
    expect(full[A_BYTES + ROW_BYTES]).toBe(102); // 前
    expect(full[A_BYTES + 2 * ROW_BYTES]).toBe(103); // 次
    expect(ocrBody(f, null, next).length).toBe(A_BYTES + 2 * ROW_BYTES);
    expect(ocrBody(f, null, next)[A_BYTES + ROW_BYTES]).toBe(103);
    expect(ocrBody(f, prev, null).length).toBe(A_BYTES + 2 * ROW_BYTES);
    expect(ocrBody(f, null, null).length).toBe(A_BYTES + ROW_BYTES);
  });
});

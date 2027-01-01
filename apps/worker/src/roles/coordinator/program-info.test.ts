import { describe, expect, it } from 'vitest';
import type { MirakcProgram } from '@mirune/shared/mirakc';
import { fillsMissingProgramInfo, programInfoValues } from './program-info';

const main = { componentType: 3, componentTag: 16, isMain: true, langs: ['jpn'] };
const sub = { componentType: 3, componentTag: 17, isMain: false, langs: ['eng'] };

const program = (audios: MirakcProgram['audios']): MirakcProgram =>
  ({ audios }) as unknown as MirakcProgram;

describe('programInfoValues の音声', () => {
  it('並びだけ違う入力から、同じ値（主音声が先）ができる', () => {
    const a = programInfoValues(program([main, sub])).audios;
    const b = programInfoValues(program([sub, main])).audios;
    expect(b).toEqual(a);
    expect(a[0]).toEqual(main);
  });

  it('音声がなければ空の配列', () => {
    expect(programInfoValues(program(undefined)).audios).toEqual([]);
  });
});

describe('fillsMissingProgramInfo', () => {
  const none = {
    description: false,
    extended: false,
    video: false,
    genres: false,
    audios: false,
    eitSeries: false,
  };
  const empty = programInfoValues({} as MirakcProgram);

  it('空の項目がなければ変わらない', () => {
    expect(fillsMissingProgramInfo(none, programInfoValues(program([main])))).toBe(false);
  });

  it('空の項目に入る値がなければ（null・空の配列）変わらない', () => {
    const all = Object.fromEntries(Object.keys(none).map((key) => [key, true])) as typeof none;
    expect(fillsMissingProgramInfo(all, empty)).toBe(false);
  });

  it('空の項目に値が入るときは変わる', () => {
    expect(
      fillsMissingProgramInfo({ ...none, audios: true }, programInfoValues(program([main]))),
    ).toBe(true);
    expect(
      fillsMissingProgramInfo(
        { ...none, genres: true },
        { ...empty, genres: [{ lv1: 1, lv2: 0 }] },
      ),
    ).toBe(true);
    expect(fillsMissingProgramInfo({ ...none, eitSeries: true }, empty)).toBe(false);
  });
});

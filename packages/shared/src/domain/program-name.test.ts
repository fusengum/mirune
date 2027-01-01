import { describe, expect, it } from 'vitest';
import { UNNAMED_PROGRAM_NAME, isUnnamedProgram } from './program-name';

describe('isUnnamedProgram', () => {
  it('番組名なしの印と空の名前は名前なし', () => {
    expect(isUnnamedProgram(UNNAMED_PROGRAM_NAME)).toBe(true);
    expect(isUnnamedProgram(' ')).toBe(true);
  });

  it('ふつうの番組名は名前あり', () => {
    expect(isUnnamedProgram('ニュース')).toBe(false);
  });
});

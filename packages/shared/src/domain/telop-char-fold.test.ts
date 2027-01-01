import { describe, expect, it } from 'vitest';
import { TELOP_CHAR_FOLD_FROM, TELOP_CHAR_FOLD_TO, foldTelopChars } from './telop-char-fold';

describe('foldTelopChars', () => {
  it('中国の字体と旧字体を日本の字体にする', () => {
    expect(foldTelopChars('败北')).toBe('敗北');
    expect(foldTelopChars('每週土曜')).toBe('毎週土曜');
    expect(foldTelopChars('調查期間')).toBe('調査期間');
    expect(foldTelopChars('送料别')).toBe('送料別');
    expect(foldTelopChars('20歲未满')).toBe('20歳未満');
  });

  it('辞書にないOCRの読み誤りも直す', () => {
    expect(foldTelopChars('好評発壳中')).toBe('好評発売中');
    expect(foldTelopChars('亍158-0097')).toBe('〒158-0097');
    expect(foldTelopChars('東京·渋谷')).toBe('東京・渋谷');
  });

  it('日本の字は変えない', () => {
    const text = '皇后の干物、里帰りの剝製と頰。ABC123ｱｲｳ';
    expect(foldTelopChars(text)).toBe(text);
  });

  it('対応表は同じ長さで、置き換えた先をさらに置き換えない', () => {
    const from = Array.from(TELOP_CHAR_FOLD_FROM);
    const to = Array.from(TELOP_CHAR_FOLD_TO);
    expect(from).toHaveLength(to.length);
    expect(new Set(from).size).toBe(from.length);
    expect(to.filter((c) => from.includes(c))).toEqual([]);
    expect(foldTelopChars(foldTelopChars('败北·每週'))).toBe(foldTelopChars('败北·每週'));
  });
});

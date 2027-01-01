import { describe, expect, it } from 'vitest';
import {
  MAX_TERMS,
  extendedText,
  findMatchRanges,
  likePattern,
  makeSnippet,
  matchedFields,
  normalizeForSearch,
  parseSearchTerms,
} from './search-query';

describe('parseSearchTerms', () => {
  it('空白（全角を含む）で区切り、NFKC・小文字にそろえる', () => {
    expect(parseSearchTerms('ＮＨＫ　ニュース  Ｗｅｂ')).toEqual(['nhk', 'ニュース', 'web']);
  });

  it('重複を省き、語の数と長さに上限をかける', () => {
    expect(parseSearchTerms('a a b')).toEqual(['a', 'b']);
    expect(parseSearchTerms('a b c d e f g')).toHaveLength(MAX_TERMS);
    expect(parseSearchTerms('あ'.repeat(100))[0]).toHaveLength(64);
  });

  it('空・空白だけ・未指定は語なし', () => {
    expect(parseSearchTerms('')).toEqual([]);
    expect(parseSearchTerms('  　 ')).toEqual([]);
    expect(parseSearchTerms(undefined)).toEqual([]);
    expect(parseSearchTerms(['町中華', '別'])).toEqual(['町中華']);
  });

  it('半角カナは全角にそろう（放送の文字との違いを越える）', () => {
    expect(parseSearchTerms('ﾗｰﾒﾝ')).toEqual(['ラーメン']);
  });
});

describe('likePattern', () => {
  it('LIKEの特殊文字を文字として扱う', () => {
    expect(likePattern('100%')).toBe('%100\\%%');
    expect(likePattern('a_b')).toBe('%a\\_b%');
    expect(likePattern('a\\b')).toBe('%a\\\\b%');
    expect(likePattern('町中華')).toBe('%町中華%');
  });
});

describe('findMatchRanges', () => {
  it('部分一致の範囲を、元の文字列の位置で返す', () => {
    expect(findMatchRanges('町中華めぐり', ['中華'])).toEqual([{ start: 1, end: 3 }]);
  });

  it('全角と半角・大文字小文字の違いを越えて当たり、元の文字の範囲を返す', () => {
    // 「ＮＨＫ」は3文字。検索語は正規化後のnhk
    expect(findMatchRanges('ＮＨＫニュース7', ['nhk'])).toEqual([{ start: 0, end: 3 }]);
    expect(findMatchRanges('Abc', ['abc'])).toEqual([{ start: 0, end: 3 }]);
  });

  it('foldのとき、小さいかなと大きいかなを同じとして、元の文字の位置で返す', () => {
    expect(findMatchRanges('人気のグツズ売り場', ['グッズ'], true)).toEqual([{ start: 3, end: 6 }]);
    expect(findMatchRanges('人気のグッズ売り場', ['グツズ'], true)).toEqual([{ start: 3, end: 6 }]);
    expect(findMatchRanges('人気のグツズ売り場', ['グッズ'])).toEqual([]);
  });

  it('同じ語が複数あれば全部、重なる範囲は1つにまとめる', () => {
    expect(findMatchRanges('ラーメンとラーメン', ['ラーメン'])).toEqual([
      { start: 0, end: 4 },
      { start: 5, end: 9 },
    ]);
    expect(findMatchRanges('abcd', ['abc', 'bcd'])).toEqual([{ start: 0, end: 4 }]);
  });

  it('当たらなければ空', () => {
    expect(findMatchRanges('町中華', ['ラーメン'])).toEqual([]);
    expect(findMatchRanges('', ['a'])).toEqual([]);
    expect(findMatchRanges('abc', [])).toEqual([]);
  });

  it('サロゲートペアの文字も壊さない', () => {
    expect(findMatchRanges('𠮷野家のラーメン', ['ラーメン'])).toEqual([{ start: 5, end: 9 }]);
  });
});

describe('makeSnippet', () => {
  it('当たった語を強調する部分に分ける', () => {
    expect(makeSnippet('下町の老舗を訪ね、名物のラーメンと餃子を味わう。', ['ラーメン'])).toEqual([
      { text: '下町の老舗を訪ね、名物の', mark: false },
      { text: 'ラーメン', mark: true },
      { text: 'と餃子を味わう。', mark: false },
    ]);
  });

  it('長い文章は当たりのまわりだけにして、切れた側に「…」を付ける', () => {
    const text = `${'あ'.repeat(100)}ラーメン${'い'.repeat(200)}`;
    const parts = makeSnippet(text, ['ラーメン'], { before: 10, max: 40 });
    expect(parts?.[0]).toEqual({ text: '…', mark: false });
    expect(parts?.[parts.length - 1]).toEqual({ text: '…', mark: false });
    expect(parts?.some((p) => p.mark && p.text === 'ラーメン')).toBe(true);
    const length = parts?.reduce((sum, p) => sum + Array.from(p.text).length, 0) ?? 0;
    expect(length).toBeLessThanOrEqual(40 + 2);
  });

  it('改行は空白にして1行にする', () => {
    const parts = makeSnippet('一行目\n二行目のラーメン', ['ラーメン']);
    expect(parts?.map((p) => p.text).join('')).toBe('一行目 二行目のラーメン');
  });

  it('当たりがなければnull', () => {
    expect(makeSnippet('町中華', ['ラーメン'])).toBeNull();
  });

  it('当たりがmaxの外にはみ出しても落ちない', () => {
    const text = 'x'.repeat(30) + 'ラーメンラーメンラーメン';
    expect(makeSnippet(text, ['ラーメン'], { before: 0, max: 33 })).not.toBeNull();
  });
});

describe('extendedText / matchedFields', () => {
  const extended = [
    { heading: '出演者', body: '山田太郎、鈴木花子' },
    { heading: 'あらすじ', body: '老舗のラーメン店を訪ねる' },
  ];

  it('詳しい内容を見出し付きの1つの文章にする', () => {
    expect(extendedText(extended)).toBe(
      '出演者 山田太郎、鈴木花子\nあらすじ 老舗のラーメン店を訪ねる',
    );
    expect(extendedText(null)).toBe('');
    expect(extendedText([{ heading: '', body: '本文だけ' }])).toBe('本文だけ');
  });

  it('語が見つかった項目を返す', () => {
    const input = { name: '町中華めぐり', description: '名物の餃子', extended };
    expect(matchedFields(input, ['町中華'])).toEqual(['name']);
    expect(matchedFields(input, ['餃子'])).toEqual(['description']);
    expect(matchedFields(input, ['鈴木'])).toEqual(['extended']);
    expect(matchedFields(input, ['ラーメン'])).toEqual(['extended']);
    expect(matchedFields(input, ['存在しない'])).toEqual([]);
  });

  it('説明がなくても落ちない', () => {
    expect(matchedFields({ name: 'a', description: null, extended: null }, ['a'])).toEqual([
      'name',
    ]);
  });
});

describe('normalizeForSearch', () => {
  it('検索の比べ方（NFKC・小文字）', () => {
    expect(normalizeForSearch('ＡＢＣ１２３')).toBe('abc123');
    expect(normalizeForSearch('㈱テレビ')).toBe('(株)テレビ');
  });
});

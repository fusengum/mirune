import { describe, expect, it } from 'vitest';
import { MAX_LINE_CHARS, captionTexts } from './caption-text';
import { at, chars, managementUnit, normal, small, statementUnit } from './caption-test-data';

describe('captionTexts', () => {
  it('字幕文ごとに1行にする（時刻はPTSのまま）', () => {
    const { lines, stats } = captionTexts([
      managementUnit(10),
      statementUnit(11, chars('こんにちは')),
      statementUnit(15.5, chars('さようなら')),
    ]);
    expect(lines).toEqual([
      { pts: 11, text: 'こんにちは' },
      { pts: 15.5, text: 'さようなら' },
    ]);
    expect(stats).toMatchObject({ statements: 2, empty: 0, failed: 0 });
  });

  it('画面の2行に分かれた語は詰めてつなぐ', () => {
    const { lines } = captionTexts([
      managementUnit(0),
      statementUnit(1, [at(100, 100), ...chars('今日は'), at(100, 160), ...chars('いい天気')]),
    ]);
    expect(lines.map((l) => l.text)).toEqual(['今日はいい天気']);
  });

  it('ルビ（小さい文字の領域）は入れない', () => {
    const { lines, stats } = captionTexts([
      managementUnit(0),
      statementUnit(1, [
        at(100, 60),
        small(),
        ...chars('かんじ'),
        at(100, 100),
        normal(),
        ...chars('漢字'),
      ]),
    ]);
    expect(lines.map((l) => l.text)).toEqual(['漢字']);
    expect(stats.rubyRegions).toBe(1);
  });

  it('文字のない字幕文（画面消去のみ）は行にしない', () => {
    const { lines, stats } = captionTexts([
      managementUnit(0),
      statementUnit(1, []),
      statementUnit(2, chars('あ')),
    ]);
    expect(lines.map((l) => l.text)).toEqual(['あ']);
    expect(stats).toMatchObject({ statements: 2, empty: 1 });
  });

  it('同じ文の送り直しは1つにまとめ、間が空けば別の行にする', () => {
    const { lines, stats } = captionTexts([
      managementUnit(0),
      statementUnit(1, chars('はい')),
      statementUnit(3, chars('はい')),
      statementUnit(60, chars('はい')),
    ]);
    expect(lines.map((l) => l.pts)).toEqual([1, 60]);
    expect(stats.merged).toBe(1);
  });

  it('第1言語のみ読む', () => {
    const { lines } = captionTexts([
      managementUnit(0, 0, [0, 1]),
      statementUnit(1, chars('にほんご'), { lang: 0 }),
      statementUnit(1, chars('えいご'), { lang: 1 }),
    ]);
    expect(lines.map((l) => l.text)).toEqual(['にほんご']);
  });

  it('組Aと組Bを、それぞれの管理データで読む', () => {
    const { lines, stats } = captionTexts([
      managementUnit(0, 0),
      managementUnit(0, 1),
      statementUnit(1, chars('えー'), { group: 0 }),
      statementUnit(2, chars('びー'), { group: 1 }),
    ]);
    expect(lines.map((l) => l.text)).toEqual(['えー', 'びー']);
    expect(stats.groupB).toBe(1);
  });

  it('管理データより前の字幕文は読めないので飛ばす', () => {
    const { lines } = captionTexts([statementUnit(1, chars('あ')), managementUnit(2)]);
    expect(lines).toEqual([]);
  });

  it('読めない単位は捨てて続ける', () => {
    const broken = {
      pts: 5,
      payload: new Uint8Array([0x80, 0xff, 0x00, 0x00, 0x00]),
      management: false,
    };
    const { lines } = captionTexts([managementUnit(0), broken, statementUnit(6, chars('あ'))]);
    expect(lines.map((l) => l.text)).toEqual(['あ']);
  });

  it(`1つの文は${MAX_LINE_CHARS}文字で切る`, () => {
    const { lines, stats } = captionTexts([
      managementUnit(0),
      statementUnit(1, chars('あ'.repeat(MAX_LINE_CHARS + 10))),
    ]);
    expect(lines[0]?.text.length).toBe(MAX_LINE_CHARS);
    expect(stats.truncated).toBe(1);
  });
});

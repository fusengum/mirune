import { describe, expect, it } from 'vitest';
import * as messages from './how-it-works';
import { FIGURE_VARIES_NOTE, SETTING_MAP, daysRangeText, howItWorksFigure } from './how-it-works';

describe('daysRangeText', () => {
  it('空ならnull', () => {
    expect(daysRangeText([])).toBeNull();
  });
  it('同じ値は1つの日数', () => {
    expect(daysRangeText([2, 2, 2])).toBe('2日');
  });
  it('違う値は小さい順に「から」でつなぐ', () => {
    expect(daysRangeText([3, 1, 2])).toBe('1日から3日');
    expect(daysRangeText([1.5, 4])).toBe('1.5日から4日');
  });
});

describe('howItWorksFigure', () => {
  it('日数がそろっているときは、その日数を入れる', () => {
    const figure = howItWorksFigure([
      { ringDays: 2, retentionDays: 30 },
      { ringDays: 2, retentionDays: 30 },
    ]);
    expect(figure.drNote).toBe(
      '放送と同じ画質の番組です。容量が大きいため、2日を過ぎると古い順に削除されます。',
    );
    expect(figure.convertedNote).toBe('容量を抑えて変換した番組です。30日を過ぎると削除されます。');
    expect(figure.drAxis).toBe('2日後');
    expect(figure.convertedAxis).toBe('30日後');
    expect(figure.varies).toBe(false);
  });

  it('局によって違うときは「局によって1日から3日」の形で言う', () => {
    const figure = howItWorksFigure([
      { ringDays: 1, retentionDays: 30 },
      { ringDays: 3, retentionDays: 14 },
    ]);
    expect(figure.drNote).toContain('局によって1日から3日を過ぎると');
    expect(figure.convertedNote).toContain('局によって14日から30日を過ぎると');
    expect(figure.drAxis).toBe('1日から3日後');
    expect(figure.varies).toBe(true);
  });

  it('片方だけ違うときも、違うほうのみ「局によって」を付ける', () => {
    const figure = howItWorksFigure([
      { ringDays: 2, retentionDays: 30 },
      { ringDays: 2, retentionDays: 14 },
    ]);
    expect(figure.drNote).not.toContain('局によって');
    expect(figure.convertedNote).toContain('局によって14日から30日');
    expect(figure.varies).toBe(true);
  });

  it('DR（放送画質）のまま残す間は、4番目の箱をDRのまま残した番組の文にし、印を付ける', () => {
    const figure = howItWorksFigure([{ ringDays: 2, retentionDays: 14 }], 'dr');
    expect(figure.drStore).toBe(true);
    expect(figure.convertedNote).toBe(
      '変換せずに、DR（放送画質）のまま残した番組です。14日を過ぎると削除されます。',
    );
    expect(figure.convertedAxis).toBe('14日後');
    expect(howItWorksFigure([{ ringDays: 2, retentionDays: 14 }]).drStore).toBeUndefined();
  });

  it('全録する局がなければ、日数を入れない', () => {
    const figure = howItWorksFigure([]);
    expect(figure.drNote).toContain('設定した日数を過ぎると');
    expect(figure.drNote).not.toMatch(/\d/);
    expect(figure.convertedNote).not.toMatch(/\d/);
    expect(figure.varies).toBe(false);
  });
});

describe('図の文言', () => {
  const figures = [
    howItWorksFigure([]),
    howItWorksFigure([{ ringDays: 2, retentionDays: 30 }]),
    howItWorksFigure([
      { ringDays: 1, retentionDays: 7 },
      { ringDays: 3, retentionDays: 30 },
    ]),
    howItWorksFigure([{ ringDays: 2, retentionDays: 14 }], 'dr'),
  ];
  const sentences = [
    messages.FLOW_TIMESHIFT_NOTE,
    messages.FLOW_KEEP_NOTE,
    FIGURE_VARIES_NOTE,
    messages.TIMELINE_NOTE,
    messages.TIMELINE_NOTE_STORE,
    ...figures.flatMap((f) => [f.drNote, f.convertedNote]),
  ];

  it('文は「。」で終わり、ですます調', () => {
    for (const text of sentences) expect(text).toMatch(/(ます|です|ません)。$/);
  });

  it('内部用語を出さず、日本語と英数字のあいだに空白を入れない', () => {
    const all = [
      ...sentences,
      ...figures.flatMap((f) => [f.drAxis, f.convertedAxis]),
      ...SETTING_MAP.map((item) => item.label),
      ...messages.SETTING_MAP_STORE.map((item) => item.label),
      messages.FLOW_ARROW_CONVERT,
      messages.FLOW_ARROW_STORE,
      messages.FLOW_STORE_TITLE,
      messages.TIMELINE_CELL_STORE,
      ...Object.values(messages.TIMELINE_ROWS),
      ...Object.values(messages.TIMELINE_CELLS),
    ];
    for (const text of all) {
      expect(text).not.toMatch(
        /\bring\b|\bTS\b|HEVC|mirakc|キュー|ジョブ|ワーカー|トランスコード/i,
      );
      expect(text).not.toMatch(/[぀-ヿ一-鿿] [A-Za-z0-9]|[A-Za-z0-9] [぀-ヿ一-鿿]/);
    }
  });

  it('設定で変更できる項目は、今の設定画面の名前', () => {
    expect(SETTING_MAP.map((item) => item.label)).toContain('DR（放送画質）で視聴できる日数');
  });
});

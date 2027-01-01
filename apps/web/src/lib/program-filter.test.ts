import { describe, expect, it } from 'vitest';
import {
  conditionsToParams,
  dateRangeBounds,
  defaultProgramFilter,
  describeDateRange,
  describeGenreFilter,
  formatDayLabel,
  genreOptionGroups,
  hasConditions,
  parseDateRange,
  parseGenre,
  parseProgramFilter,
  positiveInt,
  programsHref,
} from './program-filter';

describe('parseProgramFilter（URLから条件を読む）', () => {
  it('何もなければ、条件なし・新しい順・ジャンル・1ページ目', () => {
    expect(parseProgramFilter({})).toEqual(defaultProgramFilter());
  });

  it('条件をすべて読む', () => {
    expect(
      parseProgramFilter({
        genre: '7.0',
        channel: '12',
        series: '345',
        from: '2026-11-01',
        to: '2026-11-05',
        kept: '1',
        sort: 'expiry',
        by: 'series',
        page: '3',
      }),
    ).toEqual({
      genre: { lv1: 7, lv2: 0 },
      channelId: 12,
      seriesId: 345,
      from: '2026-11-01',
      to: '2026-11-05',
      kept: true,
      reserved: false,
      sort: 'expiry',
      axis: 'series',
      page: 3,
    });
  });

  it('読めない値は無いものとする（SQLに渡さない）', () => {
    expect(
      parseProgramFilter({
        genre: '7; drop table programs',
        channel: '-1',
        series: 'abc',
        from: '2026-13-40',
        to: '11/5',
        kept: 'yes',
        sort: 'random',
        by: 'x',
        page: '0',
      }),
    ).toEqual(defaultProgramFilter());
  });

  it('同じ名前が複数あれば最初の値を使う', () => {
    expect(parseProgramFilter({ channel: ['3', '4'] }).channelId).toBe(3);
  });
});

describe('parseGenre', () => {
  it('大分類のみ、または大分類.中分類', () => {
    expect(parseGenre('7')).toEqual({ lv1: 7, lv2: null });
    expect(parseGenre('15')).toEqual({ lv1: 15, lv2: null });
    expect(parseGenre('0.10')).toEqual({ lv1: 0, lv2: 10 });
  });

  it('範囲外・形が違う値はnull', () => {
    for (const bad of ['16', '1.16', 'a', '1.', '.1', '1.2.3', '', undefined, '-1']) {
      expect(parseGenre(bad)).toBeNull();
    }
  });
});

describe('parseDateRange', () => {
  it('実在する日だけを読み、始まりが後なら入れ替える', () => {
    expect(parseDateRange('2026-11-05', '2026-11-01')).toEqual({
      from: '2026-11-01',
      to: '2026-11-05',
    });
    expect(parseDateRange('2026-11-05', undefined)).toEqual({ from: '2026-11-05', to: null });
    expect(parseDateRange('2026-02-30', '2026-11-01')).toEqual({ from: null, to: '2026-11-01' });
  });
});

describe('positiveInt', () => {
  it('正の整数だけ', () => {
    expect(positiveInt('5')).toBe(5);
    expect(positiveInt('0')).toBeNull();
    expect(positiveInt('1e3')).toBeNull();
    expect(positiveInt('1234567890123456')).toBeNull();
  });
});

describe('programsHref（URLを作る）', () => {
  const base = defaultProgramFilter();

  it('条件がなければ /programs', () => {
    expect(programsHref(base)).toBe('/programs');
  });

  it('既定の値はURLに入れない', () => {
    expect(programsHref(base, { sort: 'new', axis: 'genre', page: 1 })).toBe('/programs');
  });

  it('条件を足して、ほかの条件を引き継ぐ', () => {
    const filter = defaultProgramFilter({ channelId: 3, sort: 'old' });
    expect(programsHref(filter, { genre: { lv1: 7, lv2: null } })).toBe(
      '/programs?genre=7&channel=3&sort=old',
    );
    expect(programsHref(filter, { genre: { lv1: 7, lv2: 0 } })).toBe(
      '/programs?genre=7.0&channel=3&sort=old',
    );
  });

  it('条件を変えるとページは1に戻り、ページだけ変えるときは残る', () => {
    const filter = defaultProgramFilter({ page: 3, channelId: 2 });
    expect(programsHref(filter, { sort: 'old' })).toBe('/programs?channel=2&sort=old');
    expect(programsHref(filter, { page: 4 })).toBe('/programs?channel=2&page=4');
  });

  it('条件を外す', () => {
    const filter = defaultProgramFilter({
      channelId: 2,
      seriesId: 9,
      from: '2026-11-01',
      to: '2026-11-01',
    });
    expect(programsHref(filter, { channelId: null })).toBe(
      '/programs?series=9&from=2026-11-01&to=2026-11-01',
    );
    expect(programsHref(filter, { from: null, to: null })).toBe('/programs?channel=2&series=9');
  });

  it('URLから読んで作り直すと同じ（戻る・共有で再現できる）', () => {
    const url =
      '/programs?genre=3.1&channel=4&series=77&from=2026-10-01&to=2026-10-31&kept=1&sort=expiry&by=date&page=2';
    const query = Object.fromEntries(new URL(url, 'http://x').searchParams);
    const filter = parseProgramFilter(query);
    expect(programsHref(filter, { page: filter.page })).toBe(url);
  });
});

describe('conditionsToParams / hasConditions', () => {
  it('条件の順は固定（URLが安定する）', () => {
    expect(
      conditionsToParams({
        genre: { lv1: 1, lv2: null },
        channelId: 2,
        seriesId: 3,
        from: '2026-01-01',
        to: null,
        kept: true,
        reserved: true,
      }).toString(),
    ).toBe('genre=1&channel=2&series=3&from=2026-01-01&kept=1&reserved=1');
  });

  it('条件の有無', () => {
    expect(hasConditions(defaultProgramFilter())).toBe(false);
    expect(hasConditions(defaultProgramFilter({ to: '2026-01-01' }))).toBe(true);
    expect(hasConditions(defaultProgramFilter({ kept: true }))).toBe(true);
    // 並べ替えとページは条件ではない
    expect(hasConditions(defaultProgramFilter({ sort: 'old', page: 2 }))).toBe(false);
  });
});

describe('日付の範囲', () => {
  it('日本時間の暦の日で、開始時刻の [以上, 未満) にする', () => {
    const { gte, lt } = dateRangeBounds('2026-11-05', '2026-11-05');
    expect(gte?.toISOString()).toBe('2026-11-04T15:00:00.000Z');
    expect(lt?.toISOString()).toBe('2026-11-05T15:00:00.000Z');
  });

  it('片方だけでもよい', () => {
    expect(dateRangeBounds('2026-11-05', null).lt).toBeNull();
    expect(dateRangeBounds(null, '2026-11-05').gte).toBeNull();
    expect(dateRangeBounds(null, null)).toEqual({ gte: null, lt: null });
  });

  it('範囲の言葉', () => {
    expect(describeDateRange(null, null)).toBeNull();
    expect(describeDateRange('2026-11-05', '2026-11-05')).toBe('11/5');
    expect(describeDateRange('2026-11-01', '2026-11-05')).toBe('11/1〜11/5');
    expect(describeDateRange('2026-11-01', null)).toBe('11/1から');
    expect(describeDateRange(null, '2026-11-05')).toBe('11/5まで');
  });

  it('日の言葉に曜日を添える', () => {
    expect(formatDayLabel('2026-11-05')).toBe('11/5（木）');
    expect(formatDayLabel('2026-12-31')).toBe('12/31（木）');
  });
});

describe('ジャンル', () => {
  it('条件の名前', () => {
    expect(describeGenreFilter({ lv1: 7, lv2: null })).toBe('アニメ・特撮');
    expect(describeGenreFilter({ lv1: 7, lv2: 0 })).toBe('アニメ・特撮 / 国内アニメ');
    expect(describeGenreFilter({ lv1: 12, lv2: null })).toBeNull();
  });

  it('選択肢は大分類ごとに中分類を持つ。予備・拡張の分類は出さない', () => {
    const groups = genreOptionGroups();
    const anime = groups.find((g) => g.major.value === '7');
    expect(anime?.major.label).toBe('アニメ・特撮');
    expect(anime?.minors.map((m) => m.label)).toEqual(['国内アニメ', '海外アニメ', '特撮']);
    expect(groups.some((g) => g.major.value === '12' || g.major.value === '14')).toBe(false);
    for (const group of groups) {
      for (const minor of group.minors) expect(parseGenre(minor.value)).not.toBeNull();
    }
  });
});

import { describe, expect, it } from 'vitest';
import {
  describeKeywordRule,
  isSimulcastOnSub,
  isSubServiceId,
  keywordRuleMatches,
  mainServiceIdOf,
} from './reservation-rules';

const program = {
  channelId: 3,
  startAt: new Date('2026-11-12T12:00:00Z'),
  searchText: 'ドラマ「海辺の家」 第3話 家族の物語です。',
  genres: [{ lv1: 3 }],
};

describe('keywordRuleMatches', () => {
  it('キーワードは全角・半角、大文字・小文字を区別せず、番組名・説明に部分一致する', () => {
    expect(
      keywordRuleMatches({ keyword: '海辺の家', channelId: null, genreLv1: null }, program),
    ).toBe(true);
    expect(
      keywordRuleMatches({ keyword: '　海辺の家　', channelId: null, genreLv1: null }, program),
    ).toBe(true);
    expect(keywordRuleMatches({ keyword: '山', channelId: null, genreLv1: null }, program)).toBe(
      false,
    );
    expect(keywordRuleMatches({ keyword: '  ', channelId: null, genreLv1: null }, program)).toBe(
      false,
    );
  });

  it('局とジャンルで絞る', () => {
    expect(keywordRuleMatches({ keyword: '海辺', channelId: 3, genreLv1: 3 }, program)).toBe(true);
    expect(keywordRuleMatches({ keyword: '海辺', channelId: 4, genreLv1: null }, program)).toBe(
      false,
    );
    expect(keywordRuleMatches({ keyword: '海辺', channelId: null, genreLv1: 7 }, program)).toBe(
      false,
    );
  });
});

describe('サブチャンネル', () => {
  it('service_idの下位3ビットで主チャンネルを求める', () => {
    expect(mainServiceIdOf(1024)).toBe(1024);
    expect(mainServiceIdOf(1025)).toBe(1024);
    expect(isSubServiceId(1025)).toBe(true);
    expect(isSubServiceId(1024)).toBe(false);
  });

  it('同じ時刻・同じ名前の番組が主チャンネルにあれば再送', () => {
    const at = new Date('2026-11-12T12:00:00Z');
    expect(
      isSimulcastOnSub({ name: 'ニュース', startAt: at }, [{ name: 'ニュース ', startAt: at }]),
    ).toBe(true);
    expect(
      isSimulcastOnSub({ name: 'サブの番組', startAt: at }, [{ name: 'ニュース', startAt: at }]),
    ).toBe(false);
  });
});

describe('describeKeywordRule', () => {
  it('条件を「・」でつなぐ', () => {
    expect(describeKeywordRule({ keyword: '鉄道', channelName: null, genreName: null })).toBe(
      '「鉄道」',
    );
    expect(
      describeKeywordRule({
        keyword: '鉄道',
        channelName: 'BSふうせん',
        genreName: 'ドキュメンタリー・教養',
      }),
    ).toBe('「鉄道」・BSふうせん・ドキュメンタリー・教養');
  });
});

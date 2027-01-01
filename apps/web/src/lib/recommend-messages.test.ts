import { describe, expect, it } from 'vitest';
import {
  KEYWORD_LIMIT,
  KEYWORD_MAX_LENGTH,
  checkKeyword,
  frequentTitle,
  keywordMessageFor,
  keywordMessages,
  keywordNote,
  parseSection,
  recommendDetailHref,
} from './recommend-messages';

describe('「キーワードに一致」の行の説明', () => {
  it('字幕に出た回数があれば「字幕N回」、なければ「番組情報」', () => {
    expect(keywordNote('ラーメン', 3)).toBe('「ラーメン」字幕3回');
    expect(keywordNote('ラーメン', 0)).toBe('「ラーメン」番組情報');
  });
});

describe('「よく視聴する」の段の題', () => {
  it('よく視聴する＋ジャンル名。画面に表示しない分類は「よく視聴する番組」', () => {
    expect(frequentTitle(3)).toBe('よく視聴するドラマ');
    expect(frequentTitle(8)).toBe('よく視聴するドキュメンタリー・教養');
    expect(frequentTitle(13)).toBe('よく視聴する番組');
  });
});

describe('気になるキーワードの入力', () => {
  it('前後と連続する空白（全角を含む）を詰める', () => {
    expect(checkKeyword('  町中華　　めぐり ')).toEqual({ ok: true, keyword: '町中華 めぐり' });
  });
  it('空は断る。長さは文字数で数える', () => {
    expect(checkKeyword('  　')).toEqual({ ok: false, error: 'empty' });
    expect(checkKeyword(undefined)).toEqual({ ok: false, error: 'empty' });
    expect(checkKeyword('あ'.repeat(KEYWORD_MAX_LENGTH)).ok).toBe(true);
    expect(checkKeyword('あ'.repeat(KEYWORD_MAX_LENGTH + 1))).toEqual({
      ok: false,
      error: 'too_long',
    });
  });
  it('失敗の文は、知らないコードなら「操作を完了できませんでした」', () => {
    expect(keywordMessageFor('duplicate')).toBe(keywordMessages.duplicate);
    expect(keywordMessageFor('unknown')).toBe(keywordMessages.failed);
    expect(keywordMessages.limit).toContain(String(KEYWORD_LIMIT));
  });
});

describe('「すべてを表示」の区画', () => {
  it('pick・keywords・frequent-<大分類>のみ読む', () => {
    expect(parseSection('pick')).toBe('pick');
    expect(parseSection('keywords')).toBe('keywords');
    expect(parseSection('frequent-3')).toBe('frequent-3');
    expect(parseSection('frequent-')).toBeNull();
    expect(parseSection('frequent-abc')).toBeNull();
    expect(parseSection('other')).toBeNull();
  });
});

describe('行の「…」の「番組の詳細」の先', () => {
  it('今のおすすめの画面の上に開く（検索の画面へは移らない）', () => {
    expect(recommendDetailHref('/recommendations', 7)).toBe('/recommendations?program=7');
    expect(recommendDetailHref('/recommendations/pick', 7)).toBe('/recommendations/pick?program=7');
  });
});

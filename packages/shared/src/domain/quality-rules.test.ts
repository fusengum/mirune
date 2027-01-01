import { describe, expect, it } from 'vitest';
import {
  MAX_KEYWORD_LENGTH,
  duplicateRuleIndexes,
  normalizeKeyword,
  qualityRuleInputSchema,
  rulesSaveSchema,
} from './index';

const rule = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  matchKind: 'keyword',
  pattern: 'ガイア',
  channelId: null,
  quality: 'high',
  profileId: null,
  retentionDays: null,
  autoKeep: false,
  ...overrides,
});

describe('normalizeKeyword', () => {
  it('NFKCにして小文字にし、前後の空白を除く', () => {
    expect(normalizeKeyword('　ＮＨＫ　')).toBe('nhk');
    expect(normalizeKeyword('第１回')).toBe('第1回');
    expect(normalizeKeyword('ﾊﾞｽﾞﾘｽﾞﾑ')).toBe('バズリズム');
  });
});

describe('qualityRuleInputSchema', () => {
  it('キーワードのルールを受け付ける', () => {
    expect(qualityRuleInputSchema.safeParse(rule()).success).toBe(true);
  });

  it('キーワードが空、または長すぎるものは拒む', () => {
    expect(qualityRuleInputSchema.safeParse(rule({ pattern: '   ' })).success).toBe(false);
    expect(
      qualityRuleInputSchema.safeParse(rule({ pattern: 'あ'.repeat(MAX_KEYWORD_LENGTH + 1) }))
        .success,
    ).toBe(false);
    expect(
      qualityRuleInputSchema.safeParse(rule({ pattern: 'あ'.repeat(MAX_KEYWORD_LENGTH) })).success,
    ).toBe(true);
  });

  it('ジャンルは大分類の番号のみ', () => {
    const genre = (pattern: string) =>
      qualityRuleInputSchema.safeParse(rule({ matchKind: 'genre', pattern })).success;
    expect(genre('7')).toBe(true);
    expect(genre('15')).toBe(true);
    expect(genre('13')).toBe(false);
    expect(genre('アニメ')).toBe(false);
  });

  it('値を1つも持たないルールは拒む', () => {
    const parse = (overrides: Record<string, unknown>) =>
      qualityRuleInputSchema.safeParse(rule(overrides)).success;
    expect(parse({ quality: null })).toBe(false);
    expect(parse({ quality: null, autoKeep: true })).toBe(true);
    expect(parse({ quality: null, retentionDays: 30 })).toBe(true);
    expect(parse({ quality: null, profileId: 3 })).toBe(true);
  });

  it('変換しないルールは、それだけで値になる。画質・変換の設定・変換版の保持期間とは一緒にできない', () => {
    const parse = (overrides: Record<string, unknown>) =>
      qualityRuleInputSchema.safeParse(rule(overrides)).success;
    expect(parse({ quality: null, skipConvert: true })).toBe(true);
    expect(parse({ quality: null, skipConvert: true, autoKeep: true })).toBe(true);
    expect(parse({ skipConvert: true })).toBe(false);
    expect(parse({ quality: null, profileId: 3, skipConvert: true })).toBe(false);
    expect(parse({ quality: null, retentionDays: 30, skipConvert: true })).toBe(false);
  });

  it('番組を残す期間は1〜3650日の整数', () => {
    const parse = (retentionDays: number) =>
      qualityRuleInputSchema.safeParse(rule({ retentionDays })).success;
    expect(parse(0)).toBe(false);
    expect(parse(3651)).toBe(false);
    expect(parse(3650)).toBe(true);
    expect(parse(1.5)).toBe(false);
  });
});

describe('rulesSaveSchema', () => {
  it('局の既定は省ける', () => {
    const parsed = rulesSaveSchema.parse({ rules: [rule()] });
    expect(parsed.channelDefaults).toEqual([]);
  });
});

describe('duplicateRuleIndexes', () => {
  it('同じ条件・同じ局のルールの、2つ目以降の番号を返す（全角と半角は同じ）', () => {
    const rules = [
      { matchKind: 'keyword' as const, pattern: 'ＮＨＫ', channelId: null },
      { matchKind: 'keyword' as const, pattern: 'nhk', channelId: null },
      { matchKind: 'keyword' as const, pattern: 'nhk', channelId: 3 },
      { matchKind: 'genre' as const, pattern: '7', channelId: null },
      { matchKind: 'genre' as const, pattern: '7', channelId: null },
    ];
    expect(duplicateRuleIndexes(rules)).toEqual([1, 4]);
  });
});

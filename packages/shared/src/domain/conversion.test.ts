import { describe, expect, it } from 'vitest';
import {
  type ConversionInput,
  computeDetachedPriority,
  computePriority,
  decideConversion,
  type ConversionRule,
  isStoreTarget,
  isUrgentPriority,
  matchRules,
  overlapsKeepHours,
  resolveAutoKeep,
  resolveRetentionDays,
  ruleConditionMatches,
} from './index';

// 日本時間2026-11-07 hh:mm
const jst = (hh: number, mm = 0, day = 7) => new Date(Date.UTC(2026, 10, day, hh - 9, mm));
const hours = (...h: number[]) => h.reduce((mask, hour) => mask | (1 << hour), 0);

describe('overlapsKeepHours', () => {
  const at = (d: Date) => d.getTime();
  it('時間帯に1分以上重なればtrue', () => {
    expect(overlapsKeepHours(hours(1), at(jst(1, 0)), at(jst(1, 30)))).toBe(true);
    expect(overlapsKeepHours(hours(1), at(jst(0, 30)), at(jst(1, 1)))).toBe(true);
  });
  it('重なりが1分未満ならfalse（日本時間で数える）', () => {
    expect(overlapsKeepHours(hours(1), at(jst(0, 30)), at(jst(1, 0, 7)) + 30_000)).toBe(false);
    expect(overlapsKeepHours(hours(1), at(jst(2, 0)), at(jst(3, 0)))).toBe(false);
  });
  it('番組が複数の時間帯にまたがる', () => {
    expect(overlapsKeepHours(hours(23), at(jst(22, 0)), at(jst(24, 0)))).toBe(true);
    expect(overlapsKeepHours(hours(0), at(jst(23, 0)), at(jst(24, 30)))).toBe(true);
  });
  it('全部の時間帯なら常にtrue、空ならfalse', () => {
    expect(overlapsKeepHours(16_777_215, at(jst(5)), at(jst(5, 30)))).toBe(true);
    expect(overlapsKeepHours(0, at(jst(5)), at(jst(6)))).toBe(false);
  });
});

describe('decideConversion', () => {
  const base = (): ConversionInput => ({
    program: {
      name: 'バズリズム０２',
      description: null,
      startAt: jst(1),
      endAt: jst(2),
      genres: [{ lv1: 4 }],
    },
    channel: { id: 1, keepHoursMask: 16_777_215, quality: 'standard', defaultProfileId: 3 },
    recordDurationMs: 3_600_000,
    rules: [],
    profiles: [
      { id: 1, genreLv1: [7], sortOrder: 1 },
      { id: 2, genreLv1: [4], sortOrder: 2 },
      { id: 5, genreLv1: [], sortOrder: 5 },
    ],
    kept: false,
  });

  it('変換しないルールに当たる番組は変換しない（保存した番組も）。優先度の高い、変換の設定を決めるルールが勝つ', () => {
    const rule = (overrides: Partial<ConversionRule>): ConversionRule => ({
      priority: 10,
      enabled: true,
      matchKind: 'keyword',
      pattern: 'バズリズム',
      channelId: null,
      quality: null,
      profileId: null,
      skipConvert: true,
      ...overrides,
    });
    const input = base();
    const skip = { convert: false, reason: 'rule_skip' };
    expect(decideConversion({ ...input, rules: [rule({})] })).toEqual(skip);
    expect(decideConversion({ ...input, kept: true, rules: [rule({})] })).toEqual(skip);
    // 変換の設定を決めるルールのうち、優先度が高いほうが勝つ
    expect(
      decideConversion({
        ...input,
        rules: [rule({ priority: 20 }), rule({ priority: 10, skipConvert: false, profileId: 2 })],
      }),
    ).toMatchObject({ convert: true, profileId: 2 });
    expect(
      decideConversion({
        ...input,
        rules: [rule({ priority: 10 }), rule({ priority: 20, skipConvert: false, profileId: 2 })],
      }),
    ).toEqual(skip);
    // 無効なルール、当たらないルールは効かない
    expect(decideConversion({ ...input, rules: [rule({ enabled: false })] })).toMatchObject({
      convert: true,
    });
    expect(decideConversion({ ...input, rules: [rule({ pattern: '別の番組' })] })).toMatchObject({
      convert: true,
    });
  });

  it('DRのまま残す設定（dr）では、対象の番組は変換せずdr_storeになる（「変換しない」ルールも効かせない）', () => {
    const input = { ...base(), storeMode: 'dr' as const };
    const drStore = { convert: false, reason: 'dr_store' };
    expect(decideConversion(input)).toEqual(drStore);
    // プロファイルがなくても対象
    expect(decideConversion({ ...input, profiles: [] })).toEqual(drStore);
    const skipRule: ConversionRule = {
      priority: 1,
      enabled: true,
      matchKind: 'keyword',
      pattern: 'バズリズム',
      channelId: null,
      quality: null,
      profileId: null,
      skipConvert: true,
    };
    expect(decideConversion({ ...input, rules: [skipRule] })).toEqual(drStore);
    // 変換して残す設定では、rule_skip
    expect(decideConversion({ ...base(), storeMode: 'convert', rules: [skipRule] })).toEqual({
      convert: false,
      reason: 'rule_skip',
    });
  });

  it('DRのまま残す設定でも、短い記録・残す時間帯の外は対象にしない。残した番組は時間帯の外でも対象', () => {
    const input = { ...base(), storeMode: 'dr' as const };
    expect(decideConversion({ ...input, recordDurationMs: 1000 })).toEqual({
      convert: false,
      reason: 'too_short',
    });
    const outside = { ...input, channel: { ...input.channel, keepHoursMask: hours(5) } };
    expect(decideConversion(outside)).toEqual({ convert: false, reason: 'outside_hours' });
    expect(decideConversion({ ...outside, kept: true })).toEqual({
      convert: false,
      reason: 'dr_store',
    });
  });

  it('isStoreTargetは、変換する番組とdr_storeの番組が対象', () => {
    expect(isStoreTarget({ convert: true, quality: 'standard', profileId: 1 })).toBe(true);
    expect(isStoreTarget({ convert: false, reason: 'dr_store' })).toBe(true);
    expect(isStoreTarget({ convert: false, reason: 'rule_skip' })).toBe(false);
    expect(isStoreTarget({ convert: false, reason: 'outside_hours' })).toBe(false);
  });

  it('ジャンルに合うプロファイルと、チャンネルの画質で変換する', () => {
    expect(decideConversion(base())).toEqual({ convert: true, quality: 'standard', profileId: 2 });
  });

  it('ジャンルに合うものがなければチャンネルの既定、それもなければ「その他」', () => {
    const input = base();
    input.program.genres = [{ lv1: 12 }];
    expect(decideConversion(input)).toMatchObject({ profileId: 3 });
    input.channel.defaultProfileId = null;
    expect(decideConversion(input)).toMatchObject({ profileId: 5 });
    input.profiles = input.profiles.filter((p) => p.id !== 5);
    expect(decideConversion(input)).toEqual({ convert: false, reason: 'no_profile' });
  });

  it('キーワードのルールが最優先で、nullの項目は変えない', () => {
    const input = base();
    input.rules = [
      {
        priority: 2,
        enabled: true,
        matchKind: 'keyword',
        pattern: 'バズ',
        channelId: null,
        quality: 'high',
        profileId: null,
      },
      {
        priority: 1,
        enabled: true,
        matchKind: 'genre',
        pattern: '4',
        channelId: null,
        quality: null,
        profileId: 1,
      },
      {
        priority: 0,
        enabled: false,
        matchKind: 'keyword',
        pattern: 'バズ',
        channelId: null,
        quality: 'long',
        profileId: 5,
      },
      {
        priority: 0,
        enabled: true,
        matchKind: 'keyword',
        pattern: 'バズ',
        channelId: 99,
        quality: 'long',
        profileId: 5,
      },
    ];
    expect(decideConversion(input)).toEqual({ convert: true, quality: 'high', profileId: 1 });
  });

  it('残す時間帯の外は変換しないが、保存した番組は変換する', () => {
    const input = base();
    input.channel.keepHoursMask = hours(12);
    expect(decideConversion(input)).toEqual({ convert: false, reason: 'outside_hours' });
    input.kept = true;
    expect(decideConversion(input)).toMatchObject({ convert: true });
  });

  it('数秒のかけらは変換しない', () => {
    const input = base();
    input.recordDurationMs = 3_000;
    expect(decideConversion(input)).toEqual({ convert: false, reason: 'too_short' });
  });
});

describe('computeDetachedPriority（全録から外した局の録画の変換）', () => {
  const now = jst(12);
  const hoursFromNow = (h: number) => new Date(now.getTime() + h * 3_600_000);

  it('残した番組は0（優先度なしで最も先）', () => {
    expect(computeDetachedPriority({ kept: true, expiresAt: hoursFromNow(100), now })).toBe(0);
  });

  it('期限が近いほど小さい（先）。1時間ごとに1つ。すべて1以上', () => {
    const at = (h: number) =>
      computeDetachedPriority({ kept: false, expiresAt: hoursFromNow(h), now });
    expect(at(2)).toBeLessThan(at(30));
    expect(at(2)).toBe(3);
    expect(at(30)).toBe(31);
  });

  it('期限が過ぎたもの・分からないものは1（最も急ぐ）。遠すぎる期限は頭打ち', () => {
    expect(computeDetachedPriority({ kept: false, expiresAt: hoursFromNow(-5), now })).toBe(1);
    expect(computeDetachedPriority({ kept: false, expiresAt: null, now })).toBe(1);
    const far = computeDetachedPriority({ kept: false, expiresAt: hoursFromNow(24 * 100), now });
    expect(far).toBe(1 + 24 * 14);
  });
});

describe('computePriority', () => {
  const now = jst(12);
  const hoursFromNow = (h: number) => new Date(now.getTime() + h * 3_600_000);

  it('保存済み0、上書きまで6時間未満1、12時間未満2', () => {
    const args = { recordedTo: hoursFromNow(-1), now };
    expect(computePriority({ ...args, kept: true, estimatedOverwriteAt: hoursFromNow(100) })).toBe(
      0,
    );
    expect(computePriority({ ...args, kept: false, estimatedOverwriteAt: hoursFromNow(5) })).toBe(
      1,
    );
    expect(computePriority({ ...args, kept: false, estimatedOverwriteAt: hoursFromNow(11) })).toBe(
      2,
    );
  });

  it('それ以外は古い番組ほど小さい（先）で、10以上', () => {
    const at = (age: number) =>
      computePriority({
        kept: false,
        estimatedOverwriteAt: hoursFromNow(40),
        recordedTo: hoursFromNow(-age),
        now,
      });
    expect(at(30)).toBeLessThan(at(2));
    expect(at(2)).toBeGreaterThanOrEqual(10);
    expect(at(24 * 30)).toBe(10);
  });

  it('保存済みと上書き間近だけがconvert-urgent', () => {
    expect(isUrgentPriority(0)).toBe(true);
    expect(isUrgentPriority(1)).toBe(true);
    expect(isUrgentPriority(2)).toBe(false);
  });
});

describe('ルールによる保持期間と自動保存', () => {
  const program = { name: 'ガイア夜明け', description: null, genres: [{ lv1: 4 }] };
  const rule = (overrides: Partial<ConversionRule>): ConversionRule => ({
    priority: 10,
    enabled: true,
    matchKind: 'keyword',
    pattern: 'ガイア',
    channelId: null,
    quality: null,
    profileId: null,
    retentionDays: null,
    autoKeep: false,
    ...overrides,
  });
  const channel = { id: 1, retentionDays: 14 };

  it('当たるルールがなければ、局の保持期間と、自動保存なし', () => {
    expect(resolveRetentionDays([], program, channel)).toBe(14);
    expect(
      resolveRetentionDays([rule({ pattern: '別の番組', retentionDays: 90 })], program, channel),
    ).toBe(14);
    expect(resolveAutoKeep([rule({ autoKeep: true, pattern: '別の番組' })], program, 1)).toBe(
      false,
    );
  });

  it('当たるルールのうち、保持期間を持つ最も優先度の高いものが勝つ', () => {
    const rules = [
      rule({ priority: 20, retentionDays: 30 }),
      rule({ priority: 5, retentionDays: 90 }),
      rule({ priority: 1, retentionDays: null, quality: 'high' }),
    ];
    expect(resolveRetentionDays(rules, program, channel)).toBe(90);
  });

  it('無効なルールと、別の局のルールは使わない', () => {
    const rules = [
      rule({ enabled: false, retentionDays: 90 }),
      rule({ channelId: 2, retentionDays: 60 }),
    ];
    expect(resolveRetentionDays(rules, program, channel)).toBe(14);
    expect(matchRules(rules, program, 1)).toHaveLength(0);
  });

  it('当たったルールのどれかが自動保存なら、自動保存にする', () => {
    expect(
      resolveAutoKeep([rule({ priority: 1 }), rule({ priority: 2, autoKeep: true })], program, 1),
    ).toBe(true);
  });

  it('ジャンルのルールにも当たる', () => {
    expect(
      resolveAutoKeep([rule({ matchKind: 'genre', pattern: '4', autoKeep: true })], program, 1),
    ).toBe(true);
  });
});

describe('キーワードの当て方（検索とそろえる）', () => {
  const rule = (pattern: string, overrides: Partial<ConversionRule> = {}): ConversionRule => ({
    priority: 10,
    enabled: true,
    matchKind: 'keyword',
    pattern,
    channelId: null,
    quality: 'high',
    profileId: null,
    ...overrides,
  });
  const program = {
    name: 'ＮＨＫスペシャル　第１回',
    description: '大河ドラマの特集',
    genres: [{ lv1: 8 }],
  };

  it('全角と半角、大文字と小文字を区別しない', () => {
    expect(matchRules([rule('nhk')], program, 1)).toHaveLength(1);
    expect(matchRules([rule('ＮＨＫ')], program, 1)).toHaveLength(1);
    expect(matchRules([rule('第1回')], program, 1)).toHaveLength(1);
    expect(matchRules([rule(' スペシャル ')], program, 1)).toHaveLength(1);
    expect(matchRules([rule('別の番組')], program, 1)).toHaveLength(0);
  });

  it('詳しい内容（検索用の文字列）にも当たる。searchTextがあればそれを使う', () => {
    const withExtended = {
      ...program,
      searchText: 'nhkスペシャル 第1回\n大河ドラマの特集\n出演者 山田太郎',
    };
    expect(matchRules([rule('山田太郎')], program, 1)).toHaveLength(0);
    expect(matchRules([rule('山田太郎')], withExtended, 1)).toHaveLength(1);
  });

  it('空のキーワードは何にも当たらない', () => {
    expect(matchRules([rule('  ')], program, 1)).toHaveLength(0);
  });

  it('ruleConditionMatchesは有効かどうかを見ない（当たる番組の数に使う）', () => {
    expect(ruleConditionMatches(rule('nhk', { enabled: false }), program, 1)).toBe(true);
    expect(ruleConditionMatches(rule('nhk', { channelId: 2 }), program, 1)).toBe(false);
  });
});

describe('自動で残すの範囲（ルールを作った時刻より後に終わった番組）', () => {
  const rule = (createdAt?: Date): ConversionRule => ({
    priority: 1,
    enabled: true,
    matchKind: 'keyword',
    pattern: 'ガイア',
    channelId: null,
    quality: null,
    profileId: null,
    autoKeep: true,
    ...(createdAt === undefined ? {} : { createdAt }),
  });
  const program = (endAt?: Date) => ({
    name: 'ガイアの夜明け',
    description: null,
    genres: [],
    ...(endAt === undefined ? {} : { endAt }),
  });

  it('ルールを作ったあとに終わった番組は残す。前に終わった番組は残さない', () => {
    const created = jst(12);
    expect(resolveAutoKeep([rule(created)], program(jst(13)), 1)).toBe(true);
    expect(resolveAutoKeep([rule(created)], program(jst(11)), 1)).toBe(false);
  });

  it('時刻を渡さなければ絞らない', () => {
    expect(resolveAutoKeep([rule()], program(jst(1)), 1)).toBe(true);
    expect(resolveAutoKeep([rule(jst(12))], program(), 1)).toBe(true);
  });
});

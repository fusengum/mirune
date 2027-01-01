/**
 * 番組ごとのルール（quality_rules）の入力の検証と、キーワードの当て方。
 *
 * ブラウザとサーバーで同じものを使う（DBにはつながない）。
 *
 * @see docs/design/convert-rules.md
 * @module
 */
import { z } from 'zod';
import { genreMajorName } from './program-info';
import { qualityTiers } from './profiles';

/** ルールの当て方（キーワード、ジャンル） */
export const matchKinds = ['keyword', 'genre'] as const;
/** ルールの当て方 */
export type MatchKind = (typeof matchKinds)[number];

/** キーワードの最大の長さ（文字数） */
export const MAX_KEYWORD_LENGTH = 100;
/** 1つの保存に含められるルールの数（暴走した入力を拒む上限。ふだんは数件） */
export const MAX_RULES = 200;
/** 保持期間の最小（日） */
export const MIN_RETENTION_DAYS = 1;
/** 保持期間の最大（日） */
export const MAX_RETENTION_DAYS = 3650;

/**
 * キーワードの当て方を、検索（programs.search_text）にそろえる：NFKCにして小文字にする。
 * 「ＮＨＫ」と「nhk」、全角の数字と半角の数字は同じものとして当たる
 *
 * @param text キーワード
 * @returns 正規化したキーワード
 */
export function normalizeKeyword(text: string): string {
  return text.normalize('NFKC').toLowerCase().trim();
}

/** ルールの入力（画面から送る形）。idがなければ追加、あれば更新 */
export const qualityRuleInputSchema = z
  .object({
    id: z.number().int().positive().optional(),
    enabled: z.boolean(),
    matchKind: z.enum(matchKinds),
    /** キーワード、またはジャンルの大分類の番号 */
    pattern: z.string().max(MAX_KEYWORD_LENGTH * 2),
    /** 対象の局。nullなら全局 */
    channelId: z.number().int().positive().nullable(),
    /** 画質の階層。nullなら指定しない */
    quality: z.enum(qualityTiers).nullable(),
    /** 変換の設定。nullなら指定しない */
    profileId: z.number().int().positive().nullable(),
    /** 変換済みの保持期間（日）。nullなら指定しない */
    retentionDays: z.number().int().min(MIN_RETENTION_DAYS).max(MAX_RETENTION_DAYS).nullable(),
    /** 当たった番組を自動で残すか */
    autoKeep: z.boolean(),
    /** 当たった番組を変換しない（DRのみ）。変換の設定の選択肢の「変換しない」。選ぶと、画質・変換の設定・変換版の保持期間は使わない */
    skipConvert: z.boolean().default(false),
  })
  .superRefine((rule, ctx) => {
    const pattern = rule.pattern.trim();
    if (rule.matchKind === 'keyword') {
      if (pattern === '' || Array.from(pattern).length > MAX_KEYWORD_LENGTH) {
        ctx.addIssue({
          code: 'custom',
          path: ['pattern'],
          message: `キーワードは1文字以上${MAX_KEYWORD_LENGTH}文字以下で入力してください。`,
        });
      }
    } else if (!/^\d{1,2}$/u.test(pattern) || genreMajorName(Number(pattern)) === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['pattern'],
        message: 'ジャンルを選択してください。',
      });
    }
    if (
      rule.skipConvert &&
      (rule.quality !== null || rule.profileId !== null || rule.retentionDays !== null)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['skipConvert'],
        message: '変換しないルールには、画質・変換の設定・変換済みの保持期間は選択できません。',
      });
    }
    if (
      rule.quality === null &&
      rule.profileId === null &&
      rule.retentionDays === null &&
      !rule.autoKeep &&
      !rule.skipConvert
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['quality'],
        message:
          '画質、変換の設定、変換済みの保持期間、自動で残す、変換しないのどれか1つ以上を選択してください。',
      });
    }
  });
/** ルールの入力 */
export type QualityRuleInput = z.infer<typeof qualityRuleInputSchema>;

/** 局の既定の変換の設定。nullは「ジャンルで決める」 */
export const channelDefaultInputSchema = z.object({
  id: z.number().int().positive(),
  defaultProfileId: z.number().int().positive().nullable(),
});
/** 局の既定の変換の設定の入力 */
export type ChannelDefaultInput = z.infer<typeof channelDefaultInputSchema>;

/** ルールと局の既定の変換の設定を、まとめて保存する入力 */
export const rulesSaveSchema = z.object({
  rules: z.array(qualityRuleInputSchema).max(MAX_RULES),
  channelDefaults: z.array(channelDefaultInputSchema).default([]),
});
/** ルールの保存の入力 */
export type RulesSave = z.infer<typeof rulesSaveSchema>;

/**
 * 保存の形にする：キーワードは前後の空白を除き、ジャンルの番号は数字のみにする
 *
 * @param rule ルールの入力
 * @returns 整えたルールの入力
 */
export function cleanRuleInput(rule: QualityRuleInput): QualityRuleInput {
  const pattern =
    rule.matchKind === 'genre' ? String(Number(rule.pattern.trim())) : rule.pattern.trim();
  return { ...rule, pattern };
}

/**
 * 条件と局が同じかを比べるためのキー
 *
 * @param rule ルールの条件
 * @returns 同じ条件・同じ局で同じになる文字列
 */
const conditionKey = (rule: Pick<QualityRuleInput, 'matchKind' | 'pattern' | 'channelId'>) =>
  `${rule.matchKind}\u0000${rule.matchKind === 'keyword' ? normalizeKeyword(rule.pattern) : rule.pattern.trim()}\u0000${rule.channelId ?? ''}`;

/**
 * 同じ条件・同じ局のルールが2つ以上あるとき、後ろのほうの番号（0始まり）を返す。
 * 上のルールの値が先に使われ、下のルールは空いた値のみを足すため、意図した重なりかもしれない。保存は止めず、画面が注意を出す
 *
 * @param rules ルールの条件（上から順）
 * @returns 重複するルールの番号
 */
export function duplicateRuleIndexes(
  rules: readonly Pick<QualityRuleInput, 'matchKind' | 'pattern' | 'channelId'>[],
): number[] {
  const seen = new Set<string>();
  const duplicates: number[] = [];
  rules.forEach((rule, index) => {
    const key = conditionKey(rule);
    if (seen.has(key)) duplicates.push(index);
    seen.add(key);
  });
  return duplicates;
}

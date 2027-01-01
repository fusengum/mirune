/**
 * 番組ごとのルールと、局の既定の変換の設定の読み書き。
 *
 * 読み出しは画面とAPIが同じ形を使い、保存は表全体を1つのトランザクションで置き換える
 * （検証に通らなければ1行も書かない）。反映（変換待ちの決め直し）はcoordinatorが行う。
 *
 * @see docs/design/convert-rules.md
 * @module
 */
import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm';
import { type Database, channels, encodeProfiles, programs, qualityRules } from '@mirune/shared/db';
import {
  type MatchKind,
  type QualityTier,
  type RulesSave,
  cleanRuleInput,
  ruleConditionMatches,
} from '@mirune/shared/domain';

/** 番組ごとのルール1つ */
export interface SettingsRule {
  id: number;
  enabled: boolean;
  matchKind: MatchKind;
  /** 一致させる文字列 */
  pattern: string;
  /** 対象の局。すべての局ならnull */
  channelId: number | null;
  /** 変換後の画質。決めなければnull */
  quality: QualityTier | null;
  /** 使う変換の設定。ジャンルで決めるならnull */
  profileId: number | null;
  /** 残す期間（日）。既定に従うならnull */
  retentionDays: number | null;
  /** 自動で残すか */
  autoKeep: boolean;
  /** 変換しないか */
  skipConvert: boolean;
}

/** ルールの対象にする局の選択肢 */
export interface RuleChannel {
  id: number;
  name: string;
  type: 'GR' | 'BS' | 'CS';
  timeshiftEnabled: boolean;
  quality: QualityTier;
  /** 局の既定の変換の設定。nullは「ジャンルで決める」 */
  defaultProfileId: number | null;
}

/** 番組ごとのルールの画面に出す内容 */
export interface RulesSettings {
  /** 優先度の順（上のルールが先） */
  rules: SettingsRule[];
  channels: RuleChannel[];
  profiles: { id: number; name: string }[];
  /** ルールid → 直近7日の番組情報で条件に当たる本数 */
  matches: Record<number, number>;
}

const MATCH_WINDOW_DAYS = 7;

/**
 * 番組ごとのルールと、局の既定の変換の設定を読む。
 *
 * @param db - DBの接続
 * @param now - 現在の時刻。条件に当たる本数を数える期間の終わり
 * @returns 画面に出す内容
 */
export async function loadRulesSettings(
  db: Database,
  now: Date = new Date(),
): Promise<RulesSettings> {
  const [ruleRows, channelRows, profileRows] = await Promise.all([
    db.select().from(qualityRules).orderBy(asc(qualityRules.priority), asc(qualityRules.id)),
    db.select().from(channels).orderBy(asc(channels.sortOrder), asc(channels.id)),
    db
      .select({ id: encodeProfiles.id, name: encodeProfiles.name })
      .from(encodeProfiles)
      .orderBy(asc(encodeProfiles.sortOrder), asc(encodeProfiles.id)),
  ]);
  const rules: SettingsRule[] = ruleRows.map((row) => ({
    id: row.id,
    enabled: row.enabled,
    matchKind: row.matchKind,
    pattern: row.pattern,
    channelId: row.channelId,
    quality: row.quality,
    profileId: row.profileId,
    retentionDays: row.retentionDays,
    autoKeep: row.autoKeep,
    skipConvert: row.skipConvert,
  }));
  // ルールが指す局は、全録をやめていても選択肢に残す
  const referenced = new Set(
    rules.flatMap((rule) => (rule.channelId === null ? [] : [rule.channelId])),
  );
  const channelList: RuleChannel[] = channelRows
    .filter(
      (row) => row.timeshiftEnabled || referenced.has(row.id) || row.defaultProfileId !== null,
    )
    .map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      timeshiftEnabled: row.timeshiftEnabled,
      quality: row.quality,
      defaultProfileId: row.defaultProfileId,
    }));
  return {
    rules,
    channels: channelList,
    profiles: profileRows,
    matches: await countMatches(db, rules, now),
  };
}

/**
 * 直近7日に終わった番組（全録する局）のうち、各ルールの条件に当たる本数を数える。ルールが0件なら読まない。
 *
 * @param db - DBの接続
 * @param rules - ルール
 * @param now - 現在の時刻
 * @returns ルールのidごとの本数
 */
async function countMatches(
  db: Database,
  rules: readonly SettingsRule[],
  now: Date,
): Promise<Record<number, number>> {
  if (rules.length === 0) return {};
  const since = new Date(now.getTime() - MATCH_WINDOW_DAYS * 86_400_000);
  const rows = await db
    .select({
      channelId: programs.channelId,
      name: programs.name,
      description: programs.description,
      genres: programs.genres,
      searchText: programs.searchText,
    })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(
      and(
        eq(channels.timeshiftEnabled, true),
        gte(programs.endAt, since),
        lte(programs.endAt, now),
      ),
    );
  const counts: Record<number, number> = {};
  for (const rule of rules) counts[rule.id] = 0;
  for (const row of rows) {
    const program = {
      name: row.name,
      description: row.description,
      genres: lv1List(row.genres),
      searchText: row.searchText,
    };
    for (const rule of rules) {
      if (ruleConditionMatches(rule, program, row.channelId))
        counts[rule.id] = (counts[rule.id] ?? 0) + 1;
    }
  }
  return counts;
}

/**
 * 番組のジャンル（保存してある形のまま）から、大分類の番号の一覧を取り出す。
 *
 * @param value - `programs.genres`の値
 * @returns 大分類の番号の一覧。形が違えば空
 */
function lv1List(value: unknown): { lv1: number }[] {
  if (!Array.isArray(value)) return [];
  return (value as unknown[]).flatMap((item) => {
    const lv1 = (item as { lv1?: unknown } | null)?.lv1;
    return typeof lv1 === 'number' && Number.isInteger(lv1) ? [{ lv1 }] : [];
  });
}

/** ルールの保存の結果 */
export type RulesSaveResult = { ok: true } | { ok: false; error: 'invalid'; issues: string[] };

/**
 * 保存：表全体を置き換える。並びが優先度（10刻み）。idのあるものは更新、idのないものは追加、入力にないものは削除。
 * 自動で残すを新しく付けた（またはその条件を変えた）ルールは、作成時刻を今にする
 * （自動で残すは、この時刻より後に放送が終わった番組のみに効く）。
 * 局・変換の設定・ルールのidが実在しなければ1行も書かない
 *
 * @param db - DBの接続
 * @param input - 保存するルールと、局の既定の変換の設定
 * @param now - 現在の時刻。「自動で残す」を付けたルールの作成時刻にする
 * @returns 結果。検証に通らなければ理由
 */
export async function saveRulesSettings(
  db: Database,
  input: RulesSave,
  now: Date = new Date(),
): Promise<RulesSaveResult> {
  return db.transaction(async (tx) => {
    const [existing, channelRows, profileRows] = await Promise.all([
      tx.select().from(qualityRules).for('update'),
      tx.select({ id: channels.id }).from(channels),
      tx.select({ id: encodeProfiles.id }).from(encodeProfiles),
    ]);
    const issues: string[] = [];
    const channelIds = new Set(channelRows.map((row) => row.id));
    const profileIds = new Set(profileRows.map((row) => row.id));
    const byId = new Map(existing.map((row) => [row.id, row]));
    const seen = new Set<number>();

    input.rules.forEach((rule, index) => {
      const label = `ルール${index + 1}`;
      if (rule.id !== undefined) {
        if (!byId.has(rule.id) || seen.has(rule.id)) issues.push(`${label}：見つかりません。`);
        seen.add(rule.id);
      }
      if (rule.channelId !== null && !channelIds.has(rule.channelId)) {
        issues.push(`${label}：局が見つかりません。`);
      }
      if (rule.profileId !== null && !profileIds.has(rule.profileId)) {
        issues.push(`${label}：変換の設定が見つかりません。`);
      }
    });
    const defaultIds = new Set<number>();
    for (const entry of input.channelDefaults) {
      if (!channelIds.has(entry.id) || defaultIds.has(entry.id)) {
        issues.push('局の変換の設定：局が見つかりません。');
      }
      defaultIds.add(entry.id);
      if (entry.defaultProfileId !== null && !profileIds.has(entry.defaultProfileId)) {
        issues.push('局の変換の設定：変換の設定が見つかりません。');
      }
    }
    if (issues.length > 0) return { ok: false, error: 'invalid', issues } as const;

    const keep = new Set(input.rules.flatMap((rule) => (rule.id === undefined ? [] : [rule.id])));
    const removed = existing.filter((row) => !keep.has(row.id)).map((row) => row.id);
    if (removed.length > 0) await tx.delete(qualityRules).where(inArray(qualityRules.id, removed));

    for (const [index, raw] of input.rules.entries()) {
      const rule = cleanRuleInput(raw);
      const values = {
        priority: (index + 1) * 10,
        enabled: rule.enabled,
        matchKind: rule.matchKind,
        pattern: rule.pattern,
        channelId: rule.channelId,
        quality: rule.quality,
        profileId: rule.profileId,
        retentionDays: rule.retentionDays,
        autoKeep: rule.autoKeep,
        skipConvert: rule.skipConvert,
      };
      const before = rule.id === undefined ? undefined : byId.get(rule.id);
      if (before === undefined) {
        await tx.insert(qualityRules).values({ ...values, createdAt: now });
        continue;
      }
      const conditionChanged =
        before.matchKind !== rule.matchKind ||
        before.pattern !== rule.pattern ||
        before.channelId !== rule.channelId;
      const restartKeep = rule.autoKeep && (!before.autoKeep || conditionChanged);
      await tx
        .update(qualityRules)
        .set({ ...values, ...(restartKeep ? { createdAt: now } : {}) })
        .where(eq(qualityRules.id, before.id));
    }

    for (const entry of input.channelDefaults) {
      await tx
        .update(channels)
        .set({ defaultProfileId: entry.defaultProfileId })
        .where(eq(channels.id, entry.id));
    }
    return { ok: true } as const;
  });
}

/**
 * 「残す」のルールの適用（自動で残す、毎回残す）と、ルール照合に使う共通の部品。
 *
 * retentionの判定の前に、取りこぼした「残す」を拾うために呼ぶ。DBの`keeps`・`keep_owners`に書き込み、
 * `programs`・`program_media`・`quality_rules`・`series_rules`を読む。
 *
 * @see docs/design/users.md §6
 * @see docs/design/users.md §7
 * @module
 */
import { and, asc, eq, gte, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type Database,
  insertKeep as insertKeepWithCopy,
  keeps,
  programMedia,
  programs,
  qualityRules,
  seriesRules,
} from '@mirune/shared/db';
import { resolveAutoKeep } from '@mirune/shared/domain';
import type { Deps } from './deps';

/** 番組のジャンルのうち、ルールとプロファイルの照合に使う大分類（`lv1`）だけを読むスキーマ。読めなければ空配列 */
const genresSchema = z.array(z.object({ lv1: z.number().int() }).loose()).catch([]);

/**
 * 番組のジャンル（JSON）から、照合に使う大分類だけを取り出す。
 *
 * @param value `programs.genres`の値
 * @returns 大分類の配列。読めなければ空配列
 */
export const programGenres = (value: unknown) => genresSchema.parse(value);

/** トランザクションの型 */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * 有効なルールを読む（優先度の順は照合の側で付ける）。
 *
 * @param db DB、またはトランザクション
 * @returns 有効な`quality_rules`の行（優先度、IDの昇順）
 */
export const loadEnabledRules = (db: Database | Tx) =>
  db
    .select()
    .from(qualityRules)
    .where(eq(qualityRules.enabled, true))
    .orderBy(asc(qualityRules.priority), asc(qualityRules.id));

/**
 * 残す。`userId`の持ち主の行（NULLは共通）を足す。すでにその持ち主で残していれば何もしない。
 * 残した番組は放送画質も残すので、コピーの状態も決める。
 *
 * @param db DB、またはトランザクション
 * @param programId 残す番組のID
 * @param userId 持ち主のユーザーID。`null`はこのMirune共通
 * @returns 持ち主の行を足したら`true`
 */
export async function insertKeep(
  db: Database | Tx,
  programId: number,
  userId: number | null,
): Promise<boolean> {
  return (await insertKeepWithCopy(db, { programId, userId })).ownerAdded;
}

/**
 * 変換が終わっていて残していない番組のうち、「自動で残す」のルールに当たるものを残す。
 * 登録（registry）の時点で反映するが、そのとき利用者がまだいなかったなどで取りこぼしたものを、
 * 自動削除の判定の前に拾う（取りこぼしは、残すべき番組が削除されることになるため）。
 * ルールを作った（自動で残すを付けた）時刻より前に放送が終わった番組には効かせない（`resolveAutoKeep`）。
 *
 * @param deps DBとログ
 * @returns 残した番組の数
 */
export async function applyAutoKeeps(deps: Pick<Deps, 'db' | 'log'>): Promise<number> {
  const { db, log } = deps;
  const rules = (await loadEnabledRules(db)).filter((rule) => rule.autoKeep);
  if (rules.length === 0) return 0;

  const rows = await autoKeepCandidates(db, rules);
  let created = 0;
  for (const row of rows) {
    const program = {
      name: row.name,
      description: row.description,
      genres: programGenres(row.genres),
      searchText: row.searchText,
      endAt: row.endAt,
    };
    if (!resolveAutoKeep(rules, program, row.channelId)) continue;
    // 番組ごとのルールはこのMiruneで共通なので、残した人はなし（NULL＝共通。docs/design/users.md §6）
    if (await insertKeep(db, row.id, null)) created += 1;
  }
  if (created > 0) log.info({ created }, '自動保存のルールに当たる番組を保存した');
  return created;
}

/**
 * 「自動で残す」のルールを照合する、変換が終わっていて残していない番組。
 * どのルールを作った時刻より前に終わった番組も当たらないので（`resolveAutoKeep`）、読み込まない。
 *
 * @param db DB
 * @param rules 「自動で残す」のルール。作成時刻の最も早いものより前に終わった番組は読み込まない
 * @returns 候補の番組（照合に使う列のみ）
 */
export async function autoKeepCandidates(db: Database, rules: readonly { createdAt: Date }[]) {
  const endedSince = new Date(Math.min(...rules.map((rule) => rule.createdAt.getTime())));
  return db
    .selectDistinct({
      id: programs.id,
      channelId: programs.channelId,
      name: programs.name,
      description: programs.description,
      genres: programs.genres,
      searchText: programs.searchText,
      endAt: programs.endAt,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .leftJoin(keeps, eq(keeps.programId, programs.id))
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        eq(programMedia.status, 'ready'),
        isNull(programMedia.deletedAt),
        isNull(keeps.programId),
        gte(programs.endAt, endedSince),
      ),
    );
}

/**
 * 「毎回残す」を付けたシリーズの新しい回のうち、変換が終わっていて、付けた人がまだ残していないものを、人ごとに残す
 * （持ち主の行を足す。すでにほかの人が残していても、その人の行は足す。docs/design/users.md §7）。
 * 登録（registry）の時点で残すが、登録のあとにシリーズが判定された（番組情報の取り込みが録画より遅れた）などで
 * 取りこぼしたものを、自動削除の判定の前に拾う。付けた時刻より前に終わった回は対象にしない（人ごとの付けた時刻。
 * 付ける前の回まで残すと、利用者が思っていない量が残るため）。残すとDR（放送画質）も残す流れ（keep-copy）に乗る。
 *
 * @param deps DBとログ
 * @returns 足した持ち主の行の数
 */
export async function applyAlwaysKeeps(deps: Pick<Deps, 'db' | 'log'>): Promise<number> {
  const { db, log } = deps;
  const rows = await db
    .selectDistinct({ id: programs.id, userId: seriesRules.userId })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(
      seriesRules,
      and(eq(seriesRules.seriesId, programs.seriesId), eq(seriesRules.alwaysKeep, true)),
    )
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        eq(programMedia.status, 'ready'),
        isNull(programMedia.deletedAt),
        gte(programs.endAt, seriesRules.createdAt),
        sql`not exists (select 1 from keep_owners o
          where o.program_id = ${programs.id} and o.user_id = ${seriesRules.userId})`,
      ),
    )
    .orderBy(asc(programs.id), asc(seriesRules.userId));

  let created = 0;
  for (const row of rows) {
    if (await insertKeep(db, row.id, row.userId)) created += 1;
  }
  if (created > 0) log.info({ created }, '「毎回残す」のシリーズの新しい回を残した');
  return created;
}

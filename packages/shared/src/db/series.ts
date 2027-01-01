/**
 * シリーズの判定の保存。
 *
 * 判定そのものは`domain/series.ts`（副作用なし）にある。ここは、同じ局のすでにあるシリーズを読み、判定して、
 * シリーズの行を作り、番組に結びつける。番組情報の取り込み（worker）が番組を入れるときと、毎回残すを付けるとき（web）、
 * 取りこぼしの拾い直し（worker）が使う。
 *
 * @see docs/design/search.md §2.4.1
 * @module
 */
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  type RegroupPlan,
  type SeriesBasisKind,
  type SlotCandidate,
  judgeSeries,
  normalizeSeriesName,
  planSeriesRegroup,
  weekdayBit,
} from '../domain/series';
import type { Database } from './client';
import type { Queryable } from './keep-copy';
import { isUnnamedProgram } from '../domain/program-name';
import { programs, reservationRules, reservations, series, seriesRules } from './schema';

/** 判定の入力になる番組の列 */
export interface SeriesSubject {
  /** 番組のid */
  id: number;
  /** 局のid */
  channelId: number;
  /** 番組の名前 */
  name: string;
  /** 番組の開始の時刻 */
  startAt: Date;
  /** 放送の番組情報（EIT）のシリーズの情報。ないときはnull */
  eitSeries: unknown;
}

/** 番組1つの判定の結果 */
export interface SeriesAssignment {
  /** シリーズを持たない（none）ならnull */
  seriesId: number | null;
  /** 判定の根拠の種類 */
  basis: SeriesBasisKind;
}

const CHUNK = 500;

/**
 * 番組の一覧のシリーズを判定して、必要なシリーズの行を作る。番組の行は変えない（結果を返すだけ）。
 * 同じ局の番組だけを渡す。判定の相手は、DBにあるシリーズと、この呼び出しの中で先に作ったシリーズ。
 * 番組は開始が早い順に処理するので、同じ入力なら同じシリーズに分かれる。
 *
 * @param db 書き込み先のDB
 * @param channelId 局のid
 * @param subjects 判定する番組
 * @returns 番組のidごとの判定の結果
 * @throws シリーズの行を作れなかったとき
 */
export async function resolveSeries(
  db: Queryable,
  channelId: number,
  subjects: readonly SeriesSubject[],
): Promise<Map<number, SeriesAssignment>> {
  const result = new Map<number, SeriesAssignment>();
  if (subjects.length === 0) return result;
  const ordered = [...subjects].sort(
    (a, b) => a.startAt.getTime() - b.startAt.getTime() || a.id - b.id,
  );

  // 1回目：判定して、突き合わせの相手をDBから読む
  const firstPass = ordered.map((subject) => ({
    subject,
    judgement: judgeSeries({ ...subject, channelId }, []),
  }));
  const names = [
    ...new Set(
      firstPass.flatMap(({ judgement }) =>
        judgement.basis === 'title_slot' ? [judgement.normName] : [],
      ),
    ),
  ];
  const candidates: SlotCandidate[] = [];
  for (let i = 0; i < names.length; i += CHUNK) {
    const rows = await db
      .select({
        id: series.id,
        normName: series.normName,
        weekday: series.weekday,
        weekdays: series.weekdays,
        slotMinute: series.slotMinute,
      })
      .from(series)
      .where(
        and(
          eq(series.channelId, channelId),
          eq(series.basis, 'title_slot'),
          inArray(series.normName, names.slice(i, i + CHUNK)),
        ),
      );
    for (const row of rows) {
      if (row.normName !== null && row.weekday !== null && row.slotMinute !== null) {
        candidates.push({
          id: row.id,
          normName: row.normName,
          weekday: row.weekday,
          weekdays: row.weekdays ?? weekdayBit(row.weekday),
          slotMinute: row.slotMinute,
        });
      }
    }
  }
  // 突き合わせたシリーズに、新しく見た曜日を足す（帯番組は曜日が増えていく）
  const widened = new Map<number, number>();

  // 2回目：候補を使って判定し、足りないシリーズを作る
  const keyToId = new Map<string, number>();
  for (const { subject } of firstPass) {
    const judgement = judgeSeries({ ...subject, channelId }, candidates);
    if (judgement.basis === 'none') {
      result.set(subject.id, { seriesId: null, basis: 'none' });
      continue;
    }
    if (judgement.basis === 'title_slot' && judgement.matchId !== null) {
      result.set(subject.id, { seriesId: judgement.matchId, basis: 'title_slot' });
      const matched = candidates.find((c) => c.id === judgement.matchId);
      const bit = weekdayBit(judgement.weekday);
      if (matched !== undefined && ((matched.weekdays ?? 0) & bit) === 0) {
        matched.weekdays = (matched.weekdays ?? 0) | bit;
        widened.set(matched.id, (widened.get(matched.id) ?? 0) | bit);
      }
      continue;
    }
    let id = keyToId.get(judgement.key);
    if (id === undefined) {
      const [row] = await db
        .insert(series)
        .values({
          key: judgement.key,
          name: judgement.name,
          channelId,
          basis: judgement.basis,
          ...(judgement.basis === 'title_slot'
            ? {
                normName: judgement.normName,
                weekday: judgement.weekday,
                weekdays: weekdayBit(judgement.weekday),
                slotMinute: judgement.slotMinute,
              }
            : {}),
        })
        .onConflictDoUpdate({
          target: series.key,
          // 放送の番組情報のシリーズは、最新の名前にする。番組名の判定は最初の名前のまま
          set: judgement.basis === 'eit_series' ? { name: judgement.name } : { key: series.key },
        })
        .returning({ id: series.id });
      if (row === undefined) throw new Error(`シリーズを作れなかった: ${judgement.key}`);
      id = row.id;
      keyToId.set(judgement.key, id);
      // 同じ呼び出しの中の、あとの番組が突き合わせられるようにする
      if (judgement.basis === 'title_slot') {
        candidates.push({
          id,
          normName: judgement.normName,
          weekday: judgement.weekday,
          weekdays: weekdayBit(judgement.weekday),
          slotMinute: judgement.slotMinute,
        });
      }
    }
    result.set(subject.id, { seriesId: id, basis: judgement.basis });
  }
  for (const [id, bits] of widened) {
    await db
      .update(series)
      .set({ weekdays: sql`coalesce(${series.weekdays}, 1 << ${series.weekday}) | ${bits}` })
      .where(eq(series.id, id));
  }
  return result;
}

/**
 * 判定した結果を番組の行に書く。まとめて1回の更新にする。
 *
 * @param db 書き込み先のDB
 * @param assignments 番組のidごとの判定の結果
 */
async function writeAssignments(
  db: Queryable,
  assignments: ReadonlyMap<number, SeriesAssignment>,
): Promise<void> {
  const entries = [...assignments];
  for (let i = 0; i < entries.length; i += CHUNK) {
    const values = entries
      .slice(i, i + CHUNK)
      .map(([id, a]) => sql`(${id}::bigint, ${a.seriesId}::bigint, ${a.basis}::text)`);
    await db.execute(sql`
      update programs p
      set series_id = v.series_id, series_basis = v.basis
      from (values ${sql.join(values, sql`, `)}) as v(id, series_id, basis)
      where p.id = v.id
    `);
  }
}

const SUBJECT_COLUMNS = {
  id: programs.id,
  channelId: programs.channelId,
  name: programs.name,
  startAt: programs.startAt,
  eitSeries: programs.eitSeries,
} as const;

/**
 * まだ判定していない番組（series_basisがnull）を判定して書く。録画の突き合わせが作った番組、
 * シリーズを判定せずに取り込んである番組、取り込みで判定できなかった番組を拾う。書いた数を返す。
 * 局ごとに分けて処理する（突き合わせの相手は同じ局のシリーズだけ）。
 *
 * @param db 書き込み先のDB
 * @param limit 1回に処理する番組の数の上限。省略時は2000
 * @returns 判定して書いた番組の数
 */
export async function backfillSeries(db: Queryable, limit = 2000): Promise<number> {
  const rows = await db
    .select(SUBJECT_COLUMNS)
    .from(programs)
    .where(isNull(programs.seriesBasis))
    .orderBy(asc(programs.channelId), asc(programs.startAt), asc(programs.id))
    .limit(limit);
  if (rows.length === 0) return 0;
  const byChannel = new Map<number, SeriesSubject[]>();
  for (const row of rows)
    byChannel.set(row.channelId, [...(byChannel.get(row.channelId) ?? []), row]);
  for (const [channelId, subjects] of byChannel) {
    await writeAssignments(db, await resolveSeries(db, channelId, subjects));
  }
  return rows.length;
}

/** 番組のシリーズ */
export interface ProgramSeries {
  /** シリーズのid */
  id: number;
  /** シリーズの名前 */
  name: string;
  /** 判定の根拠の種類 */
  basis: Exclude<SeriesBasisKind, 'none'>;
  /** 局のid */
  channelId: number;
  /** そのシリーズで放送を見た曜日（曜日ごとに1ビット）。番組名で判定したシリーズのみ */
  weekdays: number | null;
  /** 放送の時刻の枠（0時からの分）。番組名で判定したシリーズのみ */
  slotMinute: number | null;
}

/**
 * 番組のシリーズを返す。まだ判定していなければ、いま判定して書く。シリーズを持たない番組（番組名がない）はnull。
 * 毎回残すを付けるときと、登録時のシリーズの結びつけが使う。
 *
 * @param db 書き込み先のDB
 * @param programId 番組のid
 * @returns 番組のシリーズ。番組がない、またはシリーズを持たなければnull
 */
export async function ensureProgramSeries(
  db: Queryable,
  programId: number,
): Promise<ProgramSeries | null> {
  const [program] = await db
    .select({ ...SUBJECT_COLUMNS, seriesId: programs.seriesId, seriesBasis: programs.seriesBasis })
    .from(programs)
    .where(eq(programs.id, programId));
  if (program === undefined) return null;

  let seriesId = program.seriesId;
  if (program.seriesBasis === null || (seriesId === null && program.seriesBasis !== 'none')) {
    const assignments = await resolveSeries(db, program.channelId, [program]);
    await writeAssignments(db, assignments);
    seriesId = assignments.get(program.id)?.seriesId ?? null;
  }
  if (seriesId === null) return null;

  const [row] = await db
    .select({
      id: series.id,
      name: series.name,
      basis: series.basis,
      channelId: series.channelId,
      weekdays: sql<number | null>`coalesce(${series.weekdays}, 1 << ${series.weekday})`,
      slotMinute: series.slotMinute,
    })
    .from(series)
    .where(eq(series.id, seriesId));
  return row ?? null;
}

/**
 * 人ごとの「毎回残す」を付ける。すでに付いていれば何もしない。
 *
 * @param db 書き込み先のDB
 * @param input 対象のシリーズのidとユーザーのid
 * @returns 付けたらtrue
 */
export async function setAlwaysKeep(
  db: Queryable,
  input: { seriesId: number; userId: number },
): Promise<boolean> {
  const inserted = await db
    .insert(seriesRules)
    .values({ ...input, alwaysKeep: true })
    .onConflictDoUpdate({
      target: [seriesRules.seriesId, seriesRules.userId],
      set: { alwaysKeep: true },
      setWhere: eq(seriesRules.alwaysKeep, false),
    })
    .returning({ seriesId: seriesRules.seriesId });
  return inserted.length > 0;
}

/**
 * 「毎回残す」を外す。残した番組は、そのまま残る。
 *
 * @param db 書き込み先のDB
 * @param input 対象のシリーズのidとユーザーのid
 * @returns 外したらtrue、付いていなければfalse
 */
export async function clearAlwaysKeep(
  db: Queryable,
  input: { seriesId: number; userId: number },
): Promise<boolean> {
  const removed = await db
    .delete(seriesRules)
    .where(and(eq(seriesRules.seriesId, input.seriesId), eq(seriesRules.userId, input.userId)))
    .returning({ seriesId: seriesRules.seriesId });
  return removed.length > 0;
}

/** {@link regroupSeries}の結果。数はすべて件数 */
export interface RegroupResult {
  /** まとめて消えたシリーズの数 */
  removed: number;
  /** 名前・判定キーを直したシリーズの数（まとめ先を含む） */
  renamed: number;
  /** まとめで付け替えた番組の数 */
  programs: number;
  /** まとめで「毎回残す」を寄せた（重なって1つにした分を含む）数 */
  keepRules: number;
  /** まとめで毎回予約の規則を寄せた（重なって1つにした分を含む）数 */
  reservationRules: number;
  /** 毎回予約の規則が重なり、設定（有効・優先度・自動で残す）が違ったために片方を捨てた数（まとめと分けの合計） */
  reservationRuleConflicts: number;
  /** 分け直しで、別のシリーズに移した番組の数 */
  splitPrograms: number;
  /** 分け直しで、分け先にコピーした「毎回残す」の数 */
  copiedKeepRules: number;
  /** 分け直しで、分け先にコピーした毎回予約の規則の数 */
  copiedReservationRules: number;
  /** 分け直しで、番組がなくなって消えた元のシリーズの数 */
  emptied: number;
}

/**
 * 毎回予約の規則を1つにする。有効なもの、同じなら古いもの（idの小さいほう）を残し、予約の履歴は残す規則に付け替える。
 *
 * @param tx 書き込み先のトランザクション
 * @param plan まとめの計画
 * @param result 数を足していく結果
 */
async function mergeReservationRules(
  tx: Queryable,
  plan: RegroupPlan,
  result: RegroupResult,
): Promise<void> {
  const rules = await tx
    .select()
    .from(reservationRules)
    .where(
      and(
        eq(reservationRules.kind, 'series'),
        inArray(reservationRules.seriesId, [plan.survivorId, ...plan.loserIds]),
      ),
    )
    .orderBy(asc(reservationRules.id));
  const keeper = rules.find((r) => r.enabled) ?? rules[0];
  if (keeper === undefined) return;
  for (const rule of rules) {
    if (rule.id === keeper.id) continue;
    if (
      rule.enabled !== keeper.enabled ||
      rule.priority !== keeper.priority ||
      rule.keepAfter !== keeper.keepAfter
    )
      result.reservationRuleConflicts += 1;
    await tx
      .update(reservations)
      .set({ ruleId: keeper.id })
      .where(eq(reservations.ruleId, rule.id));
    await tx.delete(reservationRules).where(eq(reservationRules.id, rule.id));
  }
  if (keeper.seriesId !== plan.survivorId) {
    await tx
      .update(reservationRules)
      .set({ seriesId: plan.survivorId })
      .where(eq(reservationRules.id, keeper.id));
  }
  result.reservationRules += rules.length;
}

/**
 * 名前の決まりでシリーズをまとめる。計画は`planSeriesRegroup`が立てる。
 *
 * @param tx 書き込み先のトランザクション
 * @param result 数を足していく結果
 */
async function mergeSeriesByName(tx: Queryable, result: RegroupResult): Promise<void> {
  const rows = await tx
    .select({
      id: series.id,
      channelId: series.channelId,
      name: series.name,
      normName: series.normName,
      weekday: series.weekday,
      weekdays: series.weekdays,
      slotMinute: series.slotMinute,
    })
    .from(series)
    .where(eq(series.basis, 'title_slot'));
  const plans = planSeriesRegroup(
    rows.flatMap((r) =>
      r.weekday === null || r.slotMinute === null
        ? []
        : [{ ...r, weekday: r.weekday, slotMinute: r.slotMinute }],
    ),
  );
  for (const plan of plans) {
    result.renamed += 1;
    result.removed += plan.loserIds.length;
    const { survivorId, loserIds } = plan;
    if (loserIds.length > 0) {
      const moved = await tx
        .update(programs)
        .set({ seriesId: survivorId })
        .where(inArray(programs.seriesId, loserIds))
        .returning({ id: programs.id });
      result.programs += moved.length;
      // 人ごとに、どれかが付いていれば寄せ先も付いた状態にする
      const kept = await tx.execute(sql`
        insert into series_rules (series_id, user_id, always_keep)
        select ${survivorId}, user_id, bool_or(always_keep)
        from series_rules where series_id in (${sql.join(
          loserIds.map((id) => sql`${id}`),
          sql`, `,
        )})
        group by user_id
        on conflict (series_id, user_id)
        do update set always_keep = series_rules.always_keep or excluded.always_keep, updated_at = now()
        returning series_id
      `);
      result.keepRules += kept.length;
      await mergeReservationRules(tx, plan, result);
      // 残りの行（series_rulesの古い行）は、シリーズを消すときに連鎖して消える
      await tx.delete(series).where(inArray(series.id, loserIds));
    }
    await tx
      .update(series)
      .set({ key: plan.key, name: plan.name, normName: plan.normName, weekdays: plan.weekdays })
      .where(eq(series.id, survivorId));
  }
}

/**
 * 分け直す。title_slotのシリーズの番組のうち、新しい決まりの正規化名がシリーズの正規化名と違うものを、
 * 同じ局・正規化名・時刻の近いシリーズへ移す（なければ新しく作る。判定は{@link resolveSeries}と同じ）。
 * 分け先には、元のシリーズの「毎回残す」と毎回予約の規則をコピーする（今まで残していた・予約していた番組が対象から外れないように）。
 * 分け先がすでに毎回予約の規則を持つとき（一意の索引）は、その規則を残し、元の規則が有効で分け先が無効なときだけ、
 * 元の設定（有効・優先度・自動で残す）を分け先にコピーする。設定が違えば競合として数える。
 * 番組がなくなった元のシリーズは消す（規則はコピー済み。元の規則から作った予約は、その番組のシリーズの規則に付け替える）。
 *
 * @param tx 書き込み先のトランザクション
 * @param result 数を足していく結果
 */
async function splitSeriesByName(tx: Queryable, result: RegroupResult): Promise<void> {
  const rows = await tx
    .select({
      id: programs.id,
      channelId: programs.channelId,
      name: programs.name,
      startAt: programs.startAt,
      seriesId: programs.seriesId,
      seriesNorm: series.normName,
    })
    .from(programs)
    .innerJoin(series, eq(programs.seriesId, series.id))
    .where(and(eq(series.basis, 'title_slot'), eq(programs.seriesBasis, 'title_slot')));
  const wrong = rows.filter((r) => {
    if (isUnnamedProgram(r.name)) return false;
    const norm = normalizeSeriesName(r.name);
    return norm !== '' && norm !== r.seriesNorm;
  });
  if (wrong.length === 0) return;

  const byChannel = new Map<number, typeof wrong>();
  for (const row of wrong)
    byChannel.set(row.channelId, [...(byChannel.get(row.channelId) ?? []), row]);
  // 元のシリーズ → 分け先のシリーズの集まり
  const targets = new Map<number, Set<number>>();
  const assignments = new Map<number, SeriesAssignment>();
  for (const [channelId, list] of byChannel) {
    // 放送のシリーズは見ない（元がtitle_slotなので、番組名だけで判定し直す）
    const resolved = await resolveSeries(
      tx,
      channelId,
      list.map((r) => ({ id: r.id, channelId, name: r.name, startAt: r.startAt, eitSeries: null })),
    );
    for (const row of list) {
      const to = resolved.get(row.id)?.seriesId ?? null;
      if (to === null || row.seriesId === null || to === row.seriesId) continue;
      assignments.set(row.id, { seriesId: to, basis: 'title_slot' });
      targets.set(row.seriesId, (targets.get(row.seriesId) ?? new Set()).add(to));
    }
  }
  await writeAssignments(tx, assignments);
  result.splitPrograms += assignments.size;

  for (const [from, tos] of targets) {
    const toIds = [...tos];
    const keeps = await tx.select().from(seriesRules).where(eq(seriesRules.seriesId, from));
    for (const keep of keeps) {
      for (const to of toIds) {
        const done = await tx
          .insert(seriesRules)
          .values({ seriesId: to, userId: keep.userId, alwaysKeep: keep.alwaysKeep })
          .onConflictDoUpdate({
            target: [seriesRules.seriesId, seriesRules.userId],
            set: { alwaysKeep: true },
            setWhere: sql`${keep.alwaysKeep} and not ${seriesRules.alwaysKeep}`,
          })
          .returning({ seriesId: seriesRules.seriesId });
        result.copiedKeepRules += done.length;
      }
    }
    const [rule] = await tx
      .select()
      .from(reservationRules)
      .where(and(eq(reservationRules.kind, 'series'), eq(reservationRules.seriesId, from)));
    if (rule === undefined) continue;
    for (const to of toIds) {
      const [existing] = await tx
        .select()
        .from(reservationRules)
        .where(and(eq(reservationRules.kind, 'series'), eq(reservationRules.seriesId, to)));
      if (existing === undefined) {
        await tx.insert(reservationRules).values({
          kind: 'series',
          seriesId: to,
          createdBy: rule.createdBy,
          keepAfter: rule.keepAfter,
          priority: rule.priority,
          enabled: rule.enabled,
          // 作った時刻より前の番組は対象にしないので、元の規則の時刻を引き継ぐ
          createdAt: rule.createdAt,
        });
        result.copiedReservationRules += 1;
        continue;
      }
      if (
        existing.enabled !== rule.enabled ||
        existing.priority !== rule.priority ||
        existing.keepAfter !== rule.keepAfter
      ) {
        result.reservationRuleConflicts += 1;
        if (rule.enabled && !existing.enabled) {
          await tx
            .update(reservationRules)
            .set({ enabled: true, priority: rule.priority, keepAfter: rule.keepAfter })
            .where(eq(reservationRules.id, existing.id));
        }
      }
    }
    // 元の規則から作った予約は、その番組が今いるシリーズの規則に付け替える
    await tx.execute(sql`
      update reservations r set rule_id = rr.id
      from programs p, reservation_rules rr
      where r.rule_id = ${rule.id} and p.id = r.program_id
        and rr.kind = 'series' and rr.series_id = p.series_id and rr.id <> ${rule.id}
    `);
  }

  // 番組がなくなった元のシリーズは消す（規則は連鎖して消える）
  const gone = [...targets.keys()];
  for (let i = 0; i < gone.length; i += CHUNK) {
    const empty = await tx.execute<{ id: string }>(sql`
      delete from series s
      where s.id in (${sql.join(
        gone.slice(i, i + CHUNK).map((id) => sql`${id}`),
        sql`, `,
      )})
        and not exists (select 1 from programs p where p.series_id = s.id)
      returning s.id
    `);
    result.emptied += empty.length;
  }
}

/** `--dry-run`のために、書いたものをすべて巻き戻す例外 */
class DryRunRollback extends Error {
  constructor(readonly result: RegroupResult) {
    super('dry-run');
  }
}

/**
 * 番組名の判定の決まりを変えたあとの、既存のシリーズの直し。
 * title_slotのシリーズだけを対象にし（eit_seriesは触らない）、次の順に直す。
 *   1. 名前の決まりでまとめる：新しい決まりで同じになる（同じ局・同じ名前・時刻が近い）ものを1つにする。
 *   2. 分け直す：番組の名前が新しい決まりでシリーズの名前と違うものを、別のシリーズに移す（毎回残す・毎回予約はコピーする）。
 *   3. もう一度まとめる：分けた先と、もとからある同じ名前のシリーズを1つにする。
 * まとめるとき、消えるシリーズを指す番組、毎回残す（人ごとに、1つでも付いていれば付けたまま）、毎回予約の規則（重なったら
 * 有効なもの、同じなら古いほう）を、残すシリーズに移す。全体を1つのトランザクションにする。何度流しても、2回目からは何も変えない。
 * dryRunなら、同じ処理を最後まで流してから巻き戻す（まとめと分けが連鎖する分まで、本番と同じ数になる）。
 *
 * @see docs/design/search.md §2.4.1
 * @param db 書き込み先のDB
 * @param options `dryRun`がtrueなら、数えるだけで書き込みを残さない
 * @returns 直した数
 */
export async function regroupSeries(
  db: Database,
  options: { dryRun?: boolean } = {},
): Promise<RegroupResult> {
  const result: RegroupResult = {
    removed: 0,
    renamed: 0,
    programs: 0,
    keepRules: 0,
    reservationRules: 0,
    reservationRuleConflicts: 0,
    splitPrograms: 0,
    copiedKeepRules: 0,
    copiedReservationRules: 0,
    emptied: 0,
  };
  try {
    await db.transaction(async (tx) => {
      await mergeSeriesByName(tx, result);
      await splitSeriesByName(tx, result);
      await mergeSeriesByName(tx, result);
      if (options.dryRun === true) throw new DryRunRollback(result);
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
  }
  return result;
}

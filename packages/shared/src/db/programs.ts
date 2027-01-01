/**
 * 番組の行の書き込み。
 *
 * 番組の番号（programs.id）はMiruneが振り、放送の番号（mirakc_program_id）は列として持つ。
 * 同じ放送かどうかは`domain/program-match.ts`の決まりで選ぶ。
 *
 * @see docs/design/program-identity.md §3.2
 * @see docs/design/program-identity.md §3.3
 * @module
 */
import { type SQL, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { matchBroadcast } from '../domain/program-match';
import type { Database } from './client';
import type { Queryable } from './keep-copy';
import { programs } from './schema';

/** 番組の行に書く値（番組の番号、放送の番号、局を除く） */
export type BroadcastProgramValues = Omit<
  typeof programs.$inferInsert,
  'id' | 'mirakcProgramId' | 'channelId'
>;

/** 取り込む番組1つ分の入力 */
export interface BroadcastProgramInput {
  /** 放送の番号（mirakcの番組ID） */
  mirakcProgramId: number;
  /** すでに決まっている番組の番号。あればその行を使い、照合しない（その記録の録画の行がすでにあるとき） */
  existingProgramId?: number;
  /** 番組の行に書く値 */
  values: BroadcastProgramValues;
}

/** {@link upsertBroadcastPrograms}の取り込み方 */
export interface UpsertBroadcastOptions {
  /** 今の時刻。まだ終わっていない行かどうかの判定に使う */
  now: Date;
  /** 決まりの2（まだ終わっていない行に当てる）を使うか。番組情報の取り込みのみtrue */
  allowUnfinished: boolean;
  /** 同じ放送の行に当てたとき、更新する項目（ON CONFLICT DO UPDATE SETの中身） */
  onMatch: Record<string, SQL>;
}

const CHUNK = 200;
const READ_CHUNK = 500;

/** 局ごとのロックの名前空間（pg_advisory_xact_lockの第1引数） */
const PROGRAMS_LOCK = sql`hashtext('mirune.upsert_broadcast_programs')`;

interface Slot {
  /** 番組の番号。まだ行がなければnull */
  id: number | null;
  mirakcProgramId: number;
  startAt: Date;
  endAt: Date;
  /** 書く値。読んだだけの行はnull */
  values: BroadcastProgramValues | null;
}

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * 届いた番組を番組の行にする。戻り値は、入力と同じ並びの番組の番号。
 * 局ごとにロックを取るので、取り込みと突き合わせが同時に動いても、同じ放送が2行にならない。
 * 呼び出し側がトランザクションの中ならそれを使う（ロックは外のトランザクションの終わりまで続く）。
 *
 * @param db 書き込み先のDB（トランザクションでもよい）
 * @param channelId 局のid
 * @param inputs 届いた番組
 * @param options 取り込み方
 * @returns 入力と同じ並びの番組のid
 */
export async function upsertBroadcastPrograms(
  db: Queryable,
  channelId: number,
  inputs: readonly BroadcastProgramInput[],
  options: UpsertBroadcastOptions,
): Promise<number[]> {
  if (inputs.length === 0) return [];
  return (db as Database).transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${PROGRAMS_LOCK}, ${channelId}::int)`);
    return writeInLock(tx, channelId, inputs, options);
  });
}

async function writeInLock(
  tx: Tx,
  channelId: number,
  inputs: readonly BroadcastProgramInput[],
  options: UpsertBroadcastOptions,
): Promise<number[]> {
  // 放送の番号が同じ今の行を読む
  const ids = [...new Set(inputs.map((input) => input.mirakcProgramId))];
  const slotsByBroadcast = new Map<number, Slot[]>();
  const slotsById = new Map<number, Slot>();
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    const part = ids.slice(i, i + READ_CHUNK);
    const rows = await tx
      .select({
        id: programs.id,
        mirakcProgramId: programs.mirakcProgramId,
        startAt: programs.startAt,
        endAt: programs.endAt,
      })
      .from(programs)
      .where(inArray(programs.mirakcProgramId, part))
      .orderBy(programs.id);
    for (const row of rows) {
      const broadcastId = row.mirakcProgramId;
      const slot: Slot = {
        id: row.id,
        mirakcProgramId: broadcastId,
        startAt: row.startAt,
        endAt: row.endAt,
        values: null,
      };
      slotsById.set(row.id, slot);
      const list = slotsByBroadcast.get(broadcastId) ?? [];
      list.push(slot);
      slotsByBroadcast.set(broadcastId, list);
    }
  }
  // 番組の番号が決まっている入力の行も読む（放送の番号が入力と違っていてもよい）
  const wanted = inputs.flatMap((input) =>
    input.existingProgramId !== undefined && !slotsById.has(input.existingProgramId)
      ? [input.existingProgramId]
      : [],
  );
  if (wanted.length > 0) {
    const rows = await tx
      .select({
        id: programs.id,
        mirakcProgramId: programs.mirakcProgramId,
        startAt: programs.startAt,
        endAt: programs.endAt,
      })
      .from(programs)
      .where(inArray(programs.id, wanted));
    for (const row of rows) {
      slotsById.set(row.id, {
        id: row.id,
        mirakcProgramId: row.mirakcProgramId,
        startAt: row.startAt,
        endAt: row.endAt,
        values: null,
      });
    }
  }

  // 開始の早い順に決める（同じ入力なら同じ結果）。結果は入力の並びに戻す
  const order = inputs
    .map((input, index) => ({ input, index }))
    .sort((a, b) => a.input.values.startAt.getTime() - b.input.values.startAt.getTime());
  const slotOf: Slot[] = new Array<Slot>(inputs.length);
  for (const { input, index } of order) {
    let slot: Slot | null = null;
    if (input.existingProgramId !== undefined) {
      slot = slotsById.get(input.existingProgramId) ?? null;
    } else {
      slot = matchBroadcast(
        slotsByBroadcast.get(input.mirakcProgramId) ?? [],
        input.values.startAt,
        {
          now: options.now,
          allowUnfinished: options.allowUnfinished,
        },
      );
    }
    if (slot === null) {
      slot = {
        id: null,
        mirakcProgramId: input.mirakcProgramId,
        startAt: input.values.startAt,
        endAt: input.values.endAt,
        values: input.values,
      };
      const list = slotsByBroadcast.get(input.mirakcProgramId) ?? [];
      list.push(slot);
      slotsByBroadcast.set(input.mirakcProgramId, list);
    } else if (input.existingProgramId === undefined) {
      // 取り込みは時刻も更新する。次の入力の照合は、更新したあとの時刻で行う
      slot.startAt = input.values.startAt;
      slot.endAt = input.values.endAt;
      slot.values = input.values;
    } else {
      slot.values = input.values;
    }
    slotOf[index] = slot;
  }

  const slots = [...new Set(slotOf)];
  const update = slots.filter(
    (slot): slot is Slot & { id: number; values: BroadcastProgramValues } =>
      slot.id !== null && slot.values !== null,
  );
  const create = slots.filter(
    (slot): slot is Slot & { values: BroadcastProgramValues } =>
      slot.id === null && slot.values !== null,
  );

  // 今ある行の更新。番組の番号（id）を指定した挿入にはしない（連番を`always`にしても動く）。届いた値を`excluded`の名前で
  // 持つ表にして、onMatchの式（excluded.<列>）をそのまま使う
  const columns = getTableColumns(programs);
  const columnName = (key: string): string => {
    const column = (columns as Record<string, { name: string } | undefined>)[key];
    if (column === undefined) throw new Error(`番組の列にない項目: ${key}`);
    return column.name;
  };
  const changed = changedCondition(options.onMatch, columnName);
  const setClause = sql.join(
    Object.entries(options.onMatch).map(
      ([key, expr]) => sql`${sql.identifier(columnName(key))} = ${expr}`,
    ),
    sql`, `,
  );
  for (let i = 0; i < update.length; i += CHUNK) {
    const rows = update.slice(i, i + CHUNK).map((slot) => {
      const row: Record<string, unknown> = { id: slot.id, channel_id: channelId };
      for (const [key, value] of Object.entries(slot.values)) row[columnName(key)] = value;
      return row;
    });
    await tx.execute(sql`
      with excluded as (
        select * from json_populate_recordset(null::programs, ${JSON.stringify(rows)}::json)
      )
      update programs set ${setClause} from excluded where programs.id = excluded.id and ${changed}
    `);
  }
  for (let i = 0; i < create.length; i += CHUNK) {
    const part = create.slice(i, i + CHUNK);
    const rows = await tx
      .insert(programs)
      .values(
        part.map((slot) => ({
          ...slot.values,
          mirakcProgramId: slot.mirakcProgramId,
          channelId,
        })),
      )
      // ロックの外で作られた行との最後の守り（同じ放送を2行にしない）
      .onConflictDoUpdate({
        target: [programs.mirakcProgramId, programs.startAt],
        set: options.onMatch,
        setWhere: changedCondition(options.onMatch, columnName),
      })
      .returning({
        id: programs.id,
        mirakcProgramId: programs.mirakcProgramId,
        startAt: programs.startAt,
      });
    for (const row of rows) {
      const slot = part.find(
        (s) =>
          s.mirakcProgramId === row.mirakcProgramId &&
          s.startAt.getTime() === row.startAt.getTime(),
      );
      if (slot !== undefined) slot.id = row.id;
    }
  }
  return slotOf.map((slot) => {
    if (slot.id === null) throw new Error('番組の行を作れなかった');
    return slot.id;
  });
}

/**
 * 書く値が今の行と違うときだけ更新する条件。同じ値の書き直しは、WALと索引（GIN）とjsonbのTOASTを無駄に書くので避ける。
 *
 * @param onMatch 更新する項目とその式
 * @param columnName 項目の名前から列の名前を返す関数
 * @returns where句に入れるSQLの断片
 */
function changedCondition(onMatch: Record<string, SQL>, columnName: (key: string) => string): SQL {
  const entries = Object.entries(onMatch);
  const cols = sql.join(
    entries.map(([key]) => sql`programs.${sql.identifier(columnName(key))}`),
    sql`, `,
  );
  const values = sql.join(
    entries.map(([, expr]) => expr),
    sql`, `,
  );
  return sql`(${cols}) is distinct from (${values})`;
}

/**
 * 放送の番号のみから番組の行を引く。使い回しがあれば開始が最も新しい行。
 * 有効な予約など、関係する表から引けるときはそちらを先に使う。
 *
 * @see docs/design/program-identity.md §3.2
 * @param db 問い合わせ先のDB
 * @param mirakcProgramId 放送の番号（mirakcの番組ID）
 * @returns 番組の行。なければundefined
 */
export async function findProgramByBroadcast(
  db: Queryable,
  mirakcProgramId: number,
): Promise<typeof programs.$inferSelect | undefined> {
  const [row] = await db
    .select()
    .from(programs)
    .where(eq(programs.mirakcProgramId, mirakcProgramId))
    .orderBy(desc(programs.startAt))
    .limit(1);
  return row;
}

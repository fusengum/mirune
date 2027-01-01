/**
 * 変換の設定（ジャンル別のプロファイル）の追加・編集・削除・初期値への復元。
 *
 * 読み出しは`settings-encoding.ts`の`loadEncodingSettings`。反映（変換待ちの決め直し）はcoordinatorが行う。
 * 追加の指定（`extra_args`。外部コマンドの生の引数）は、画面でもAPIでも編集しない。
 * 書き込む先は`encode_profiles`で、変更は行をロックしたトランザクションの中で検証する。
 *
 * @see docs/design/convert-rules.md
 * @module
 */
import { eq, sql } from 'drizzle-orm';
import { type Database, channels, encodeProfiles, qualityRules } from '@mirune/shared/db';
import {
  type EncodeProfileInput,
  builtinEncodeProfiles,
  hasCatchAllProfile,
} from '@mirune/shared/domain';

/** 変換の設定の追加・更新の結果 */
export type ProfileWriteResult =
  | { ok: true; id: number }
  | { ok: false; error: 'not_found' | 'builtin_name' | 'name_taken' | 'no_catch_all' };

/**
 * 名前が同じかを調べる（NFKC・小文字にそろえて比べる）。
 *
 * @param a - 比べる名前
 * @param b - 比べる名前
 * @returns 同じときtrue
 */
const sameName = (a: string, b: string) =>
  a.normalize('NFKC').toLowerCase() === b.normalize('NFKC').toLowerCase();

/**
 * 変換の設定を追加する。並び順を省けば最後に置く。追加の指定は空。
 *
 * @param db - DBの接続
 * @param input - 追加する設定
 * @returns 追加した設定の番号。名前がすでにあれば`name_taken`
 * @throws 追加した行を読み戻せなかったとき
 */
export async function createProfile(
  db: Database,
  input: EncodeProfileInput,
): Promise<ProfileWriteResult> {
  return db.transaction(async (tx) => {
    const all = await tx.select().from(encodeProfiles).for('update');
    if (all.some((row) => sameName(row.name, input.name))) {
      return { ok: false, error: 'name_taken' } as const;
    }
    const sortOrder = input.sortOrder ?? Math.max(0, ...all.map((row) => row.sortOrder)) + 1;
    const [created] = await tx
      .insert(encodeProfiles)
      .values({
        name: input.name,
        genreLv1: input.genreLv1,
        fpsMode: input.fpsMode,
        deinterlace: input.deinterlace,
        qualityParams: input.qualityParams,
        extraArgs: [],
        isBuiltin: false,
        sortOrder,
      })
      .returning({ id: encodeProfiles.id });
    if (created === undefined) throw new Error('変換の設定を追加できなかった');
    return { ok: true, id: created.id } as const;
  });
}

/**
 * 変換の設定を更新する。同梱の設定は名前を変えられない（「既定に戻す」で同梱の値を探す手がかりのため）。
 * 追加の指定は変えない。対象のジャンルが空の設定が1つもなくなる変更は拒む
 *
 * @param db - DBの接続
 * @param id - 更新する設定の番号
 * @param input - 更新後の設定
 * @returns 更新した設定の番号。理由があれば断る
 */
export async function updateProfile(
  db: Database,
  id: number,
  input: EncodeProfileInput,
): Promise<ProfileWriteResult> {
  return db.transaction(async (tx) => {
    const all = await tx.select().from(encodeProfiles).for('update');
    const current = all.find((row) => row.id === id);
    if (current === undefined) return { ok: false, error: 'not_found' } as const;
    if (current.isBuiltin && current.name !== input.name) {
      return { ok: false, error: 'builtin_name' } as const;
    }
    if (all.some((row) => row.id !== id && sameName(row.name, input.name))) {
      return { ok: false, error: 'name_taken' } as const;
    }
    const after = all.map((row) => (row.id === id ? { genreLv1: input.genreLv1 } : row));
    if (!hasCatchAllProfile(after)) return { ok: false, error: 'no_catch_all' } as const;
    await tx
      .update(encodeProfiles)
      .set({
        name: input.name,
        genreLv1: input.genreLv1,
        fpsMode: input.fpsMode,
        deinterlace: input.deinterlace,
        qualityParams: input.qualityParams,
        ...(input.sortOrder === undefined ? {} : { sortOrder: input.sortOrder }),
      })
      .where(eq(encodeProfiles.id, id));
    return { ok: true, id } as const;
  });
}

/** 変換の設定の削除の結果 */
export type ProfileDeleteResult =
  | { ok: true }
  | { ok: false; error: 'not_found' | 'builtin' | 'no_catch_all' }
  | { ok: false; error: 'in_use'; rules: number; channels: number };

/**
 * 追加した変換の設定を削除する。同梱の設定と、ルール・局の既定で使われている設定は削除できない。
 *
 * @param db - DBの接続
 * @param id - 削除する設定の番号
 * @returns 結果。使われているときは使っているルールと局の数
 */
export async function deleteProfile(db: Database, id: number): Promise<ProfileDeleteResult> {
  return db.transaction(async (tx) => {
    const all = await tx.select().from(encodeProfiles).for('update');
    const current = all.find((row) => row.id === id);
    if (current === undefined) return { ok: false, error: 'not_found' } as const;
    if (current.isBuiltin) return { ok: false, error: 'builtin' } as const;
    const [ruleUse, channelUse] = await Promise.all([
      tx
        .select({ count: sql<number>`count(*)::int` })
        .from(qualityRules)
        .where(eq(qualityRules.profileId, id)),
      tx
        .select({ count: sql<number>`count(*)::int` })
        .from(channels)
        .where(eq(channels.defaultProfileId, id)),
    ]);
    const rules = ruleUse[0]?.count ?? 0;
    const channelCount = channelUse[0]?.count ?? 0;
    if (rules > 0 || channelCount > 0) {
      return { ok: false, error: 'in_use', rules, channels: channelCount } as const;
    }
    if (!hasCatchAllProfile(all.filter((row) => row.id !== id))) {
      return { ok: false, error: 'no_catch_all' } as const;
    }
    await tx.delete(encodeProfiles).where(eq(encodeProfiles.id, id));
    return { ok: true } as const;
  });
}

/** 変換の設定を最初の値に戻した結果 */
export type ProfileResetResult = { ok: true } | { ok: false; error: 'not_found' | 'not_builtin' };

/**
 * 同梱の変換の設定を最初の値に戻す（対象のジャンル、コマ数、インターレース解除、画質の値、追加の指定）。名前と並び順は変えない。
 *
 * @param db - DBの接続
 * @param id - 戻す設定の番号
 * @returns 結果。同梱の設定でなければ`not_builtin`
 */
export async function resetProfile(db: Database, id: number): Promise<ProfileResetResult> {
  const [current] = await db.select().from(encodeProfiles).where(eq(encodeProfiles.id, id));
  if (current === undefined) return { ok: false, error: 'not_found' };
  const seed = current.isBuiltin
    ? builtinEncodeProfiles.find((builtin) => builtin.name === current.name)
    : undefined;
  if (seed === undefined) return { ok: false, error: 'not_builtin' };
  await db
    .update(encodeProfiles)
    .set({
      genreLv1: seed.genreLv1,
      fpsMode: seed.fpsMode,
      deinterlace: seed.deinterlace,
      qualityParams: seed.qualityParams,
      extraArgs: seed.extraArgs,
    })
    .where(eq(encodeProfiles.id, id));
  return { ok: true };
}

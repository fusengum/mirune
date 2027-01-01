/**
 * 字幕の字体の保存と選択（サーバー側）。
 *
 * 字体のデータはPostgresのbyteaに置く（DBの保存先は配置の形によらず消えない。1本が数MBで、配るときはETagで読み直しを避ける）。
 * 選択は`users.captionFont`にユーザーごとに保存する。
 *
 * @see docs/design/playback.md §11.7
 * @module
 */
import { eq } from 'drizzle-orm';
import { type Database, captionFonts, users } from '@mirune/shared/db';
import {
  type CaptionFontChoice,
  type CaptionFontKind,
  type CaptionFontResult,
  captionFontKinds,
  extractCaptionFonts,
  resolveCaptionFont,
} from '@mirune/shared/domain';

/**
 * 入っている字体と、読み直しのバージョン（更新の時刻のミリ秒）を読む
 *
 * @param db DBの接続
 * @returns 入っている字体の種類とバージョン
 */
export async function listInstalledCaptionFonts(
  db: Database,
): Promise<{ kind: CaptionFontKind; version: number }[]> {
  const rows = await db
    .select({ kind: captionFonts.kind, updatedAt: captionFonts.updatedAt })
    .from(captionFonts);
  return captionFontKinds.flatMap((kind) => {
    const row = rows.find((r) => r.kind === kind);
    return row === undefined ? [] : [{ kind, version: row.updatedAt.getTime() }];
  });
}

/**
 * 送られたファイルから字体を取り出して登録する。1つも入れられなければ、最初の失敗の理由を返す
 *
 * @param db DBの接続
 * @param files 送られたファイルの中身
 * @returns 入れた字体の種類。1つも入れられなければ`ok: false`と最初の失敗の理由
 */
export async function installCaptionFonts(
  db: Database,
  files: Uint8Array[],
): Promise<{ ok: true; installed: CaptionFontKind[] } | Extract<CaptionFontResult, { ok: false }>> {
  const installed = new Map<CaptionFontKind, Uint8Array>();
  let failure: Extract<CaptionFontResult, { ok: false }> | null = null;
  for (const file of files) {
    const result = extractCaptionFonts(file);
    if (!result.ok) {
      failure ??= result;
      continue;
    }
    for (const font of result.fonts) installed.set(font.kind, font.ttf);
  }
  if (installed.size === 0) return failure ?? { ok: false, error: 'not_font' };
  await db.transaction(async (tx) => {
    for (const [kind, ttf] of installed) {
      const data = Buffer.from(ttf);
      await tx
        .insert(captionFonts)
        .values({ kind, data })
        .onConflictDoUpdate({ target: captionFonts.kind, set: { data, updatedAt: new Date() } });
    }
  });
  return { ok: true, installed: [...installed.keys()] };
}

/**
 * 入れた字体を取り除く。選んでいた人は、描くときに同梱の字体になる
 *
 * @param db DBの接続
 * @param kind 取り除く字体の種類
 */
export async function removeCaptionFont(db: Database, kind: CaptionFontKind): Promise<void> {
  await db.delete(captionFonts).where(eq(captionFonts.kind, kind));
}

/**
 * 配る前に、読み直しのバージョンだけ読む（データは読まない）
 *
 * @param db DBの接続
 * @param kind 字体の種類
 * @returns 更新の時刻（ミリ秒）。入っていなければnull
 */
export async function captionFontVersion(
  db: Database,
  kind: CaptionFontKind,
): Promise<number | null> {
  const [row] = await db
    .select({ updatedAt: captionFonts.updatedAt })
    .from(captionFonts)
    .where(eq(captionFonts.kind, kind));
  return row?.updatedAt.getTime() ?? null;
}

/**
 * 字体のデータを読む
 *
 * @param db DBの接続
 * @param kind 字体の種類
 * @returns TTFのデータ。入っていなければnull
 */
export async function captionFontData(db: Database, kind: CaptionFontKind): Promise<Buffer | null> {
  const [row] = await db
    .select({ data: captionFonts.data })
    .from(captionFonts)
    .where(eq(captionFonts.kind, kind));
  return row?.data ?? null;
}

/**
 * 字体を配るURLを作る
 *
 * @param kind 字体の種類
 * @param version 読み直しのバージョン（{@link listInstalledCaptionFonts}の`version`）
 * @returns `/api/caption-fonts/<kind>?v=<version>`
 */
export const captionFontUrl = (kind: CaptionFontKind, version: number): string =>
  `/api/caption-fonts/${kind}?v=${version}`;

/**
 * その人の選択を読む
 *
 * @param db DBの接続
 * @param userId ユーザーのID
 * @returns 選択。選んでいなければnull
 */
export async function getCaptionFontChoice(
  db: Database,
  userId: number,
): Promise<CaptionFontChoice | null> {
  const [row] = await db
    .select({ value: users.captionFont })
    .from(users)
    .where(eq(users.id, userId));
  return row?.value ?? null;
}

/**
 * その人の選択を保存する
 *
 * @param db DBの接続
 * @param userId ユーザーのID
 * @param choice 選択
 */
export async function setCaptionFontChoice(
  db: Database,
  userId: number,
  choice: CaptionFontChoice,
): Promise<void> {
  await db.update(users).set({ captionFont: choice }).where(eq(users.id, userId));
}

/**
 * プレーヤーが描く字体を決める
 *
 * @param db DBの接続
 * @param userId ユーザーのID
 * @returns 描く字体。同梱の字体で描くときはnull
 */
export async function getPlayerCaptionFont(
  db: Database,
  userId: number,
): Promise<{ kind: CaptionFontKind; url: string } | null> {
  const [installed, choice] = await Promise.all([
    listInstalledCaptionFonts(db),
    getCaptionFontChoice(db, userId),
  ]);
  const resolved = resolveCaptionFont(
    choice,
    installed.map((f) => f.kind),
  );
  const font = installed.find((f) => f.kind === resolved);
  return font === undefined
    ? null
    : { kind: font.kind, url: captionFontUrl(font.kind, font.version) };
}

/**
 * 設定の画面が使う、入っている字体と、この人の選択（描く字体に決めたあと）を読む
 *
 * @param db DBの接続
 * @param userId ユーザーのID
 * @returns 入っている字体の種類と、決めたあとの選択
 */
export async function getCaptionFontSettings(
  db: Database,
  userId: number,
): Promise<{ installed: CaptionFontKind[]; selected: CaptionFontChoice }> {
  const [installed, choice] = await Promise.all([
    listInstalledCaptionFonts(db),
    getCaptionFontChoice(db, userId),
  ]);
  const kinds = installed.map((f) => f.kind);
  return { installed: kinds, selected: resolveCaptionFont(choice, kinds) };
}

/**
 * mirakcの番組から、番組情報の列（概要、拡張形式、映像、ジャンル、音声、EITのシリーズ）に保存する値を作る。
 *
 * 番組情報の取り込み（epg-import）と、録画の突き合わせ（reconcile）が共通に使う。突き合わせは、取り込みが先に入れた
 * 値を上書きしないよう、空の項目だけを埋める。
 *
 * @see docs/design/epg-sources.md §2.5
 * @module
 */
import { sql } from 'drizzle-orm';
import { toExtendedRows } from '@mirune/shared/domain';
import { programs } from '@mirune/shared/db';
import type { MirakcProgram } from '@mirune/shared/mirakc';

/**
 * イベント共有で指している番組のID（docs/design/epg-sources.md §2.5）。番組名がなく、ほかの番組を指すイベント共有
 * （relatedItemsの`shared`）があるときのみ。本チャンネルの番組も自分とサブチャンネルを並べて持つので、番組名のある番組は
 * 指していると見なさない。
 *
 * @param program mirakcの番組
 * @returns 指している番組のID（`networkId * 10^10 + serviceId * 10^5 + eventId`）。指していなければnull
 */
export function sharedWithProgramIdOf(program: MirakcProgram): number | null {
  if (program.name !== undefined && program.name.trim() !== '') return null;
  const item = (program.relatedItems ?? []).find(
    (r) =>
      r.type === 'shared' && !(r.serviceId === program.serviceId && r.eventId === program.eventId),
  );
  if (item === undefined) return null;
  const networkId = item.networkId ?? program.networkId;
  return networkId * 10 ** 10 + item.serviceId * 10 ** 5 + item.eventId;
}

/**
 * 音声の並びを一定にする（主音声が先、次にcomponentTag・componentType・言語）。mirakcが返す並びは読むたびに入れ替わることがあり、
 * 中身が同じ番組を「変わった」と判定して書き直す（WAL）ので、書く前にそろえる。
 *
 * @param audios mirakcが返した音声の並び
 * @returns 並べ替えた新しい配列（元の配列は変えない）
 */
export function sortAudios(audios: NonNullable<MirakcProgram['audios']>): typeof audios {
  const key = (a: (typeof audios)[number]): string =>
    [
      a.isMain === true ? 0 : 1,
      String(a.componentTag ?? 1e9).padStart(10, '0'),
      String(a.componentType ?? 1e9).padStart(10, '0'),
      (a.langs ?? []).join(','),
    ].join('|');
  return [...audios].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/**
 * mirakcの番組から、番組情報の列に保存する値を作る（取り込みと、録画の突き合わせで共通）。
 * 拡張形式は見出しの順を保つ配列に、ジャンルは大分類・中分類のすべてにする。
 *
 * @param program mirakcの番組
 * @returns 番組情報の列ごとの値
 */
export function programInfoValues(program: MirakcProgram) {
  return {
    sharedWithProgramId: sharedWithProgramIdOf(program),
    description: program.description ?? null,
    extended: toExtendedRows(program.extended),
    video: program.video ?? null,
    genres: (program.genres ?? []).map((g) => ({ lv1: g.lv1, lv2: g.lv2 })),
    audios: sortAudios(program.audios ?? []),
    eitSeries: program.series ?? null,
  };
}

/**
 * 録画の突き合わせが番組を作るとき、すでに番組の行があれば、空の項目だけを埋めるための`ON CONFLICT DO UPDATE`の値。
 * 番組情報の取り込みが先に入れた値（延長のあとの新しい値）は、記録に残る放送時点の値で上書きしない
 */
export const fillMissingProgramInfo = {
  description: sql`coalesce(${programs.description}, excluded.description)`,
  extended: sql`coalesce(${programs.extended}, excluded.extended)`,
  video: sql`coalesce(${programs.video}, excluded.video)`,
  genres: sql`case when ${programs.genres} = '[]'::jsonb then excluded.genres else ${programs.genres} end`,
  audios: sql`case when ${programs.audios} = '[]'::jsonb then excluded.audios else ${programs.audios} end`,
  eitSeries: sql`coalesce(${programs.eitSeries}, excluded.eit_series)`,
};

type ProgramInfoKey = keyof typeof fillMissingProgramInfo;

/** fillMissingProgramInfoの項目ごとに、今の行が空か（空のときだけ埋める側の値に変わる） */
export const programInfoMissing = {
  description: sql<boolean>`${programs.description} is null`,
  extended: sql<boolean>`${programs.extended} is null`,
  video: sql<boolean>`${programs.video} is null`,
  genres: sql<boolean>`coalesce(${programs.genres} = '[]'::jsonb, false)`,
  audios: sql<boolean>`coalesce(${programs.audios} = '[]'::jsonb, false)`,
  eitSeries: sql<boolean>`${programs.eitSeries} is null`,
} satisfies Record<ProgramInfoKey, unknown>;

/**
 * fillMissingProgramInfoが行を書き換えるか。空の項目（programInfoMissingを読んだ値）に、記録の値（nullと空の配列は
 * 書いても空のまま）が入るときだけ変わる。
 *
 * @param missing 項目ごとに、今の行が空か
 * @param info 記録から作った番組情報の値（{@link programInfoValues}）
 * @returns 空の項目に値が入るならtrue
 */
export function fillsMissingProgramInfo(
  missing: Record<ProgramInfoKey, boolean>,
  info: ReturnType<typeof programInfoValues>,
): boolean {
  const present = {
    description: info.description !== null,
    extended: info.extended !== null,
    video: info.video !== null,
    genres: info.genres.length > 0,
    audios: info.audios.length > 0,
    eitSeries: info.eitSeries !== null,
  } satisfies Record<ProgramInfoKey, boolean>;
  return (Object.keys(present) as ProgramInfoKey[]).some((key) => missing[key] && present[key]);
}

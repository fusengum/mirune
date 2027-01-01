/**
 * 録画一覧の左の分類（ジャンル・チャンネル・シリーズ・日付）。録画一覧（`/programs`）で使用する。
 *
 * @module
 */
import Link from 'next/link';
import {
  type ProgramAxis,
  type ProgramFilter,
  formatDayLabel,
  genreParam,
  parseGenre,
  programAxes,
  programAxisLabels,
  programsHref,
} from '../lib/program-filter';
import type { FacetItem, ProgramFacets } from '../lib/programs';
import { GlideBackground } from './Glide';
import { LinkSelect } from './LinkSelect';
import styles from './ProgramFacetNav.module.css';

/** 分類の一覧の1行 */
interface Entry {
  /** 条件の値（ジャンルの番号、チャンネルのidなど。「すべて」は`all`） */
  key: string;
  /** 行の表示名 */
  label: string;
  /** 該当する番組の件数 */
  count: number;
  /** 押したときの移動先 */
  href: string;
  /** いま選択している行か */
  current: boolean;
  /** 中分類（大分類の下に字下げして出す） */
  nested?: boolean;
}

/**
 * 現在の分類の方法の一覧を、押すとその条件で絞り込むリンクにする。
 *
 * @param filter いまの絞り込みの条件
 * @param facets 分類ごとの件数
 * @returns 分類の一覧の行（先頭は「すべて」）
 */
function entriesOf(filter: ProgramFilter, facets: ProgramFacets): Entry[] {
  const all = (patch: Partial<ProgramFilter>, current: boolean): Entry => ({
    key: 'all',
    label: 'すべて',
    count: facets.total,
    href: programsHref(filter, patch),
    current,
  });
  const link = (item: FacetItem, patch: Partial<ProgramFilter>, current: boolean): Entry => ({
    key: item.key,
    label: item.label,
    count: item.count,
    href: programsHref(filter, patch),
    current,
  });

  switch (filter.axis) {
    case 'genre': {
      const entries: Entry[] = [all({ genre: null }, filter.genre === null)];
      for (const item of facets.items) {
        const lv1 = Number(item.key);
        const selectedMajor = filter.genre?.lv1 === lv1;
        entries.push(
          link(item, { genre: { lv1, lv2: null } }, selectedMajor && filter.genre?.lv2 === null),
        );
        if (selectedMajor) {
          for (const minor of facets.minors) {
            const parsed = parseGenre(minor.key);
            if (parsed === null) continue;
            entries.push({
              ...link(minor, { genre: parsed }, filter.genre?.lv2 === parsed.lv2),
              nested: true,
            });
          }
        }
      }
      return entries;
    }
    case 'channel':
      return [
        all({ channelId: null }, filter.channelId === null),
        ...facets.items.map((item) =>
          link(item, { channelId: Number(item.key) }, filter.channelId === Number(item.key)),
        ),
      ];
    case 'series':
      return [
        all({ seriesId: null }, filter.seriesId === null),
        ...facets.items.map((item) =>
          link(item, { seriesId: Number(item.key) }, filter.seriesId === Number(item.key)),
        ),
      ];
    case 'date':
      return [
        all({ from: null, to: null }, filter.from === null && filter.to === null),
        ...facets.items.map((item) => ({
          ...link(
            { ...item, label: formatDayLabel(item.key) },
            { from: item.key, to: item.key },
            filter.from === item.key && filter.to === item.key,
          ),
        })),
      ];
  }
}

/** 分類の方法ごとの補足の文（なければnull） */
const axisHint: Record<ProgramAxis, string | null> = {
  genre: null,
  channel: null,
  series: '番組が2本以上あるシリーズを、本数の多い順に表示しています。',
  date: null,
};

/**
 * 録画一覧の左の分類（PCは縦の一覧、スマホは横に並べたチップ）。
 * 分類の方法（ジャンル・チャンネル・シリーズ・日付）を選び、その一覧から条件を足す。
 * 件数は、ほかの絞り込みを効かせたまま、その分類の条件だけを外して数えている。
 */
export function ProgramFacetNav({
  filter,
  facets,
}: {
  /** いまの絞り込みの条件 */
  filter: ProgramFilter;
  /** 分類の項目と件数 */
  facets: ProgramFacets;
}) {
  const entries = entriesOf(filter, facets);
  const hint = axisHint[filter.axis];
  return (
    <nav className={styles.nav} aria-label="番組の分類">
      <LinkSelect
        className={styles.axis}
        label="分類の方法"
        value={filter.axis}
        options={programAxes.map((axis) => ({
          value: axis,
          label: programAxisLabels[axis],
          href: programsHref(filter, { axis }),
        }))}
      />
      {entries.map((entry) => (
        <Link
          key={`${entry.key}-${entry.nested === true ? 'minor' : 'major'}`}
          href={entry.href}
          className={`${styles.item} ${entry.nested === true ? styles.nested : ''}`}
          {...(entry.current ? { 'aria-current': 'true' as const } : {})}
        >
          {entry.current ? <GlideBackground name="facet-glide" /> : null}
          <span className={styles.label}>{entry.label}</span>
          <span className={styles.count}>{entry.count}</span>
        </Link>
      ))}
      {entries.length === 1 && filter.axis !== 'date' ? (
        <p className={styles.empty}>この分類に該当する番組がありません。</p>
      ) : null}
      {hint === null ? null : <p className={styles.hint}>{hint}</p>}
      {filter.axis === 'date' ? <DateRangeForm filter={filter} /> : null}
    </nav>
  );
}

/** 日付の範囲を入れて絞り込む（一覧にない古い日も指定できる）。ほかの条件は引き継ぐ */
function DateRangeForm({
  filter,
}: {
  /** 引き継ぐ、いまの絞り込みの条件 */
  filter: ProgramFilter;
}) {
  const hidden: [string, string][] = [['by', 'date']];
  if (filter.genre !== null) hidden.push(['genre', genreParam(filter.genre)]);
  if (filter.channelId !== null) hidden.push(['channel', String(filter.channelId)]);
  if (filter.seriesId !== null) hidden.push(['series', String(filter.seriesId)]);
  if (filter.sort !== 'new') hidden.push(['sort', filter.sort]);
  return (
    <form className={styles.range} action="/programs" method="get" aria-label="日付の範囲">
      {hidden.map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <label className={styles.rangeField}>
        <span>から</span>
        <input type="date" name="from" defaultValue={filter.from ?? ''} />
      </label>
      <label className={styles.rangeField}>
        <span>まで</span>
        <input type="date" name="to" defaultValue={filter.to ?? ''} />
      </label>
      <button type="submit" className={styles.rangeButton}>
        この期間で絞り込む
      </button>
    </form>
  );
}

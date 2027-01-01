/**
 * 選択している絞り込みの条件のチップ。録画一覧（`/programs`）の上に表示する。
 *
 * @module
 */
import Link from 'next/link';
import {
  type ProgramFilter,
  describeDateRange,
  hasConditions,
  programsHref,
} from '../lib/program-filter';
import { KEPT_FILTER_LABEL } from '../lib/keep-messages';
import { RESERVED_FILTER_LABEL } from '../lib/reservation-messages';
import type { ConditionNames } from '../lib/programs';
import styles from './ProgramFilterBar.module.css';

/**
 * 選んでいる絞り込みの条件を、外せるチップで並べる（ジャンル・チャンネル・シリーズ・日付）。
 * 左の分類は1つの方法しか見えないので、ほかの方法で足した条件もここで分かる。
 */
export function ProgramFilterBar({
  filter,
  names,
}: {
  /** いまの絞り込みの条件 */
  filter: ProgramFilter;
  /** 条件のジャンル・チャンネル・シリーズの表示名 */
  names: ConditionNames;
}) {
  if (!hasConditions(filter)) return null;
  const chips: { key: string; label: string; remove: Partial<ProgramFilter> }[] = [];
  if (filter.genre !== null && names.genreName !== null) {
    chips.push({ key: 'genre', label: `ジャンル：${names.genreName}`, remove: { genre: null } });
  }
  if (filter.channelId !== null) {
    chips.push({
      key: 'channel',
      label: `チャンネル：${names.channelName ?? '不明な局'}`,
      remove: { channelId: null },
    });
  }
  if (filter.seriesId !== null) {
    chips.push({
      key: 'series',
      label: `シリーズ：${names.seriesName ?? '不明なシリーズ'}`,
      remove: { seriesId: null },
    });
  }
  const range = describeDateRange(filter.from, filter.to);
  if (range !== null) {
    chips.push({ key: 'date', label: `日付：${range}`, remove: { from: null, to: null } });
  }
  if (filter.kept) {
    chips.push({ key: 'kept', label: KEPT_FILTER_LABEL, remove: { kept: false } });
  }
  if (filter.reserved) {
    chips.push({ key: 'reserved', label: RESERVED_FILTER_LABEL, remove: { reserved: false } });
  }
  return (
    <ul className={styles.bar} aria-label="選択している条件">
      {chips.map((chip) => (
        <li key={chip.key}>
          <Link
            href={programsHref(filter, chip.remove)}
            className={styles.chip}
            aria-label={`${chip.label}を解除`}
          >
            {chip.label}
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </Link>
        </li>
      ))}
      {chips.length >= 2 ? (
        <li>
          <Link
            href={programsHref(filter, {
              genre: null,
              channelId: null,
              seriesId: null,
              from: null,
              to: null,
              kept: false,
              reserved: false,
            })}
            className={styles.clear}
          >
            条件をすべて解除
          </Link>
        </li>
      ) : null}
    </ul>
  );
}

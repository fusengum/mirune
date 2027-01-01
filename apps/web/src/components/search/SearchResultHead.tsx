/**
 * 検索の結果の上の段。件数、並び、表示の切り替え、「よく検索する条件に追加」、「この条件で毎回予約」を並べる。検索の画面（`/search`）で使用する。
 *
 * @see docs/design/search-browse.md §4.2
 * @module
 */
'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { useRefreshView } from '../../lib/refresh-view';
import { KEYWORD_RULE_HELP } from '../../lib/reservation-messages';
import type { SearchSort, SearchView } from '../../lib/search';
import {
  SAVED_SEARCH_CANCEL,
  SAVED_SEARCH_HELP,
  SAVED_SEARCH_NAME_LABEL,
  SAVED_SEARCH_SAVE,
  SAVED_SEARCH_SAVED,
  SAVED_SEARCH_SUBMIT,
  SEARCH_SORT_LABEL,
  SEARCH_SORT_LABELS,
  SEARCH_VIEW_LABEL,
  SEARCH_VIEW_LABELS,
  savedSearchMessageFor,
} from '../../lib/search-messages';

const VIEW_ICONS: Record<SearchView, string> = {
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  list: 'M4 6h16M4 12h16M4 18h16',
};

/**
 * 結果の上の段。件数、並び、表示の切り替え、「よく検索する条件に追加」、右に「この条件で毎回予約」（`reserve`）を並べる。
 *
 * 2つのボタンには、範囲と効果を言う説明の1行を添える。行き先のURLは、検索の問い合わせがサーバーのみで行えるため、サーバーで作って渡す。
 */
export function SearchResultHead({
  countText,
  sort,
  sortHrefs,
  view,
  viewHrefs,
  query,
  saved,
  defaultName,
  reserve,
}: {
  /** 件数の文 */
  countText: string;
  /** 現在の並び */
  sort: SearchSort;
  /** 並びごとの行き先のURL */
  sortHrefs: Record<SearchSort, string>;
  /** 現在の表示 */
  view: SearchView;
  /** 表示ごとの行き先のURL */
  viewHrefs: Record<SearchView, string>;
  /** 保存するときの条件（`savedSearchQuery`） */
  query: string;
  /** 今の条件をすでに保存している */
  saved: boolean;
  /** 保存の名前の初期値 */
  defaultName: string;
  /** 「この条件で毎回予約」の部品。出さないときはnull */
  reserve: ReactNode;
}) {
  const router = useRouter();
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-t border-border-soft pt-3">
      <p role="status" className="m-0 text-body-size font-bold">
        {countText}
      </p>
      <label className="inline-flex items-center gap-1.5 text-caption text-sub">
        {SEARCH_SORT_LABEL}
        <select
          value={sort}
          className="min-h-9 rounded-control border border-border bg-surface px-2 text-small text-text"
          onChange={(event) => {
            router.push(sortHrefs[event.currentTarget.value as SearchSort], { scroll: false });
          }}
        >
          {(Object.keys(SEARCH_SORT_LABELS) as SearchSort[]).map((key) => (
            <option key={key} value={key}>
              {SEARCH_SORT_LABELS[key]}
            </option>
          ))}
        </select>
      </label>
      <nav
        aria-label={SEARCH_VIEW_LABEL}
        className="inline-flex overflow-hidden rounded-list border border-border"
      >
        {(Object.keys(SEARCH_VIEW_LABELS) as SearchView[]).map((key) => (
          <Link
            key={key}
            href={viewHrefs[key]}
            scroll={false}
            aria-current={key === view ? 'page' : undefined}
            className={`inline-flex min-h-9 items-center gap-1.5 px-3 text-caption no-underline ${
              key === view
                ? 'bg-band-strong text-on-action!'
                : 'bg-surface text-text! hover:bg-band'
            }`}
          >
            <svg
              viewBox="0 0 24 24"
              className="size-4 fill-none stroke-current stroke-2"
              aria-hidden="true"
            >
              <path d={VIEW_ICONS[key]} />
            </svg>
            {SEARCH_VIEW_LABELS[key]}
          </Link>
        ))}
      </nav>
      <div className="flex flex-1 flex-wrap items-start justify-end gap-x-4 gap-y-2 max-pc:basis-full max-pc:flex-col max-pc:items-stretch">
        <WithHelp help={SAVED_SEARCH_HELP}>
          <SaveCondition query={query} saved={saved} defaultName={defaultName} />
        </WithHelp>
        {reserve === null ? null : <WithHelp help={KEYWORD_RULE_HELP}>{reserve}</WithHelp>}
      </div>
    </div>
  );
}

/** ボタンと説明の1行の組。PCは説明をボタンの下に右寄せ、スマホは1行に並べる（狭いときは説明を折り返す） */
function WithHelp({
  help,
  children,
}: {
  /** 説明の1行 */
  help: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col items-end gap-1 max-pc:flex-row max-pc:flex-wrap max-pc:items-center max-pc:gap-x-3">
      {children}
      <p className="m-0 text-right text-caption text-sub max-pc:min-w-[10em] max-pc:flex-1 max-pc:text-left">
        {help}
      </p>
    </div>
  );
}

/** 今の条件を「よく検索する条件」に保存するボタンと、名前を入れるフォーム */
function SaveCondition({
  query,
  saved,
  defaultName,
}: {
  /** 保存する条件 */
  query: string;
  /** すでに保存している */
  saved: boolean;
  /** 名前の初期値 */
  defaultName: string;
}) {
  const refresh = useRefreshView();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(defaultName);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const button =
    'min-h-9 rounded-list border border-border bg-surface px-3.5 text-caption text-text hover:bg-band disabled:opacity-50';

  if (saved) {
    return (
      <button type="button" disabled className={button}>
        {SAVED_SEARCH_SAVED}
      </button>
    );
  }
  if (!open) {
    return (
      <button
        type="button"
        className={button}
        onClick={() => {
          setName(defaultName);
          setError(null);
          setOpen(true);
        }}
      >
        {SAVED_SEARCH_SAVE}
      </button>
    );
  }
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        setBusy(true);
        void fetch('/api/saved-searches', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, query }),
        })
          .then(async (response) => {
            if (response.ok) {
              setOpen(false);
              refresh();
              return;
            }
            const data = (await response.json().catch(() => null)) as { error?: unknown } | null;
            setError(savedSearchMessageFor(data?.error));
          })
          .catch(() => {
            setError(savedSearchMessageFor(null));
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <label className="flex items-center gap-1.5 text-caption text-sub">
        {SAVED_SEARCH_NAME_LABEL}
        <input
          value={name}
          maxLength={40}
          autoFocus
          className="min-h-9 w-56 rounded-control border border-border bg-surface px-2 text-small text-text"
          onChange={(event) => {
            setName(event.currentTarget.value);
          }}
        />
      </label>
      <button
        type="submit"
        disabled={busy}
        className="min-h-9 cursor-pointer rounded-list border-none bg-action px-3.5 text-caption font-bold text-on-action disabled:opacity-50"
      >
        {SAVED_SEARCH_SUBMIT}
      </button>
      <button
        type="button"
        className={button}
        onClick={() => {
          setOpen(false);
        }}
      >
        {SAVED_SEARCH_CANCEL}
      </button>
      {error === null ? null : (
        <p role="alert" className="m-0 w-full text-right text-caption text-danger">
          {error}
        </p>
      )}
    </form>
  );
}

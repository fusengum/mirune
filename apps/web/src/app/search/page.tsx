/**
 * `/search` 検索の画面。番組名・字幕・音声・テロップなどの条件で番組を探す。
 *
 * @module
 */
import type { Metadata } from 'next';
import { AppShell } from '../../components/AppShell';
import { EmptyState } from '../../components/EmptyState';
import { Pager } from '../../components/Pager';
import { SearchForm } from '../../components/SearchForm';
import { SearchResult } from '../../components/SearchResult';
import { SelectedProgramDetail } from '../../components/SelectedProgramDetail';
import { ProgramTile } from '../../components/search/ProgramTile';
import { SavedSearchBar } from '../../components/search/SavedSearchBar';
import { SearchGrid } from '../../components/search/SearchGrid';
import { SearchResultHead } from '../../components/search/SearchResultHead';
import { listSavedSearches, defaultSavedSearchName } from '../../lib/saved-searches';
import { currentSavedId, showResultHead } from '../../lib/search-page';
import { requireViewer } from '../../lib/current-user';
import { requireSetupDone } from '../../lib/setup-state';
import { getDb } from '../../lib/db';
import { parseProgramId } from '../../lib/keeps';
import { findKeywordRule } from '../../lib/reservation-rules';
import { AlwaysReserveButton } from '../../components/AlwaysReserveButton';
import { describeGenreFilter, hasConditions } from '../../lib/program-filter';
import {
  listSearchChannels,
  parseSearchFilter,
  savedSearchQuery,
  searchHref,
  searchPrograms,
} from '../../lib/search';
import {
  SEARCH_EMPTY_QUERY,
  SEARCH_RESULTS_LABEL,
  searchFoundText,
  searchNotFoundText,
  searchNotice,
} from '../../lib/search-messages';
import { audioSearchAvailable, telopSearchAvailable } from '../../lib/audio-search';
import { restrictScope } from '../../lib/caption-search';
import { readCaptionGenres } from '@mirune/shared/db';
import { displayText } from '@mirune/shared/domain';

export const metadata: Metadata = { title: '検索' };
export const dynamic = 'force-dynamic';

type SearchParams = Record<string, string | string[] | undefined>;

/** 検索のページ。条件はURLのクエリで受ける */
export default async function SearchPage({
  searchParams,
}: {
  /** URLのクエリ。検索の条件、詳細を開く番組`program` */
  searchParams: Promise<SearchParams>;
}) {
  await requireSetupDone();
  const user = await requireViewer('/search');

  const query = await searchParams;
  const db = getDb();
  // 字幕を取り出すジャンルを何も選んでいなければ字幕で、文字起こしを追加していなければ音声で当たるものがないので、
  // その探す場所は出さない（どちらもなければ探す場所を出さず、番組情報のみを探す）
  const [captionsEnabled, audioEnabled] = await Promise.all([
    readCaptionGenres(db).then((genres) => genres.length > 0),
    audioSearchAvailable(),
  ]);
  const telopEnabled = await telopSearchAvailable(db, audioEnabled);
  const parsed = parseSearchFilter(query);
  const filter = {
    ...parsed,
    scope: restrictScope(parsed.scope, {
      captions: captionsEnabled,
      audio: audioEnabled,
      telop: telopEnabled,
    }),
  };
  const now = new Date();
  const selectedId = parseProgramId(typeof query.program === 'string' ? query.program : '');

  const [channelList, result, keywordRuleId, saved] = await Promise.all([
    listSearchChannels(db),
    searchPrograms(db, filter, now, user.id),
    filter.terms.length === 0
      ? null
      : findKeywordRule(db, {
          keyword: filter.terms.join(' '),
          channelId: filter.channelId,
          genreLv1: filter.genre?.lv1 ?? null,
        }),
    listSavedSearches(db, user.id),
  ]);
  const notice = searchNotice({ audio: result.hasAudioScenes, telop: result.hasTelopScenes });
  const savedId = currentSavedId(saved, filter);
  const channelName =
    filter.channelId === null
      ? null
      : (channelList.find((c) => c.ids.includes(filter.channelId ?? -1))?.name ?? null);
  const defaultName = defaultSavedSearchName(
    filter,
    channelName === null ? null : displayText(channelName),
    filter.genre === null ? null : describeGenreFilter(filter.genre),
  );
  const detailHref = (id: number) => searchHref(filter, { page: result.page }, id);
  return (
    <AppShell active="search">
      <div className="flex flex-col gap-4 max-pc:gap-3 max-pc:px-4 max-pc:py-3">
        <h1 className="m-0 text-heading font-bold max-pc:text-[calc(18px*var(--ui-scale))]">
          <span>検索</span>
        </h1>
        {/* 条件が変わったら作り直す（タブ・戻るで移ったとき、選択の欄が前の条件のまま残らないように） */}
        <SearchForm
          key={savedSearchQuery(filter)}
          filter={filter}
          channels={channelList}
          captionsEnabled={captionsEnabled}
          audioEnabled={audioEnabled}
          telopEnabled={telopEnabled}
          savedBar={<SavedSearchBar saved={saved} currentId={savedId} />}
        />

        {!showResultHead(filter) ? (
          <EmptyState>{SEARCH_EMPTY_QUERY}</EmptyState>
        ) : result.total === 0 ? (
          <EmptyState>
            {searchNotFoundText(filter.raw, hasConditions(filter) || filter.playableOnly)}
          </EmptyState>
        ) : (
          <>
            <SearchResultHead
              countText={searchFoundText(result.total, result.sceneTotal)}
              sort={filter.sort}
              sortHrefs={{
                new: searchHref(filter, { sort: 'new' }),
                old: searchHref(filter, { sort: 'old' }),
              }}
              view={filter.view}
              viewHrefs={{
                grid: searchHref(filter, { view: 'grid', page: result.page }),
                list: searchHref(filter, { view: 'list', page: result.page }),
              }}
              query={savedSearchQuery(filter)}
              saved={savedId !== null}
              defaultName={defaultName}
              reserve={
                // 「この条件で毎回予約」は結果より目立たせない。語が空なら出さない（reservation.md §8.1）
                filter.terms.length === 0 ? null : (
                  <AlwaysReserveButton
                    target={{
                      keyword: filter.terms.join(' '),
                      channelId: filter.channelId,
                      genreLv1: filter.genre?.lv1 ?? null,
                    }}
                    enabled={keywordRuleId !== null}
                    ruleId={keywordRuleId}
                    compact
                  />
                )
              }
            />
            {notice === null ? null : <p className="m-0 text-caption text-sub">{notice}</p>}
            {filter.view === 'grid' ? (
              <SearchGrid label={SEARCH_RESULTS_LABEL}>
                {result.items.map((item) => (
                  <ProgramTile
                    key={item.id}
                    item={item}
                    href={detailHref(item.id)}
                    now={now}
                    scenes={result.scenes.get(item.id)}
                  />
                ))}
              </SearchGrid>
            ) : (
              <ul
                aria-label={SEARCH_RESULTS_LABEL}
                className="m-0 list-none overflow-hidden rounded-list border border-border-soft bg-surface p-0 max-pc:-mx-4 max-pc:rounded-none max-pc:border-x-0"
              >
                {result.items.map((item) => (
                  <SearchResult
                    key={item.id}
                    item={item}
                    terms={filter.terms}
                    scenes={result.scenes.get(item.id)}
                    detailHref={detailHref(item.id)}
                    now={now}
                  />
                ))}
              </ul>
            )}
            <Pager
              page={result.page}
              pageCount={result.pageCount}
              hrefFor={(page) => searchHref(filter, { page })}
            />
          </>
        )}

        {selectedId === null ? null : (
          <SelectedProgramDetail programId={selectedId} userId={user.id} now={now} />
        )}
      </div>
    </AppShell>
  );
}

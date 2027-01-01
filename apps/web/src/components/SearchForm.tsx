/**
 * 検索の入力と絞り込みのフォーム。検索の画面（`/search`）で使用する。
 *
 * @see docs/design/search-browse.md §4.1
 * @module
 */
import { displayText } from '@mirune/shared/domain';
import type { ReactNode } from 'react';
import { CHANNEL_TYPE_LABELS } from '../lib/channel-type-tabs';
import type { SearchFilter, SearchChannel } from '../lib/search';
import { groupSearchChannels } from '../lib/search-channels';
import { genreOptionGroups, genreParam } from '../lib/program-filter';
import { SEARCH_PLACEHOLDER, searchScopeNote } from '../lib/search-messages';
import { SearchScopePills } from './SearchScopePills';
import { PlayableToggle } from './search/PlayableToggle';

/** 絞り込みの欄のclass */
const FIELD = 'flex flex-col gap-1 text-caption text-sub max-pc:flex-[1_1_calc(50%-16px)]';
/** 絞り込みの選択欄のclass */
const SELECT =
  'min-h-9 max-w-full rounded-control border border-border bg-surface px-2 text-small text-text max-pc:min-h-11 max-pc:w-full';

/**
 * 検索の入力と絞り込み（検索する場所・局・ジャンル・再生できるもののみ）。GETで送るので、条件はURLに残る。
 * 検索語が空でも、局・ジャンルを選んでいれば、その条件で探す。期間の欄は出さないが、URLにあれば保つ。
 * 並び・表示も保つ（docs/design/search-browse.md §4.1・§5）
 */
export function SearchForm({
  filter,
  channels,
  captionsEnabled,
  audioEnabled,
  telopEnabled,
  savedBar,
}: {
  /** いまの検索の条件 */
  filter: SearchFilter;
  /** 局の選択肢 */
  channels: SearchChannel[];
  /** 字幕を取り出すジャンルを選んでいる（探す場所を出す）。何も選んでいなければfalse */
  captionsEnabled: boolean;
  /** 文字起こしを追加している（探す場所に「音声」を出す） */
  audioEnabled: boolean;
  /** テロップの読み取りが使える（探す場所に「テロップ」を出す） */
  telopEnabled: boolean;
  /** 語の欄の下に置く、よく検索する条件のチップ */
  savedBar?: ReactNode;
}) {
  const genreValue = filter.genre === null ? '' : genreParam(filter.genre);
  // 同じ名前の局は1つの選択肢にまとめてあるので、まとめた中のどの局が選ばれていても、その選択肢を選んだ形にする
  const selectedChannel =
    filter.channelId === null
      ? undefined
      : channels.find((channel) => channel.ids.includes(filter.channelId ?? -1));
  const channelGroups = groupSearchChannels(channels);
  const channelOption = (channel: SearchChannel) => (
    <option key={channel.id} value={channel.id}>
      {displayText(channel.name)}
    </option>
  );
  return (
    <form className="flex flex-col gap-3" action="/search" method="get" role="search">
      <div className="flex gap-2">
        <label className="flex min-w-0 flex-1">
          <span className="visually-hidden">キーワード</span>
          <input
            className="min-h-13 min-w-0 flex-1 rounded-card border border-border bg-surface px-4 text-title text-text"
            type="search"
            name="q"
            defaultValue={filter.raw}
            placeholder={SEARCH_PLACEHOLDER}
            maxLength={200}
            autoComplete="off"
            enterKeyHint="search"
          />
        </label>
        <button
          type="submit"
          className="min-h-13 flex-none cursor-pointer rounded-card border-none bg-action px-5.5 text-body-size font-bold text-on-action"
        >
          検索
        </button>
      </div>
      {savedBar}
      {filter.seriesId === null ? null : (
        <input type="hidden" name="series" value={filter.seriesId} />
      )}
      {filter.from === null ? null : <input type="hidden" name="from" value={filter.from} />}
      {filter.to === null ? null : <input type="hidden" name="to" value={filter.to} />}
      {filter.sort === 'new' ? null : <input type="hidden" name="sort" value={filter.sort} />}
      {filter.view === 'grid' ? null : <input type="hidden" name="view" value={filter.view} />}
      <p className="m-0 text-body-size text-text">
        {searchScopeNote({ captions: captionsEnabled, audio: audioEnabled, telop: telopEnabled })}
      </p>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        {captionsEnabled || audioEnabled || telopEnabled ? (
          <SearchScopePills
            scope={filter.scope}
            captions={captionsEnabled}
            audio={audioEnabled}
            telop={telopEnabled}
          />
        ) : null}
        <label className={FIELD}>
          <span>チャンネル</span>
          <select
            name="channel"
            className={SELECT}
            defaultValue={selectedChannel === undefined ? '' : String(selectedChannel.id)}
          >
            <option value="">すべて</option>
            {/* 放送の種類が2つ以上あるときは、種類でまとめる（局が多いと1列では探しにくい） */}
            {channelGroups.length > 1
              ? channelGroups.map((group) => (
                  <optgroup key={group.type} label={CHANNEL_TYPE_LABELS[group.type]}>
                    {group.channels.map(channelOption)}
                  </optgroup>
                ))
              : channels.map(channelOption)}
          </select>
        </label>
        <label className={FIELD}>
          <span>ジャンル</span>
          <select name="genre" className={SELECT} defaultValue={genreValue}>
            <option value="">すべて</option>
            {genreOptionGroups().map((group) => (
              <optgroup key={group.major.value} label={group.major.label}>
                <option value={group.major.value}>{group.major.label}（すべて）</option>
                {group.minors.map((minor) => (
                  <option key={minor.value} value={minor.value}>
                    {minor.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <PlayableToggle initial={filter.playableOnly} />
      </div>
    </form>
  );
}

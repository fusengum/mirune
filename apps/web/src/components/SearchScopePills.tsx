/**
 * 検索の「探す場所」（番組情報・字幕・音声・テロップ）の切り替え。検索のフォームで使用する。
 *
 * @module
 */
'use client';

import { useState } from 'react';
import type { SearchPlace, SearchScope } from '../lib/caption-search';
import {
  SEARCH_PLACE_AUDIO,
  SEARCH_PLACE_CAPTIONS,
  SEARCH_PLACE_INFO,
  SEARCH_PLACE_LABEL,
  SEARCH_PLACE_TELOP,
} from '../lib/search-messages';
import { PILL } from './search/classes';

/** 探す場所の表示名 */
const LABELS: Record<SearchPlace, string> = {
  info: SEARCH_PLACE_INFO,
  captions: SEARCH_PLACE_CAPTIONS,
  audio: SEARCH_PLACE_AUDIO,
  telop: SEARCH_PLACE_TELOP,
};

/**
 * 探す場所（番組情報・字幕・音声・テロップ）の切り替え。フォームの一部で、選んだ場所が`in`として送られる
 * （複数なら`in=info&in=captions`。検索の結果のURLは、すべてのときは`in`を付けない）。
 * 出すのは、この環境で探せる場所のみ（字幕は取り出すジャンルを選んでいるとき、音声は文字起こしを追加しているとき、テロップは読み取りが使えるとき）。
 * すべてを切にはできない（最後の1つは切にできない）
 */
export function SearchScopePills({
  scope,
  captions,
  audio,
  telop,
}: {
  /** いま選択している探す場所 */
  scope: SearchScope;
  /** 字幕を探せるか（取り出すジャンルを選んでいる） */
  captions: boolean;
  /** 音声を探せるか（文字起こしを追加している） */
  audio: boolean;
  /** テロップを探せるか（読み取りが使える） */
  telop: boolean;
}) {
  const places: SearchPlace[] = [
    'info',
    ...(captions ? (['captions'] as const) : []),
    ...(audio ? (['audio'] as const) : []),
    ...(telop ? (['telop'] as const) : []),
  ];
  const [on, setOn] = useState<SearchPlace[]>(scope.filter((place) => places.includes(place)));
  return (
    <fieldset className="m-0 min-w-0 flex-[1_1_100%] border-none p-0">
      <legend className="mb-1 p-0 text-caption text-sub">{SEARCH_PLACE_LABEL}</legend>
      <div className="flex flex-wrap gap-2">
        {places.map((place) => (
          <label key={place} className={PILL}>
            <input
              type="checkbox"
              name="in"
              value={place}
              checked={on.includes(place)}
              onChange={(event) => {
                const next = event.target.checked
                  ? places.filter((p) => p === place || on.includes(p))
                  : on.filter((p) => p !== place);
                if (next.length > 0) setOn(next);
              }}
            />
            {LABELS[place]}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

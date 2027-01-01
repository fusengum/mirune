/**
 * 設定「テロップの読み取り」の画面の中身。
 *
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
'use client';

import { useEffect, useRef, useState } from 'react';
import { fetchLive } from '../../../lib/live-poller';
import type { CmGenreChoice } from '../../../lib/settings-cm-genres';
import { TELOP_UNREADABLE_TEXT } from '../../../lib/telop-messages';
import { type TelopStatus, parseTelopStatus } from '../../../lib/telop-status-wire';
import { TRANSCRIPT_UNREADABLE_BADGE } from '../../../lib/transcript-messages';
import {
  TRANSCRIPT_RECENT_FIRST,
  TRANSCRIPT_RECENT_STEP,
} from '../../../lib/transcript-status-wire';
import { useLivePoll } from '../../useLivePoll';
import { LiveStaleNote } from '../LiveStaleNote';
import { TelopRecentCard } from './TelopRecentCard';
import { TelopSettingsCard } from './TelopSettingsCard';
import { TelopStatusCard, TelopUnreadableCard } from './TelopStatusCard';

/** 取り直す間隔（ミリ秒）。今の番組の進みを見るので、「処理の状況」と同じ5秒おき */
export const TELOP_POLL_MS = 5_000;
/** テロップの読み取りの状況を返すAPIのURL */
export const TELOP_STATUS_URL = '/api/status/telops';

/**
 * 設定「テロップの読み取り」の中身を表示する。状態のカード（マシンごと）、最近の読み取りのカード、設定のカードを出す。
 * 最初はサーバーで読んだ状況を描き、そのあとは数秒おきにAPIから取り直して差し替える（画面は読み直さない）。
 * 追加していない環境（どのマシンも入れていない）では、選ぶものがないので設定のカードを出さない。
 * Redisを読めない、状態のキーがない（workerが止まっている）ときも、設定のカードは出す。
 */
export function TelopView({
  initial,
  choices,
}: {
  /** サーバーで読んだ最初の状況 */
  initial: TelopStatus;
  /** 設定のカードで選択できるジャンルの一覧 */
  choices: readonly CmGenreChoice[];
}) {
  const [status, setStatus] = useState(initial);
  // 最近完了した番組の件数。「もっと見る」で増やし、取り直しのたびに同じ件数を頼む
  const [recentLimit, setRecentLimit] = useState(TRANSCRIPT_RECENT_FIRST);
  const [loadingMore, setLoadingMore] = useState(false);
  const [stale, setStale] = useState(false);
  const refreshNow = useLivePoll({
    intervalMs: TELOP_POLL_MS,
    run: (signal) =>
      fetchLive(`${TELOP_STATUS_URL}?recent=${recentLimit}`, parseTelopStatus, signal),
    onData: (next) => {
      setStatus(next);
      setLoadingMore(false);
    },
    onStale: setStale,
  });
  // 件数を増やしたら、すぐ取り直す（runが新しい件数になったあと）
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    refreshNow();
  }, [recentLimit, refreshNow]);

  const allAbsent = status.workers.length > 0 && status.workers.every((w) => w.state === 'absent');
  return (
    <>
      {stale ? <LiveStaleNote /> : null}
      {status.workers.length === 0 ? (
        <TelopUnreadableCard badge={TRANSCRIPT_UNREADABLE_BADGE} text={TELOP_UNREADABLE_TEXT} />
      ) : (
        status.workers.map((worker, index) => (
          <TelopStatusCard
            key={worker.label}
            worker={worker}
            status={status}
            showMachine={status.workers.length > 1}
            showFailures={index === 0}
            onChanged={refreshNow}
          />
        ))
      )}
      <TelopRecentCard
        status={status}
        loadingMore={loadingMore}
        onMore={() => {
          setLoadingMore(true);
          setRecentLimit((n) => n + TRANSCRIPT_RECENT_STEP);
        }}
      />
      {allAbsent ? null : (
        <TelopSettingsCard
          choices={choices}
          enabled={status.settings.enabled}
          genres={status.settings.genres}
          onSaved={refreshNow}
        />
      )}
    </>
  );
}

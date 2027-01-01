/**
 * 設定「音声の文字起こし」の画面の中身。
 *
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
'use client';

import { useEffect, useRef, useState } from 'react';
import { fetchLive } from '../../../lib/live-poller';
import type { CmGenreChoice } from '../../../lib/settings-cm-genres';
import {
  TRANSCRIPT_UNREADABLE_BADGE,
  TRANSCRIPT_UNREADABLE_TEXT,
} from '../../../lib/transcript-messages';
import {
  TRANSCRIPT_RECENT_FIRST,
  TRANSCRIPT_RECENT_STEP,
  type TranscriptStatus,
  parseTranscriptStatus,
} from '../../../lib/transcript-status-wire';
import { useLivePoll } from '../../useLivePoll';
import { LiveStaleNote } from '../LiveStaleNote';
import { TranscriptRecentCard } from './TranscriptRecentCard';
import { TranscriptStatusCard, TranscriptUnreadableCard } from './TranscriptStatusCard';
import { TranscriptSettingsCard } from './TranscriptSettingsCard';

/** 取り直す間隔（ミリ秒）。取得の進みと今の番組の進みを見るので、「処理の状況」と同じ5秒おき */
export const TRANSCRIPT_POLL_MS = 5_000;
/** 文字起こしの状況を返すAPIのURL */
export const TRANSCRIPT_STATUS_URL = '/api/status/transcripts';

/**
 * 設定「音声の文字起こし」の中身を表示する。状態のカード（マシンごと）、最近の文字起こしのカード、設定のカード。
 * 最初はサーバーで読んだ状況を描き、そのあとは数秒おきにAPIから取り直して差し替える（画面は読み直さない）。
 * 追加していない環境（どのマシンも入れていない）では、選ぶものがないので設定のカードを出さない。
 * Redisを読めない、状態のキーがない（workerが止まっている）ときも、設定のカードは出す。
 */
export function TranscriptView({
  initial,
  choices,
}: {
  /** サーバーで読んだ最初の状況 */
  initial: TranscriptStatus;
  /** 設定のカードで選択できるジャンルの一覧 */
  choices: readonly CmGenreChoice[];
}) {
  const [status, setStatus] = useState(initial);
  // 最近完了した番組の件数。「もっと見る」で増やし、取り直しのたびに同じ件数を頼む
  const [recentLimit, setRecentLimit] = useState(TRANSCRIPT_RECENT_FIRST);
  const [loadingMore, setLoadingMore] = useState(false);
  const [stale, setStale] = useState(false);
  const refreshNow = useLivePoll({
    intervalMs: TRANSCRIPT_POLL_MS,
    run: (signal) =>
      fetchLive(`${TRANSCRIPT_STATUS_URL}?recent=${recentLimit}`, parseTranscriptStatus, signal),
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

  const allAbsent =
    status.workers.length > 0 && status.workers.every((w) => !w.configured || w.state === 'absent');
  return (
    <>
      {stale ? <LiveStaleNote /> : null}
      {status.workers.length === 0 ? (
        <TranscriptUnreadableCard
          badge={TRANSCRIPT_UNREADABLE_BADGE}
          text={TRANSCRIPT_UNREADABLE_TEXT}
        />
      ) : (
        status.workers.map((worker, index) => (
          <TranscriptStatusCard
            key={worker.label}
            worker={worker}
            status={status}
            showMachine={status.workers.length > 1}
            showFailures={index === 0}
            onChanged={refreshNow}
          />
        ))
      )}
      <TranscriptRecentCard
        status={status}
        loadingMore={loadingMore}
        onMore={() => {
          setLoadingMore(true);
          setRecentLimit((n) => n + TRANSCRIPT_RECENT_STEP);
        }}
      />
      {allAbsent ? null : (
        <TranscriptSettingsCard
          choices={choices}
          enabled={status.settings.enabled}
          genres={status.settings.genres}
          onSaved={refreshNow}
        />
      )}
    </>
  );
}

/**
 * 残した番組のDR（放送画質）を残す進み具合の案内。番組の詳細で使う。
 *
 * `GET /api/programs/{programId}/keep`を数秒ごとに呼んで更新する。
 *
 * @see docs/design/motion.md §5
 * @module
 */

'use client';

import { useState } from 'react';
import {
  broadcastCopyNote,
  isBroadcastCopyInProgress,
  isBroadcastCopyProblem,
} from '../lib/keep-messages';
import { fetchLive } from '../lib/live-poller';
import { useLivePoll } from './useLivePoll';

const POLL_MS = 5_000;

/**
 * `GET /api/programs/{programId}/keep`の応答から、DR（放送画質）を残す状態と進み具合を読む。
 *
 * @param body 応答の本文
 * @returns 状態と進み具合（%）。読めなければnull
 */
function parseKeepCopy(body: unknown): { state: string | null; percent: number | null } | null {
  if (typeof body !== 'object' || body === null) return null;
  const { broadcastCopy, broadcastCopyPercent } = body as {
    broadcastCopy?: string | null;
    broadcastCopyPercent?: number | null;
  };
  return { state: broadcastCopy ?? null, percent: broadcastCopyPercent ?? null };
}

/**
 * 残した番組のDR（放送画質）の案内。準備中と進行中の間は、数秒ごとに状態と進み具合を取り直して、
 * 「DR（放送画質）を残しています（N %）」を更新する（画面は読み直さない）。
 * 終わったら（または残せなかったら）取り直しを止める。ページが隠れている間も止め、401でも止める。
 * 取り直せなくても（通信の不調）、表示はそのまま。
 */
export function KeepCopyNote({
  programId,
  state,
  percent,
  drOnly = false,
  className,
}: {
  /** 対象の番組のid */
  programId: number;
  /** ページが持っているDRを残す状態 */
  state: string | null;
  /** ページが持っている進み具合（%） */
  percent: number | null;
  /** 変換済みのない番組か（DR（放送画質）のまま残した番組など。案内に変換済みのことを書かない） */
  drOnly?: boolean;
  /** 置く場所に合わせた配置の調整 */
  className?: string | undefined;
}) {
  // 取り直した値。ページのデータが読み直された（残す・やめる）ら、そのときの値に合わせる
  // （取り直した値は、取り直したときのページの値とセットで持ち、ページの値が変わったら使わない）
  const pageKey = `${state ?? ''}:${percent ?? ''}`;
  const [polled, setPolled] = useState<{
    pageKey: string;
    state: string | null;
    percent: number | null;
  } | null>(null);
  const now = polled?.pageKey === pageKey ? polled : { state, percent };

  const watching = isBroadcastCopyInProgress(now.state);
  useLivePoll({
    enabled: watching,
    intervalMs: POLL_MS,
    run: (signal) => fetchLive(`/api/programs/${programId}/keep`, parseKeepCopy, signal),
    onData: (next) => {
      setPolled({ pageKey, ...next });
    },
  });

  // 残し終えたことはバッジ「DR」で分かるので、完了の文は出さない
  const text = now.state === 'copied' ? null : broadcastCopyNote(now.state, now.percent, drOnly);
  if (text === null) return null;
  return (
    <p className={className} role="status" data-problem={isBroadcastCopyProblem(now.state)}>
      {text}
    </p>
  );
}

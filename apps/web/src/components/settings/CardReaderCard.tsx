/**
 * カードリーダーのカード。場所、状態、「もう一度確認」を扱う。設定の「マシンとチューナー」で使用する。
 *
 * @see docs/design/paid-channels-remote-card.md §3.5
 * @see docs/design/tuner-pc-decode.md §5.1
 * @module
 */
'use client';

import { useEffect, useState } from 'react';
import type { SetupTaskView } from '@mirune/shared/domain';
import { cardReaderView } from '../../lib/card-reader-view';
import type { PaidChannelsView } from '../../lib/paid-channels';
import type { ChannelAccessSummary } from '../../lib/signals';
import {
  CARD_CHECK_FAILED_TEXT,
  CARD_DECODED_ELSEWHERE_NOTE,
  CARD_NONE_NOTE,
  CARD_NOT_CHECKED_TEXT,
  CARD_STATE_LABEL,
  CARD_TITLE,
  cardCheckedText,
} from '../../lib/machines-messages';
import { CARD_READER_VALUES, RECHECK_BUTTON, cardReaderHint } from '../../lib/setup-messages';
import { callApi, isTaskActive, useSetupTask } from '../setup/api';
import { PaidChannels } from './PaidChannels';
import shared from './Settings.module.css';

type Notice = { tone: 'ok' | 'danger' | 'warn'; text: string } | null;

/**
 * カードリーダーのカード。このマシン（録画サーバー）のカードリーダーの状態と「もう一度確認」を出す。
 *
 * 確認は録画サーバー（coordinator）が行い、画面はタスク（tasks）の結果を読む。
 * インストーラーで「使わない」にしたものは、案内の文のみを出す（変えるのはインストーラー）。
 */
export function CardReaderCard({
  initialTask,
  paid,
  accessSummary,
  decodedElsewhere = false,
}: {
  /** 直前の確認のタスク。まだないときはnull */
  initialTask: SetupTaskView | null;
  /**
   * 受信に使うチューナーが、すべてチューナーのあるマシンで復号している。録画サーバーのカードリーダーが見つからなくても
   * 警告にせず、その旨を表示する（docs/design/tuner-pc-decode.md §3.5）
   */
  decodedElsewhere?: boolean;
  /** 見られる有料の局。BS・CSの局がなければ出さない */
  paid: PaidChannelsView;
  /** 局ごとの視聴可否の要約。まだ確かめていないときはnull */
  accessSummary: ChannelAccessSummary | null;
}) {
  const [taskId, setTaskId] = useState<number | null>(null);
  const [last, setLast] = useState<SetupTaskView | null>(initialTask);
  const [notice, setNotice] = useState<Notice>(null);
  const task = useSetupTask(taskId, null, {
    intervalMs: 1500,
    onFinished: (done) => {
      if (done.status === 'done') setLast(done);
      else setNotice({ tone: 'danger', text: CARD_CHECK_FAILED_TEXT });
    },
  });
  const checking = taskId !== null && (task === null || isTaskActive(task));

  const recheck = async () => {
    setNotice(null);
    const result = await callApi<{ taskId: number }>(
      'POST',
      '/api/settings/card-reader/check',
    ).catch(() => null);
    if (result?.ok === true && result.body?.taskId !== undefined) setTaskId(result.body.taskId);
    else setNotice({ tone: 'danger', text: CARD_CHECK_FAILED_TEXT });
  };

  // 一度も確認していない環境では、開いたときに確認する
  useEffect(() => {
    if (initialTask !== null) return;
    let stopped = false;
    void callApi<{ taskId: number }>('POST', '/api/settings/card-reader/check')
      .then((result) => {
        if (stopped) return;
        if (result.ok && result.body?.taskId !== undefined) setTaskId(result.body.taskId);
        else setNotice({ tone: 'danger', text: CARD_CHECK_FAILED_TEXT });
      })
      .catch(() => {
        if (!stopped) setNotice({ tone: 'danger', text: CARD_CHECK_FAILED_TEXT });
      });
    return () => {
      stopped = true;
    };
  }, [initialTask]);

  const view = cardReaderView(last);
  const state = checking ? 'checking' : view.state;
  const hint =
    state === null || state === 'ok' || state === 'checking' || state === 'detected' ? null : state;
  // 録画サーバーのカードを使わない構成で、このマシンにカードリーダーがない
  const notNeeded = decodedElsewhere && (view.place === 'none' || hint !== null);

  return (
    <section className={shared.card} aria-labelledby="card-reader-heading">
      <h2 id="card-reader-heading" className={shared.cardTitle}>
        {CARD_TITLE}
      </h2>
      {notNeeded ? (
        <p className={shared.muted}>{CARD_DECODED_ELSEWHERE_NOTE}</p>
      ) : view.place === 'none' ? (
        <p className={shared.muted}>{CARD_NONE_NOTE}</p>
      ) : (
        <>
          <dl className={shared.kv}>
            <dt>{CARD_STATE_LABEL}</dt>
            <dd>
              {state === null ? (
                CARD_NOT_CHECKED_TEXT
              ) : (
                <>
                  <span
                    className={
                      state === 'ok' || state === 'detected'
                        ? shared.ok
                        : state === 'checking'
                          ? shared.muted
                          : shared.danger
                    }
                  >
                    {CARD_READER_VALUES[state]}
                  </span>
                  {view.checkedAt === null || checking ? null : (
                    <span className={shared.muted}>
                      {cardCheckedText(new Date(view.checkedAt))}
                    </span>
                  )}
                </>
              )}
            </dd>
          </dl>
          {hint === null ? null : (
            <div className={shared.notice} data-tone="warn">
              {cardReaderHint(hint)}
            </div>
          )}
          {notice === null ? null : (
            <div className={shared.notice} data-tone={notice.tone}>
              {notice.text}
            </div>
          )}
          <div className={shared.actions}>
            <button
              type="button"
              className={shared.button}
              disabled={checking}
              aria-busy={checking}
              onClick={() => void recheck()}
            >
              {RECHECK_BUTTON}
            </button>
          </div>
        </>
      )}
      {notNeeded ? (
        <PaidChannels view={paid} cardState={null} accessSummary={accessSummary} />
      ) : view.place === 'none' ? null : (
        <PaidChannels view={paid} cardState={state} accessSummary={accessSummary} />
      )}
    </section>
  );
}

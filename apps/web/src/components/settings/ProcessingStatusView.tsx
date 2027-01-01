/**
 * 設定の「処理の状況」の中身。
 *
 * 初期表示はサーバーで読んだ状況を使い、以後は{@link PROCESSING_STATUS_URL}（GET /api/status/processing）から
 * 取り直す。
 *
 * @see docs/design/settings.md §12
 * @see docs/design/motion.md §5
 * @module
 */

'use client';

import Link from 'next/link';
import { useState, useSyncExternalStore } from 'react';
import { fetchLive } from '../../lib/live-poller';
import {
  CANCELLED_NOTE,
  CANCELLED_TITLE,
  CONVERTING_EMPTY,
  CONVERTING_TITLE,
  FAILED_LINK_LABEL,
  FAILED_NONE,
  FAILED_TITLE,
  QUEUE_EMPTY,
  QUEUE_TITLE,
  RECENT_EMPTY,
  RECENT_TITLE,
  URGENT_LABEL,
  URGENT_NOTE,
  cancelConfirmLines,
  etaText,
  failedText,
  finishedText,
  isCheckingSource,
  moreQueuedText,
  percentText,
  stageText,
  tookText,
  waitingReason,
  waitingText,
  waitingTone,
} from '../../lib/convert-status-messages';
import { formatStart, programMeta } from '../../lib/format';
import {
  type ProcessingSectionKey,
  buildProcessingOverview,
  sectionOpenByDefault,
} from '../../lib/processing-overview';
import { CONVERT_UNUSED_TEXT, KEEP_COPY_NOTE_DR } from '../../lib/processing-status-messages';
import {
  type ProcessingStatus,
  convertRowKey,
  recentRowKey,
  reviveProcessingStatus,
} from '../../lib/processing-status-wire';
import { useLivePoll } from '../useLivePoll';
import { LiveStaleNote } from './LiveStaleNote';
import { CaptionExtractSection } from './CaptionExtractSection';
import { CmProcessingSection } from './CmProcessingSection';
import { ExportProcessingSection } from './ExportProcessingSection';
import {
  CancelConvertButton,
  ConvertActionsProvider,
  RestartConvertButton,
} from './ConvertActions';
import { KeepCopySection } from './KeepCopySection';
import { ProcessingOverview } from './ProcessingOverview';
import { ProcessingSectionFrame } from './ProcessingSectionFrame';
import { ShowMoreList } from './ShowMoreList';
import { StoreCopySection } from './StoreCopySection';
import { TelopProcessingSection } from './telops/TelopProcessingSection';
import { TranscriptProcessingSection } from './transcripts/TranscriptProcessingSection';
import local from './ProcessingStatus.module.css';
import styles from './Settings.module.css';

/** 取り直す間隔。変換の進み具合は5秒おきに記録されるので、それに合わせる */
export const PROCESSING_STATUS_POLL_MS = 5_000;
/** 処理の状況を取るAPIのパス */
export const PROCESSING_STATUS_URL = '/api/status/processing';
/** スマートフォンの幅（ProcessingStatus.module.cssの切り替えと同じ） */
const NARROW_QUERY = '(max-width: 720px)';

const subscribeNarrow = (onChange: () => void): (() => void) => {
  const query = window.matchMedia(NARROW_QUERY);
  query.addEventListener('change', onChange);
  return () => {
    query.removeEventListener('change', onChange);
  };
};
const readNarrow = (): boolean => window.matchMedia(NARROW_QUERY).matches;

/**
 * 「処理の状況」の中身を表示する。上に処理ごとの要約（状態と件数のタイル）を並べ、その下に処理ごとの区画を出す：
 * 変換（いま変換している番組の進み具合、変換待ちの先頭、最近完了した変換、失敗した数）、
 * CMスキップ（ロゴの解析、番組ごとにCMの位置を調べる処理）、残した番組のDR（放送画質）、字幕の取り出し（待ちと実行中の数）、
 * 録画のバックアップ（バックアップ先があるときのみ）。
 * 区画は問題のあるもの（失敗、処理が進まない理由がある、読み込みの失敗）を先に出し、広い画面では2列に並べる。
 * 処理のない・使用していない区画（スマートフォンの幅では問題のない区画）は閉じておき、見出しかタイルの選択で開く
 * （利用者が開け閉めしたら、それを優先する）。
 * 最初はサーバーで読んだ状況を描き、そのあとは数秒おきにAPIから取り直して状態を差し替える（画面は読み直さない。
 * 画面の切り替わりの動きが自動の更新で走らないようにするため）。
 * 行のkeyは番組などのidで安定させ、差し替えで行が作り直されないようにする。
 * ページが見えている間のみ取り直し、401（入り直しが必要）が返ったら止める。
 */
export function ProcessingStatusView({
  initial,
  isAdmin = false,
}: {
  /** サーバーで読んだ最初の状況 */
  initial: ProcessingStatus;
  /** 管理者か（録画のバックアップの失敗の再実行を出す） */
  isAdmin?: boolean;
}) {
  const [data, setData] = useState(initial);
  const [stale, setStale] = useState(false);
  // 利用者が開け閉めした区画（ないものは状態から決める）
  const [toggled, setToggled] = useState<Partial<Record<ProcessingSectionKey, boolean>>>({});
  // サーバーで描くときは広い画面として描き、ブラウザで幅に合わせ直す
  const narrow = useSyncExternalStore(subscribeNarrow, readNarrow, () => false);
  const refreshNow = useLivePoll({
    intervalMs: PROCESSING_STATUS_POLL_MS,
    run: (signal) => fetchLive(PROCESSING_STATUS_URL, reviveProcessingStatus, signal),
    onData: setData,
    onStale: setStale,
  });
  const { cm, keepCopy, storeCopy, caption, transcript, telop } = data;
  const dr = data.storeMode === 'dr';
  const overview = buildProcessingOverview(data);

  const sectionBody = (key: ProcessingSectionKey) => {
    switch (key) {
      case 'convert':
        return <ConvertSection data={data} onChanged={refreshNow} />;
      case 'storeCopy':
        return <StoreCopySection status={storeCopy} onChanged={refreshNow} />;
      case 'cm':
        return <CmProcessingSection status={cm} />;
      case 'keepCopy':
        return <KeepCopySection status={keepCopy} {...(dr ? { note: KEEP_COPY_NOTE_DR } : {})} />;
      case 'caption':
        return <CaptionExtractSection status={caption} />;
      case 'transcript':
        return <TranscriptProcessingSection line={transcript} />;
      case 'telop':
        return <TelopProcessingSection line={telop} />;
      case 'export':
        return (
          <ExportProcessingSection status={data.export} canRetry={isAdmin} onChanged={refreshNow} />
        );
    }
  };

  return (
    <>
      {stale ? <LiveStaleNote /> : null}
      <ProcessingOverview
        items={overview}
        onSelect={(key) => {
          setToggled((t) => ({ ...t, [key]: true }));
        }}
      />
      <div className={local.sections}>
        {overview.map((item) => {
          const open = toggled[item.key] ?? sectionOpenByDefault(item.state, narrow);
          return (
            <ProcessingSectionFrame
              key={item.key}
              item={item}
              open={open}
              onToggle={() => {
                setToggled((t) => ({ ...t, [item.key]: !open }));
              }}
            >
              {sectionBody(item.key)}
            </ProcessingSectionFrame>
          );
        })}
      </div>
      <p className={styles.cardNote}>{formatStart(data.convert.generatedAt)}の状況です。</p>
    </>
  );
}

/**
 * 変換の区画の中身（変換中、変換待ち、取り消した変換、最近完了した変換、失敗）。
 * DR（放送画質）のまま残す間は1文に替え、切り替えの前の変換中・変換待ち・失敗があるときのみその行を出す。
 * 取り消した変換と最近完了した変換は出さない（docs/design/dr-store.md §16.1・§16.2）
 */
function ConvertSection({
  data,
  onChanged,
}: {
  /** 処理の状況 */
  data: ProcessingStatus;
  /** 取り消しなどのあと、画面の状況を取り直すのに呼ぶ */
  onChanged: () => void;
}) {
  const status = data.convert;
  const dr = data.storeMode === 'dr';
  const reason = waitingReason({
    queuedCount: status.queuedCount,
    activeCount: status.active.length,
    machines: status.machines,
    hour: status.hour,
  });
  const restQueued = status.queuedCount - status.queuedTop.length;
  const confirmLines = (item: {
    programName: string;
    overwriteAt: Date | null;
    kept: boolean;
  }): string[] =>
    cancelConfirmLines({
      programName: item.programName,
      overwriteAt: item.overwriteAt,
      kept: item.kept,
      now: status.generatedAt,
    });

  return (
    <ConvertActionsProvider onChanged={onChanged}>
      {dr ? <p className={styles.cardNote}>{CONVERT_UNUSED_TEXT}</p> : null}

      {dr || reason === null ? null : (
        <p
          className={styles.notice}
          {...(waitingTone(reason) === 'warn' ? { 'data-tone': 'warn' } : {})}
          role="status"
        >
          {waitingText(reason)}
        </p>
      )}

      {status.failedCount === 0 ? null : (
        <section className={local.block} aria-labelledby="failed-heading">
          <h3 id="failed-heading" className={local.blockTitle}>
            {FAILED_TITLE}
          </h3>
          <p className={styles.notice} data-tone="danger" role="status">
            {failedText(status.failedCount)}
          </p>
          <div className={styles.actions}>
            <Link href="/status" className={styles.button}>
              {FAILED_LINK_LABEL}
            </Link>
          </div>
        </section>
      )}

      {dr && status.active.length === 0 ? null : (
        <section className={local.block} aria-labelledby="converting-heading">
          <h3 id="converting-heading" className={local.blockTitle}>
            {CONVERTING_TITLE}
          </h3>
          {status.active.length === 0 ? (
            <p className={styles.muted}>{CONVERTING_EMPTY}</p>
          ) : (
            <ul className={styles.list}>
              {status.active.map((item) => {
                // 取り出しと変換は、それぞれの段の割合を出す（確認の段は短いので割合を持たない）。
                // 取り出しが済んで元の映像を確かめている間は、バーを満たし、割合と残りの目安は出さない
                const checking = isCheckingSource(item.stage, item.percent);
                const measured = item.stage !== 'verifying' && !checking;
                const percent = measured ? percentText(item.percent) : null;
                const eta = measured ? etaText(item.etaSec) : null;
                return (
                  <li key={convertRowKey(item)} className={local.item}>
                    <div className={local.itemHead}>
                      <span className={local.name}>{item.programName}</span>
                      <span className={local.meta}>
                        {programMeta({
                          startAt: item.startAt,
                          durationMs: item.durationMs,
                          channelName: item.channelName,
                        })}
                      </span>
                    </div>
                    <div className={local.progressRow}>
                      <div
                        className={local.track}
                        role="progressbar"
                        aria-label={`${item.programName}の変換の進み具合`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        {...(measured && item.percent !== null
                          ? { 'aria-valuenow': Math.floor(item.percent) }
                          : {})}
                      >
                        {/* 割合が分からない間と分かる間で、同じ要素の幅だけを動かす（作り直さない） */}
                        <div
                          className={
                            item.stage === 'encoding' && item.percent === null
                              ? `${local.fill} ${local.fillUnknown}`
                              : local.fill
                          }
                          style={{
                            width: `${item.stage === 'verifying' || checking ? 100 : (item.percent ?? 0)}%`,
                          }}
                        />
                      </div>
                      <span className={local.percent}>{percent ?? '—'}</span>
                    </div>
                    <div className={local.itemFoot}>
                      <div className={local.detail}>
                        <span>{stageText(item.stage, item.percent, item.redecoding === true)}</span>
                        {eta === null ? null : <span>{eta}</span>}
                        {item.machine === null ? null : <span>{item.machine}</span>}
                      </div>
                      <CancelConvertButton
                        mediaId={item.mediaId}
                        programName={item.programName}
                        lines={confirmLines(item)}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {dr && status.queuedCount === 0 ? null : (
        <section className={local.block} aria-labelledby="queue-heading">
          <h3 id="queue-heading" className={local.blockTitle}>
            {QUEUE_TITLE}
          </h3>
          {status.queuedCount === 0 ? (
            <p className={styles.muted}>{QUEUE_EMPTY}</p>
          ) : (
            <>
              <ShowMoreList
                items={status.queuedTop}
                render={(item) => (
                  <li key={convertRowKey(item)} className={local.row}>
                    <div className={local.rowBody}>
                      <div className={local.itemHead}>
                        <span className={local.name}>{item.programName}</span>
                        {item.urgent ? <span className={styles.tag}>{URGENT_LABEL}</span> : null}
                      </div>
                      <span className={local.meta}>
                        {programMeta({
                          startAt: item.startAt,
                          durationMs: item.durationMs,
                          channelName: item.channelName,
                        })}
                      </span>
                    </div>
                    <CancelConvertButton
                      mediaId={item.mediaId}
                      programName={item.programName}
                      lines={confirmLines(item)}
                    />
                  </li>
                )}
              />
              {restQueued > 0 ? <p className={local.more}>{moreQueuedText(restQueued)}</p> : null}
              {status.queuedUrgentCount > 0 ? (
                <p className={styles.cardNote}>{URGENT_NOTE}</p>
              ) : null}
            </>
          )}
        </section>
      )}

      {dr || status.cancelled.length === 0 ? null : (
        <section className={local.block} aria-labelledby="cancelled-heading">
          <h3 id="cancelled-heading" className={local.blockTitle}>
            {CANCELLED_TITLE}
          </h3>
          <p className={styles.cardNote}>{CANCELLED_NOTE}</p>
          <ShowMoreList
            items={status.cancelled}
            render={(item) => (
              <li key={convertRowKey(item)} className={local.row}>
                <div className={local.rowBody}>
                  <span className={local.name}>{item.programName}</span>
                  <span className={local.meta}>
                    {programMeta({
                      startAt: item.startAt,
                      durationMs: item.durationMs,
                      channelName: item.channelName,
                    })}
                  </span>
                </div>
                <RestartConvertButton mediaId={item.mediaId} programName={item.programName} />
              </li>
            )}
          />
        </section>
      )}

      {dr ? null : (
        <section className={local.block} aria-labelledby="recent-heading">
          <h3 id="recent-heading" className={local.blockTitle}>
            {RECENT_TITLE}
          </h3>
          {status.recent.length === 0 ? (
            <p className={styles.muted}>{RECENT_EMPTY}</p>
          ) : (
            <ShowMoreList
              items={status.recent}
              render={(item) => (
                <li key={recentRowKey(item)} className={local.row}>
                  <div className={local.rowBody}>
                    <span className={local.name}>{item.programName}</span>
                    <span className={local.meta}>
                      {programMeta({
                        startAt: item.startAt,
                        durationMs: item.durationMs,
                        channelName: item.channelName,
                      })}
                    </span>
                    <span className={local.detail}>
                      {finishedText(formatStart(item.finishedAt), tookText(item.totalSeconds))}
                    </span>
                  </div>
                </li>
              )}
            />
          )}
        </section>
      )}

      {dr || status.failedCount > 0 ? null : <p className={styles.muted}>{FAILED_NONE}</p>}
    </ConvertActionsProvider>
  );
}

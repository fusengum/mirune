/**
 * 「処理の状況」のCMスキップの区画。設定の「処理の状況」で使用する。
 *
 * @see docs/design/settings.md §12.4
 * @module
 */
import Link from 'next/link';
import type { CmStatus } from '../../lib/cm-status';
import { etaText, percentText } from '../../lib/convert-status-messages';
import { programMeta } from '../../lib/format';
import {
  CM_QUEUE_UNREADABLE_TEXT,
  CM_SKIP_LINK_LABEL,
  CM_UNUSED_TEXT,
  DETECT_EMPTY,
  DETECT_NOTE,
  DETECT_TITLE,
  DETECT_UNNAMED,
  FAILED_NONE,
  FAILED_NOTE,
  FAILED_TITLE,
  LOGO_DETAIL_LABEL,
  LOGO_EMPTY,
  LOGO_TITLE,
  cmDetectWaitingReason,
  cmFailureReasonLabels,
  cmLogoWaitingReason,
  cmMismatchText,
  cmWaitingText,
  cmWaitingTone,
  detectStep,
  detectWaitingText,
  logoScenesText,
  logoStageText,
  logoWaitingText,
  moreFailuresText,
  stepText,
} from '../../lib/processing-status-messages';
import styles from './Settings.module.css';
import local from './ProcessingStatus.module.css';
import { ShowMoreList } from './ShowMoreList';

const CM_SKIP_HREF = '/settings/cm-skip';

/** 待ち状態を知らせる1行。`warn`は注意の色にする */
function WaitingNotice({ text, tone }: { text: string; tone: 'warn' | 'plain' }) {
  return (
    <p
      className={styles.notice}
      {...(tone === 'warn' ? { 'data-tone': 'warn' } : {})}
      role="status"
    >
      {text}
    </p>
  );
}

/** 手順の数で進むバー（割合を持たない処理） */
function StepBar({
  index,
  total,
  label,
}: {
  /** 終わった手順の数 */
  index: number;
  /** 手順の総数 */
  total: number;
  /** 読み上げの名前 */
  label: string;
}) {
  return (
    <div
      className={local.steps}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={index}
      aria-valuetext={stepText(index, total)}
    >
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={i < index ? `${local.step} ${local.stepDone}` : local.step} />
      ))}
    </div>
  );
}

/**
 * 「処理の状況」のCMスキップの区画。CMスキップを使用していなければ短い案内のみ。
 * 使用していれば、合わなくなった疑いの注意、要約のバー、ロゴの解析、CMの位置を調べている番組、分からなかった番組を出す。
 */
export function CmProcessingSection({
  status,
}: {
  /** CMスキップの処理の状況 */
  status: CmStatus;
}) {
  if (!status.used) {
    return <p className={styles.muted}>{CM_UNUSED_TEXT}</p>;
  }

  const { logo, detect, failures } = status;
  const detectReason = cmDetectWaitingReason({
    waiting: detect.waiting,
    active: detect.active.length,
    machines: status.machines,
    gate: status.gate,
    hour: status.hour,
  });
  const logoReason = cmLogoWaitingReason({
    waiting: logo.waiting,
    active: logo.active.length,
    machines: status.machines,
    gate: status.gate,
  });
  const logoWaiting = logoWaitingText(logo.waiting, logo.active.length);
  const restFailures = failures.count - failures.items.length;

  return (
    <>
      {status.mismatch.length === 0 ? null : (
        <div className={styles.notice} data-tone="warn" role="status">
          <p>{cmMismatchText(status.mismatch.map((c) => c.name))}</p>
          <div className={styles.actions} style={{ marginTop: 'var(--space-2)' }}>
            <Link href={CM_SKIP_HREF} className={styles.button}>
              {CM_SKIP_LINK_LABEL}
            </Link>
          </div>
        </div>
      )}

      {status.queueReadable ? null : <WaitingNotice text={CM_QUEUE_UNREADABLE_TEXT} tone="warn" />}

      {detectReason === null ? null : (
        <WaitingNotice
          text={cmWaitingText(detectReason, 'detect')}
          tone={cmWaitingTone(detectReason)}
        />
      )}

      <section className={local.block} aria-labelledby="cm-detect-heading">
        <h3 id="cm-detect-heading" className={local.blockTitle}>
          {DETECT_TITLE}
        </h3>
        <p className={styles.cardNote}>{DETECT_NOTE}</p>
        {detect.active.length === 0 ? (
          <p className={styles.muted}>{DETECT_EMPTY}</p>
        ) : (
          <ul className={styles.list}>
            {detect.active.map((item) => {
              const step = detectStep(item.stage);
              const name = item.programName ?? DETECT_UNNAMED;
              return (
                <li key={item.analysisId} className={local.item}>
                  <div className={local.itemHead}>
                    <span className={local.name}>{name}</span>
                    <span className={local.meta}>
                      {item.startAt === null
                        ? item.channelName
                        : programMeta({
                            startAt: item.startAt,
                            durationMs: item.durationMs,
                            channelName: item.channelName,
                          })}
                    </span>
                  </div>
                  <div className={local.progressRow}>
                    <StepBar
                      index={step.index}
                      total={step.total}
                      label={`${name}のCM解析の進み具合`}
                    />
                    <span className={local.percent}>
                      {step.index === 0 ? '—' : stepText(step.index, step.total)}
                    </span>
                  </div>
                  <div className={local.detail}>
                    <span>{step.text}</span>
                    {item.machine === null ? null : <span>{item.machine}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <p className={local.more}>{detectWaitingText(detect.waiting, detect.active.length)}</p>
      </section>

      <section className={local.block} aria-labelledby="cm-logo-heading">
        <h3 id="cm-logo-heading" className={local.blockTitle}>
          {LOGO_TITLE}
        </h3>
        {logo.active.length === 0 ? (
          <p className={styles.muted}>{LOGO_EMPTY}</p>
        ) : (
          <ul className={styles.list}>
            {logo.active.map((item) => {
              const percent = item.percent === null ? null : percentText(item.percent);
              const eta = etaText(item.etaSec);
              const scenes = logoScenesText(item.uniformScenes, item.scenes);
              return (
                <li key={item.logoId} className={local.item}>
                  <div className={local.itemHead}>
                    <span className={local.name}>{item.channelName}</span>
                  </div>
                  <div className={local.progressRow}>
                    <div
                      className={local.track}
                      role="progressbar"
                      aria-label={`${item.channelName}のロゴの解析の進み具合`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      {...(item.percent === null
                        ? {}
                        : { 'aria-valuenow': Math.floor(item.percent) })}
                    >
                      <div
                        className={
                          item.percent === null ? `${local.fill} ${local.fillUnknown}` : local.fill
                        }
                        style={{ width: `${item.percent ?? 100}%` }}
                      />
                    </div>
                    <span className={local.percent}>{percent ?? '—'}</span>
                  </div>
                  <div className={local.detail}>
                    <span>{logoStageText(item)}</span>
                    {eta === null ? null : <span>{eta}</span>}
                    {scenes === null ? null : <span>{scenes}</span>}
                    {item.machine === null ? null : <span>{item.machine}</span>}
                  </div>
                  <Link
                    href={`${CM_SKIP_HREF}/${item.channelId}`}
                    className={`${styles.button} ${local.itemButton}`}
                  >
                    {LOGO_DETAIL_LABEL}
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        {logoWaiting === null ? null : <p className={local.more}>{logoWaiting}</p>}
        {logoReason === null ? null : (
          <WaitingNotice
            text={cmWaitingText(logoReason, 'logo')}
            tone={cmWaitingTone(logoReason)}
          />
        )}
      </section>

      <section className={local.block} aria-labelledby="cm-failed-heading">
        <h3 id="cm-failed-heading" className={local.blockTitle}>
          {FAILED_TITLE}
        </h3>
        {failures.count === 0 ? (
          <p className={styles.muted}>{FAILED_NONE}</p>
        ) : (
          <>
            <p className={styles.cardNote}>{FAILED_NOTE}</p>
            <ShowMoreList
              items={failures.items}
              render={(item) => (
                <li key={item.analysisId} className={local.item}>
                  <div className={local.itemHead}>
                    <span className={local.name}>{item.programName ?? DETECT_UNNAMED}</span>
                    <span className={local.meta}>
                      {item.startAt === null
                        ? item.channelName
                        : programMeta({
                            startAt: item.startAt,
                            durationMs: item.durationMs,
                            channelName: item.channelName,
                          })}
                    </span>
                  </div>
                  <div className={local.detail}>
                    <span>{cmFailureReasonLabels[item.reason]}</span>
                  </div>
                </li>
              )}
            />
            {restFailures > 0 ? (
              <p className={local.more}>{moreFailuresText(restFailures)}</p>
            ) : null}
          </>
        )}
      </section>
    </>
  );
}

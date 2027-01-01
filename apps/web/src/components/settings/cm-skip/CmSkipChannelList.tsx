/**
 * CMスキップの局の一覧。局ごとに状態の1行とボタン1つを表示し、CMのない局は閉じた枠にまとめる。
 *
 * @see docs/design/cm-detection.md §4.15
 * @module
 */
import Link from 'next/link';
import type { CmSkipChannel } from '../../../lib/cm-skip';
import { type ChannelRow, channelRow, splitChannels } from '../../../lib/cm-skip-flow';
import {
  CHANNELS_TITLE,
  NO_CHANNELS_TEXT,
  NO_CM_NOTE,
  noCmTitle,
} from '../../../lib/cm-skip-messages';
import shared from '../Settings.module.css';
import { CmDetectToggle } from './CmDetectToggle';
import styles from './CmSkip.module.css';

/**
 * CMスキップの局の一覧を表示する。局ごとに状態の1行とボタン1つ。
 * CMのない局は閉じた枠にまとめる（ロゴを作ることはできる）。CMスキップの画面で使用する。
 */
export function CmSkipChannelList({
  channels,
}: {
  /** 一覧に出す局 */
  channels: readonly CmSkipChannel[];
}) {
  const { withCm, noCm } = splitChannels(channels);
  return (
    <section className={shared.card} aria-labelledby="cm-skip-channels">
      <h2 id="cm-skip-channels" className={shared.cardTitle}>
        {CHANNELS_TITLE}
      </h2>
      {channels.length === 0 ? (
        <p className={shared.notice}>{NO_CHANNELS_TEXT}</p>
      ) : (
        <>
          <ul className={shared.list}>
            {withCm.map((channel) => (
              <Row key={channel.channelId} row={channelRow(channel)} channel={channel} />
            ))}
          </ul>
          {noCm.length === 0 ? null : (
            <details className={shared.details}>
              <summary className={shared.summary}>{noCmTitle(noCm.length)}</summary>
              <div className={shared.detailsBody}>
                <p className={shared.cardNote}>{NO_CM_NOTE}</p>
                <ul className={shared.list}>
                  {noCm.map((channel) => (
                    <Row key={channel.channelId} row={channelRow(channel)} channel={channel} />
                  ))}
                </ul>
              </div>
            </details>
          )}
        </>
      )}
    </section>
  );
}

/** 局の状態の1行と、局のページへのボタンを表示する */
function Row({
  row,
  channel,
}: {
  /** 表示する状態の行 */
  row: ChannelRow;
  /** 対象の局 */
  channel: CmSkipChannel;
}) {
  return (
    <li className={styles.row}>
      <div className={styles.rowBody}>
        <span className={styles.rowName}>{row.name}</span>
        <span className={styles.rowStatus} data-tone={row.tone}>
          {row.status}
        </span>
        {row.warning === null ? null : <span className={styles.rowWarning}>{row.warning}</span>}
      </div>
      {channel.active === null ? null : (
        <CmDetectToggle channelId={channel.channelId} enabled={channel.detect} />
      )}
      <Link
        href={row.action.href}
        className={`${shared.button} ${styles.rowAction} ${row.action.primary ? shared.primary : ''}`}
      >
        {row.action.label}
      </Link>
    </li>
  );
}

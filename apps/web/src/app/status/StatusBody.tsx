/**
 * `/status` 全録の状態の画面の本体。局ごとの録画・変換・チューナーの状態と、停止・再開の記録を表にする。
 *
 * @module
 */
import { displayText } from '@mirune/shared/domain';
import Link from 'next/link';
import { ChannelTypeTabs } from '../../components/ChannelTypeTabs';
import {
  CHANNEL_TYPE_LABELS,
  availableTypes,
  parseChannelType,
  pickType,
  statusHref,
  typeMarks,
} from '../../lib/channel-type-tabs';
import styles from '../../components/settings/Settings.module.css';
import type { ConvertFailure } from '../../lib/convert-failures';
import { CONVERT_FALLBACK_NOTES, convertFailureReason } from '../../lib/convert-failure-messages';
import {
  formatBytes,
  formatStart,
  freePercentOf,
  programMeta,
  qualityLabels,
} from '../../lib/format';
import { retentionDaysText, ringDaysText } from '../../lib/settings-messages';
import {
  scrambleCellText,
  signalCellFullText,
  signalCellText,
  signalNoticeText,
} from '../../lib/signal-status-messages';
import type { RecordingStatus, StatusChannel, StatusEvent } from '../../lib/status';
import { storageMarkerMissingNotice } from '../../lib/storage-marker-status';
import { storageLabels } from '../../lib/storage-label';
import {
  ATTENTION_NONE_TEXT,
  FAILURES_FOLD_TITLE,
  HISTORY_EMPTY_TEXT,
  HISTORY_FOLD_TITLE,
  NORMAL_GROUP_LABEL,
  NORMAL_HINT,
  STORAGE_FOLD_TITLE,
  attentionHeading,
  failuresSummary,
  historySummary,
  normalHeading,
  splitByAttention,
  splitRecent,
  storageSummary,
} from '../../lib/status-view';
import { keepHoursBandText } from '../../lib/settings-summary';
import { ConvertFailuresPanel } from '../../components/settings/ConvertFailuresPanel';
import { Fold, ShowAll } from '../../components/settings/Fold';
import { StatusTiles } from '../../components/settings/StatusTiles';
import { Fragment } from 'react';
import local from './page.module.css';

/**
 * 局の録画の状態の文と、その色。
 *
 * @param c 局の状態
 * @returns 表示する文と、色の種類（`ok`・`muted`・`danger`）
 */
function recordingText(c: StatusChannel): { text: string; tone: 'ok' | 'muted' | 'danger' } {
  if (!c.timeshiftEnabled) return { text: '全録していません', tone: 'muted' };
  if (!c.recording) return { text: '止まっています', tone: 'danger' };
  return c.inKeepHours
    ? { text: '録画中', tone: 'ok' }
    : { text: '録画中（残さない時間帯）', tone: 'muted' };
}

/**
 * 局の変換の状況の文（変換中・変換待ち・失敗の本数）。
 *
 * @param c 局の状態
 * @returns 表示する文。何もなければ`—`
 */
function convertText(c: StatusChannel): string {
  const parts: string[] = [];
  if (c.convertActive > 0) parts.push(`変換中${c.convertActive}本`);
  if (c.convertQueued > 0) parts.push(`変換待ち${c.convertQueued}本`);
  if (c.convertFailed > 0) parts.push(`失敗${c.convertFailed}本`);
  return parts.length === 0 ? '—' : parts.join('・');
}

/**
 * 局のDR（放送画質）を残す処理の状況の文（処理中・待ち・失敗の本数。DR（放送画質）のまま残す間のみ）。
 *
 * @param c 局の状態
 * @returns 表示する文。何もなければ`—`
 */
function storeText(c: StatusChannel): string {
  const parts: string[] = [];
  if ((c.storeCopying ?? 0) > 0) parts.push(`処理中${c.storeCopying}本`);
  if ((c.storePending ?? 0) > 0) parts.push(`待ち${c.storePending}本`);
  if ((c.storeFailed ?? 0) > 0) parts.push(`失敗${c.storeFailed}本`);
  return parts.length === 0 ? '—' : parts.join('・');
}

/** DR（放送画質）のまま残す間の、「変換」の列の名前（docs/design/dr-store.md §16.3） */
const STORE_COLUMN_LABEL = 'DR（放送画質）を残す処理';
/** DR（放送画質）のまま残した番組（残していない分。番組の保持期間で削除される。docs/design/dr-store.md §3の「容量の表示」） */
const STORED_DR_LABEL = 'DR（放送画質）のまま残した番組';
/** 同じ分の、「残している番組のDR」の内訳での名前 */
const STORED_DR_RELEASED_LABEL = '番組の保持期間が過ぎると削除される分';

/** 受信状態の文は、「ドロップが」「多い番組」「今日1本・」「7日間15本」の塊の間でだけ折り返す */
function Phrases({ text }: { text: string }) {
  return (
    <>
      {text.split(/(?<=[ ・]|(?:スクランブル|ドロップ|エラー)が)/).map((p, i) => (
        <Fragment key={i}>
          <span className={local.phrase}>{p.trimEnd()}</span>
          {p.endsWith(' ') ? ' ' : null}
        </Fragment>
      ))}
    </>
  );
}

/**
 * 局が使うチューナーの名前（複数の局で共有していれば局数を添える）。
 *
 * @param c 局の状態
 * @returns 表示する文。チューナーがなければ`—`
 */
function tunerText(c: StatusChannel): string {
  if (c.tunerName === null) return '—';
  return c.sharedWith > 1 ? `${c.tunerName}（${c.sharedWith}局まとめて）` : c.tunerName;
}

/**
 * 全録の停止・再開の記録。1件は、1段めに日時と題、2段めに文。
 *
 * @param events 記録（新しい順）
 * @returns 記録のリスト
 */
function eventList(events: readonly StatusEvent[]) {
  return (
    <ul className={local.events}>
      {events.map((e) => (
        <li key={e.id} className={local.event}>
          <span className={styles.muted}>{formatStart(e.at)}</span>
          <span className={e.kind === 'recording_recovered' ? styles.ok : styles.strong}>
            {e.title}
          </span>
          {/* 古い記録は全角の局名のまま保存されているので、表示のときにも整える */}
          <span className={local.eventMessage}>{displayText(e.message)}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * 全録の状態。
 * 確認が必要な局（録画が止まっている、ドロップかエラーがある、変換に失敗した番組がある）だけ行で出し、
 * 問題のない局はタイルにして、押すと詳細を出す。変換に失敗した番組、停止・再開の記録、保存先の空き、残している番組のDRは、
 * たたんだ行にする（上部のバーの数字が要約）。受信レベルとB-CASカードの状態は取れないので出さない。誰でも見られる。
 */
export function StatusBody({
  status,
  failures,
  typeParam,
}: {
  /** 局ごとの録画・変換・チューナーの状態 */
  status: RecordingStatus;
  /** 変換に失敗した番組 */
  failures: readonly ConvertFailure[];
  /** URLのクエリの`type`（局のない種類・存在しない値は、最初に開く種類に直す） */
  typeParam: string | string[] | undefined;
}) {
  // 表に出すのは全録している局のみ（録画中の行が、全録していない局に埋もれないように）
  const recorded = status.channels.filter((c) => c.timeshiftEnabled);
  const types = availableTypes(recorded);
  const marks = typeMarks(recorded);
  // 指定がない・局のない種類・存在しない値のときは、異常のある最初の種類、なければ局がある最初の種類
  const type = pickType(types, parseChannelType(typeParam), marks);
  const shownChannels = recorded.filter((c) => c.type === type);
  const { attention, normal } = splitByAttention(shownChannels);
  const storageNames = storageLabels(status.storages, status.storeMode);
  const archive = status.storages.filter((s) => s.kind === 'archive');
  const ring = status.storages.filter((s) => s.kind === 'ring');
  const sum = (list: typeof status.storages, key: 'totalBytes' | 'usedBytes') =>
    list.reduce((acc, s) => acc + s[key], 0);
  const archiveFree = sum(archive, 'totalBytes') - sum(archive, 'usedBytes');
  const archiveFreePercent = freePercentOf(sum(archive, 'totalBytes'), sum(archive, 'usedBytes'));
  // DR（放送画質）のまま残す間は、変換の列と画質の列の代わりに、DRを残す処理の数を出す
  const dr = status.storeMode === 'dr';
  const queued = status.channels.reduce(
    (acc, c) =>
      acc +
      (dr ? (c.storePending ?? 0) + (c.storeCopying ?? 0) : c.convertQueued + c.convertActive),
    0,
  );
  const periodText = (c: StatusChannel): string =>
    `${dr ? '番組' : '変換済み'}${retentionDaysText(c.retentionDays)}／DR ${ringDaysText(c.ringDays)}`;
  const stopped = status.channels.filter((c) => c.timeshiftEnabled && !c.recording);
  const storageNotice = storageMarkerMissingNotice(status.storageMarkerMissing);
  const keepHours = keepHoursBandText(
    status.channels.filter((c) => c.timeshiftEnabled).map((c) => c.keepHoursMask),
  );
  const storageRows = [...ring, ...archive].map((s) => ({
    storage: s,
    free: freePercentOf(s.totalBytes, s.usedBytes),
  }));
  const lowStorages = storageRows.filter((r) => r.free !== null && r.free < 10).length;
  const history = splitRecent(status.history);
  const latest = status.history[0];

  /**
   * 確認が必要な局の行。受信の案内は、その局の行のすぐ下の段に出す
   *
   * @param c 局
   * @returns 局の行と、受信の案内の行
   */
  function attentionRows(c: StatusChannel) {
    const rec = recordingText(c);
    return (
      <>
        <tr>
          <td>
            <span className={styles.strong}>{displayText(c.name)}</span>
            {c.number === null ? null : (
              <span className={`${styles.muted} ${local.number}`}>{c.number}</span>
            )}
          </td>
          <td
            className={
              rec.tone === 'ok' ? styles.ok : rec.tone === 'danger' ? styles.danger : styles.muted
            }
          >
            {rec.text}
          </td>
          <td data-label="受信状態" className={c.signalToday !== null ? styles.warn : ''}>
            <span>
              <Phrases text={signalCellText(c)} />
              {scrambleCellText(c) !== null && (
                <>
                  <br />
                  <Phrases text={scrambleCellText(c) ?? ''} />
                </>
              )}
            </span>
          </td>
          <td data-label="使用するチューナー">{tunerText(c)}</td>
          {dr ? null : <td data-label="変換後の画質">{qualityLabels[c.quality]}</td>}
          <td data-label="視聴できる期間">
            {/* 幅が足りないときは「／DR」の前で2行に折る（数字の途中では折らない） */}
            <span className={local.period}>
              <span>
                {dr ? '番組' : '変換済み'}
                {retentionDaysText(c.retentionDays)}
              </span>
              <span className={styles.muted}>／DR {ringDaysText(c.ringDays)}</span>
            </span>
          </td>
          {dr ? (
            <td
              data-label={STORE_COLUMN_LABEL}
              className={(c.storeFailed ?? 0) > 0 ? styles.danger : ''}
            >
              {storeText(c)}
            </td>
          ) : (
            <td data-label="変換" className={c.convertFailed > 0 ? styles.danger : ''}>
              {convertText(c)}
            </td>
          )}
        </tr>
        {c.signalToday === null ? null : (
          <tr className={local.advice}>
            <td colSpan={dr ? 6 : 7}>{signalNoticeText(c.name, c.signalToday, c.remoteHost)}</td>
          </tr>
        )}
      </>
    );
  }
  return (
    <>
      <div className={local.band} role="list" aria-label="全体の状態">
        <div className={local.bandItem} role="listitem">
          <span className={local.bandLabel}>残す時間帯</span>
          <span>{keepHours}</span>
        </div>
        <div className={local.bandItem} role="listitem">
          <span className={local.bandLabel}>
            {dr ? '空き容量（残す番組の保存先）' : '空き容量（変換済みの保存先）'}
          </span>
          <span
            className={archiveFreePercent !== null && archiveFreePercent < 10 ? local.bandWarn : ''}
          >
            {archive.length === 0
              ? '未登録'
              : `${formatBytes(archiveFree)}（${Math.round(archiveFreePercent ?? 0)} %）`}
          </span>
        </div>
        {dr ? (
          <div className={local.bandItem} role="listitem">
            <span className={local.bandLabel}>{STORED_DR_LABEL}</span>
            <span>
              {status.keptBroadcast.released.programs}本・
              {formatBytes(status.keptBroadcast.released.bytes)}
            </span>
          </div>
        ) : null}
        <div className={local.bandItem} role="listitem">
          <span className={local.bandLabel}>残している番組のDR（放送画質）</span>
          <span>
            {status.keptBroadcast.kept.programs}本・{formatBytes(status.keptBroadcast.kept.bytes)}
          </span>
        </div>
        <div className={local.bandItem} role="listitem">
          <span className={local.bandLabel}>
            {dr ? 'DR（放送画質）を残す処理の待ち' : '変換待ち'}
          </span>
          <span>{queued === 0 ? 'なし' : `${queued}本`}</span>
        </div>
      </div>

      {storageNotice === null ? null : (
        <p className={styles.notice} data-tone="danger" role="alert">
          {storageNotice}
        </p>
      )}
      {stopped.length > 0 ? (
        <p className={styles.notice} data-tone="danger" role="alert">
          {stopped.map((c) => c.name).join('、')}
          の録画が止まっています。「全録の設定」の反映の記録と、録画サーバーの状態を確認してください。
        </p>
      ) : null}
      {status.cmLogoMismatch.length > 0 ? (
        <p className={styles.notice} data-tone="warn" role="status">
          {[...new Set(status.cmLogoMismatch.map((c) => c.name))].join('、')}
          の透かしロゴが、記録しているロゴのデータと一致していない可能性があります。局がロゴを変更した場合は、設定の「CMスキップ」でロゴのデータを作成し直してください。
        </p>
      ) : null}

      {type === null ? (
        <section className={styles.card}>
          <p className={styles.muted}>
            {status.channels.length === 0
              ? '局が登録されていません。初期設定または管理コマンドで局を取り込むと、ここに表示されます。'
              : '全録している局がありません。設定の「全録の設定」で局を選択すると、ここに表示されます。'}
          </p>
        </section>
      ) : (
        <section className={local.group} aria-label={CHANNEL_TYPE_LABELS[type]}>
          <ChannelTypeTabs
            tabs={types.map((t) => ({ type: t, mark: marks.get(t) ?? null, href: statusHref(t) }))}
            selected={type}
          />
          {attention.length === 0 ? (
            <p className={local.groupHint}>{ATTENTION_NONE_TEXT}</p>
          ) : (
            <>
              <h2 className={local.groupTitle}>{attentionHeading(attention.length)}</h2>
              <div className={styles.tableWrap}>
                <table className={`${styles.table} ${local.table}`}>
                  <thead>
                    <tr>
                      <th scope="col">チャンネル</th>
                      <th scope="col">状態</th>
                      <th scope="col">受信状態</th>
                      <th scope="col">使用するチューナー</th>
                      {dr ? null : <th scope="col">変換後の画質</th>}
                      <th scope="col">視聴できる期間</th>
                      <th scope="col">{dr ? STORE_COLUMN_LABEL : '変換'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {attention.map((c) => (
                      <Fragment key={c.id}>{attentionRows(c)}</Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          {normal.length === 0 ? null : (
            <>
              <h2 className={local.groupTitle}>
                {normalHeading(normal.length)}
                <span className={local.groupHint}>{NORMAL_HINT}</span>
              </h2>
              <StatusTiles
                label={NORMAL_GROUP_LABEL}
                tiles={normal.map((c) => {
                  const rec = recordingText(c);
                  return {
                    id: c.id,
                    name: displayText(c.name),
                    number: c.number,
                    state: rec.text,
                    tone: rec.tone === 'ok' ? 'ok' : 'muted',
                    details: [
                      { label: '受信状態', value: signalCellFullText(c) },
                      { label: '使用するチューナー', value: tunerText(c) },
                      ...(dr ? [] : [{ label: '変換後の画質', value: qualityLabels[c.quality] }]),
                      { label: '視聴できる期間', value: periodText(c) },
                      dr
                        ? { label: STORE_COLUMN_LABEL, value: storeText(c) }
                        : { label: '変換', value: convertText(c) },
                    ],
                  };
                })}
              />
            </>
          )}
        </section>
      )}

      <section className={local.folds} aria-label="詳細">
        {failures.length === 0 ? null : (
          <Fold
            title={FAILURES_FOLD_TITLE}
            summary={failuresSummary(failures.length)}
            summaryTone="danger"
          >
            <ConvertFailuresPanel
              embedded
              items={failures.map((f) => ({
                mediaId: f.mediaId,
                programName: f.programName,
                meta: programMeta({
                  startAt: f.startAt,
                  durationMs: f.durationMs,
                  channelName: f.channelName,
                }),
                reason: convertFailureReason(f.error),
                note: f.fallback === null ? null : CONVERT_FALLBACK_NOTES[f.fallback],
              }))}
            />
          </Fold>
        )}
        <Fold
          title={HISTORY_FOLD_TITLE}
          summary={historySummary(
            status.history.length,
            latest === undefined ? null : { at: formatStart(latest.at), title: latest.title },
          )}
        >
          {status.history.length === 0 ? (
            <p className={styles.muted}>{HISTORY_EMPTY_TEXT}</p>
          ) : (
            <>
              {eventList(history.shown)}
              <ShowAll restCount={history.rest.length}>{eventList(history.rest)}</ShowAll>
            </>
          )}
        </Fold>
        <Fold
          title={STORAGE_FOLD_TITLE}
          summary={storageSummary(status.storages.length, lowStorages)}
        >
          {status.storages.length === 0 ? (
            <p className={styles.muted}>保存先が登録されていません。</p>
          ) : (
            <dl className={local.kvList}>
              {storageRows.map(({ storage: s, free }) => (
                <div key={s.id} className={styles.kv}>
                  <dt>{storageNames.get(s.id) ?? s.kind}</dt>
                  <dd className={free !== null && free < 10 ? styles.warn : ''}>
                    {s.totalBytes > 0 ? `${formatBytes(s.totalBytes - s.usedBytes)}空き` : '未測定'}
                    {free === null ? null : (
                      <span
                        className={local.meter}
                        data-low={free < 10}
                        role="img"
                        aria-label={`空き${Math.round(free)} %`}
                      >
                        <i style={{ width: `${100 - free}%` }} />
                      </span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Fold>
        <Fold
          title={dr ? '保存先のDR（放送画質）' : '残している番組のDR（放送画質）'}
          summary={
            dr
              ? `${status.keptBroadcast.kept.programs + status.keptBroadcast.released.programs}本・${formatBytes(status.keptBroadcast.kept.bytes + status.keptBroadcast.released.bytes)}`
              : `${status.keptBroadcast.kept.programs}本・${formatBytes(status.keptBroadcast.kept.bytes)}`
          }
        >
          <dl className={local.kvList}>
            <div className={styles.kv}>
              <dt>残した分</dt>
              <dd>
                {status.keptBroadcast.kept.programs}本・
                {formatBytes(status.keptBroadcast.kept.bytes)}
              </dd>
            </div>
            {dr ? (
              <div className={styles.kv}>
                <dt>{STORED_DR_RELEASED_LABEL}</dt>
                <dd>
                  {status.keptBroadcast.released.programs}本・
                  {formatBytes(status.keptBroadcast.released.bytes)}
                </dd>
              </div>
            ) : null}
            <div className={styles.kv}>
              <dt>残す準備をしている分</dt>
              <dd>
                {status.keptBroadcast.pending.programs}本・約
                {formatBytes(status.keptBroadcast.pending.bytes)}
              </dd>
            </div>
            {status.keptBroadcast.missed.programs > 0 ? (
              <div className={styles.kv}>
                <dt>DR（放送画質）が上書きされたため、残すことができなかった分</dt>
                <dd>{status.keptBroadcast.missed.programs}本</dd>
              </div>
            ) : null}
            {status.keptBroadcast.failed.programs > 0 ? (
              <div className={styles.kv}>
                <dt className={styles.danger}>残す処理に失敗</dt>
                <dd>{status.keptBroadcast.failed.programs}本</dd>
              </div>
            ) : null}
          </dl>
        </Fold>
      </section>

      <div className={styles.actions}>
        <Link href="/settings/keep-hours" className={styles.button}>
          時間帯を設定
        </Link>
        <Link href="/settings/recording" className={styles.button}>
          詳しい設定
        </Link>
      </div>
      <p className={styles.cardNote}>
        {formatStart(status.generatedAt)}
        の状態です。録画中かどうかの表示は、録画サーバーが定期的に確認した結果のため、最大5分遅れることがあります。
      </p>
    </>
  );
}

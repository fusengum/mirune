/**
 * `/settings/storage` 保存先と自動削除。管理者だけが開ける設定の画面。
 *
 * @module
 */
import type { Metadata } from 'next';
import { DetachedRingsPanel } from '../../../components/settings/DetachedRingsPanel';
import { ExportSummaryCard } from '../../../components/settings/export/ExportSummaryCard';
import { Fold } from '../../../components/settings/Fold';
import { RetentionForm } from '../../../components/settings/RetentionForm';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import styles from '../../../components/settings/Settings.module.css';
import { StoragesEditor } from '../../../components/settings/StoragesEditor';
import { getDb } from '../../../lib/db';
import { isWslServer, loadActiveDiskTask } from '../../../lib/disk-requests';
import { getEnv } from '../../../lib/env';
import { loadExportSettings } from '../../../lib/export-settings';
import { approxBytes, formatBytes, formatStart, freePercentOf } from '../../../lib/format';
import { hostLabel } from '../../../lib/host-label';
import { STORAGE_LEAD } from '../../../lib/machines-messages';
import { loadRecordingSettings } from '../../../lib/settings-recording';
import {
  listRecentBackups,
  loadDetachedRings,
  loadRetentionSettings,
} from '../../../lib/settings-retention';
import { requireSetupDone } from '../../../lib/setup-state';
import {
  storageKindLabels,
  ringPlacementText,
  storageLabels,
  storageLocation,
} from '../../../lib/storage-label';
import { ringBytesOf } from '@mirune/shared/domain';

/** 項目のあいだの全角の空白 */
const GAP = '　';

const TITLE = '保存先と自動削除';

export const metadata: Metadata = { title: TITLE };
export const dynamic = 'force-dynamic';

/**
 * 保存先と自動削除。保存先の空き容量と全録に必要な容量、保存先の追加と名前の変更、
 * 自動削除と設定と番組情報のバックアップ、録画のバックアップ（要約。設定は/settings/storage/export）、
 * 全録を解除した局のDR（放送画質）。
 * 局ごとの録画先の変更は「全録の設定」の表で行う（全録の作り直しを伴うため、反映の確認と一緒にする）。
 */
export default async function StoragePage() {
  await requireSetupDone();
  const db = getDb();
  const [recording, retention, backups, detached, exports, wsl, activeDisk] = await Promise.all([
    loadRecordingSettings(db),
    loadRetentionSettings(db),
    listRecentBackups(getEnv().MIRUNE_BACKUP_DIR),
    loadDetachedRings(db),
    loadExportSettings(db, new Date()),
    isWslServer(),
    loadActiveDiskTask(db),
  ]);
  const storageName = storageLabels(recording.storages, recording.storeMode);
  const ringNeed = new Map<number, number>();
  for (const c of recording.channels) {
    if (!c.timeshiftEnabled || c.ringStorageId === null) continue;
    ringNeed.set(
      c.ringStorageId,
      (ringNeed.get(c.ringStorageId) ?? 0) + ringBytesOf(c.ringDays, c.measuredGbPerHour),
    );
  }
  const placement = ringPlacementText(recording.channels, storageName);
  // 保存先は録画サーバーのディスク。場所は録画サーバーのマシンの名前で言う
  const serverName = hostLabel(
    recording.hosts.find((h) => h.kind === 'local') ?? {
      displayName: null,
      kind: 'local',
      baseUrl: null,
    },
  );
  const latest = backups?.[0];

  return (
    <SettingsShell active="storage" title={TITLE} lead={STORAGE_LEAD}>
      <section className={styles.card} aria-labelledby="storages-heading">
        <h2 id="storages-heading" className={styles.cardTitle}>
          保存先
        </h2>
        {recording.storages.length === 0 ? (
          <p className={styles.muted}>保存先が登録されていません。</p>
        ) : (
          <div className={styles.tableWrap}>
            <table className={`${styles.table} ${styles.stackTable}`}>
              <thead>
                <tr>
                  <th scope="col">保存先</th>
                  <th scope="col">置き場所</th>
                  <th scope="col" className={styles.num}>
                    空き容量
                  </th>
                  <th scope="col" className={styles.num}>
                    全録に必要な容量
                  </th>
                </tr>
              </thead>
              <tbody>
                {recording.storages.map((s) => {
                  const free = freePercentOf(s.totalBytes, s.usedBytes);
                  const need = ringNeed.get(s.id);
                  const location = storageLocation(s.path);
                  return (
                    <tr key={s.id}>
                      <td className={styles.strong}>
                        {storageName.get(s.id) ?? storageKindLabels(recording.storeMode)[s.kind]}
                        {s.enabled ? null : <span className={styles.muted}>（使用しない）</span>}
                      </td>
                      <td data-label="置き場所">
                        {serverName}
                        {location === null ? '' : `：${location}`}
                      </td>
                      <td
                        className={`${styles.num} ${free !== null && free < 10 ? styles.warn : ''}`}
                        data-label="空き容量"
                      >
                        {s.totalBytes > 0
                          ? `空き${formatBytes(s.totalBytes - s.usedBytes)}／${formatBytes(s.totalBytes)}`
                          : '未測定'}
                      </td>
                      <td className={styles.num} data-label="全録に必要な容量">
                        {need === undefined ? '—' : approxBytes(need)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className={styles.cardNote}>
          全録する局の録画先は「全録の設定」で選択します。{placement ?? ''}
          容量と空き容量は録画サーバーが定期的に測定します。まだ測定していない場合は「未測定」と表示されます。
        </p>
        <StoragesEditor
          settings={recording}
          roots={{ ring: getEnv().MIRUNE_RING_ROOT, archive: getEnv().MIRUNE_ARCHIVE_ROOT }}
          disk={{ wsl, active: activeDisk }}
        />
      </section>

      <RetentionForm
        settings={retention}
        storeMode={recording.storeMode}
        backups={
          backups === null ? (
            <p className={styles.muted}>
              バックアップの保存先の読み込みに失敗したため、直近のバックアップを表示できません。録画サーバーの設定を確認してください。
            </p>
          ) : latest === undefined ? (
            <p className={styles.muted}>
              まだバックアップはありません。毎日{retention.backupTime}に取ります。
            </p>
          ) : (
            <Fold
              title="直近のバックアップ"
              summary={`${formatStart(latest.at)}${backups.length > 1 ? `ほか${backups.length - 1}件` : ''}`}
            >
              <ul className={styles.list}>
                {backups.map((b) => (
                  <li key={b.name} className={styles.listItem}>
                    <div className={styles.listBody}>
                      <span className={styles.strong}>{formatStart(b.at)}</span>
                      <span className={styles.muted}>
                        {b.kind === 'regular'
                          ? '毎日のバックアップ'
                          : b.kind === 'before_restore'
                            ? '復元の直前のバックアップ'
                            : '初期化の直前のバックアップ'}
                        {GAP}
                        {formatBytes(b.sizeBytes)}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
              <p className={styles.cardNote}>
                バックアップからの復元は、録画サーバーの管理コマンドで行います。
              </p>
            </Fold>
          )
        }
      />

      <ExportSummaryCard targets={exports.targets} />

      <DetachedRingsPanel rings={detached} />
    </SettingsShell>
  );
}

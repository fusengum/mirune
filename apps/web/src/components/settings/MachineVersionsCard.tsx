/**
 * Miruneを動かしているマシン（ワーカー）のバージョンのカード。設定の「マシンとチューナー」で使用する。
 *
 * @see docs/design/release-update.md §3.4
 * @module
 */
import { workerLabel } from '../../lib/host-label';
import {
  MACHINE_VERSIONS_TITLE,
  VERSION_MISMATCH_LABEL,
  versionText,
} from '../../lib/release-messages';
import type { WorkerVersion } from '../../lib/worker-versions';
import styles from './Settings.module.css';

/** マシンごとのバージョン。録画サーバーと違うものにはラベルを付ける。マシンがなければ何も出さない */
export function MachineVersionsCard({
  workers,
  serverVersion,
}: {
  /** 一覧に出すワーカー（`workers`の行の順） */
  workers: readonly WorkerVersion[];
  /** 録画サーバー（web）のバージョン */
  serverVersion: string;
}) {
  if (workers.length === 0) return null;
  return (
    <section className={styles.card} aria-label={MACHINE_VERSIONS_TITLE}>
      <h2 className={styles.cardTitle}>{MACHINE_VERSIONS_TITLE}</h2>
      <ul className={styles.list}>
        {workers.map((worker, index) => (
          <li key={worker.id} className={styles.listItem}>
            <span className={styles.listBody}>{workerLabel(worker, index)}</span>
            <span>{versionText(worker.version)}</span>
            {worker.version === null || worker.version === serverVersion ? null : (
              <span className={styles.tag}>{VERSION_MISMATCH_LABEL}</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

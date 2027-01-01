/**
 * Windows側のファイルの更新が必要なときの案内（`/settings/update`。docs/design/release-update.md §11）。
 *
 * @module
 */
import {
  WINDOWS_UPDATE_COMMAND,
  WINDOWS_UPDATE_GUIDE,
  WINDOWS_UPDATE_TEXT,
} from '../../lib/release-messages';
import styles from './Settings.module.css';

/** Windows側のファイルの更新の案内と、実行するコマンド */
export function WindowsUpdateNotice() {
  return (
    <section className={styles.card}>
      <p className={styles.notice} data-tone="warn">
        {WINDOWS_UPDATE_TEXT}
      </p>
      <p>{WINDOWS_UPDATE_GUIDE}</p>
      <p>
        <code className="break-all">{WINDOWS_UPDATE_COMMAND}</code>
      </p>
    </section>
  );
}

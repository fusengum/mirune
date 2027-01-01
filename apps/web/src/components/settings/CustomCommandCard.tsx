/**
 * 受信の設定の手入力が許されているかの表示。設定の「マシンとチューナー」で使用する。
 *
 * @see docs/design/tuner-command.md
 * @module
 */
import { customCommandStatusText } from '../../lib/custom-command-messages';
import styles from './Settings.module.css';

/** 受信の設定の手入力が許されているかの表示。読むだけで、許可と取り消しはインストーラーか管理コマンドで行う */
export function CustomCommandCard({
  allowed,
}: {
  /** 手入力を許可している */
  allowed: boolean;
}) {
  return (
    <section className={styles.card} aria-labelledby="custom-command-heading">
      <h2 id="custom-command-heading" className={styles.cardTitle}>
        受信の設定の手入力
      </h2>
      <p className={styles.cardNote}>{customCommandStatusText(allowed)}</p>
      <p className={styles.cardNote}>
        手入力の許可と取り消しは、インストーラーか、録画サーバーで管理コマンドを実行して行います（手順書の「受信の設定を手動で書き換える」）。
      </p>
    </section>
  );
}

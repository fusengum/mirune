/**
 * `/settings/licenses` ライセンス。管理者だけが開ける設定の画面。
 *
 * @module
 */
import type { Metadata } from 'next';
import styles from '../../../components/settings/Settings.module.css';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import {
  LICENSES_LEAD,
  LICENSES_MIRUNE_TITLE,
  LICENSES_PACKAGES_NOTE,
  LICENSES_PACKAGES_TITLE,
  LICENSES_TITLE,
  LICENSES_TOOLS_NOTE,
  LICENSES_TOOLS_OPEN_LABEL,
  LICENSES_TOOLS_TITLE,
  LICENSES_UNAVAILABLE,
  licensesCountText,
} from '../../../lib/license-messages';
import { requireSetupDone } from '../../../lib/setup-state';
import { parseThirdPartyLicenses, readLicenseFile } from '../../../lib/third-party-licenses';

export const metadata: Metadata = { title: LICENSES_TITLE };
export const dynamic = 'force-dynamic';

/** ライセンス：Mirune自身（MIT）、配信するライブラリ、イメージに入れるツールの表示 */
export default async function LicensesPage() {
  await requireSetupDone();
  const [mirune, packagesRaw, tools] = await Promise.all([
    readLicenseFile('LICENSE'),
    readLicenseFile('THIRD_PARTY_LICENSES.txt'),
    readLicenseFile('THIRD_PARTY.md'),
  ]);
  const packages = packagesRaw === null ? [] : parseThirdPartyLicenses(packagesRaw);
  return (
    <SettingsShell active="licenses" title={LICENSES_TITLE} lead={LICENSES_LEAD}>
      <section className={styles.card}>
        <h2 className={styles.cardTitle}>{LICENSES_MIRUNE_TITLE}</h2>
        {mirune === null ? (
          <p className={styles.cardNote}>{LICENSES_UNAVAILABLE}</p>
        ) : (
          <pre className={styles.licenseText}>{mirune.trim()}</pre>
        )}
      </section>
      <section className={styles.card}>
        <h2 className={styles.cardTitle}>{LICENSES_PACKAGES_TITLE}</h2>
        <p className={styles.cardNote}>{LICENSES_PACKAGES_NOTE}</p>
        {packages.length === 0 ? (
          <p className={styles.cardNote}>{LICENSES_UNAVAILABLE}</p>
        ) : (
          <>
            <p className={styles.cardNote}>{licensesCountText(packages.length)}</p>
            <div>
              {packages.map((p) => (
                <details key={`${p.name}@${p.version}`} className={styles.details}>
                  <summary className={styles.summary}>
                    <span>
                      {p.name} {p.version}
                    </span>
                    <span className={styles.muted}>{p.license}</span>
                  </summary>
                  <pre className={styles.licenseText}>{p.text}</pre>
                </details>
              ))}
            </div>
          </>
        )}
      </section>
      <section className={styles.card}>
        <h2 className={styles.cardTitle}>{LICENSES_TOOLS_TITLE}</h2>
        <p className={styles.cardNote}>{LICENSES_TOOLS_NOTE}</p>
        {tools === null ? (
          <p className={styles.cardNote}>{LICENSES_UNAVAILABLE}</p>
        ) : (
          <details className={styles.details}>
            <summary className={styles.summary}>{LICENSES_TOOLS_OPEN_LABEL}</summary>
            <pre className={styles.licenseText}>{tools}</pre>
          </details>
        )}
      </section>
    </SettingsShell>
  );
}

/**
 * `/settings/encoding` 変換。管理者だけが開ける設定の画面。
 *
 * @module
 */
import type { Metadata } from 'next';
import { EncodeWorkerForm } from '../../../components/settings/EncodeWorkerForm';
import { DataBroadcastCard } from '../../../components/settings/DataBroadcastCard';
import { ProfilesSection } from '../../../components/settings/ProfilesSection';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import styles from '../../../components/settings/Settings.module.css';
import { requireSetupDone } from '../../../lib/setup-state';
import { getDb } from '../../../lib/db';
import {
  ENCODING_UNUSED_TEXT,
  QUALITY_UNUSED_NOTE,
  encodeCapacityText,
} from '../../../lib/settings-messages';
import { loadKeepDataBroadcast } from '../../../lib/settings-data-broadcast';
import { isWorkerAlive, loadEncodingSettings } from '../../../lib/settings-encoding';
import { loadStoreMode } from '../../../lib/store-mode';

export const metadata: Metadata = { title: '変換' };
export const dynamic = 'force-dynamic';

/** 変換の設定 */
export default async function EncodingPage() {
  await requireSetupDone();
  const now = new Date();
  const settings = await loadEncodingSettings(getDb(), now);
  const capacity = settings.capacity;
  const keepDataBroadcast = await loadKeepDataBroadcast(getDb());
  // DR（放送画質）のまま残す間は、番組の変換を行わない。変換の項目の入力を止め、視聴とCM解析の項目は使える（docs/design/dr-store.md §16.4）
  const dr = (await loadStoreMode(getDb())) === 'dr';
  return (
    <SettingsShell
      active="encoding"
      title="変換"
      lead="番組の放送が終了するごとに、容量を抑えて長く残すための変換を行います。変換するマシンごとに、使用するエンコーダー、同時に変換する数、変換を行う時間帯を設定します。"
    >
      {dr ? (
        <p className={styles.notice} role="status">
          {ENCODING_UNUSED_TEXT}
        </p>
      ) : (
        <section className={styles.card} aria-label="変換の処理量の見通し">
          <h2 className={styles.cardTitle}>変換の処理量の見通し</h2>
          <p
            className={styles.notice}
            data-tone={capacity.noWorker ? 'warn' : capacity.ok ? 'ok' : 'danger'}
            role="status"
          >
            {encodeCapacityText(capacity)}
          </p>
        </section>
      )}
      {settings.workers.length === 0 ? (
        <section className={styles.card}>
          <p className={styles.muted}>
            変換するマシンがまだ登録されていません。録画サーバーが起動すると、ここに表示されます。
          </p>
        </section>
      ) : (
        settings.workers.map((w, index) => (
          <EncodeWorkerForm
            key={w.id}
            worker={w}
            index={index}
            alive={isWorkerAlive(w, now)}
            convertUnused={dr}

            showCmDetect
          />
        ))
      )}

      <DataBroadcastCard keep={keepDataBroadcast} />

      {dr ? (
        <>
          <p className={styles.cardNote}>{QUALITY_UNUSED_NOTE}</p>
          <fieldset className={styles.readOnlyGroup} disabled>
            <ProfilesSection profiles={settings.profiles} />
          </fieldset>
        </>
      ) : (
        <ProfilesSection profiles={settings.profiles} />
      )}
    </SettingsShell>
  );
}

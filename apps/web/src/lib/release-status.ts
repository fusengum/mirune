/**
 * 新しいバージョンの確認の結果を読む（`/settings/update`、`GET /api/settings/update`、ホームの知らせ）。
 *
 * webは取得元の設定（`MIRUNE_RELEASE_*`）を持たないので、coordinatorが書いた`settings`の値を読む。
 *
 * @see docs/design/release-update.md §5
 * @module
 */
import { type Database, readSettings } from '@mirune/shared/db';
import type { ReleaseLatest, ReleaseSourceState } from '@mirune/shared/release/latest';
import { isNewerVersion } from '@mirune/shared/release/version';
import { APP_VERSION } from './app-version';

/** 新しいバージョンの内容 */
export interface NewVersion {
  version: string;
  publishedAt: string | null;
  /** リリースノート */
  notes: string;
  /** リリースのページ（https）。なければ`null` */
  pageUrl: string | null;
}

/** 確認の結果の表示に使う値。トークンや取得元の名前は含めない */
export interface ReleaseStatus {
  currentVersion: string;
  /** 取得元の種類。`null`は確認を設定していない */
  provider: ReleaseSourceState['provider'] | null;
  /** 最後の確認の結果。まだ確かめていなければ`null` */
  latest: ReleaseLatest | null;
  /** 使用しているバージョンより新しいもの。なければ`null` */
  newVersion: NewVersion | null;
}

/**
 * 確認の結果を読む。「新しいバージョンがあるか」はここで判定するので、更新のあとは次の確認を待たずに消える。
 *
 * @param db - DBの接続
 * @param currentVersion - 使用しているバージョン
 * @returns 表示に使う値
 */
export async function loadReleaseStatus(
  db: Database,
  currentVersion: string = APP_VERSION,
): Promise<ReleaseStatus> {
  const [source, latest] = await readSettings(db, ['release.source', 'release.latest']);
  const version = latest?.version;
  const newVersion =
    source !== null && version !== undefined && isNewerVersion(version, currentVersion)
      ? {
          version,
          publishedAt: latest?.publishedAt ?? null,
          notes: latest?.notes ?? '',
          pageUrl: latest?.pageUrl ?? null,
        }
      : null;
  return { currentVersion, provider: source?.provider ?? null, latest, newVersion };
}

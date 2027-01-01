/**
 * coordinatorロールの起動。環境変数とツール（mirakc-arib、pg_dump、pg_restore、エンコーダー）を調べ、
 * {@link createCoordinator}に渡す。
 *
 * 録画サーバーに1つだけ動かす。DB、Redis、mirakc A・B、保存先を扱う。ジョブのキューごとの処理は`./coordinator`と
 * `./registry`などにある。
 *
 * @see docs/design/skeleton.md §4.1
 * @module
 */
import type { RoleContext, RunningRole } from '../types';
import { storageMarkerGuardFromEnv } from '../../adapters/storage-marker';
import { findRenderNode } from '../../adapters/encoders/render-node';
import { usableEncoders } from '../../adapters/encoders/probe';
import { cmCapability, resolveTool } from '../../adapters/toolchain';
import { releaseCheckFromEnv } from './release-check';
import { createCoordinator } from './coordinator';

/**
 * coordinatorを起動する。突き合わせ、番組情報の取り込み（全録の局はA、それ以外はB）、登録、jobsへの反映、自動削除、
 * 全録の停止の確認（health）、局ロゴの収集、通知の送信を行う。録画サーバーに1つだけ動かす。
 *
 * @param context ロールの起動に渡される環境変数、ワーカーの名前、ロガー
 * @returns 停止する関数を持つ、起動したロール
 * @throws {Error} coordinatorに必須の環境変数（DATABASE_URL、MIRAKC_A_URL）がないとき
 */
export function startCoordinator({ env, workerName, log }: RoleContext): Promise<RunningRole> {
  const { DATABASE_URL, MIRAKC_A_URL } = env;
  // 環境変数の検査（loadEnv）がcoordinatorのときに必須としているので、ここには来ない
  if (DATABASE_URL === undefined || MIRAKC_A_URL === undefined) {
    throw new Error('coordinatorの環境変数が足りない（DATABASE_URL、MIRAKC_A_URL）');
  }
  // 局ロゴを集めるmirakc-arib（mirakcの公式イメージから持ち込む）。なければ局ロゴは集めない
  const mirakcAribPath = resolveTool('mirakc-arib');
  if (mirakcAribPath === null) {
    log.warn('mirakc-aribが見つからないので、局ロゴは集めない（番組表はロゴなしのまま）');
  }
  // 設定と番組情報（DB）のバックアップに使うpg_dump・pg_restore（イメージのpostgresql-client）。なくても起動する
  // （バックアップのジョブが失敗して通知する）
  const pgDump = resolveTool('pg_dump', {
    PATH: process.env.PATH,
    ...(env.MIRUNE_BIN_PG_DUMP === undefined ? {} : { MIRUNE_BIN_PG_DUMP: env.MIRUNE_BIN_PG_DUMP }),
  });
  const pgRestore = resolveTool('pg_restore', {
    PATH: process.env.PATH,
    ...(env.MIRUNE_BIN_PG_RESTORE === undefined
      ? {}
      : { MIRUNE_BIN_PG_RESTORE: env.MIRUNE_BIN_PG_RESTORE }),
  });
  if (pgDump === null || pgRestore === null) {
    log.warn('pg_dumpまたはpg_restoreが見つからないので、バックアップは取れない');
  }
  // 環境変数の検査は呼んだときにすぐ失敗させる（起動しない）。ツールのバージョンを調べるところから非同期にする
  return start(
    { ...env, DATABASE_URL, MIRAKC_A_URL },
    workerName,
    log,
    { pgDump, pgRestore },
    mirakcAribPath,
  );
}

/**
 * ツールの能力を調べ、coordinatorを作って起動する。
 *
 * @param env 必須の環境変数を確かめたあとの環境変数
 * @param workerName このワーカーの名前
 * @param log ロガー
 * @param pg バックアップに使うpg_dump・pg_restoreのパス（見つからなければnull）
 * @param mirakcAribPath 局ロゴの収集に使うmirakc-aribのパス（見つからなければnull）
 * @returns 停止する関数を持つ、起動したロール
 */
async function start(
  env: RoleContext['env'] & { DATABASE_URL: string; MIRAKC_A_URL: string },
  workerName: string,
  log: RoleContext['log'],
  pg: { pgDump: string | null; pgRestore: string | null },
  mirakcAribPath: string | null,
): Promise<RunningRole> {
  const {
    DATABASE_URL,
    MIRAKC_A_URL,
    MIRAKC_B_URL,
    MIRUNE_ARCHIVE_ROOT,
    MIRUNE_RING_ROOT,
    MIRUNE_BACKUP_DIR,
    MIRUNE_MIRAKC_A_DIR,
    MIRUNE_MIRAKC_B_DIR,
    REDIS_URL,
  } = env;
  const { pgDump, pgRestore } = pg;
  // CMの位置を調べるツール（イメージに入れてある）。このマシンでencoderも動かし、ツールが揃っていれば、能力に`cm`を載せる。
  // encoderも同じイメージで同じツールを探す（揃わなければCMのジョブを取らない）
  const cm = env.MIRUNE_ROLES.includes('encoder')
    ? await cmCapability(process.env).catch(() => null)
    : null;
  if (cm === null && env.MIRUNE_ROLES.includes('encoder')) {
    log.warn('CMの位置を調べる道具が揃っていないので、このマシンの能力にcmを載せない');
  }
  // このマシンの変換で使えるエンコーダー（encoderも動かすとき）。設定画面が選べるものを絞り、変換を始められないときの通知に使う。
  // encoderが見るのと同じツールの探し方（環境変数→PATH）
  const encoders = env.MIRUNE_ROLES.includes('encoder')
    ? await usableEncoders({
        tsreplace: resolveTool('tsreplace'),
        ffmpeg: resolveTool('ffmpeg'),
        nvencc: resolveTool('nvencc'),
        qsvencc: resolveTool('qsvencc'),
        vceencc: resolveTool('vceencc'),
        renderNode: findRenderNode(env.MIRUNE_RENDER_NODE),
      })
    : null;
  const release = releaseCheckFromEnv(env, log);
  const coordinator = createCoordinator({
    ...(release === null ? {} : { release }),
    databaseUrl: DATABASE_URL,
    redisUrl: REDIS_URL,
    mirakcABaseUrl: MIRAKC_A_URL,
    ...(MIRAKC_B_URL === undefined ? {} : { mirakcBBaseUrl: MIRAKC_B_URL }),
    archiveRoot: MIRUNE_ARCHIVE_ROOT,
    ringRoot: MIRUNE_RING_ROOT,
    storageGuard: storageMarkerGuardFromEnv(env),
    ...(env.MIRUNE_EXPORT_DIR === undefined ? {} : { exportDir: env.MIRUNE_EXPORT_DIR }),
    ...(env.MIRUNE_INSTALL_ID === undefined ? {} : { installId: env.MIRUNE_INSTALL_ID }),
    backup: { dir: MIRUNE_BACKUP_DIR, tools: { pgDump, pgRestore } },
    ...(MIRUNE_MIRAKC_A_DIR === undefined ? {} : { mirakcStateDir: MIRUNE_MIRAKC_A_DIR }),
    ...(MIRUNE_MIRAKC_B_DIR === undefined ? {} : { mirakcBStateDir: MIRUNE_MIRAKC_B_DIR }),
    ...(mirakcAribPath === null ? {} : { mirakcAribPath }),
    // 自分のマシンを変換ワーカーとして登録する。ツールの種類はNVEncCが見えるかで決める
    workerIdentity: {
      name: workerName,
      roles: env.MIRUNE_ROLES,
      // イメージの種類はDockerfileが環境変数に入れる。ないとき（古いイメージ、手元の実行）はNVEncCが見えるかで決める
      flavor: env.MIRUNE_WORKER_FLAVOR ?? (resolveTool('nvencc') === null ? 'cpu' : 'nvidia'),
      concurrency: env.MIRUNE_ENCODE_CONCURRENCY,
      ...(env.MIRUNE_VERSION === undefined ? {} : { version: env.MIRUNE_VERSION }),
      capabilities: {
        ...(cm === null ? {} : { cm }),
        ...(encoders === null ? {} : { encoders }),
      },
    },
    workerName,
    log,
  });
  return { stop: () => coordinator.stop() };
}

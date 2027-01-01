/**
 * 管理用CLIのエントリーポイント。`admin`以下のサブコマンドを解析して{@link runCommand}で実行し、終了コードを返す。
 *
 * DB、Redis（`REDIS_URL`があるときのみ。ジョブを積むコマンドと、全録の作り直しに使う）、ファイルシステムに触れる。
 * 終了コードは、成功が0、使い方の間違いが2、それ以外の失敗が1（{@link CommandExit}が決めたものはその値）。
 *
 * @example
 * ```sh
 * mirune admin --help
 * mirune admin backup now
 * ```
 * @module
 */
import { loadEnv } from '@mirune/shared/env';
import { createDb } from '@mirune/shared/db';
import { createQueues, createRedisConnection, jobIds } from '@mirune/shared/queue';
import { createInterface } from 'node:readline/promises';
import { createExportTargets } from '../adapters/export-target';
import { createStorageMarkerGuard } from '../adapters/storage-marker';
import { resolveTool } from '../adapters/toolchain';
import { parseStorageMarkerKinds } from '@mirune/shared/domain';
import { HelpRequested, UsageError, parseAdminArgs, usage } from './args';
import { runCommand } from './commands';
import { CommandExit } from './convert-commands';

/**
 * 端末からyesを受ける。端末がない（パイプ、-T）なら、確認できないのでfalse（--yesを使う）。
 *
 * @param question - 端末に表示する確認の文
 * @returns `yes`と入力されたらtrue
 */
async function confirmOnTerminal(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.error('端末から実行していないので、確認できない。--yesを付けて実行する');
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim() === 'yes';
  } finally {
    rl.close();
  }
}

/**
 * コマンドラインを解析して実行する。
 *
 * @param argv - `process.argv`から実行ファイルとスクリプトを除いた引数
 * @returns プロセスの終了コード
 */
async function main(argv: string[]): Promise<number> {
  const [top, ...rest] = argv;
  if (argv.some((arg) => arg === '--help' || arg === '-h')) {
    console.log(usage);
    return 0;
  }
  if (top !== 'admin') {
    console.error(usage);
    return 2;
  }

  let command;
  try {
    command = parseAdminArgs(rest);
  } catch (error) {
    if (error instanceof HelpRequested) {
      console.log(usage);
      return 0;
    }
    if (error instanceof UsageError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }

  let env;
  try {
    env = loadEnv('admin');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const { db, close } = createDb(env.DATABASE_URL, { max: 1, applicationName: 'mirune-admin' });
  // 局ロゴや外した局の放送画質の削除の依頼を積むときだけ、キューにつなぐ
  const redis = env.REDIS_URL === undefined ? undefined : createRedisConnection(env.REDIS_URL);
  const queues = redis === undefined ? undefined : createQueues(redis);
  try {
    await runCommand(command, {
      db,
      ...(queues === undefined
        ? {}
        : {
            enqueueChannelAccess: async (priority: number | null) => {
              await queues.channelAccess.add(
                'channel-access',
                { reason: 'manual', ...(priority === null ? {} : { priority }) },
                { jobId: jobIds.channelAccess },
              );
            },
            enqueueMirakcConfig: async (
              revisionId: number,
              supersededIds: number[],
              delayMs = 0,
            ) => {
              for (const id of supersededIds) {
                await queues.mirakcConfig.remove(jobIds.mirakcConfig(id)).catch(() => undefined);
              }
              await queues.mirakcConfig.add(
                'mirakc-config',
                { revisionId },
                { jobId: jobIds.mirakcConfig(revisionId), delay: delayMs },
              );
            },
            enqueueLogos: async (groups: string[]) => {
              for (const transportGroup of groups) {
                await queues.logos.add(
                  'logos',
                  { transportGroup },
                  { jobId: jobIds.logos(transportGroup) },
                );
              }
            },
          }),
      ...(queues === undefined
        ? {}
        : {
            enqueuePurgeDetached: async (serviceId: number | null) => {
              await queues.retention.add(
                'retention',
                { mode: 'purge-detached', serviceId },
                { jobId: jobIds.purgeDetached(serviceId) },
              );
            },
          }),
      export: {
        installId: env.MIRUNE_INSTALL_ID ?? '',
        confirm: confirmOnTerminal,
        ...(env.MIRUNE_EXPORT_DIR === undefined
          ? {}
          : { targets: createExportTargets({ exportDir: env.MIRUNE_EXPORT_DIR }) }),
        ...(queues === undefined
          ? {}
          : {
              signalReconcile: async () => {
                await queues.reconcile.add(
                  'reconcile',
                  { recorder: null },
                  { jobId: jobIds.reconcile(null), delay: 2_000 },
                );
              },
              removeJob: async (targetId: number, mediaId: number) => {
                await queues.export.remove(jobIds.export(targetId, mediaId));
              },
            }),
      },
      ...(queues === undefined || redis === undefined ? {} : { convert: { redis, queues } }),
      ...(redis === undefined ? {} : { playbackRedis: redis }),
      ...(queues === undefined || redis === undefined
        ? {}
        : {
            transcripts: {
              redis,
              signalReconcile: async () => {
                await queues.reconcile.add(
                  'reconcile',
                  { recorder: null },
                  { jobId: jobIds.reconcile(null), delay: 2_000 },
                );
              },
            },
          }),
      backup: {
        dir: env.MIRUNE_BACKUP_DIR,
        databaseUrl: env.DATABASE_URL,
        tools: {
          pgDump: resolveTool('pg_dump', {
            PATH: process.env.PATH,
            ...(env.MIRUNE_BIN_PG_DUMP === undefined
              ? {}
              : { MIRUNE_BIN_PG_DUMP: env.MIRUNE_BIN_PG_DUMP }),
          }),
          pgRestore: resolveTool('pg_restore', {
            PATH: process.env.PATH,
            ...(env.MIRUNE_BIN_PG_RESTORE === undefined
              ? {}
              : { MIRUNE_BIN_PG_RESTORE: env.MIRUNE_BIN_PG_RESTORE }),
          }),
        },
        confirm: confirmOnTerminal,
        storageGuard: createStorageMarkerGuard({
          kinds: parseStorageMarkerKinds(env.MIRUNE_STORAGE_MARKERS),
          installId: env.MIRUNE_INSTALL_ID,
          roots: {
            ring: env.MIRUNE_RING_ROOT,
            archive: env.MIRUNE_ARCHIVE_ROOT,
            backup: env.MIRUNE_BACKUP_DIR,
          },
          cacheMs: 0,
        }),
      },
      workDir: env.MIRUNE_WORK_DIR,
      mirakcADir: env.MIRUNE_MIRAKC_A_DIR,
      mirakcBDir: env.MIRUNE_MIRAKC_B_DIR,
      reset: {
        paths: {
          ringRoot: env.MIRUNE_RING_ROOT,
          archiveRoot: env.MIRUNE_ARCHIVE_ROOT,
          workDir: env.MIRUNE_WORK_DIR,
          hlsDir: env.MIRUNE_HLS_DIR,
          logDir: env.MIRUNE_LOG_DIR,
          mirakcADir: env.MIRUNE_MIRAKC_A_DIR,
          mirakcBDir: env.MIRUNE_MIRAKC_B_DIR,
          backupDir: env.MIRUNE_BACKUP_DIR,
        },
        redis,
        webUrl: env.MIRUNE_WEB_URL,
        mirakcAUrl: env.MIRAKC_A_URL,
      },
      print: (line) => {
        console.log(line);
      },
    });
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    // 終了コードを決めたエラー（drain --waitの時間切れなど）は、その終了コードで終わる
    return error instanceof CommandExit ? error.code : 1;
  } finally {
    await queues?.close();
    await redis?.quit().catch(() => undefined);
    await close();
  }
}

process.exitCode = await main(process.argv.slice(2));

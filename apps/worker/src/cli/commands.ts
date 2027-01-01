/**
 * 管理CLIのコマンドの実行。解析済みのコマンド（{@link AdminCommand}）の`kind`で振り分けて、DB、ファイルシステム
 * （mirakcの設定のディレクトリ）、Redisのキュー（`REDIS_URL`があるときのみ）を操作する。
 * 長いコマンドは、対象ごとのファイル（`*-commands.ts`）に分けてある。
 * 使い方は`mirune admin --help`（`args.ts`の{@link usage}）。
 *
 * @example
 * ```sh
 * mirune admin host list
 * mirune admin mirakc generate --target all --reload-if-changed
 * mirune admin logos collect --all
 * ```
 * @module
 */
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { pino } from 'pino';
import { z } from 'zod';
import {
  type PinnedTuner,
  type RetentionAction,
  tunerChannelTypes,
  assignTuners,
  freePercent,
  notificationTitle,
  parseSetting,
  logoDisplayRank,
  planRetention,
  readPngSize,
  terrestrialChannelNumber,
  isCustomCommandEnvFlag,
  revertTunerCommand,
  isDiscordWebhookUrl,
} from '@mirune/shared/domain';
import {
  type Database,
  channels,
  configRevisions,
  createRevision,
  importServices,
  keeps,
  keptBroadcastUsage,
  listDetachedRings,
  loadMirakcSnapshot,
  notifications,
  readSetting,
  refreshKeepCopyStates,
  regroupSeries,
  stationLogos,
  settings,
  storages,
  tunerHosts,
  tuners,
  writeSetting,
} from '@mirune/shared/db';
import {
  MIRUNE_TUNE_IMAGE_NOTICE,
  MirakcConfigError,
  type MirakcSnapshot,
  type MirakcTarget,
  type TimeshiftLayout,
  buildMirakcConfig,
  buildTimeshiftLayout,
  managedTargets,
  nextMaintenanceAt,
  buildRingPlan,
  createMirakcClient,
  serviceSchema,
  ringPlanToTsv,
} from '@mirune/shared/mirakc';
import { sendDiscordWebhook } from '../adapters/discord';
import {
  assumeFreePercent,
  capacityFromDatabase,
  loadCandidates,
  loadRetentionSettings,
  measureArchiveCapacity,
} from '../roles/coordinator/retention';
import { hasMissingLogo, loadLogoGroups } from '../roles/coordinator/logos';
import { PAST_PROGRAM_RUN_LIMIT, planPastPrograms } from '../roles/coordinator/housekeeping';
import {
  findReserveBusy,
  imageLacksMiruneTune,
  placeLayoutFiles,
  sameAsRunningLayout,
} from '../roles/coordinator/mirakc-config';
import { CommandExit } from './convert-commands';
import { viewerList, viewerMigratePreview, viewerPinOff } from './viewer-commands';
import { migrateCommit, migratePrepare, migrateStatus } from './migrate-commands';
import { TEST_MESSAGE_PREFIX, TEST_TITLE_PREFIX, sampleNotification } from './notify-samples';
import type { AdminCommand } from './args';
import { type BackupContext, backupList, backupNow, backupRestore } from './backup-commands';
import {
  type ConvertContext,
  convertDrain,
  convertResume,
  convertStatus,
} from './convert-commands';
import { resolveTool } from '../adapters/toolchain';
import { captionsExtract } from './captions-commands';
import { type ExportContext, runExportCommand } from './export-commands';
import {
  transcriptsRequeue,
  transcriptsRun,
  transcriptsSet,
  transcriptsStatus,
} from './transcripts-commands';
import { telopsRequeue, telopsSet, telopsStatus } from './telops-commands';
import { cmRedetect, cmStatus } from './cm-commands';
import { recommendEval, recommendShow } from './recommend-commands';
import { reportRecording } from './report-commands';
import { storyboardsBuild } from './storyboards-commands';
import { telopsRun } from './telops-run-commands';
import { timeshiftCheck } from './timeshift-commands';
import { type ResetContext, runResetCommand } from './reset-commands';
import { updateInfo } from './update-commands';

/** 管理コマンドの実行に使うもの。キューや保存先につなげない環境では、該当する項目を省く */
export interface Context {
  /** DB接続 */
  db: Database;
  /** mirakc A（全録）の状態ディレクトリ。設定はこの下のnext/ に置く */
  mirakcADir: string;
  /** mirakc B（予約・視聴）の状態ディレクトリ。同じくnext/ に置く */
  mirakcBDir: string;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** 局ロゴを集める依頼をworkerのキューに積む（電波ごと）。キューにつなげない環境では未指定 */
  enqueueLogos?: (transportGroups: string[]) => Promise<void>;
  /** 有料の局の確かめをworkerに頼む（docs/design/paid-channels-remote-card.md §2.3） */
  enqueueChannelAccess?: (priority: number | null) => Promise<void>;
  /** 設定の反映の依頼（mirakc-config）を積む（delayMs後に反映）。置き換えた版の依頼は取り下げる。キューにつなげない環境では未指定 */
  enqueueMirakcConfig?: (
    revisionId: number,
    supersededIds: number[],
    delayMs?: number,
  ) => Promise<void>;
  /** 全録から外した局の放送画質を今すぐ削除する依頼をworkerのキューに積む。キューにつなげない環境では未指定 */
  enqueuePurgeDetached?: (serviceId: number | null) => Promise<void>;
  /** 録画の書き出し（export ...）に使うもの */
  export?: ExportContext;
  /** 変換の受け付けのシグナル（Redis）とキュー。つなげない環境では未指定（convertのコマンドは使えない） */
  convert?: ConvertContext;
  /** バックアップの保存先とpg_dump・pg_restore、確認の入力。なければbackupのコマンドは使えない */
  backup?: Omit<BackupContext, 'db' | 'print'>;
  /** 初期化（reset ...）の保存先と、動いていないことの確認先。なければresetのコマンドは使えない */
  reset?: Omit<ResetContext, 'db' | 'print'>;
  /** 文字起こしのコマンドが使うRedisと突き合わせのシグナル。つなげない環境では未指定 */
  transcripts?: {
    /** 状況を読むRedis接続 */
    redis: Pick<Redis, 'scan' | 'get'>;
    /** 突き合わせを早く動かすシグナルを出す関数 */
    signalReconcile: () => Promise<void>;
  };
  /** 視聴中の再生の数を読むRedis接続（update info）。つなげない環境では未指定 */
  playbackRedis?: Pick<Redis, 'scan' | 'get'>;
  /** ffmpegの実行ファイル。なければPATHから探す（captions extract） */
  ffmpeg?: string;
  /** asrのURL（MIRUNE_ASR_URL）。transcripts runで使う。なければ環境変数から読む */
  asrUrl?: string;
  /** 作業領域（MIRUNE_WORK_DIR）。transcripts runのPCMを置く。なければ一時のディレクトリ */
  workDir?: string;
  /** 現在時刻。テストで差し替える（report recordingの「いま」） */
  now?: () => Date;
  /** 標準入力の中身。テストで差し替える（timeshift check） */
  readInput?: () => string;
}

const GB = 1e9;

async function storageIdByName(db: Database, name: string | null): Promise<number | null> {
  if (name === null) return null;
  const [row] = await db.select({ id: storages.id }).from(storages).where(eq(storages.name, name));
  if (row === undefined) throw new Error(`保存先${name}が登録されていない`);
  return row.id;
}

/**
 * 表示の幅を数える。全角の文字は2桁として数える。
 *
 * @param text - 表示する文字列
 * @returns 表示の幅（桁数）
 */
function width(text: string): number {
  let w = 0;
  for (const ch of text) w += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
  return w;
}

/**
 * 表を桁をそろえた行に整形する。
 *
 * @param rows - 行ごとのセルの文字列
 * @returns 整形した行
 */
function table(rows: string[][]): string[] {
  const widths = rows.reduce<number[]>(
    (acc, row) => row.map((cell, i) => Math.max(acc[i] ?? 0, width(cell))),
    [],
  );
  return rows.map((row) =>
    row
      .map((cell, i) => cell + ' '.repeat((widths[i] ?? 0) - width(cell)))
      .join('  ')
      .trimEnd(),
  );
}

/**
 * ファイル、または`-`（標準入力）を読む。
 *
 * @param path - ファイルのパス。`-`なら標準入力
 * @returns 読んだ文字列
 */
async function readInput(path: string): Promise<string> {
  return path === '-' ? readFileSync(0, 'utf8') : readFile(path, 'utf8');
}

async function writeFileAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

function requireConvert(ctx: Context): ConvertContext {
  if (ctx.convert === undefined)
    throw new Error('REDIS_URLが設定されていないので、変換の操作はできない');
  return ctx.convert;
}

/**
 * 管理コマンドを実行する。
 *
 * @param command - 解析済みのコマンド
 * @param ctx - 実行に使うもの
 * @returns コマンドの完了を待つPromise
 * @throws 引数や環境が足りないとき、対象がないとき、または処理が失敗したとき（メッセージは利用者にそのまま見せる）
 */
export async function runCommand(command: AdminCommand, ctx: Context): Promise<void> {
  const { db, print } = ctx;
  switch (command.kind) {
    case 'host.add': {
      const values = { name: command.name, kind: command.hostKind, baseUrl: command.url };
      await db
        .insert(tunerHosts)
        .values(values)
        .onConflictDoUpdate({ target: tunerHosts.name, set: values });
      print(`マシン${command.name}を登録した`);
      return;
    }
    case 'host.list': {
      const rows = await db.select().from(tunerHosts).orderBy(asc(tunerHosts.id));
      table([
        ['名前', '種別', '接続先', 'ほかの録画に譲る'],
        ...rows.map((r) => [
          r.name,
          r.kind,
          r.baseUrl ?? '(このマシン)',
          r.yieldToOthers ? '譲る' : '—',
        ]),
      ]).forEach(print);
      return;
    }
    case 'tuner.add': {
      const [host] = await db.select().from(tunerHosts).where(eq(tunerHosts.name, command.host));
      if (host === undefined) throw new Error(`マシン${command.host}が登録されていない`);
      if (host.kind === 'local' && command.command === null) {
        throw new Error('このマシンのチューナーには --command（受信コマンド）が必要');
      }
      if (host.kind !== 'local' && command.command !== null) {
        throw new Error('ネットワーク越しのチューナーには --commandを付けない（生成が決める）');
      }
      const values = {
        hostId: host.id,
        name: command.name,
        preset: command.preset,
        band: command.band,
        role: command.role,
        command: command.command,
        sortOrder: command.order,
      };
      await db
        .insert(tuners)
        .values(values)
        .onConflictDoUpdate({ target: [tuners.hostId, tuners.name], set: values });
      print(`チューナー${command.host}/${command.name}を登録した`);
      return;
    }
    case 'tuner.set': {
      const [host] = await db.select().from(tunerHosts).where(eq(tunerHosts.name, command.host));
      if (host === undefined) throw new Error(`マシン${command.host}が登録されていない`);
      const set = {
        ...(command.role === null ? {} : { role: command.role }),
        ...(command.band === null ? {} : { band: command.band }),
        ...(command.order === null ? {} : { sortOrder: command.order }),
        ...(command.lnb === null ? {} : { lnbPower: command.lnb }),
      };
      const updated = await db
        .update(tuners)
        .set(set)
        .where(and(eq(tuners.hostId, host.id), eq(tuners.name, command.name)))
        .returning({ role: tuners.role, band: tuners.band });
      const row = updated[0];
      if (row === undefined) throw new Error(`チューナー${command.host}/${command.name}がない`);
      print(
        `チューナー${command.host}/${command.name}を更新した（用途${row.role}、放送${row.band}）。` +
          'mirakc generateでAとBを作り直すまで、mirakcの設定は変わらない',
      );
      return;
    }
    case 'tuner.command-revert': {
      const rows = await db
        .select({ id: tuners.id, name: tuners.name, command: tuners.command })
        .from(tuners)
        .innerJoin(tunerHosts, eq(tuners.hostId, tunerHosts.id))
        .where(eq(tunerHosts.kind, 'local'));
      let reverted = 0;
      for (const row of rows) {
        const before = row.command === null ? null : revertTunerCommand(row.command);
        if (before === null) continue;
        await db.update(tuners).set({ command: before }).where(eq(tuners.id, row.id));
        print(`${row.name}：${before}`);
        reverted++;
      }
      print(
        `受信コマンドを${reverted}台、移行前の形に戻した（手入力と、機種の表にない形は変えていない）。` +
          'mirakc generate --target a --at-maintenanceでAとBに反映する',
      );
      return;
    }
    case 'tuner.list': {
      const rows = await db
        .select({ t: tuners, host: tunerHosts.name })
        .from(tuners)
        .innerJoin(tunerHosts, eq(tuners.hostId, tunerHosts.id))
        .orderBy(asc(tuners.sortOrder), asc(tuners.id));
      table([
        ['マシン', '名前', '放送', '用途', '受信コマンド'],
        ...rows.map(({ t, host }) => [host, t.name, t.band, t.role, t.command ?? '']),
      ]).forEach(print);
      return;
    }
    case 'storage.add': {
      const values = {
        name: command.name,
        kind: command.storageKind,
        path: command.path,
        enabled: command.enabled,
      };
      await db
        .insert(storages)
        .values(values)
        .onConflictDoUpdate({ target: storages.path, set: values });
      print(`保存先${command.name}（${command.path}）を登録した`);
      return;
    }
    case 'storage.list': {
      const rows = await db.select().from(storages).orderBy(asc(storages.id));
      table([
        ['名前', '用途', 'パス', '使う'],
        ...rows.map((r) => [r.name, r.kind, r.path, r.enabled ? 'はい' : 'いいえ']),
      ]).forEach(print);
      return;
    }
    case 'channel.add': {
      const storageId = await storageIdByName(db, command.storage);
      const values = {
        networkId: command.networkId,
        serviceId: command.serviceId,
        mirakcServiceId: command.networkId * 100000 + command.serviceId,
        name: command.name,
        type: command.type,
        channel: command.channel,
        transportGroup: `${command.type}${command.channel}`,
        remoteControlKeyId: command.remoteKey,
        sortOrder: command.order,
        timeshiftEnabled: command.timeshift,
        ringDays: String(command.ringDays),
        ringStorageId: storageId,
      };
      await db
        .insert(channels)
        .values(values)
        .onConflictDoUpdate({
          target: [channels.networkId, channels.serviceId],
          // キーを省いたときは、取り込みで埋まっている値を消さない
          set: command.remoteKey === null ? { ...values, remoteControlKeyId: undefined } : values,
        });
      print(`局${command.name}（${values.mirakcServiceId}）を登録した`);
      return;
    }
    case 'channel.set': {
      const storageId = await storageIdByName(db, command.storage);
      const set = {
        ...(command.timeshift === null ? {} : { timeshiftEnabled: command.timeshift }),
        ...(command.ringDays === null ? {} : { ringDays: String(command.ringDays) }),
        ...(storageId === null ? {} : { ringStorageId: storageId }),
      };
      if (Object.keys(set).length === 0) throw new Error('変更する項目がない');
      const updated = await db
        .update(channels)
        .set(set)
        .where(eq(channels.mirakcServiceId, command.mirakcServiceId))
        .returning({ name: channels.name });
      if (updated.length === 0) throw new Error(`サービス${command.mirakcServiceId}の局がない`);
      print(`局${updated[0]?.name ?? ''}を更新した`);
      return;
    }
    case 'channel.import': {
      const storageId = await storageIdByName(db, command.storage);
      const services =
        command.fromUrl === null
          ? z.array(serviceSchema).parse(JSON.parse(await readInput(command.fromFile ?? '')))
          : await createMirakcClient({ baseUrl: command.fromUrl }).getServices();
      // テレビの局（サービスの種類1）だけ。ワンセグ・データ放送は取り込まない。
      // 全録のオン・オフ、日数、保存先は既存の設定を残す（初期設定ウィザードの検出と同じ取り込み）
      const imported = await importServices(db, services, storageId);
      print(`${imported.length}局を取り込んだ（全録はオフ。channel set --timeshiftで入れる）`);
      return;
    }
    case 'channel.list': {
      const rows = await db
        .select({ c: channels, storage: storages.name })
        .from(channels)
        .leftJoin(storages, eq(channels.ringStorageId, storages.id))
        .orderBy(asc(channels.sortOrder), asc(channels.id));
      table([
        ['サービスID', '番号', '局', '放送', 'チャンネル', '全録', '日数', '録画先'],
        ...rows.map(({ c, storage }) => [
          String(c.mirakcServiceId),
          (c.type === 'GR'
            ? terrestrialChannelNumber(c.remoteControlKeyId, c.serviceId)?.label
            : undefined) ?? '',
          c.name,
          c.type,
          c.channel,
          c.timeshiftEnabled ? 'オン' : 'オフ',
          c.ringDays,
          storage ?? '',
        ]),
      ]).forEach(print);
      return;
    }
    case 'mirakc.generate':
      await generate(command, ctx);
      return;
    case 'mirakc.reserveBusy': {
      const busy = await findReserveBusy({ db: ctx.db, now: ctx.now ?? (() => new Date()) });
      print(busy === null ? 'busy=no' : 'busy=yes');
      return;
    }
    case 'mirakc.migrate': {
      const migrate = { db: ctx.db, mirakcADir: ctx.mirakcADir, print: ctx.print };
      if (command.step === 'prepare') await migratePrepare(migrate);
      else if (command.step === 'commit') await migrateCommit(migrate);
      else await migrateStatus(migrate);
      return;
    }
    case 'retention.plan':
      await retentionPlan(command, ctx);
      return;
    case 'programs.plan':
      await programsPlan(ctx);
      return;
    case 'retention.set':
      await retentionSet(command, ctx);
      return;
    case 'store.mode':
      await storeMode(command, ctx);
      return;
    case 'access.check':
      if (ctx.enqueueChannelAccess === undefined)
        throw new Error('キューにつなげない（REDIS_URLが必要）');
      await ctx.enqueueChannelAccess(command.priority);
      ctx.print(
        '有料の局の確かめをworkerに頼んだ（BS・CSの中継器ごとに十数秒）。結果は access list で見る',
      );
      return;
    case 'access.list':
      await accessList(ctx);
      return;
    case 'logos.collect':
      await logosCollect(command, ctx);
      return;
    case 'logos.list':
      await logosList(ctx);
      return;
    case 'export.targetAdd':
    case 'export.targetList':
    case 'export.targetSet':
    case 'export.targetRemove':
    case 'export.status':
    case 'export.redo':
      return runExportCommand(command, ctx);
    case 'keep.usage':
      await keepUsage(ctx);
      return;
    case 'convert.drain':
      await convertDrain(command, requireConvert(ctx), db, print);
      return;
    case 'convert.resume':
      await convertResume(requireConvert(ctx), print);
      return;
    case 'convert.status':
      await convertStatus(requireConvert(ctx), db, print);
      return;
    case 'series.regroup': {
      const r = await regroupSeries(db, { dryRun: command.dryRun });
      print(
        `${command.dryRun ? '（流して巻き戻した確かめ。何も書いていない）' : ''}まとめて消えたシリーズ ${r.removed}、名前を直したシリーズ ${r.renamed}、` +
          `付け替えた番組 ${r.programs}、毎回残す ${r.keepRules}、毎回予約 ${r.reservationRules}`,
      );
      print(
        `分け直した番組 ${r.splitPrograms}、写した毎回残す ${r.copiedKeepRules}、写した毎回予約 ${r.copiedReservationRules}、` +
          `番組がなくなって消えたシリーズ ${r.emptied}、毎回予約の設定が違った ${r.reservationRuleConflicts}`,
      );
      return;
    }
    case 'cm.status':
      await cmStatus({
        db,
        print,
        ...(ctx.convert === undefined
          ? {}
          : {
              queue: ctx.convert.queues.cmLogo,
              frameQueue: ctx.convert.queues.cmLogoFrame,
              detectQueue: ctx.convert.queues.cmDetect,
            }),
      });
      return;
    case 'captions.extract': {
      const ffmpeg = ctx.ffmpeg ?? resolveTool('ffmpeg');
      if (ffmpeg === null) throw new Error('ffmpegが見つからない（MIRUNE_BIN_FFMPEGで指す）');
      await captionsExtract({ db, print, ffmpeg, mediaId: command.mediaId });
      return;
    }
    case 'storyboards.build': {
      const ffmpeg = ctx.ffmpeg ?? resolveTool('ffmpeg');
      const ffprobe = resolveTool('ffprobe');
      if (ffmpeg === null || ffprobe === null) {
        throw new Error(
          'ffmpegかffprobeが見つからない（MIRUNE_BIN_FFMPEG、MIRUNE_BIN_FFPROBEで指す）',
        );
      }
      const stop = new AbortController();
      const onInterrupt = () => {
        stop.abort();
      };
      process.once('SIGINT', onInterrupt);
      try {
        await storyboardsBuild({
          db,
          print,
          ffmpeg,
          ffprobe,
          workDir: ctx.workDir ?? tmpdir(),
          log: pino({ level: 'silent' }),
          mediaId: command.mediaId,
          mediaKind: command.mediaKind,
          limit: command.limit,
          pauseSec: command.pauseSec,
          force: command.force,
          dryRun: command.dryRun,
          signal: stop.signal,
        });
      } finally {
        process.off('SIGINT', onInterrupt);
      }
      return;
    }
    case 'telops.status':
      await telopsStatus({
        db,
        print,
        ...(ctx.transcripts?.redis ? { redis: ctx.transcripts.redis } : {}),
      });
      return;
    case 'telops.set':
      await telopsSet(
        {
          db,
          print,
          ...(ctx.transcripts ? { signalReconcile: ctx.transcripts.signalReconcile } : {}),
        },
        command,
      );
      return;
    case 'telops.requeue':
      await telopsRequeue(
        {
          db,
          print,
          ...(ctx.transcripts ? { signalReconcile: ctx.transcripts.signalReconcile } : {}),
        },
        command,
      );
      return;
    case 'transcripts.status':
      await transcriptsStatus({
        db,
        print,
        ...(ctx.transcripts?.redis ? { redis: ctx.transcripts.redis } : {}),
      });
      return;
    case 'transcripts.set':
      await transcriptsSet(
        {
          db,
          print,
          ...(ctx.transcripts ? { signalReconcile: ctx.transcripts.signalReconcile } : {}),
        },
        command,
      );
      return;
    case 'transcripts.requeue':
      await transcriptsRequeue(
        {
          db,
          print,
          ...(ctx.transcripts ? { signalReconcile: ctx.transcripts.signalReconcile } : {}),
        },
        command,
      );
      return;
    case 'transcripts.run': {
      const ffmpeg = ctx.ffmpeg ?? resolveTool('ffmpeg');
      const ffprobe = resolveTool('ffprobe');
      if (ffmpeg === null || ffprobe === null) {
        throw new Error(
          'ffmpegかffprobeが見つからない（MIRUNE_BIN_FFMPEG、MIRUNE_BIN_FFPROBEで指す）',
        );
      }
      const asrUrl = command.asrUrl ?? ctx.asrUrl ?? process.env.MIRUNE_ASR_URL;
      if (asrUrl === undefined || asrUrl === '') {
        throw new Error('asrのURLがない（--asr-urlか、環境変数MIRUNE_ASR_URLで指す）');
      }
      await transcriptsRun({
        db,
        print,
        ffmpeg,
        ffprobe,
        mediaId: command.mediaId,
        asrUrl,
        noCaptions: command.noCaptions,
        ...(ctx.workDir === undefined ? {} : { workDir: ctx.workDir }),
      });
      return;
    }
    case 'telops.run': {
      const ffmpeg = ctx.ffmpeg ?? resolveTool('ffmpeg');
      const ffprobe = resolveTool('ffprobe');
      if (ffmpeg === null || ffprobe === null) {
        throw new Error(
          'ffmpegかffprobeが見つからない（MIRUNE_BIN_FFMPEG、MIRUNE_BIN_FFPROBEで指す）',
        );
      }
      const asrUrl = command.asrUrl ?? ctx.asrUrl ?? process.env.MIRUNE_ASR_URL;
      if (asrUrl === undefined || asrUrl === '') {
        throw new Error('asrのURLがない（--asr-urlか、環境変数MIRUNE_ASR_URLで指す）');
      }
      await telopsRun({
        db,
        print,
        ffmpeg,
        ffprobe,
        mediaId: command.mediaId,
        asrUrl,
        ...(command.dump === null ? {} : { dump: command.dump }),
        ...(ctx.workDir === undefined ? {} : { workDir: ctx.workDir }),
      });
      return;
    }
    case 'thumbnails.redo':
      await requireConvert(ctx).queues.registry.add(
        'request-thumbnails',
        { kind: 'request-thumbnails', channelId: command.channelId, mediaId: command.mediaId },
        { jobId: `request-thumbnails-${Date.now()}` },
      );
      print(
        '変換済みのサムネイルを取り直すよう、coordinatorに頼んだ（数はcoordinatorのログに出る）',
      );
      return;
    case 'cm.redetect':
      await cmRedetect({
        db,
        print,
        registry: requireConvert(ctx).queues.registry,
        channelId: command.channelId,
      });
      return;
    case 'keep.delay':
      await writeSetting(db, 'keep_copy.start_delay_minutes', command.minutes);
      print(
        command.minutes === 0
          ? '「残す」を押したら、すぐ放送画質を残し始めるようにした'
          : `「残す」を押してから${command.minutes}分待って、放送画質を残し始めるようにした`,
      );
      return;
    case 'keep.retry':
      await keepRetry(command, ctx);
      return;
    case 'report.recording':
      await reportRecording(command, {
        db,
        print,
        ...(ctx.now === undefined ? {} : { now: ctx.now }),
      });
      return;
    case 'recommend.show':
      await recommendShow(command, {
        db,
        print,
        ...(ctx.now === undefined ? {} : { now: ctx.now }),
      });
      return;
    case 'recommend.eval':
      await recommendEval(command, {
        db,
        print,
        ...(ctx.now === undefined ? {} : { now: ctx.now }),
      });
      return;
    case 'timeshift.check':
      await timeshiftCheck({
        db,
        print,
        readInput: ctx.readInput ?? (() => readFileSync(0, 'utf8')),
        ...(ctx.now === undefined ? {} : { now: ctx.now }),
      });
      return;
    case 'detached.list':
      await detachedList(ctx);
      return;
    case 'detached.purge':
      await detachedPurge(command, ctx);
      return;
    case 'notify.test':
      await notifyTest(command, ctx);
      return;
    case 'notify.set-webhook':
      await setWebhook(command, ctx);
      return;
    case 'notify.show':
      await notifyShow(ctx);
      return;
    case 'access.status': {
      const customCommand = await readSetting(db, 'tuner.custom_command');
      const installerAllows = isCustomCommandEnvFlag(process.env.MIRUNE_ALLOW_CUSTOM_TUNER_COMMAND);
      print(
        `受信コマンドの手入力：${
          installerAllows
            ? '許可（インストーラーで許可。.envのMIRUNE_ALLOW_CUSTOM_TUNER_COMMAND。このコマンドでは取り消せない）'
            : customCommand
              ? '許可（管理コマンドで許可）'
              : '許可しない（機種の一覧から選んだ形のコマンドだけ）'
        }`,
      );
      return;
    }
    case 'access.custom-command': {
      const before = await readSetting(db, 'tuner.custom_command');
      await writeSetting(db, 'tuner.custom_command', command.allow);
      print(
        command.allow
          ? `受信コマンドの手入力を許可した${before ? '（もともと許可していた）' : ''}。画面を開けた人は、録画サーバーで動く受信のコマンドを書き換えられる。webには画面を開き直すと反映される`
          : `受信コマンドの手入力を許可しない設定にした${before ? '' : '（もともと許可していなかった）'}。機種の一覧から選んだ形のコマンドだけ使える。保存済みのコマンドは変わらない`,
      );
      return;
    }
    case 'update.info': {
      const backup = ctx.backup;
      await updateInfo(
        {
          ...(ctx.convert === undefined ? {} : { convert: ctx.convert }),
          ...(ctx.playbackRedis === undefined ? {} : { redis: ctx.playbackRedis }),
          reserveBusy: async () =>
            (await findReserveBusy({ db, now: ctx.now ?? (() => new Date()) })) !== null,
          appliedMigrations: async () => {
            const rows = await db.execute<{ n: number }>(
              sql`select count(*)::int as n from drizzle.__drizzle_migrations`,
            );
            return rows[0]?.n ?? null;
          },
          ...(backup === undefined
            ? {}
            : {
                backupAvailable: async () => {
                  if (
                    backup.storageGuard !== undefined &&
                    !(await backup.storageGuard.check('backup'))
                  )
                    return false;
                  return (await stat(backup.dir).catch(() => null))?.isDirectory() === true;
                },
              }),
          print,
        },
        { json: command.json },
      );
      return;
    }
    case 'backup.now':
    case 'backup.list':
    case 'backup.restore': {
      if (ctx.backup === undefined) {
        throw new Error('バックアップの設定がない（MIRUNE_BACKUP_DIR）');
      }
      const backupCtx: BackupContext = { ...ctx.backup, db, print };
      if (command.kind === 'backup.now') await backupNow(backupCtx, { label: command.label });
      else if (command.kind === 'backup.list') await backupList(backupCtx);
      else await backupRestore(backupCtx, command);
      return;
    }
    case 'reset.plan':
    case 'reset.files':
    case 'reset.db':
    case 'reset.redis':
    case 'reset.verify': {
      if (ctx.reset === undefined) {
        throw new Error('初期化の設定がない（置き場の環境変数。composeのresetサービスで実行する）');
      }
      await runResetCommand(command, { ...ctx.reset, db, print });
      return;
    }
    case 'viewer.list':
      return viewerList({ db, print, table });
    case 'viewer.pin-off':
      return viewerPinOff({ db, print, table }, command.viewer);
    case 'viewer.migrate-preview':
      return viewerMigratePreview({ db, print, table });
  }
}

const JST = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const jst = (date: Date | null) => (date === null ? '' : JST.format(date).replaceAll('/', '-'));
const gb = (bytes: number) => `${(bytes / GB).toFixed(1)}GB`;
const QUALITY: Record<string, string> = { high: '高画質', standard: '標準', long: '長時間' };
const REASON: Record<RetentionAction['reason'], string> = {
  expired: '期限切れ',
  low_space: '空き容量',
};
/** 一覧に出す行数の上限（残りは件数だけ） */
const PLAN_ROWS = 200;

/**
 * 放送が済んだ番組の行の片づけが、今消すものを数えて出力する（消さない）。
 *
 * @param context - 実行に使うもの
 */
async function programsPlan({ db, print }: Context): Promise<void> {
  const plan = await planPastPrograms({ db, now: () => new Date() });
  const total = plan.outsideRange + plan.pastDay;
  print(`全録の範囲の外の番組（全録している局）：${plan.outsideRange}番組`);
  print(`過去の日になった番組（全録していない局）：${plan.pastDay}番組`);
  print(`録画がなくなった番組の続きの位置：${plan.watchStates}件`);
  print(
    `維持の時刻の1回で消す番組は${PAST_PROGRAM_RUN_LIMIT}本まで。あと${Math.ceil(total / PAST_PROGRAM_RUN_LIMIT)}回で片づく`,
  );
}

/**
 * 自動削除が何を消すかを一覧にする。判定はcoordinatorの自動削除と同じ関数で、ファイルもDBも変えない。
 * 空きは保存先から測る。測れない環境（adminのcomposeに保存先がない）ではcoordinatorが最後に測った値。
 *
 * @param command - 解析した引数（`freePercent`は空きの割合の仮定）
 * @param context - 実行に使うもの
 */
async function retentionPlan(
  command: Extract<AdminCommand, { kind: 'retention.plan' }>,
  { db, print }: Context,
): Promise<void> {
  const settingsNow = await loadRetentionSettings(db);
  const candidates = await loadCandidates(db);
  let measured = await measureArchiveCapacity(db);
  if (measured.capacity === null) measured = await capacityFromDatabase(db);
  if (command.freePercent !== null)
    measured = assumeFreePercent(command.freePercent, measured.capacity);

  const now = new Date();
  const plan = planRetention({
    media: candidates,
    now,
    expire: true,
    capacity: measured.capacity,
    thresholdPercent: settingsNow.thresholdPercent,
    maxDeletes: settingsNow.maxDeletes,
  });

  const source = {
    filesystem: '実測',
    database: '最後に測った値',
    assumed: '仮定',
    unavailable: '',
  }[measured.source];
  print('自動削除の判定（ここでは何も削除しない）');
  print(
    `  自動削除：${settingsNow.enabled ? '有効' : '止めている（retention.enabledがfalse。実行しても消さない）'}`,
  );
  if (measured.capacity === null) {
    print('  空き容量：測れない（変換版の置き場が登録されていない、または測った値がない）');
  } else {
    print(
      `  空き容量：${(freePercent(measured.capacity) ?? 0).toFixed(1)}%（${gb(measured.capacity.freeBytes)} / ${gb(measured.capacity.totalBytes)}、${source}）、しきい値${settingsNow.thresholdPercent}%${plan.belowThreshold ? '：下回っている' : ''}`,
    );
  }
  print(`  1回の上限：${settingsNow.maxDeletes}本`);
  const keptCount = candidates.filter((c) => c.kept).length;
  print(
    `  変換済み・コピーした放送画質${candidates.length}本のうち、保存済みで対象外：${keptCount}本`,
  );
  print('');
  print(
    `消す番組：${plan.actions.length}本（期限切れ${plan.expiredCount}、空き容量のため${plan.lowSpaceCount}）、合計${gb(plan.totalBytes)}`,
  );

  const byId = new Map(candidates.map((c) => [c.mediaId, c]));
  const rows = plan.actions.slice(0, PLAN_ROWS).map((action) => {
    const media = byId.get(action.mediaId);
    return [
      REASON[action.reason],
      action.broadcast ? '放送画質' : (QUALITY[action.quality ?? ''] ?? ''),
      jst(action.recordedFrom),
      jst(action.expiresAt),
      gb(action.sizeBytes),
      media?.channelName ?? '',
      media?.programName ?? '',
    ];
  });
  if (rows.length > 0) {
    table([['理由', '画質', '録画の開始', '期限', '大きさ', '局', '番組'], ...rows]).forEach(print);
  }
  if (plan.actions.length > rows.length) print(`  …ほか${plan.actions.length - rows.length}本`);
  if (plan.limitReached) {
    print(`上限で切っている：ほかに${plan.skippedByLimit}本が対象。残りは次の実行で消す`);
  }
  if (plan.shortfallBytes > 0) {
    print(
      `空きをしきい値まで戻すには${gb(plan.shortfallBytes)}足りない（保存済みの番組しか残っていない）`,
    );
  }
}

async function keepUsage({ db, print }: Context): Promise<void> {
  const usage = await keptBroadcastUsage(db);
  print('残している番組の放送画質');
  print(
    `  コピー済み：${usage.kept.programs}番組（${usage.kept.files}ファイル）、合計${gb(usage.kept.bytes)}`,
  );
  print(
    `  コピー待ち・進行中：${usage.pending.programs}番組（うち進行中${usage.copying.programs}）、これからコピーする量の見込み${gb(usage.pending.bytes)}`,
  );
  print(`  上書き済みで残せなかった：${usage.missed.programs}番組`);
  print(`  コピーに失敗：${usage.failed.programs}番組（keep retryでコピー待ちに戻せる）`);
  if (usage.released.files > 0) {
    print(
      `  残すのをやめたコピー：${usage.released.files}ファイル、合計${gb(usage.released.bytes)}（保持期間・空き容量のルールで削除される）`,
    );
  }
}

async function keepRetry(
  command: Extract<AdminCommand, { kind: 'keep.retry' }>,
  { db, print }: Context,
): Promise<void> {
  const failed = await db
    .update(keeps)
    .set({ broadcastCopy: 'pending' })
    .where(
      and(
        eq(keeps.broadcastCopy, 'failed'),
        command.programId === null ? undefined : eq(keeps.programId, command.programId),
      ),
    )
    .returning({ programId: keeps.programId });
  // 放送画質がもう残っていなければ「残せなかった」に決め直す
  const changed = await refreshKeepCopyStates(
    db,
    failed.map((row) => row.programId),
  );
  const missed = changed.filter((row) => row.after === 'missed').length;
  print(
    failed.length === 0
      ? 'コピーに失敗した番組はない'
      : `コピー待ちに戻した番組：${failed.length - missed}番組（次の突き合わせで積み直す）${missed > 0 ? `、すでに上書きされていた番組：${missed}番組` : ''}`,
  );
}

async function detachedList({ db, print }: Context): Promise<void> {
  const rings = await listDetachedRings(db);
  if (rings.length === 0) {
    print('全録から外した局の、再生できる放送画質はない');
    return;
  }
  table([
    ['サービスID', '局', '番組', '大きさ', '外した日時', '削除する時期'],
    ...rings.map((ring) => [
      String(ring.serviceId),
      ring.channelName,
      String(ring.programs),
      gb(ring.bytes),
      jst(ring.detachedAt),
      jst(ring.expiresAt),
    ]),
  ]).forEach(print);
}

async function detachedPurge(
  command: Extract<AdminCommand, { kind: 'detached.purge' }>,
  { enqueuePurgeDetached, print }: Context,
): Promise<void> {
  if (enqueuePurgeDetached === undefined) {
    throw new Error('キューにつなげない（REDIS_URLが必要）。workerに削除を頼めない');
  }
  await enqueuePurgeDetached(command.serviceId);
  print(
    command.serviceId === null
      ? '全録から外したすべての局の放送画質を、workerに今すぐ削除するよう頼んだ（取り消せない）'
      : `サービス${command.serviceId}の、全録から外した局の放送画質を、workerに今すぐ削除するよう頼んだ（取り消せない）`,
  );
  print('削除の結果はworkerのログで確認できる。detached listで残りを見られる');
}

async function storeMode(
  command: Extract<AdminCommand, { kind: 'store.mode' }>,
  { db, print }: Context,
): Promise<void> {
  if (command.set !== null) await writeSetting(db, 'store.mode', command.set);
  const mode = await readSetting(db, 'store.mode');
  print(
    `番組の残し方：${mode === 'dr' ? 'DR（放送画質）のまま残す（dr）。変換せず、番組の終わりに保存先へコピーする' : '変換して残す（convert）'}`,
  );
  if (command.set !== null) {
    print(
      'これから放送が終了する番組に適用される（変換待ちの取り下げと、コピーの回し直しは行わない）',
    );
  }
}

async function retentionSet(
  command: Extract<AdminCommand, { kind: 'retention.set' }>,
  { db, print }: Context,
): Promise<void> {
  if (command.enabled !== null) {
    await writeSetting(db, 'retention.enabled', command.enabled);
    print(
      command.enabled
        ? '自動削除を有効にした。期限切れは維持の時刻に、空き容量は定期的に見て消す'
        : '自動削除を止めた。判定とログだけを行い、何も消さない（retention-planで確かめられる）',
    );
  }
  if (command.maxDeletes !== null) {
    await writeSetting(db, 'retention.max_deletes_per_run', command.maxDeletes);
    print(`1回の実行で消す上限を${command.maxDeletes}本にした`);
  }
}

/**
 * 試しの通知を、設定したWebhookに送る。URLは表示しない。
 * --kindがあれば、その種類の本物と同じ文面（見本の局名・番組名）を、題名に【テスト】を付けて送る。
 * 通知の判定・クールダウン（Redisのキー）・本物の記録には触れず、記録はテスト通知（kind=test）として残す。
 *
 * @param command - 解析した引数（`notificationKind`は見本の種類。なければ試しの1件）
 * @param context - 実行に使うもの
 * @throws Webhookが設定されていないとき
 */
async function notifyTest(
  command: Extract<AdminCommand, { kind: 'notify.test' }>,
  { db, print }: Context,
): Promise<void> {
  const url = await readSetting(db, 'notify.discord_webhook_url');
  if (url === null) {
    throw new Error('Webhookが設定されていない（notify set-webhook --url …で設定する）');
  }
  const now = new Date();
  const kind = command.notificationKind;
  const sample = kind === null ? null : sampleNotification(kind);
  const message =
    sample === null
      ? 'テスト通知です。この通知をDiscordで受信できていれば、通知の設定は正しく行われています。'
      : `${TEST_MESSAGE_PREFIX}${sample.message}`;
  const title =
    kind === null ? notificationTitle('test') : `${TEST_TITLE_PREFIX}${notificationTitle(kind)}`;
  const severity = sample?.severity ?? 'info';
  const [row] = await db
    .insert(notifications)
    .values({
      kind: 'test',
      severity,
      message,
      ...(kind === null ? {} : { payload: { simulatedKind: kind } }),
      dedupeKey: `test:${kind ?? 'basic'}:${now.getTime()}`,
    })
    .returning({ id: notifications.id });
  try {
    await sendDiscordWebhook(url, { title, description: message, severity, at: now });
  } catch (error) {
    throw new Error(`送れなかった：${error instanceof Error ? error.message : String(error)}`);
  }
  if (row !== undefined) {
    await db.update(notifications).set({ sentAt: new Date() }).where(eq(notifications.id, row.id));
  }
  print(
    kind === null
      ? '試しの通知を送った。Discordのチャンネルを確かめる'
      : `「${title}」を送った。Discordのチャンネルを確かめる（本物の通知の判定には影響しない）`,
  );
}

async function setWebhook(
  command: Extract<AdminCommand, { kind: 'notify.set-webhook' }>,
  { db, print }: Context,
): Promise<void> {
  if (command.url === null) {
    await writeSetting(db, 'notify.discord_webhook_url', null);
    print('Webhookを外した。通知は送らず、記録だけにする');
    return;
  }
  const url = (command.url === '-' ? readFileSync(0, 'utf8') : command.url).trim();
  if (!isDiscordWebhookUrl(url)) {
    throw new Error('DiscordのWebhookのURL（https://discord.com/api/webhooks/…）ではない');
  }
  await writeSetting(db, 'notify.discord_webhook_url', url);
  print('Webhookを設定した（URLは表示しない）。notify-testで試せる');
}

async function notifyShow({ db, print }: Context): Promise<void> {
  const url = await readSetting(db, 'notify.discord_webhook_url');
  const perMinute = await readSetting(db, 'notify.signal_error_per_minute');
  print(`DiscordのWebhook：${url === null ? '未設定（通知は記録だけ）' : '設定済み'}`);
  print(
    `ドロップとエラーの通知：ドロップとエラーの合計が1分あたり${perMinute}以上の番組を、局ごとに1日1回、翌朝にまとめて通知する`,
  );
  const rows = await db.select().from(notifications).orderBy(desc(notifications.id)).limit(10);
  if (rows.length === 0) {
    print('通知の記録：まだない');
    return;
  }
  print('通知の記録（新しい順、10件まで）');
  table(
    rows.map((r) => [
      jst(r.createdAt),
      notificationTitle(r.kind),
      r.sentAt === null ? '未送信' : '送信済み',
      r.message.length > 60 ? `${r.message.slice(0, 59)}…` : r.message,
    ]),
  ).forEach(print);
}

/** 動いているmirakcのイメージが新しい受信の方法（mirune-tune）に対応しておらず、設定を作らなかったときの終了コード（更新コマンドが見分ける） */
export const EXIT_IMAGE_OUTDATED = 6;

async function generate(
  command: Extract<AdminCommand, { kind: 'mirakc.generate' }>,
  { db, mirakcADir, mirakcBDir, print, now, enqueueMirakcConfig }: Context,
): Promise<void> {
  const [patternRow] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, 'deployment.pattern'));
  const pattern = parseSetting('deployment.pattern', patternRow?.value ?? null);
  const manageMirakcB = await readSetting(db, 'deployment.manage_mirakc_b');
  const snapshot = await loadMirakcSnapshot(db, {
    remoteTunerPriority: command.remotePriority,
    // 配置パターン4は上流（Mirakurun）が復号する
    upstreamDecoded: pattern === 4,
  });

  const managed = managedTargets({ pattern, manageMirakcB });
  if (command.target === 'b' && !managed.includes('mirakc_b')) {
    throw new Error(
      '予約・視聴用（B）の設定は作らない構成になっている（配置パターン3・4、またはdeployment.manage_mirakc_bがfalse）',
    );
  }
  // allは作る対象のすべて。用途を入れ替えたときに片方のみ作り直すと、同じチューナーをAとBが取り合う
  const targets: MirakcTarget[] =
    command.target === 'all' ? managed : [command.target === 'a' ? 'mirakc_a' : 'mirakc_b'];
  // 割り当て直し：今の割り当て（最後に反映した全録の設定）を使わずに、チューナーの順番どおりに決め直す
  const effective: MirakcSnapshot = command.reassign ? { ...snapshot, pinnedTuners: [] } : snapshot;
  // 全録の形（docs/design/timeshift-hot-change.md §4.10）。チューナー別のmirakcの形なら、Aはチューナー別のmirakcごとの設定を置く
  const shards = (await readSetting(db, 'mirakc.timeshift_layout')) === 'shards';
  for (const target of targets) {
    await generateTarget(target, effective, command, {
      mirakcADir,
      mirakcBDir,
      print,
      pinned: snapshot.pinnedTuners ?? [],
      shards,
      db,
      now: now ?? (() => new Date()),
      ...(enqueueMirakcConfig === undefined ? {} : { enqueueMirakcConfig }),
    });
  }
}

async function generateTarget(
  target: MirakcTarget,
  snapshot: MirakcSnapshot,
  command: Extract<AdminCommand, { kind: 'mirakc.generate' }>,
  {
    mirakcADir,
    mirakcBDir,
    print,
    pinned,
    shards,
    db,
    now,
    enqueueMirakcConfig,
  }: Pick<Context, 'mirakcADir' | 'mirakcBDir' | 'print' | 'db' | 'enqueueMirakcConfig'> & {
    pinned: readonly PinnedTuner[];
    shards: boolean;
    now: () => Date;
  },
): Promise<void> {
  const out = command.out ?? join(target === 'mirakc_a' ? mirakcADir : mirakcBDir, 'next');
  const shardForm = target === 'mirakc_a' && shards;
  try {
    const yaml = buildMirakcConfig(target, snapshot);
    const layout = target === 'mirakc_a' ? buildTimeshiftLayout(snapshot) : null;
    // 古いイメージのコンテナへ、mirune-tuneを使う設定は作らない（反映すると受信できなくなる）。--outは試し書きなので守らない
    if (
      command.out === null &&
      (await imageLacksMiruneTune(dirname(out), [
        yaml,
        ...(layout?.shards.map((x) => x.yaml) ?? []),
      ]))
    ) {
      throw new CommandExit(MIRUNE_TUNE_IMAGE_NOTICE, EXIT_IMAGE_OUTDATED);
    }
    if (command.reload === 'atMaintenance' && layout !== null) {
      await scheduleTimeshiftAtMaintenance(snapshot, yaml, layout, {
        stateDir: dirname(out),
        shardForm,
        db,
        print,
        now,
        ...(enqueueMirakcConfig === undefined ? {} : { enqueueMirakcConfig }),
      });
      return;
    }
    if (shardForm && layout !== null) {
      await placeLayoutFiles(out, layout);
    } else {
      await mkdir(out, { recursive: true });
      // 前に置いたチューナー別のmirakcの形の設定が残っていると、entrypointはそちらを先に使う
      await rm(join(out, 'layout.tsv'), { force: true });
      await rm(join(out, 'shards'), { recursive: true, force: true });
      await writeFileAtomic(join(out, 'config.yml'), yaml);
    }

    if (target === 'mirakc_a' && layout !== null) {
      const plan = buildRingPlan(snapshot);
      if (!shardForm) {
        await writeFileAtomic(join(out, 'ring-plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
        await writeFileAtomic(join(out, 'ring-plan.tsv'), ringPlanToTsv(plan));
      }

      const timeshift = snapshot.channels.filter((c) => c.timeshiftEnabled);
      const { assignments } = assignTuners(
        timeshift,
        snapshot.tuners.filter((t) => t.role === 'timeshift'),
        snapshot.pinnedTuners ?? [],
      );
      const pinnedOf = new Map(pinned.map((p) => [p.transportGroup, p.tunerId]));
      const tunerName = (id: number) =>
        snapshot.tuners.find((t) => t.id === id)?.name ?? String(id);
      print(`全録する局：${plan.entries.length}局`);
      for (const a of assignments) {
        const before = pinnedOf.get(a.transportGroup);
        const moved =
          before !== undefined && before !== a.tunerId
            ? `。${tunerName(before)}から移る（この局の全録が途切れる）`
            : '';
        print(
          `  ${a.transportGroup} → ${tunerName(a.tunerId)}（${a.mirakcServiceIds.length}局${moved}）`,
        );
      }
      // チューナー別のmirakc（docs/design/timeshift-hot-change.md §4.1）。1プロセスの形では表示だけ
      print(
        `チューナー別のmirakc：${layout.shards.length}${shardForm ? '' : '（いまは1プロセスの形なので、置くのは1つの設定）'}`,
      );
      for (const shard of layout.shards) {
        print(
          `  ${shard.name}：${tunerName(shard.tunerId)}、ポート${shard.port}（${shard.transportGroup}、${shard.recorders.length}局）`,
        );
      }
      const total = plan.entries.reduce((sum, e) => sum + e.sizeBytes, 0);
      print(`リングの大きさ：合計${(total / GB).toFixed(1)}GB（空き容量はここでは見ていない）`);
    } else {
      // Bは全録のリングを持たない。entrypointはring-planがないと設定を入れ替えないので、空の計画を置く
      const plan = { version: 1, entries: [] };
      await writeFileAtomic(join(out, 'ring-plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
      await writeFileAtomic(join(out, 'ring-plan.tsv'), '');

      const tunersB = snapshot.tuners.filter((t) => t.role === 'reserve');
      const receivable = new Set(tunersB.flatMap((t) => tunerChannelTypes(t)));
      const scanned = snapshot.channels.filter((c) => receivable.has(c.type));
      print(
        tunersB.length === 0
          ? '予約・視聴用のチューナー：なし（予約録画と視聴はできない）'
          : `予約・視聴用のチューナー：${tunersB.map((t) => t.name).join('、')}`,
      );
      print(
        `予約・視聴で受ける局：${scanned.length}局（電波${new Set(scanned.map((c) => c.transportGroup)).size}か所）`,
      );
      // どの電波を写し、どの電波を受けるかは、workerが番組情報を取り込むたびに決める（docs/design/epg-sources.md §2.2）
      print(
        '番組情報：ネットワーク越しのマシンが持つ局は、そのマシンの番組情報を写す（受信しない）。録画サーバー自身のチューナーの局は、予約がある電波と、番組表をここから取る電波のみ受けて集める',
      );
    }
    print(`設定を置いた：${out}`);

    const reloadPath = join(dirname(out), 'reload');
    const unchanged =
      command.reload === 'ifChanged' &&
      (shardForm && layout !== null
        ? await sameAsRunningLayout(dirname(out), layout)
        : (await readFile(join(dirname(out), 'current', 'config.yml'), 'utf8').catch(
            () => null,
          )) === yaml);
    // 設定画面の保存と同じ道に乗せる：予約録画中ならシグナルを置かず、版をpendingで積む。延ばす時刻はcoordinatorが決める。
    // CLIはBのAPIを知らないので、見るのはMiruneの予約のみ（Bの録画の確認はcoordinatorが反映のときに行う）
    const busy =
      !unchanged && target === 'mirakc_b' && command.reload === 'ifChanged'
        ? await findReserveBusy({ db, now })
        : null;
    if (unchanged) {
      print('反映中の設定と同じなので、反映の合図は置かない');
    } else if (busy !== null) {
      const revision = await createRevision(db, {
        target,
        yaml,
        ringPlan: null,
        createdBy: null,
        applyMode: 'now',
        scheduledAt: now(),
        warnings: [],
      });
      await enqueueMirakcConfig?.(revision.id, revision.supersededIds);
      print('予約録画中のため、予約・視聴用の設定は録画が終わってから反映します。');
    } else if (command.reload !== 'never') {
      await writeFile(reloadPath, '');
      print(
        target !== 'mirakc_a'
          ? '反映の合図（reload）を置いた。予約・視聴用が再起動する（全録には影響しない）'
          : shardForm
            ? '反映の合図（reload）を置いた。中身が変わったチューナー別のmirakcだけが再起動し、そのチューナー別のmirakcの局の全録が途切れる'
            : '反映の合図（reload）を置いた。mirakcが再起動し、その間は全録が途切れる',
      );
    } else {
      print(`反映するには ${reloadPath} を作る（--reloadでも置ける）`);
    }
  } catch (error) {
    if (error instanceof MirakcConfigError) {
      error.issues.forEach((issue) => {
        print(`  - ${issue}`);
      });
      throw new Error('設定を作れない（上の項目を直す）');
    }
    throw error;
  }
}

/**
 * 全録の設定を作り直し、反映中の設定と違えば、次のメンテナンス時刻に反映する版を作る（更新のコマンドが使う）。
 * 新しいバージョンで設定を作る側だけが変わったとき（局の確かめのコマンドを変えたなど）、設定の保存がないと、全録は古い
 * 設定のまま動き続ける。反映すると全録が途切れるので、今すぐではなく、設定の保存と同じメンテナンス時刻にまとめる。
 * next/には置かない（反映のときにcoordinatorが置く。置くと、全録が再起動したときに先に入れ替わる）。
 *
 * @param snapshot - 設定を作る元のDBの内容
 * @param yaml - 作った設定
 * @param layout - 全録の形（1プロセスか、チューナー別のmirakc）
 * @param context - 実行に使うもの。`stateDir`はmirakc Aの状態ディレクトリ、`shardForm`はチューナー別のmirakcの形か
 */
async function scheduleTimeshiftAtMaintenance(
  snapshot: MirakcSnapshot,
  yaml: string,
  layout: TimeshiftLayout,
  {
    stateDir,
    shardForm,
    db,
    print,
    now,
    enqueueMirakcConfig,
  }: Pick<Context, 'db' | 'print' | 'enqueueMirakcConfig'> & {
    stateDir: string;
    shardForm: boolean;
    now: () => Date;
  },
): Promise<void> {
  const running = shardForm
    ? await sameAsRunningLayout(stateDir, layout)
    : (await readFile(join(stateDir, 'current', 'config.yml'), 'utf8').catch(() => null)) === yaml;
  if (running) {
    print('反映中の全録の設定と同じなので、版は作らない');
    return;
  }
  const [pending] = await db
    .select({
      yaml: configRevisions.yaml,
      shards: configRevisions.shards,
      applyMode: configRevisions.applyMode,
      scheduledAt: configRevisions.scheduledAt,
    })
    .from(configRevisions)
    .where(and(eq(configRevisions.target, 'mirakc_a'), eq(configRevisions.status, 'pending')))
    .orderBy(desc(configRevisions.id))
    .limit(1);
  const shardYamls = (l: TimeshiftLayout | null) => (l?.shards ?? []).map((x) => x.yaml).join('\n');
  if (
    pending?.yaml === yaml &&
    shardYamls(pending.shards as TimeshiftLayout | null) === shardYamls(layout)
  ) {
    print('反映を待っている全録の設定と同じなので、版は作らない');
    return;
  }
  // 反映待ちの版（設定の保存で作った）を置き換えるときは、その版の反映の時刻を遅らせない
  const next = nextMaintenanceAt(await readSetting(db, 'maintenance.time'), now());
  const pendingAt = pending?.scheduledAt ?? null;
  const earlier = pending !== undefined && pendingAt !== null && pendingAt < next;
  const scheduledAt = earlier ? pendingAt : next;
  const revision = await createRevision(db, {
    target: 'mirakc_a',
    yaml,
    ringPlan: buildRingPlan(snapshot),
    shards: layout,
    createdBy: null,
    applyMode: earlier ? pending.applyMode : 'maintenance',
    scheduledAt,
    warnings: [],
  });
  await enqueueMirakcConfig?.(
    revision.id,
    revision.supersededIds,
    Math.max(0, scheduledAt.getTime() - now().getTime()),
  );
  const at = scheduledAt.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
  print(
    `全録の設定が反映中のものと違うので、${at}に反映する版を作った。反映のとき、変わった${shardForm ? 'チューナー別のmirakcの局' : '全局'}の全録が数十秒途切れる`,
  );
}

/** 局ロゴを集める依頼を積む。集めるのはworker（受信は電波ごとに1本ずつ） */
const ACCESS_LABELS = { ok: '見られる', card: 'カードなら見られる', none: '見られない' } as const;

async function accessList({ db, print }: Context): Promise<void> {
  const rows = await db.select().from(channels).orderBy(asc(channels.sortOrder), asc(channels.id));
  const paid = rows.filter((r) => r.paid === true);
  const unknown = rows.filter((r) => (r.type === 'BS' || r.type === 'CS') && r.paid === null);
  print(`有料の局：${paid.length}局（有料か分からないBS・CSの局：${unknown.length}局）`);
  table([
    ['局', '種類', '電波', '見られるか', '確かめた日時'],
    ...paid.map((r) => [
      r.name,
      r.type,
      r.transportGroup,
      r.access === null ? 'まだ' : ACCESS_LABELS[r.access],
      r.accessCheckedAt === null ? '' : r.accessCheckedAt.toISOString(),
    ]),
  ]).forEach(print);
}

async function logosCollect(
  command: Extract<AdminCommand, { kind: 'logos.collect' }>,
  { db, print, enqueueLogos }: Context,
): Promise<void> {
  const groups = await loadLogoGroups(db);
  if (groups.length === 0) {
    print('局ロゴのIDのある局がない（番組情報の取り込みが済むと、局の一覧から入る）');
    return;
  }
  const logos = await db.select().from(stationLogos);
  let targets = groups;
  if (command.group !== null) {
    targets = groups.filter((g) => g.transportGroup === command.group);
    if (targets.length === 0) {
      throw new Error(
        `電波${command.group}がない（${groups.map((g) => g.transportGroup).join('、')}）`,
      );
    }
  } else if (!command.all) {
    targets = groups.filter((g) => hasMissingLogo(g, logos));
  }
  if (targets.length === 0) {
    print('集める電波がない（表示向けの局ロゴはそろっている。見直すなら --all）');
    return;
  }
  if (enqueueLogos === undefined) {
    throw new Error('キューにつなげない（REDIS_URLが必要）');
  }
  await enqueueLogos(targets.map((g) => g.transportGroup));
  print(`${targets.length}電波の局ロゴの収集をworkerに頼んだ（1本ずつ、1電波あたり最長12分）`);
  table([
    ['電波', '受信', '局ロゴ'],
    ...targets.map((g) => [
      g.transportGroup,
      g.timeshiftChannel === null ? '予約・視聴用のチューナー' : '全録の録画（チューナーなし）',
      hasMissingLogo(g, logos) ? '足りない' : 'そろっている',
    ]),
  ]).forEach(print);
  if (targets.some((g) => g.timeshiftChannel === null)) {
    print(
      '注意：予約・視聴用のチューナーを使う電波は、毎時41分前後（08:00〜08:20、20:00〜20:20も）の番組情報の収集と重なると、収集のほうが切られる',
    );
  }
  print('進み具合はworkerのログ（局ロゴを集めた／集めきれなかった）か、logos listで見る');
}

/**
 * 集めた局ロゴの一覧（局、種類、大きさ、バージョン、日時）を出力する。ロゴのない局も出す。
 *
 * @param context - 実行に使うもの
 */
async function logosList({ db, print }: Context): Promise<void> {
  const [logos, rows] = await Promise.all([
    db
      .select()
      .from(stationLogos)
      .orderBy(asc(stationLogos.networkId), asc(stationLogos.logoId), asc(stationLogos.logoType)),
    db.select().from(channels).orderBy(asc(channels.sortOrder), asc(channels.id)),
  ]);
  const namesOf = (networkId: number, logoId: number) =>
    rows
      .filter((c) => c.networkId === networkId && c.logoId === logoId)
      .map((c) => c.name)
      .join('、');
  if (logos.length === 0) {
    print('集めた局ロゴはない');
  } else {
    table([
      ['局', 'ロゴID', '種類', '大きさ', '版', '表示', '集めた日時'],
      ...logos.map((l) => {
        const size = readPngSize(l.png);
        return [
          namesOf(l.networkId, l.logoId) || `(網${l.networkId}に該当する局なし)`,
          String(l.logoId),
          String(l.logoType),
          size === null ? '' : `${size.width}x${size.height}`,
          String(l.logoVersion),
          logoDisplayRank(l.logoType) === null ? '' : '○',
          jst(l.collectedAt),
        ];
      }),
    ]).forEach(print);
  }
  const without = rows.filter(
    (c) =>
      c.logoId === null ||
      !logos.some(
        (l) =>
          l.networkId === c.networkId &&
          l.logoId === c.logoId &&
          logoDisplayRank(l.logoType) !== null,
      ),
  );
  if (without.length > 0) {
    print('');
    print('番組表に出せる局ロゴがない局：');
    table([
      ['局', '理由'],
      ...without.map((c) => [
        c.name,
        c.logoId === null ? '局ロゴのIDが分からない（番組情報の取り込み待ち）' : '未収集',
      ]),
    ]).forEach(print);
  }
}

/**
 * 管理コマンドの`export`（録画の書き出し）。書き出し先の追加・一覧・変更・削除、状況、やり直し。
 *
 * 書き出し先のフォルダーの確認と目印の書き込みは子プロセスで行う。コピーはworkerが行う。
 *
 * @see docs/design/export.md §2、§9
 * @module
 */
import {
  type Database,
  deleteExportTarget,
  estimateExportCopy,
  getExportTarget,
  loadActiveExports,
  loadExportTargetSummaries,
  readSetting,
  resetExportFiles,
  updateExportTarget,
} from '@mirune/shared/db';
import type { ExportContent, ExportLayout, ExportScope } from '@mirune/shared/domain';
import type { ExportTargets } from '../adapters/export-target';
import {
  ExportAddError,
  checkExportFolder,
  createExportTarget,
} from '../roles/coordinator/export-add';
import type { AdminCommand } from './args';

/** `export`のコマンドに使うもの */
export interface ExportContext {
  /** 書き出し先の操作。書き出し用の置き場所がなければ未指定（追加できない） */
  targets?: ExportTargets;
  /** このMiruneのインストールのID */
  installId: string;
  /** 端末で確認を受ける */
  confirm: (question: string) => Promise<boolean>;
  /** 突き合わせを早く動かす */
  signalReconcile?: () => Promise<void>;
  /** 書き出しのジョブを消す（やり直しで、同じIDで積み直すため） */
  removeJob?: (targetId: number, mediaId: number) => Promise<void>;
}

interface Io {
  db: Database;
  print: (line: string) => void;
  export?: ExportContext;
}

const SCOPE_LABELS: Record<ExportScope, string> = { kept: '残した番組のみ', all: 'すべての録画' };
const CONTENT_LABELS: Record<ExportContent, string> = {
  converted: '変換済み',
  broadcast: 'DR（放送画質）',
  both: '両方',
};
const LAYOUT_LABELS: Record<ExportLayout, string> = {
  series: 'シリーズ別',
  channel: '局別',
  flat: 'フォルダーなし',
};
const STATE_LABELS = {
  ok: '利用できます',
  missing: '見つかりません',
  full: '空き容量が不足しています',
} as const;

/** 「すべての録画」の注意書き */
const ALL_NOTICE =
  '注意：残していない番組は、バックアップが済むのを待たずに、保持期間と空き容量に従ってMiruneから自動削除されます。コピーが追いつかないと、バックアップ先にコピーされない番組があります。必ず残したい番組は「残す」を選択してください。容量も大きくなります。';

const jst = (at: Date): string => at.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });

const gb = (bytes: number): string =>
  bytes >= 1e12 ? `${(bytes / 1e12).toFixed(1)}TB` : `${(bytes / 1e9).toFixed(1)}GB`;

function context(io: Io): ExportContext {
  if (io.export === undefined) throw new Error('exportのコマンドは、この環境では使用できません。');
  return io.export;
}

async function targetOf(db: Database, id: number) {
  const target = await getExportTarget(db, id);
  if (target === null) throw new Error(`番号${id}のバックアップ先はありません。`);
  return target;
}

async function targetAdd(
  command: Extract<AdminCommand, { kind: 'export.targetAdd' }>,
  io: Io,
): Promise<void> {
  const { db, print } = io;
  const { targets, installId, confirm, signalReconcile } = context(io);
  if (targets === undefined) {
    throw new Error('書き出し用の置き場所がありません（MIRUNE_EXPORT_DIRが必要です）。');
  }
  let checked: Awaited<ReturnType<typeof checkExportFolder>>;
  try {
    checked = await checkExportFolder(db, targets, installId, command.dir);
  } catch (error) {
    if (!(error instanceof ExportAddError)) throw error;
    if (error.problem === 'registered') {
      throw new Error(`フォルダー「${command.dir}」は登録済みです。`);
    }
    const dirs = await targets.list();
    throw new Error(
      `フォルダー「${command.dir}」が見つかりません。${
        dirs.length === 0
          ? 'NASなどを、バックアップ用の置き場所の下にマウントしてください。'
          : `指定できるフォルダー：${dirs.join('、')}`
      }`,
    );
  }
  const ask = async (question: string): Promise<void> => {
    print(question);
    if (command.yes) return;
    if (!(await confirm('よろしければyesと入力してください：'))) {
      throw new Error('追加を中止しました。');
    }
  };
  if (checked.otherMirune) {
    await ask('別のMiruneが使用していたバックアップ先です。このMiruneで使用しますか？');
  }
  if (checked.unmounted) {
    await ask(
      'このフォルダーには、NASなどがマウントされていない可能性があります。録画サーバーのディスクにコピーされます。追加しますか？',
    );
  }
  if (command.scope === 'all') print(ALL_NOTICE);
  if (command.existing) {
    const { programs, bytes } = await estimateExportCopy(
      db,
      command,
      await readSetting(db, 'store.mode'),
    );
    const label = command.scope === 'kept' ? '残した番組' : '録画';
    await ask(
      `${label}${programs.toLocaleString('ja-JP')}本（約${gb(bytes)}）をバックアップ先へコピーします。`,
    );
  } else {
    await ask('すでにある番組はコピーせず、これから対象になる番組をコピーします。');
  }

  let target: Awaited<ReturnType<typeof createExportTarget>>;
  try {
    target = await createExportTarget(db, targets, installId, command, checked.status, new Date());
  } catch (error) {
    if (!(error instanceof ExportAddError)) throw error;
    throw new Error('バックアップ先に書き込めませんでした。権限と空き容量を確認してください。', {
      cause: error,
    });
  }
  await signalReconcile?.();
  print(`バックアップ先「${target.name}」を追加しました（番号${target.id}）。`);
}

async function targetList(io: Io): Promise<void> {
  const rows = (await loadExportTargetSummaries(io.db, new Date())).map((item) => item.target);
  if (rows.length === 0) {
    io.print('バックアップ先はありません。');
    return;
  }
  for (const row of rows) {
    io.print(
      [
        `${row.id}  ${row.name}（フォルダー：${row.dir}）`,
        `対象：${SCOPE_LABELS[row.scope]}`,
        `中身：${CONTENT_LABELS[row.content]}${row.fallback ? '（ない番組は、ある方をコピー）' : ''}`,
        `フォルダーの形：${LAYOUT_LABELS[row.layout]}`,
        `状態：${row.enabled ? STATE_LABELS[row.state] : '一時停止中'}`,
        ...(row.freeBytes === null || row.totalBytes === null
          ? []
          : [`空き：${gb(row.freeBytes)}／${gb(row.totalBytes)}`]),
      ].join('  '),
    );
  }
}

async function targetSet(
  command: Extract<AdminCommand, { kind: 'export.targetSet' }>,
  io: Io,
): Promise<void> {
  const { db, print } = io;
  await targetOf(db, command.id);
  const { id } = command;
  await updateExportTarget(db, id, {
    ...(command.name === null ? {} : { name: command.name }),
    ...(command.scope === null ? {} : { scope: command.scope }),
    ...(command.content === null ? {} : { content: command.content }),
    ...(command.fallback === null ? {} : { fallback: command.fallback }),
    ...(command.layout === null ? {} : { layout: command.layout }),
    ...(command.enabled === null ? {} : { enabled: command.enabled }),
  });
  await context(io).signalReconcile?.();
  if (command.scope === 'all') print(ALL_NOTICE);
  print('バックアップ先の設定を変更しました。');
}

async function targetRemove(
  command: Extract<AdminCommand, { kind: 'export.targetRemove' }>,
  io: Io,
): Promise<void> {
  const { db, print } = io;
  const { confirm, signalReconcile } = context(io);
  const target = await targetOf(db, command.id);
  print(
    `バックアップ先「${target.name}」を削除します。バックアップ済みのファイルは、バックアップ先に残ります。`,
  );
  if (!command.yes && !(await confirm('よろしければyesと入力してください：'))) {
    throw new Error('削除を中止しました。');
  }
  await deleteExportTarget(db, target.id);
  await signalReconcile?.();
  print('削除しました。');
}

async function status(io: Io): Promise<void> {
  const { db, print } = io;
  const summaries = await loadExportTargetSummaries(db, new Date());
  if (summaries.length === 0) {
    print('バックアップ先はありません。');
    return;
  }
  for (const {
    target,
    counts: n,
    doneBytes,
    lastExportedAt,
    missedRecent,
    recopiedRecent,
  } of summaries) {
    print(
      `${target.id}  ${target.name}：${target.enabled ? STATE_LABELS[target.state] : '一時停止中'}`,
    );
    print(
      `  バックアップ済み${n.done}本（${gb(doneBytes)}）・待ち${n.pending}本・コピー中${n.copying}本・失敗${n.failed}本・映像がない番組${n.skipped}本`,
    );
    print(`  バックアップの前に自動削除された番組：${missedRecent}本（直近30日）`);
    if (lastExportedAt !== null) print(`  最後にコピーした日時：${jst(lastExportedAt)}`);
    if (target.checkedAt !== null) print(`  最後に確認した日時：${jst(target.checkedAt)}`);
    print(`  バックアップ先で見つからず、コピーし直した番組：${recopiedRecent}本（直近30日）`);
    print(`  バックアップ先で見つからず、Miruneにも残っていない番組：${n.lost}本`);
    if (target.suspectCount !== null) {
      print(
        `  注意：多くのファイル（${target.suspectCount}本）が見つからないため、コピーし直していません。マウントしているフォルダーが正しいか確認してください。`,
      );
    }
  }
  for (const job of await loadActiveExports(db)) {
    print(`コピー中：${job.programName}（${job.targetName}）  ${job.percent ?? 0}%`);
  }
}

async function redo(
  command: Extract<AdminCommand, { kind: 'export.redo' }>,
  io: Io,
): Promise<void> {
  const { db, print } = io;
  const { removeJob, signalReconcile } = context(io);
  await targetOf(db, command.targetId);
  const rows = await resetExportFiles(db, command.targetId, {
    states: ['done', 'failed', 'skipped'],
    programId: command.programId,
  });
  for (const mediaId of rows) await removeJob?.(command.targetId, mediaId);
  await signalReconcile?.();
  print(
    `${rows.length}本をもう一度コピーします。同じファイルがバックアップ先にある番組は、書き込まずに済みにします。`,
  );
}

/**
 * `export`のコマンドを実行する。
 *
 * @param command 解析済みのコマンド
 * @param io DB、出力、`export`に使うもの
 * @returns 実行が終わったら解決する
 * @throws {Error} 指定が誤っている、確認で中止した、書き出し先に触れないとき
 */
export async function runExportCommand(
  command: Extract<AdminCommand, { kind: `export.${string}` }>,
  io: Io,
): Promise<void> {
  switch (command.kind) {
    case 'export.targetAdd':
      return targetAdd(command, io);
    case 'export.targetList':
      return targetList(io);
    case 'export.targetSet':
      return targetSet(command, io);
    case 'export.targetRemove':
      return targetRemove(command, io);
    case 'export.status':
      return status(io);
    case 'export.redo':
      return redo(command, io);
  }
}

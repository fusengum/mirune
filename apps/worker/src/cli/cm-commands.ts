/**
 * CMスキップの管理コマンド。
 * - status：読むだけ。局ごとのロゴ（使用中・作業中・前のロゴの数）、ロゴ作りの待ち・実行中・失敗の数、
 *   番組ごとの検出の数（調べた・使わない・失敗・待ち）、CMのツールが揃ったマシン
 * - redetect：局の対象の番組をDRが残る分だけ探し直すよう、coordinatorに頼む（積むのはcoordinator）
 *
 * @example
 * ```sh
 * mirune admin cm status
 * mirune admin cm redetect --channel 12
 * mirune admin cm redetect --all
 * ```
 * @see docs/design/cm-detection.md §4.9
 * @module
 */
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Queue } from 'bullmq';
import { type Database, channels, cmAnalyses, cmLogos, workers } from '@mirune/shared/db';
import {
  type CmDetectPayload,
  type CmLogoFramePayload,
  type CmLogoPayload,
  type RegistryPayload,
  cmCheckSchema,
  cmDetectProgressSchema,
  cmLogoProgressSchema,
} from '@mirune/shared/queue';
import { jstDateTimeText } from '@mirune/shared/domain';

/** `cm status`の実行に使うもの */
export interface CmStatusContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** ロゴ作りのキュー。つなげない環境では未指定（キューの数を出さない） */
  queue?: Pick<Queue<CmLogoPayload>, 'getJobCounts' | 'getJobs'>;
  /** ロゴ作りの場面（1枚）のキュー */
  frameQueue?: Pick<Queue<CmLogoFramePayload>, 'getJobCounts'>;
  /** 番組ごとの検出のキュー */
  detectQueue?: Pick<Queue<CmDetectPayload>, 'getJobCounts' | 'getJobs'>;
}

const ANALYSIS_LABELS: Record<string, string> = {
  done: '区間あり',
  queued: '待ち',
  running: '調べ中',
  failed: '失敗',
  'skipped:logo_absent': '使わない（一致率が低い）',
  'skipped:implausible': '使わない（CMが4割超）',
  'skipped:overwritten': '調べる前に上書き',
  'skipped:size_mismatch': '大きさが違う',
  'skipped:logo_retired': 'ロゴをやめた',
};

const STATUS_LABELS: Record<string, string> = {
  draft: '下書き',
  scanning: '解析中',
  checking: '確かめ中',
  ready: '確かめ済み',
  failed: '失敗',
  active: '使用中',
  retired: '前のロゴ',
};

const VERDICT_LABELS: Record<string, string> = {
  good: '使えます',
  caution: '確認してください',
  poor: '合っていません',
};

const percent = (rate: number): string => `${Math.round(rate * 1000) / 10}%`;

const jstDate = jstDateTimeText;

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
 * 確かめの結果の要約（録画ごとの一致率。解析に使った録画に＊）を作る。
 *
 * @param checks - `cm_logos.checks`の値
 * @returns 一致率を空白で区切った文字列。なければ`—`
 */
function checksSummary(checks: unknown): string {
  const parsed = cmCheckSchema.array().safeParse(checks);
  if (!parsed.success || parsed.data.length === 0) return '—';
  return parsed.data
    .map(
      (check) =>
        `${check.source ? '＊' : ''}${check.error === undefined ? percent(check.matchRate) : `×${check.error}`}`,
    )
    .join(' ');
}

/**
 * CMスキップの状況を出力する。読むだけ。
 *
 * @param ctx - 実行に使うもの
 */
export async function cmStatus(ctx: CmStatusContext): Promise<void> {
  const { db, print } = ctx;
  const rows = await db
    .select({ logo: cmLogos, channelName: channels.name })
    .from(cmLogos)
    .innerJoin(channels, eq(cmLogos.channelId, channels.id))
    .where(
      inArray(cmLogos.status, [
        'draft',
        'scanning',
        'checking',
        'ready',
        'failed',
        'active',
        'retired',
      ]),
    )
    .orderBy(asc(channels.sortOrder), asc(channels.id), asc(cmLogos.version));

  print('局ごとのロゴ');
  if (rows.length === 0) {
    print('  ロゴを作った局はない');
  } else {
    const byChannel = new Map<number, typeof rows>();
    for (const row of rows) {
      const list = byChannel.get(row.logo.channelId) ?? [];
      list.push(row);
      byChannel.set(row.logo.channelId, list);
    }
    const lines: string[][] = [
      ['局', 'ロゴ', '状態', '判定', '一致率', '大きさ', '作った日時', '理由'],
    ];
    for (const list of byChannel.values()) {
      const retired = list.filter((row) => row.logo.status === 'retired').length;
      for (const { logo, channelName } of list) {
        if (logo.status === 'retired') continue;
        lines.push([
          channelName,
          `v${logo.version}（#${logo.id}）`,
          STATUS_LABELS[logo.status] ?? logo.status,
          logo.verdict === null ? '—' : (VERDICT_LABELS[logo.verdict] ?? logo.verdict),
          checksSummary(logo.checks),
          logo.frameWidth === null ? '—' : `${logo.frameWidth}×${logo.frameHeight ?? 0}`,
          jstDate(logo.createdAt),
          logo.error ?? '',
        ]);
      }
      if (retired > 0) {
        lines.push([list[0]?.channelName ?? '', `前のロゴ ${retired}`, '', '', '', '', '', '']);
      }
    }
    for (const line of table(lines)) print(`  ${line}`);
  }

  print('');
  print('ロゴ作りの仕事');
  if (ctx.queue === undefined) {
    print('  キューにつなげないので数を出さない（REDIS_URL）');
  } else {
    const counts = await ctx.queue.getJobCounts(
      'waiting',
      'prioritized',
      'delayed',
      'active',
      'failed',
    );
    const waiting = (counts.waiting ?? 0) + (counts.prioritized ?? 0) + (counts.delayed ?? 0);
    print(`  待ち ${waiting}、実行中 ${counts.active ?? 0}、失敗 ${counts.failed ?? 0}`);
    for (const job of await ctx.queue.getJobs(['active'])) {
      const progress = cmLogoProgressSchema.safeParse(job.progress);
      const p = progress.success ? progress.data : null;
      const detail = [
        p?.percent === undefined ? null : `${p.percent}%`,
        p?.scenes === undefined ? null : `場面 ${p.scenes}（単色 ${p.uniformScenes ?? 0}）`,
        p?.recording === undefined ? null : `録画 ${p.recording}/${p.recordings ?? 0}`,
        p?.stage ?? null,
        p?.worker ?? null,
      ].filter((part) => part !== null);
      print(`  - ${job.data.kind} ロゴ#${job.data.logoId} ${detail.join('、')}`);
    }
  }
  if (ctx.frameQueue !== undefined) {
    const frames = await ctx.frameQueue.getJobCounts(
      'waiting',
      'prioritized',
      'delayed',
      'active',
      'failed',
    );
    const waiting = (frames.waiting ?? 0) + (frames.prioritized ?? 0) + (frames.delayed ?? 0);
    print(
      `  場面の用意：待ち ${waiting}、実行中 ${frames.active ?? 0}、失敗 ${frames.failed ?? 0}`,
    );
  }

  print('');
  print('CMの位置を調べた番組');
  const counts = await db
    .select({
      status: cmAnalyses.status,
      skipReason: cmAnalyses.skipReason,
      count: sql<number>`count(*)::int`,
    })
    .from(cmAnalyses)
    .groupBy(cmAnalyses.status, cmAnalyses.skipReason);
  if (counts.length === 0) {
    print('  まだない');
  } else {
    const parts = counts
      .map((row) => {
        const key = row.skipReason === null ? row.status : `${row.status}:${row.skipReason}`;
        return { key, label: ANALYSIS_LABELS[key] ?? key, count: row.count };
      })
      .sort((a, b) => a.key.localeCompare(b.key));
    print(`  ${parts.map((part) => `${part.label} ${part.count}`).join('、')}`);
  }
  if (ctx.detectQueue !== undefined) {
    const jobs = await ctx.detectQueue.getJobCounts(
      'waiting',
      'prioritized',
      'delayed',
      'active',
      'failed',
    );
    const waiting = (jobs.waiting ?? 0) + (jobs.prioritized ?? 0) + (jobs.delayed ?? 0);
    print(
      `  キュー：待ち ${waiting}、実行中 ${jobs.active ?? 0}、再試行の失敗 ${jobs.failed ?? 0}`,
    );
    for (const job of await ctx.detectQueue.getJobs(['active'])) {
      const progress = cmDetectProgressSchema.safeParse(job.progress);
      const p = progress.success ? progress.data : null;
      print(
        `  - 記録 ${job.data.recorder}/${job.data.recordId}（ロゴ#${job.data.logo.id}）${[p?.stage, p?.worker].filter((x) => x !== undefined).join('、')}`,
      );
    }
  }

  print('');
  const machines = await db
    .select({
      name: workers.name,
      displayName: workers.displayName,
      capabilities: workers.capabilities,
    })
    .from(workers)
    .orderBy(asc(workers.id));
  const able = machines.filter(
    (machine) =>
      typeof machine.capabilities === 'object' &&
      machine.capabilities !== null &&
      'cm' in machine.capabilities,
  );
  print(
    able.length === 0
      ? 'CMの道具が揃ったマシン：なし（ロゴ作りと番組ごとの検出は動かない）'
      : `CMの道具が揃ったマシン：${able.map((machine) => machine.displayName ?? machine.name).join('、')}`,
  );
}

/** `cm redetect`の実行に使うもの */
export interface CmRedetectContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** coordinatorへ依頼を積むregistryキュー */
  registry: Pick<Queue<RegistryPayload>, 'add'>;
  /** 局（channels.id）。nullならロゴを使っているすべての局 */
  channelId: number | null;
}

/**
 * 局の対象の番組を探し直すよう、coordinatorに頼む。
 *
 * @param ctx - 実行に使うもの
 * @throws ロゴを使っている局がないとき
 */
export async function cmRedetect(ctx: CmRedetectContext): Promise<void> {
  const { db, print, channelId } = ctx;
  const active = await db
    .select({ channelId: cmLogos.channelId, name: channels.name })
    .from(cmLogos)
    .innerJoin(channels, eq(cmLogos.channelId, channels.id))
    .where(
      and(
        eq(cmLogos.status, 'active'),
        channelId === null ? undefined : eq(cmLogos.channelId, channelId),
      ),
    );
  if (active.length === 0) {
    throw new Error(
      channelId === null
        ? 'ロゴを使っている局がない'
        : `局 ${channelId} はロゴを使っていない（cm statusで確かめる）`,
    );
  }
  await ctx.registry.add(
    'request-cm-detect',
    { kind: 'request-cm-detect', channelId, force: true },
    { jobId: `request-cm-detect-${channelId ?? 'all'}-${Date.now()}` },
  );
  const names = [...new Set(active.map((row) => row.name))].join('、');
  print(
    `${names}の対象の番組（DRが残るもの）を、CMの位置を調べ直すようcoordinatorに頼んだ。数はcm statusで確かめる`,
  );
}

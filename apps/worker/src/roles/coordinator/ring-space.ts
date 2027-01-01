/**
 * 全録の録画先の空き容量の見張り（healthの1分ごとの確認から呼ぶ）。
 *
 * リングは見かけの大きさだけを先に作り（スパースファイル）、実際の領域は1周目の録画のあいだに少しずつ使う。
 * 同じディスクにほかのファイル（変換済みの番組など）が増えると、リングが育ちきる前に空きが尽き、そのディスクの
 * 全局の録画が止まる。ディスク（ファイルシステム）ごとに、リングがこれから使う分（見かけの大きさ − 使っている領域）と
 * 空きを比べ、足りなければ通知する。育ちきったリングだけのディスクは、空きが少なくても正常なので通知しない。
 * 触れるのは、DBの`storages`の読み取りと、録画先のファイルシステムの読み取り（stat、statfs、readdir）のみ。
 *
 * @see docs/design/recording-stability.md
 * @module
 */
import { readdir, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { storages } from '@mirune/shared/db';
import type { Deps } from './deps';
import { raiseNotification } from './notify';
import { ringSpaceShortMessage } from './notify-messages';

/** 1つのディスク（ファイルシステム）の、全録の空き容量の状況 */
export interface RingDisk {
  /** そのディスクにある全録の録画先の名前 */
  names: string[];
  /** 空き容量（バイト）。一般のユーザーが使える分（bavail） */
  freeBytes: number;
  /** リングがこれから使う分（バイト）。見かけの大きさから、実際に使っている領域を引いたもの */
  pendingBytes: number;
}

/**
 * 有効な全録の録画先を、ディスク（stat().dev）ごとにまとめて測る。測れない録画先は警告のログを出して飛ばす。
 *
 * @param deps DBとログ
 * @returns ディスクごとの空き容量と、リングがこれから使う分
 */
export async function measureRingDisks(deps: Pick<Deps, 'db' | 'log'>): Promise<RingDisk[]> {
  const rows = await deps.db
    .select({ name: storages.name, path: storages.path })
    .from(storages)
    .where(and(eq(storages.kind, 'ring'), eq(storages.enabled, true)));
  const disks = new Map<number, RingDisk>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.path)) continue;
    seen.add(row.path);
    try {
      const [info, fs, entries] = await Promise.all([
        stat(row.path),
        statfs(row.path),
        readdir(row.path),
      ]);
      let disk = disks.get(info.dev);
      if (disk === undefined) {
        disk = { names: [], freeBytes: fs.bavail * fs.bsize, pendingBytes: 0 };
        disks.set(info.dev, disk);
      }
      disk.names.push(row.name);
      // リングは録画先の直下の <局>.ts。orphan/ に移したものは、もう書かれない
      for (const entry of entries) {
        if (!entry.endsWith('.ts')) continue;
        const file = await stat(join(row.path, entry)).catch(() => null);
        if (!file?.isFile()) continue;
        // blocksは512バイト単位で、実際に使っている領域
        disk.pendingBytes += Math.max(0, file.size - file.blocks * 512);
      }
    } catch (error) {
      deps.log.warn({ err: error, storage: row.name }, '全録の録画先の空き容量を測れなかった');
    }
  }
  return [...disks.values()];
}

/**
 * healthの1回分の確認。足りないディスクがあれば、30分に1回通知する（dedupeKey `low_space:ring`）。
 *
 * @param deps coordinatorの依存
 * @param summary healthの結果。足りないディスクがあれば`ringSpaceShort`を`true`にする
 */
export async function checkRingSpace(
  deps: Deps,
  summary: { ringSpaceShort: boolean },
): Promise<void> {
  const short = (await measureRingDisks(deps)).filter((disk) => disk.pendingBytes > disk.freeBytes);
  if (short.length === 0) return;
  summary.ringSpaceShort = true;
  const raised = await raiseNotification(deps, {
    kind: 'low_space',
    severity: 'error',
    message: ringSpaceShortMessage(short),
    payload: { ring: short },
    dedupeKey: 'low_space:ring',
  });
  if (raised === 'queued') {
    deps.log.error({ disks: short }, '全録の録画先の空きが、リングがこれから使う分より少ない');
  }
}

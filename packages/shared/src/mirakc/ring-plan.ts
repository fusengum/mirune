/**
 * 全録する局のリングファイルの計画。mirakcの設定のrecordersと、entrypointが行うファイルの確保・大きさ合わせの
 * 両方がこの計画を読む。
 *
 * @see docs/design/skeleton.md §6.2
 * @module
 */
import { RING_CHUNK_SIZE, RING_NUM_RESERVES, ringChunks, ringFilesOf } from '../domain';
import { MirakcConfigError } from './errors';
import type { MirakcSnapshot, PreviousRing } from './snapshot';

/** 全録のrecorderのpriority（mirakcの`timeshift.recorders.<名前>.priority`） */
export const RECORDER_PRIORITY = 128;

/** 1つの局のリングの計画 */
export interface RingPlanEntry {
  /** mirakcのrecorder名 */
  recorder: string;
  /** 局のID（mirakcのサービスID） */
  mirakcServiceId: number;
  /** リングのTSのファイルのパス */
  tsFile: string;
  /** リングの記録のファイルのパス */
  dataFile: string;
  /** チャンク1つの大きさ（バイト） */
  chunkSize: number;
  /** チャンクの数（予備を含む） */
  numChunks: number;
  /** 予備のチャンクの数 */
  numReserves: number;
  /** DR（放送画質）を残す日数。次の計画で、大きさを引き継ぐかを決めるのに使う */
  ringDays: number;
  /** ts-fileの大きさ（chunkSize × numChunks）。ぴったりでなければmirakcが起動しない */
  sizeBytes: number;
}

/** 全録する局のリングの計画。config_revisions.ring_planに保存する */
export interface RingPlan {
  version: 1;
  /** 局ごとの計画（並びは局の表示順） */
  entries: RingPlanEntry[];
}

/**
 * 局のrecorder名
 *
 * @param mirakcServiceId 局のID（mirakcのサービスID）
 * @returns recorder名（`ch_<局のID>`）
 */
export const recorderName = (mirakcServiceId: number) => `ch_${mirakcServiceId}`;

/**
 * 全録する局のリングファイルの計画を作る。mirakcの設定のrecordersと、
 * entrypointが行うファイルの確保・大きさ合わせの両方がこの計画を読む。
 *
 * @see docs/design/skeleton.md §6.2
 * @param snapshot 局・保存先と、引き継ぐ前のリング
 * @returns リングの計画
 * @throws {@link MirakcConfigError} 全録の録画先が決定していない・使用できない、またはDR（放送画質）の期間が短すぎる局があるとき
 */
export function buildRingPlan(
  snapshot: Pick<MirakcSnapshot, 'channels' | 'storages' | 'previousRings'>,
): RingPlan {
  const issues: string[] = [];
  const entries: RingPlanEntry[] = [];
  const previous = new Map((snapshot.previousRings ?? []).map((ring) => [ring.tsFile, ring]));

  const channels = snapshot.channels
    .filter((channel) => channel.timeshiftEnabled)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);

  for (const channel of channels) {
    const storage = snapshot.storages.find((s) => s.id === channel.ringStorageId);
    if (storage?.kind !== 'ring' || !storage.enabled) {
      issues.push(`${channel.name}：全録の録画先が決定していない、または使用できない`);
      continue;
    }
    const { tsFile, dataFile } = ringFilesOf(storage.path, channel.mirakcServiceId);
    // すでにあるリングは、作ったときのチャンクの大きさと間の数を引き継ぐ（変えるとDRの過去分が消える）
    const kept = previous.get(tsFile);
    const chunkSize = kept?.chunkSize ?? RING_CHUNK_SIZE;
    const numReserves = kept?.numReserves ?? RING_NUM_RESERVES;
    // 残す日数が同じなら、チャンクの数も引き継ぐ。局のビットレートの実測が変わるたびに大きさを変えると、
    // DR（放送画質）の過去分が消えるため。実測は、新しく作るリングと、残す日数を変えたときに使う
    const numChunks = keepsSize(kept, channel.ringDays)
      ? kept.numChunks
      : ringChunks({
          ringDays: channel.ringDays,
          gbPerHour: channel.measuredGbPerHour,
          chunkSize,
          numReserves,
        });
    // mirakcの制約：num-chunksは2より大きい
    if (numChunks <= 2) {
      issues.push(`${channel.name}：DR（放送画質）の期間が短すぎる`);
      continue;
    }
    entries.push({
      recorder: recorderName(channel.mirakcServiceId),
      mirakcServiceId: channel.mirakcServiceId,
      tsFile,
      dataFile,
      chunkSize,
      numChunks,
      numReserves,
      ringDays: channel.ringDays,
      sizeBytes: chunkSize * numChunks,
    });
  }

  if (issues.length > 0) throw new MirakcConfigError(issues);
  return { version: 1, entries };
}

/**
 * 前のリングの大きさのままでよいか（残す日数が変わっていない）。日数のない古い版の計画は、局の実測を使う前の
 * 換算値で作っていたので、その換算でチャンクの数が合えば、日数は変わっていない
 *
 * @param kept 前のリング
 * @param ringDays 今の残す日数
 * @returns 大きさを引き継いでよければtrue
 */
function keepsSize(
  kept: PreviousRing | undefined,
  ringDays: number,
): kept is PreviousRing & { numChunks: number } {
  if (kept?.numChunks === undefined) return false;
  if (kept.ringDays !== undefined) return kept.ringDays === ringDays;
  return (
    kept.numChunks ===
    ringChunks({ ringDays, chunkSize: kept.chunkSize, numReserves: kept.numReserves })
  );
}

/**
 * 版のリングの計画（config_revisions.ring_plan）から、引き継ぐリング（previousRings）を読む
 *
 * @param value config_revisions.ring_planの値
 * @returns 引き継ぐリング。形が合わなければ空
 */
export function previousRingsOf(value: unknown): PreviousRing[] {
  const entries = (value as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) return [];
  const rings: PreviousRing[] = [];
  for (const entry of entries) {
    const e = entry as Partial<RingPlanEntry> | null;
    if (
      typeof e?.tsFile === 'string' &&
      typeof e.chunkSize === 'number' &&
      e.chunkSize > 0 &&
      typeof e.numReserves === 'number' &&
      e.numReserves > 0
    ) {
      rings.push({
        tsFile: e.tsFile,
        chunkSize: e.chunkSize,
        numReserves: e.numReserves,
        ...(typeof e.numChunks === 'number' && e.numChunks > 2 ? { numChunks: e.numChunks } : {}),
        ...(typeof e.ringDays === 'number' && e.ringDays > 0 ? { ringDays: e.ringDays } : {}),
      });
    }
  }
  return rings;
}

/**
 * entrypointが読む形。1行1局で、ts-file、data-file、大きさ、chunk-size、max-chunks（num-chunks − num-reserves）を
 * タブで区切る。後ろ2つは、記録（data-file）のバックアップが今の設定と合うかを確かめるのに使う
 * （mirakcはdata-fileのchunk_sizeとmax_chunksが設定と違うと起動しない）。
 * entrypointはPOSIXのshとjqだけで読む。
 *
 * @param plan リングの計画
 * @returns タブ区切りの文字列（1行1局）
 */
export function ringPlanToTsv(plan: RingPlan): string {
  return plan.entries
    .map(
      (e) =>
        `${e.tsFile}\t${e.dataFile}\t${e.sizeBytes}\t${e.chunkSize}\t${e.numChunks - e.numReserves}\n`,
    )
    .join('');
}

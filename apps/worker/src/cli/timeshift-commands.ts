/**
 * 管理コマンド`timeshift check`。mirakc Aの`/api/timeshift`の応答（JSON）を標準入力から受けて、録画中でない局を
 * 「放送休止で止まっている」局と「それ以外で止まっている」局に分ける。更新コマンド（deploy/update/update.sh）の
 * 最後の確認が、放送休止の局を警告にしないために使う。判定はcoordinatorの通知と同じ（番組情報の隙間）。
 * DBを読むだけで、全録には何もしない。
 *
 * 出力は3行（update.shが読む）
 * - 1行目：録画中の数 局の数 放送休止で止まっている数
 * - 2行目：休止以外で止まっている局名（「、」区切り。なければ空行）
 * - 3行目：放送休止で止まっている局名（同上）
 *
 * @example
 * ```sh
 * curl -s http://<mirakc Aのホスト>/api/timeshift | mirune admin timeshift check
 * ```
 * @see docs/design/broadcast-break.md
 * @module
 */
import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import { type Database, channels, recordersInBroadcastBreak } from '@mirune/shared/db';

const responseSchema = z.array(z.object({ name: z.string(), recording: z.boolean() }).loose());

/** `timeshift check`の実行に使うもの */
export interface TimeshiftCheckContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** 標準入力を最後まで読む関数 */
  readInput: () => string;
  /** 現在時刻を返す関数。テストで差し替える。既定は現在時刻 */
  now?: () => Date;
}

/** 全録の状態の判定結果 */
export interface TimeshiftCheckResult {
  /** 録画中の局の数 */
  recording: number;
  /** 局の数 */
  total: number;
  /** 放送休止（番組情報に番組がない時間帯）で止まっている局名 */
  resting: string[];
  /** 放送休止以外で止まっている局名 */
  stopped: string[];
}

/**
 * 録画中でない局を、放送休止で止まっているものと、それ以外に分ける。
 *
 * @param db - DB接続
 * @param recorders - mirakc Aの録画器の一覧（名前と録画中か）
 * @param now - 休止の判定に使う現在時刻
 * @returns 判定結果
 */
export async function judgeTimeshift(
  db: Database,
  recorders: readonly { name: string; recording: boolean }[],
  now: Date,
): Promise<TimeshiftCheckResult> {
  const notRecording = recorders.filter((r) => !r.recording).map((r) => r.name);
  const restingRecorders = await recordersInBroadcastBreak(db, notRecording, now);

  const serviceIds = notRecording.flatMap((name) => {
    const id = Number(/^ch_(\d+)$/.exec(name)?.[1] ?? Number.NaN);
    return Number.isNaN(id) ? [] : [id];
  });
  const rows =
    serviceIds.length === 0
      ? []
      : await db
          .select({ serviceId: channels.mirakcServiceId, name: channels.name })
          .from(channels)
          .where(inArray(channels.mirakcServiceId, serviceIds));
  const labelOf = new Map(rows.map((row) => [`ch_${row.serviceId}`, row.name]));
  const label = (recorder: string): string => labelOf.get(recorder) ?? recorder;

  return {
    recording: recorders.length - notRecording.length,
    total: recorders.length,
    resting: notRecording.filter((name) => restingRecorders.has(name)).map(label),
    stopped: notRecording.filter((name) => !restingRecorders.has(name)).map(label),
  };
}

/**
 * 標準入力の全録の状態を読み、判定結果を3行で出力する。
 *
 * @param ctx - 実行に使うもの
 * @throws 標準入力が`/api/timeshift`の応答として読めないとき
 */
export async function timeshiftCheck(ctx: TimeshiftCheckContext): Promise<void> {
  let recorders;
  try {
    recorders = responseSchema.parse(JSON.parse(ctx.readInput()));
  } catch {
    throw new Error('標準入力の全録の状態（/api/timeshift の応答）を読めない');
  }
  const result = await judgeTimeshift(ctx.db, recorders, (ctx.now ?? (() => new Date()))());
  ctx.print(`${result.recording} ${result.total} ${result.resting.length}`);
  ctx.print(result.stopped.join('、'));
  ctx.print(result.resting.join('、'));
}

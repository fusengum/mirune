/**
 * healthの確認（全録の停止、チューナーのあるマシンの停止）が共通で使う定数とヘルパー。
 *
 * @module
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { APPLY_TIMEOUT_MS } from './mirakc-config';

/** 1分（ミリ秒） */
export const MINUTE_MS = 60_000;
/** 前回の確認からこれより空いたら、止まりの数え始めをやり直す（coordinatorが止まっていた間は見ていない） */
export const GAP_RESET_MS = 10 * MINUTE_MS;
/** healthの状態をRedisに残す期間（秒）。7日 */
export const STATE_TTL_SECONDS = 7 * 24 * 3600;

/**
 * 止まっていた長さを、通知の本文に入れる文字列にする。例：「約3分」「約1時間5分」。
 *
 * @param ms - 止まっていた長さ（ミリ秒）。1分未満は1分にそろえる
 * @returns 「約」つきの長さ
 */
export function describeDuration(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / MINUTE_MS));
  if (minutes < 60) return `約${minutes}分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `約${hours}時間` : `約${hours}時間${rest}分`;
}

/**
 * 設定の反映に伴う録画の途切れを、止まりと見なさないための基準の時刻を求める。
 * 反映のシグナル（`reload`）があるあいだは「いま」、そうでなければ最後の反映の結果（`apply-result`）の時刻になる。
 * 反映の待ちの上限より古いシグナルは見ない。mirakcが止まっている間に置かれたシグナルは、受け取られずに残り続けるため。
 * `next/`は見ない。`mirune mirakc generate`（シグナルなし）で置いたまま残っていることがあり、それで通知を止めてはいけないため。
 *
 * @param stateDir - mirakc Aの状態ディレクトリ。未指定なら0
 * @param nowMs - 現在時刻（UNIXミリ秒）
 * @returns 基準の時刻（UNIXミリ秒）。なければ0
 */
export async function applyAnchor(stateDir: string | undefined, nowMs: number): Promise<number> {
  if (stateDir === undefined) return 0;
  const reload = await stat(join(stateDir, 'reload')).catch(() => null);
  if (reload !== null && nowMs - reload.mtimeMs < APPLY_TIMEOUT_MS) return nowMs;
  const text = await readFile(join(stateDir, 'apply-result'), 'utf8').catch(() => '');
  const at = Number(/^at=(\d+)$/m.exec(text)?.[1] ?? 0);
  return at * 1000;
}

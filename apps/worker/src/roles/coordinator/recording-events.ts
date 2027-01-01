/**
 * 全録に関わる出来事の記録（recording_eventsテーブル）。録りこぼしの切れ目の原因を、あとから突き合わせて
 * 決めるための材料で、通知のしきい値に届かない短い停止や、mirakcの再起動の理由も残す。
 *
 * 書くのはcoordinatorのみ。記録は本来の処理を止めない：書けなくても、ログに残して先へ進む。
 * mirakc Aのentrypointが置く`restart-*.result`は、状態ディレクトリから読んで記録し、ファイルを消す。
 *
 * @see docs/design/recording-report.md §3.1
 * @module
 */
import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, lt, sql } from 'drizzle-orm';
import { recordingEvents } from '@mirune/shared/db';
import type { RecordingEventKind } from '@mirune/shared/domain';
import { DAY_MS, type Deps } from './deps';

/** 記録の保持（日）。7日間の確認を2回やり直せる長さ */
export const RECORDING_EVENT_RETENTION_DAYS = 60;

/** 記録する出来事 */
export interface RecordEventInput {
  /** 出来事の種類 */
  kind: RecordingEventKind;
  /** `ch_<サービス ID>`。局に関わらない出来事は省く */
  recorder?: string;
  /** 出来事のあったチューナーPC（hosts）のID。省くとnull */
  hostId?: number;
  /** 出来事ごとの補足。省くと空のオブジェクト */
  payload?: Record<string, unknown>;
  /** 出来事の時刻。省くと今 */
  at?: Date;
}

/** 出来事の記録に使う依存 */
type EventDeps = Pick<Deps, 'db' | 'log' | 'now'>;

// 書き込みは、データベースごとに呼んだ順に1件ずつ行う。並べて書くと接続プールの別の接続で動き、
// 先に呼んだほうのidが後になることがある（接続の切れとつなぎ直しのような、近い出来事で入れ替わる）
const writeTails = new WeakMap<object, Promise<unknown>>();

/**
 * 出来事を1行残す。失敗は例外にせず、ログに残してfalseにする。呼んだ順にidが付く。
 *
 * @param deps DB、ロガー、現在時刻
 * @param input 記録する出来事
 * @returns 書けたらtrue
 */
export function recordEvent(deps: EventDeps, input: RecordEventInput): Promise<boolean> {
  // 時刻は呼んだ時点のものを使う（待たされても、出来事の時刻はずれない）
  const at = input.at ?? deps.now();
  const previous = writeTails.get(deps.db) ?? Promise.resolve();
  const written = previous.then(() => insertEvent(deps, input, at));
  writeTails.set(deps.db, written);
  return written;
}

/**
 * 出来事を1行書き込む。
 *
 * @param deps DB、ロガー
 * @param input 記録する出来事
 * @param at 出来事の時刻
 * @returns 書けたらtrue。失敗はログに残してfalse
 */
async function insertEvent(deps: EventDeps, input: RecordEventInput, at: Date): Promise<boolean> {
  try {
    await deps.db.insert(recordingEvents).values({
      at,
      kind: input.kind,
      recorder: input.recorder ?? null,
      hostId: input.hostId ?? null,
      payload: input.payload ?? {},
    });
    return true;
  } catch (error) {
    deps.log.warn({ err: error, kind: input.kind }, '全録の出来事を記録できなかった');
    return false;
  }
}

/**
 * 保持期間（60日）を過ぎた記録を消す。維持の時刻（retentionのmaintenance）に呼ぶ。
 *
 * @param deps DB、ロガー、現在時刻
 * @returns 消した行の数
 */
export async function pruneRecordingEvents(deps: EventDeps): Promise<number> {
  const cutoff = new Date(deps.now().getTime() - RECORDING_EVENT_RETENTION_DAYS * DAY_MS);
  const deleted = await deps.db
    .delete(recordingEvents)
    .where(lt(recordingEvents.at, cutoff))
    .returning({ id: recordingEvents.id });
  if (deleted.length > 0) {
    deps.log.info({ count: deleted.length }, '保持期間を過ぎた全録の出来事の記録を消した');
  }
  return deleted.length;
}

// ---------------------------------------------------------------------------------------------
// mirakc Aのentrypointの結果（restart-*.result）

/** mirakc Aを起こし直した理由（entrypointが結果ファイルに書く） */
export const RESTART_REASONS = ['reload', 'update', 'crash', 'start'] as const;
/** mirakc Aを起こし直した理由 */
export type RestartReason = (typeof RESTART_REASONS)[number];

/** `restart-*.result`の内容 */
export interface RestartResult {
  /** 結果ファイルの名前（状態ディレクトリの下） */
  file: string;
  /** 起こし直した理由 */
  reason: RestartReason;
  /** UNIX秒 */
  at: number;
  /** 終了コード。記録がなければnull */
  exitCode: number | null;
  /** 起こし直す前に動いていた秒数。記録がなければnull */
  uptimeSec: number | null;
  /** entrypointが残したメッセージ */
  message: string;
  /** 終了のログにINCONSISTENTがあった */
  inconsistent: boolean;
  /** チューナー別のmirakcの形で、起こし直したチューナー別のmirakc（shard=。docs/design/timeshift-hot-change.md §4.5）。1プロセスの形ならnull */
  shard: string | null;
}

const numberOrNull = (value: string | undefined): number | null => {
  if (value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/**
 * `key=value`の行を読む。
 *
 * @param file 結果ファイルの名前
 * @param text ファイルの内容
 * @returns 読んだ結果。理由や時刻が正しくないなど形が違えばnull
 */
export function parseRestartResult(file: string, text: string): RestartResult | null {
  const fields = new Map<string, string>();
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) fields.set(line.slice(0, i), line.slice(i + 1));
  }
  const reason = fields.get('reason');
  if (!(RESTART_REASONS as readonly string[]).includes(reason ?? '')) return null;
  const at = Number(fields.get('at'));
  if (!Number.isFinite(at) || at <= 0) return null;
  const message = fields.get('message') ?? '';
  return {
    file,
    reason: reason as RestartReason,
    at,
    exitCode: numberOrNull(fields.get('exit')),
    uptimeSec: numberOrNull(fields.get('uptime')),
    message,
    inconsistent: fields.get('inconsistent') === '1' || /INCONSISTENT/i.test(message),
    shard: (fields.get('shard') ?? '') === '' ? null : (fields.get('shard') ?? null),
  };
}

/**
 * 同じファイルを二重に記録しないための確認（書けたのにファイルを消せなかったとき）。
 *
 * @param deps DB
 * @param result 読んだ結果ファイル
 * @returns すでに同じ出来事を記録していればtrue
 */
async function alreadyRecorded(deps: EventDeps, result: RestartResult): Promise<boolean> {
  const [row] = await deps.db
    .select({ id: recordingEvents.id })
    .from(recordingEvents)
    .where(
      and(
        eq(recordingEvents.kind, 'mirakc_restarted'),
        eq(recordingEvents.at, new Date(result.at * 1000)),
        sql`${recordingEvents.payload}->>'file' = ${result.file}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * 状態ディレクトリのrestart-*.result（entrypointがmirakcを起こし直すたびに、update.shが作り直す前に置く）を読み、
 * 出来事として記録して片づける。書けなかったファイルは残して、次の確認でやり直す。
 *
 * @param deps DB、ロガー、現在時刻
 * @param stateDir mirakc Aの状態ディレクトリ
 * @returns 記録した数
 */
export async function importRestartResults(deps: EventDeps, stateDir: string): Promise<number> {
  const entries = await readdir(stateDir).catch(() => [] as string[]);
  const files = entries.filter((name) => /^restart-.+\.result$/.test(name)).sort();
  let written = 0;
  for (const file of files) {
    const path = join(stateDir, file);
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null) continue;
    const parsed = parseRestartResult(file, text);
    if (parsed === null) {
      deps.log.warn({ file }, '録画の仕組みの再起動の結果を読めないので捨てた');
      await rm(path, { force: true });
      continue;
    }
    if (!(await alreadyRecorded(deps, parsed).catch(() => false))) {
      const ok = await recordEvent(deps, {
        kind: 'mirakc_restarted',
        at: new Date(parsed.at * 1000),
        payload: {
          file: parsed.file,
          reason: parsed.reason,
          exitCode: parsed.exitCode,
          uptimeSec: parsed.uptimeSec,
          message: parsed.message,
          ...(parsed.shard === null ? {} : { shard: parsed.shard }),
          inconsistent: parsed.inconsistent,
        },
      });
      if (!ok) continue;
      written += 1;
    }
    await rm(path, { force: true });
    deps.log.info(
      { reason: parsed.reason, exitCode: parsed.exitCode, uptimeSec: parsed.uptimeSec },
      '録画の仕組みの再起動を記録した',
    );
  }
  return written;
}

/**
 * 全録が黙って止まらないようにする定期の確認（healthキュー、1分ごと）。
 *
 * 1. 録画の停止：mirakc Aの`/api/timeshift`を読み、読めない、または有効な局のrecorderが`recording: false`か
 *    一覧にない（反映を待っているリビジョンがあるあいだは除く）状態が`health.recording_down_minutes`（既定3分）続いたら、
 *    `recording_down`で通知する。続く間は30分に1回。戻ったら`recording_recovered`を1回だけ出す（止まっていた長さを添える）。
 *    - 誤報しないこと：番組の切れ目や、設定の反映・mirakcの再起動による数十秒〜1分半の途切れは、しきい値より短い。
 *      さらに、反映のシグナル（`reload`）があるあいだと、反映の結果（`apply-result`）が出てからしきい値の間は数え始めない。
 *      起動直後（最初に止まりを見たとき）も、そこから数える
 *    - 状態はRedisに持つ（workerが替わっても引き継ぐ）。同時に走らせないため、healthのロックを取る
 *    - 見るのは全録のmirakc Aだけ。予約・視聴用のmirakc Bは全録ではない（止まっても録画は途切れない）ので、止まっても
 *      `recording_down`にしない。Bの停止は通知もしない（Bを頼る予約・ライブ視聴ができたら見直す）
 *    - 放送休止（その局の番組情報に番組がない時間帯）の局は、止まっていても数えない。休止中は受信の低速切断で毎分のように
 *      受け直すので、本物の故障と見分けられない。休止が明けてもまだ止まっていれば、そこから数え直して通知する。
 *      番組情報が取れていない局は、数える
 * 2. 記録の立て直し：mirakcのコンテナのentrypointが壊れた記録（data-file）を立て直したとき、状態ディレクトリに結果の
 *    ファイル（`repair-*.result`）を残す。それを読んで`recording_repaired`で1度だけ通知し、片づける
 * 3. 全録に関わる出来事の記録（`recording_events`）：mirakc AのAPIが読めない・読めるの変わり目（しきい値に関係なく）と、
 *    entrypointがmirakcを起こし直した結果のファイル（`restart-*.result`。更新のコマンドが置くマーカーを含む）。通知はしない。
 *    録りこぼしの切れ目の原因をあとから突き合わせるための材料
 * 4. 録画先・保存先のつながり（`storage-mounts.ts`）：別のディスクとしてつながっていた保存先が、システムと同じ
 *    ファイルシステムに落ちたとき（マウントが外れた）に通知する。もともとマウントを使わない構成は見ない
 * 5. 全録の録画先の空き容量（`ring-space.ts`）：リングがこれから使う分より空きが少なければ通知する
 * 6. 全録の書き込みの遅れ（`recording-lag.ts`）：遅れている間はDR（放送画質）を残すコピーを止め、続けば通知する
 *
 * キューは`health`（ペイロードは`@mirune/shared/queue`の`healthPayloadSchema`。値は持たない）。ジョブを積む側はcoordinator
 * （1分ごとの定期のジョブ）。確認の途中のエラーはジョブを失敗にするが、再試行はせず、1分後の次の確認でやり直す。
 *
 * @see docs/design/skeleton.md §4.5
 * @see docs/design/broadcast-break.md
 * @see docs/design/recording-report.md
 * @module
 */
import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import {
  channels,
  configRevisions,
  readSetting,
  recordersInBroadcastBreak,
} from '@mirune/shared/db';
import { recorderName } from '@mirune/shared/mirakc';
import { redisKeys } from '@mirune/shared/queue';
import type { Deps } from './deps';
import {
  GAP_RESET_MS,
  MINUTE_MS,
  STATE_TTL_SECONDS,
  applyAnchor,
  describeDuration,
} from './health-common';
import { type HostHealthSummary, checkHosts, failingRecorders } from './host-health';
import { tryAcquireLock } from './lock';
import { raiseNotification } from './notify';
import { importRestartResults, recordEvent } from './recording-events';
import { type RecordingLagSummary, checkRecordingLag } from './recording-lag';
import { checkRingSpace } from './ring-space';
import { type StorageMountSummary, checkStorageMounts } from './storage-mounts';

/** healthのロックの寿命。1回の確認（APIの応答待ちを含む）より長くする */
const LOCK_TTL_MS = 90_000;

export { describeDuration };

/** {@link runHealth}の結果 */
export interface HealthSummary {
  /** ロックを取れず、何もしなかった */
  skippedByLock: boolean;
  /** 全録する局がなく、確認する対象がなかった */
  nothingToWatch: boolean;
  /** 止まっている状態か（しきい値に届く前も含む） */
  down: boolean;
  /** 全録の停止（`recording_down`）を通知した */
  downNotified: boolean;
  /** 全録の再開（`recording_recovered`）を通知した */
  recoveredNotified: boolean;
  /** 記録の立て直し（`recording_repaired`）を通知した */
  repairedNotified: boolean;
  /** 全録の停止の通知を、原因のマシンの停止に任せて見送った（マシンの通知が出る） */
  heldByHost: boolean;
  /** チューナーのあるマシンの確認（host-health.ts） */
  hosts: HostHealthSummary;
  /** 録画先・保存先がつながっているかの確認（storage-mounts.ts） */
  storageMounts: StorageMountSummary;
  /** 全録の録画先の空きが、リングがこれから使う分より少ないディスクがあった（ring-space.ts） */
  ringSpaceShort: boolean;
  /** 全録の書き込みの遅れの確認（recording-lag.ts） */
  recordingLag: RecordingLagSummary;
}

/** 録画の停止の状態（Redisに持つ） */
interface RecordingState {
  /** 止まりを最初に見た時刻（UNIXミリ秒） */
  downSince: number;
  /** `recording_down`を出したか */
  notified: boolean;
  /** 前回の確認の時刻（UNIXミリ秒） */
  checkedAt: number;
  /** 止まっている局（recorderの名前）。読めないときは空 */
  recorders: string[];
  /** mirakc AのAPIを読めなかったか（`recording_events`の変わり目の記録に使う） */
  unreadable: boolean;
}

/** 全録の録画の観測の結果 */
type Observation =
  | {
      ok: true;
      /** 止まっているが、放送休止なので数えなかった局（recorderの名前） */
      excused: string[];
    }
  | { ok: false; reason: 'unreadable'; recorders: string[] }
  | { ok: false; reason: 'not_recording'; recorders: string[] };

/**
 * 全録の停止の通知の本文を作る。ですます調。
 *
 * @param observation - 止まりの理由と、止まっている局の名前
 * @param elapsedMs - 止まってからの経過時間（ミリ秒）
 * @returns 通知の本文
 */
export function downMessage(
  observation: { reason: 'unreadable' | 'not_recording'; names: string[] },
  elapsedMs: number,
): string {
  const length = describeDuration(elapsedMs);
  if (observation.reason === 'unreadable') {
    return `全録の状態を確認できなくなってから、${length}が経過しました。録画が止まっているおそれがあります。`;
  }
  return `${observation.names.join('、')}の録画が止まっています。停止してから${length}が経過しました。`;
}

/**
 * 全録の再開の通知の本文を作る。ですます調。
 *
 * @param elapsedMs - 止まっていた時間（ミリ秒）
 * @returns 通知の本文
 */
export function recoveredMessage(elapsedMs: number): string {
  return `全録の録画が再開しました。停止していた時間は${describeDuration(elapsedMs)}です。`;
}

/** 記録の立て直しの結果ファイル（`repair-*.result`）の内容 */
export interface RepairResult {
  /** 結果のファイルの名前 */
  file: string;
  /** 局（サービスID）の文字列 */
  station: string;
  /** 立て直しの方法。`restored`は復元、`reset`は作り直し */
  method: 'restored' | 'reset';
  /** 立て直した時刻（UNIX秒） */
  at: number;
}

/**
 * 記録の立て直しの通知の本文を作る。ですます調。
 *
 * @param results - 立て直した局の名前と方法
 * @returns 通知の本文
 */
export function repairedMessage(results: { name: string; method: 'restored' | 'reset' }[]): string {
  const lines = results.map((r) =>
    r.method === 'restored'
      ? `${r.name}の録画データが壊れていたため、少し前の状態に復元して録画を継続しています。`
      : `${r.name}の録画データが壊れていて復元できなかったため、作成し直して録画を再開しました。${r.name}のDR（放送画質）の録画は、これまでの分が視聴できなくなりました。`,
  );
  return `${lines.join('')}変換済みの番組はそのまま視聴できます。`;
}

/**
 * 記録の立て直しの結果ファイル（`key=value`の行）を読む。
 *
 * @param file - 結果のファイルの名前
 * @param text - 結果のファイルの内容
 * @returns 読み取った結果。形が違えば`null`
 */
export function parseRepairResult(file: string, text: string): RepairResult | null {
  const fields = new Map<string, string>();
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) fields.set(line.slice(0, i), line.slice(i + 1));
  }
  const station = fields.get('station');
  const method = fields.get('method');
  const at = Number(fields.get('at'));
  if (station === undefined || station === '') return null;
  if (method !== 'restored' && method !== 'reset') return null;
  if (!Number.isFinite(at)) return null;
  return { file, station, method, at };
}

/**
 * mirakc Aの録画の状態を観測する。読めない、止まっている局がある、すべて録画中（放送休止で止まっている局を除く）のどれかを返す。
 *
 * @param deps - coordinatorの依存
 * @returns 観測の結果
 */
async function observe(deps: Deps): Promise<Observation> {
  const { client, db } = deps;
  let recorders;
  try {
    recorders = await client.getTimeshiftRecorders();
  } catch {
    return { ok: false, reason: 'unreadable', recorders: [] };
  }
  const rows = await db
    .select({ id: channels.mirakcServiceId, enabled: channels.timeshiftEnabled })
    .from(channels);
  const disabled = new Set(rows.filter((row) => !row.enabled).map((row) => recorderName(row.id)));
  const stopped = recorders
    .filter((recorder) => !recorder.recording && !disabled.has(recorder.name))
    .map((recorder) => recorder.name);
  // 全録が有効なのにmirakcの設定にない局（反映に失敗した、戻された）も止まりに数える。
  // 反映を待っているリビジョンがあるあいだは、まだ設定に入っていないだけなので数えない
  const listed = new Set(recorders.map((recorder) => recorder.name));
  const missing = rows
    .filter((row) => row.enabled && !listed.has(recorderName(row.id)))
    .map((row) => recorderName(row.id));
  if (missing.length > 0) {
    const [pending] = await db
      .select({ id: configRevisions.id })
      .from(configRevisions)
      .where(and(eq(configRevisions.target, 'mirakc_a'), eq(configRevisions.status, 'pending')))
      .limit(1);
    if (pending === undefined) stopped.push(...missing);
  }
  // 放送休止の局は、止まりに数えない（休止が明けてまだ止まっていれば、そこから数え直す）
  const resting = await recordersInBroadcastBreak(db, stopped, deps.now());
  const excused = stopped.filter((name) => resting.has(name));
  const counted = stopped.filter((name) => !resting.has(name));
  return counted.length === 0
    ? { ok: true, excused }
    : { ok: false, reason: 'not_recording', recorders: counted };
}

/**
 * Redisから録画の停止の状態を読む。
 *
 * @param deps - coordinatorの依存
 * @returns 状態。止まりを見ていなければ`null`
 */
async function loadState(deps: Deps): Promise<RecordingState | null> {
  const raw = await deps.redis.hgetall(redisKeys.healthRecording);
  const downSince = Number(raw.downSince);
  if (!Number.isFinite(downSince) || raw.downSince === undefined) return null;
  return {
    downSince,
    notified: raw.notified === '1',
    checkedAt: Number(raw.checkedAt ?? downSince),
    recorders: raw.recorders === undefined || raw.recorders === '' ? [] : raw.recorders.split(','),
    unreadable: raw.unreadable === '1',
  };
}

/**
 * 録画の停止の状態をRedisに書く。
 *
 * @param deps - coordinatorの依存
 * @param state - 書く状態
 */
async function saveState(deps: Deps, state: RecordingState): Promise<void> {
  const key = redisKeys.healthRecording;
  await deps.redis
    .multi()
    .hset(key, {
      downSince: String(state.downSince),
      notified: state.notified ? '1' : '0',
      checkedAt: String(state.checkedAt),
      recorders: state.recorders.join(','),
      unreadable: state.unreadable ? '1' : '0',
    })
    .expire(key, STATE_TTL_SECONDS)
    .exec();
}

/**
 * 録画の停止の状態をRedisから消す。
 *
 * @param deps - coordinatorの依存
 */
async function clearState(deps: Deps): Promise<void> {
  await deps.redis.del(redisKeys.healthRecording);
}

/**
 * recorderの名前（`ch_<サービスID>`）を、局の名前にする。
 *
 * @param deps - coordinatorの依存
 * @param recorders - recorderの名前
 * @returns 局の名前。分からなければrecorderの名前のまま
 */
async function channelNames(deps: Deps, recorders: string[]): Promise<string[]> {
  const rows = await deps.db
    .select({ id: channels.mirakcServiceId, name: channels.name })
    .from(channels);
  const byRecorder = new Map(rows.map((row) => [`ch_${row.id}`, row.name]));
  return recorders.map((recorder) => byRecorder.get(recorder) ?? recorder);
}

/**
 * 録画の停止の確認と通知（1.）。通知を積めなかったときは状態を進めず、次の確認でやり直す。
 *
 * @param deps - coordinatorの依存
 * @param summary - 結果を書き込む要約
 */
async function checkRecording(deps: Deps, summary: HealthSummary): Promise<void> {
  const { db, now, log } = deps;
  const nowMs = now().getTime();

  const [watched] = await db
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.timeshiftEnabled, true))
    .limit(1);
  if (watched === undefined) {
    // 全録する局がなければ、止まっていても通常のこと（設定前のmirakcはAPIに応えない）
    summary.nothingToWatch = true;
    await clearState(deps);
    return;
  }

  const observation = await observe(deps);
  const state = await loadState(deps);

  if (observation.ok) {
    if (state === null) return;
    // 止まりを通知したあとに放送休止に入った局がある間は、止まりを続けているものとして扱う
    // （戻ったと誤って知らせない。休止が明けて録画が戻れば、そのときrecording_recoveredを出す）
    if (state.notified && state.recorders.some((name) => observation.excused.includes(name)))
      return;
    if (state.unreadable) await recordEvent(deps, { kind: 'recording_readable' });
    if (!state.notified) {
      // しきい値に届く前に戻った。通知しない
      await clearState(deps);
      return;
    }
    const elapsed = nowMs - state.downSince;
    const result = await raiseNotification(deps, {
      kind: 'recording_recovered',
      severity: 'info',
      message: recoveredMessage(elapsed),
      payload: { downSince: state.downSince, downMs: elapsed },
      dedupeKey: `recording_recovered:${state.downSince}`,
    });
    if (result === 'failed') return;
    summary.recoveredNotified = result === 'queued';
    await clearState(deps);
    log.info({ downMs: elapsed }, '全録の録画が戻った');
    return;
  }

  summary.down = true;
  const thresholdMs = (await readSetting(db, 'health.recording_down_minutes')) * MINUTE_MS;
  const anchor = await applyAnchor(deps.mirakcStateDir, nowMs);

  // 前回の確認から長く空いていたら、止まりの数え始めをやり直す（通知済みの止まりは、続いているものとして残す）
  const gapped = state !== null && !state.notified && nowMs - state.checkedAt > GAP_RESET_MS;
  const downSince = state === null || gapped ? nowMs : state.downSince;
  const next: RecordingState = {
    downSince,
    notified: state?.notified ?? false,
    checkedAt: nowMs,
    recorders: observation.recorders,
    unreadable: observation.reason === 'unreadable',
  };
  // 読めない・読めるの変わり目を出来事として残す（通知のしきい値に届かない短いものも含む）
  const wasUnreadable = state?.unreadable ?? false;
  if (next.unreadable && !wasUnreadable) {
    await recordEvent(deps, { kind: 'recording_unreadable' });
  } else if (!next.unreadable && wasUnreadable) {
    await recordEvent(deps, { kind: 'recording_readable' });
  }

  // 反映のあいだと、反映の結果が出てからしきい値の間は、止まりと見なさない
  const countedFrom = Math.max(downSince, anchor);
  const elapsed = nowMs - countedFrom;
  // ネットワーク越しのマシンが応答しないために止まっている局だけなら、原因のマシンの通知に任せる
  // （マシンが戻っても録画が戻らなければ、そのとき通知する）
  const blamed =
    elapsed >= thresholdMs && observation.reason === 'not_recording'
      ? await failingRecorders(deps)
      : new Set<string>();
  const heldByHost =
    observation.reason === 'not_recording' &&
    observation.recorders.length > 0 &&
    observation.recorders.every((recorder) => blamed.has(recorder));
  if (heldByHost) summary.heldByHost = true;
  if (elapsed >= thresholdMs && !heldByHost) {
    const names = await channelNames(deps, observation.recorders);
    const result = await raiseNotification(deps, {
      kind: 'recording_down',
      severity: 'error',
      message: downMessage({ reason: observation.reason, names }, nowMs - downSince),
      payload: {
        reason: observation.reason,
        recorders: observation.recorders,
        downSince,
        downMs: nowMs - downSince,
      },
      // 止まりの1回ごとにキーを変える。続く間は同じキーで、30分に1回だけ出る
      dedupeKey: `recording_down:${downSince}`,
    });
    if (result === 'queued') {
      next.notified = true;
      summary.downNotified = true;
      log.error(
        { reason: observation.reason, recorders: observation.recorders, downMs: nowMs - downSince },
        '全録の録画が止まっている',
      );
    }
  }
  await saveState(deps, next);
}

/**
 * 記録の立て直しの結果を読んで通知し、片づける（2.）。
 *
 * @param deps - coordinatorの依存
 * @param summary - 結果を書き込む要約
 */
async function checkRepairs(deps: Deps, summary: HealthSummary): Promise<void> {
  const { mirakcStateDir, db, log } = deps;
  if (mirakcStateDir === undefined) return;
  const entries = await readdir(mirakcStateDir).catch(() => [] as string[]);
  const files = entries.filter((name) => /^repair-.+\.result$/.test(name)).sort();
  if (files.length === 0) return;

  const results: RepairResult[] = [];
  for (const file of files) {
    const path = join(mirakcStateDir, file);
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null) continue;
    const parsed = parseRepairResult(file, text);
    if (parsed === null) {
      log.warn({ file }, '記録の立て直しの結果を読めないので捨てた');
      await rm(path, { force: true });
      continue;
    }
    results.push(parsed);
  }
  if (results.length === 0) return;

  const rows = await db
    .select({ id: channels.mirakcServiceId, name: channels.name })
    .from(channels);
  const nameOf = new Map(rows.map((row) => [String(row.id), row.name]));
  const latest = Math.max(...results.map((r) => r.at));
  const result = await raiseNotification(deps, {
    kind: 'recording_repaired',
    severity: 'warning',
    message: repairedMessage(
      results.map((r) => ({ name: nameOf.get(r.station) ?? `局${r.station}`, method: r.method })),
    ),
    payload: { results: results.map(({ station, method, at }) => ({ station, method, at })) },
    // 結果ごとにキーが変わるので、30分以内に続けて立て直しても、それぞれ通知される
    dedupeKey: `recording_repaired:${latest}:${results.map((r) => r.file).join(',')}`,
  });
  // 積めなかったときは、ファイルを残して次の確認でやり直す
  if (result === 'failed') return;
  summary.repairedNotified = result === 'queued';
  for (const { file } of results) await rm(join(mirakcStateDir, file), { force: true });
  log.warn(
    { results: results.map(({ station, method }) => ({ station, method })) },
    '記録を立て直した',
  );
}

/**
 * mirakc Aの再起動の結果を読んで、出来事として記録する（3.）。
 *
 * @param deps - coordinatorの依存
 */
async function checkRestarts(deps: Deps): Promise<void> {
  if (deps.mirakcStateDir === undefined) return;
  await importRestartResults(deps, deps.mirakcStateDir);
}

/**
 * healthの1回分を行う。同時に2つ走らない（ロック）。確認の途中のエラーは呼び出し元へ投げるので、
 * BullMQのジョブとしては失敗になるが、次の1分後の確認でやり直す。
 *
 * @param deps - coordinatorの依存
 * @returns 確認の結果の要約
 * @throws 確認のどれかが失敗したとき、最初の例外（ほかの確認は続けてから投げる）
 */
export async function runHealth(deps: Deps): Promise<HealthSummary> {
  const summary: HealthSummary = {
    skippedByLock: false,
    nothingToWatch: false,
    down: false,
    downNotified: false,
    recoveredNotified: false,
    repairedNotified: false,
    heldByHost: false,
    hosts: { checked: 0, offline: 0, downNotified: 0, recoveredNotified: 0 },
    storageMounts: { watched: 0, missing: 0, missingNotified: false, recoveredNotified: false },
    ringSpaceShort: false,
    recordingLag: { lagging: 0, notified: false },
  };
  const lock = await tryAcquireLock(deps.redis, 'health', LOCK_TTL_MS, redisKeys.healthLock);
  if (lock === null) {
    summary.skippedByLock = true;
    return summary;
  }
  try {
    // どちらかが失敗しても、もう一方は確認する
    const failures: unknown[] = [];
    // マシンの確認を先に行う（全録の停止の通知が、原因のマシンの記録を見て見送れるように）
    for (const check of [
      checkHosts,
      checkRecording,
      checkStorageMounts,
      checkRingSpace,
      async (d: Deps, s: HealthSummary) => {
        s.recordingLag = await checkRecordingLag(d);
      },
      checkRepairs,
      checkRestarts,
    ]) {
      try {
        await check(deps, summary);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
  } finally {
    await lock.release().catch(() => undefined);
  }
  return summary;
}

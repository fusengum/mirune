/**
 * チューナーのあるマシンが止まっていないかの確認。healthの1分ごとの確認の一部で、同じロックの中で走る。
 *
 * 見るもの
 *
 * - ネットワーク越しのマシン（Mirakurun／mirakc）：`GET <接続先>/api/version`に答えるか。答えても、Miruneが使う
 *   チューナー（`remote_index`）がすべて使えない（`/api/tuners`の`isAvailable`が`false`、または`isFault`）なら止まりと同じに数える。
 *   Mirakurunで、チューナーのプロセスが固まると、APIは答えるのにどの局も約12秒で503になった。本文は「チューナーが使えない」にする
 * - このマシン（local）：チューナーを使う録画サーバー側の仕組みに答えがあるか。全録用のチューナーがあれば全録のmirakc A、
 *   予約・視聴用のチューナーがあれば（MiruneがBを用意する構成のとき）予約・視聴のmirakc B。
 *   全録のmirakc Aが答えない場合はhealthの「全録の録画が止まっています」が知らせるので、ここでは状態を書くだけにし、
 *   通知するのは予約・視聴側（B）が答えないときだけにする（Bの停止はほかに誰も知らせないため）
 *
 * 誤報を避ける
 *
 * - 1回の応答の失敗では何もしない。応答しない状態が`health.host_down_minutes`（既定5分）続いてはじめて「停止」とし、
 *   `tuner_hosts.status`を`offline`にして通知する。マシンの再起動（数分）や一時の遅れ（応答の待ちは8秒）では出ない
 * - このマシンは、設定の反映（`reload`のシグナル、`apply-result`の直後）によるmirakcの再起動のあいだは数え始めない（healthと同じ）
 * - 応答しても、待ちの途中で一度でも応答すれば、数え直す
 * - 通知するのは、そのマシンのチューナーを実際に使っているときだけ（全録する局に割り当てたもの、または予約・視聴用）。
 *   全部「使わない」にした電源を落としたマシンや、全録を始める前の初期設定中のマシンでは通知しない（状態は書く）
 * - 前回の確認から10分以上空いたら（coordinatorが止まっていた）、数え始めをやり直す
 * - 通知が積めなかったときは状態を進めず、次の確認でやり直す。続く間は30分に1回（通知のクールダウン）
 * - 戻ったら`host_recovered`を1回だけ出す（通知した止まりに対してのみ）
 *
 * 状態はRedisに持つ（workerが替わっても引き継ぐ）。
 *
 * 応答したチューナーPCは、更新の要否も確認する（tuner-pc-version.ts。docs/design/release-update.md §10）。
 *
 * 全録の停止との重なり：ネットワーク越しのマシンが止まると、そこで録っていた局の全録も止まる。原因が分かっているあいだ
 * （マシンの応答が途絶えている状態の記録があるあいだ）は、healthの`recording_down`を出さず、このマシンの通知に任せる
 * （{@link failingRecorders}）。マシンが戻っても録画が戻らなければ、そのとき`recording_down`が出る。
 *
 * @see docs/design/tuner-pc.md
 * @module
 */
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { channels, loadPinnedTuners, readSetting, tunerHosts, tuners } from '@mirune/shared/db';
import { assignTuners, hostLabel } from '@mirune/shared/domain';
import { managedTargets, tunerSchema } from '@mirune/shared/mirakc';
import { redisKeys } from '@mirune/shared/queue';
import type { Deps } from './deps';
import {
  GAP_RESET_MS,
  MINUTE_MS,
  STATE_TTL_SECONDS,
  applyAnchor,
  describeDuration,
} from './health-common';
import { raiseNotification } from './notify';
import { recordEvent } from './recording-events';
import { loadServerTunerPc, refreshTunerPcVersions } from './tuner-pc-version';

/** マシンの応答を待つ上限（ミリ秒） */
const PROBE_TIMEOUT_MS = 8_000;

/** {@link checkHosts}の結果 */
export interface HostHealthSummary {
  /** 確認したマシンの数 */
  checked: number;
  /** 停止と判断しているマシンの数（しきい値に届いたもの） */
  offline: number;
  /** 停止（`host_down`）を通知した数 */
  downNotified: number;
  /** 復旧（`host_recovered`）を通知した数 */
  recoveredNotified: number;
}

/** マシンの停止の状態（Redisに持つ） */
interface HostState {
  /** 応答しなくなったのを最初に見た時刻（UNIXミリ秒） */
  downSince: number;
  /** `host_down`を出したか */
  notified: boolean;
  /** 前回の確認の時刻（UNIXミリ秒） */
  checkedAt: number;
  /** 止まりの中身が「チューナーが使えない」か（回復の本文に使う） */
  tunersStuck: boolean;
}

/** 1台のマシンの確認の結果 */
interface Probe {
  /** 応答した（このマシンで使う仕組みがすべて答えた） */
  ok: boolean;
  /** 応答しないとき、通知してよいか。このマシンの全録のmirakc Aだけが答えないときは`false`（healthが知らせる） */
  notifiable: boolean;
  /** 応答しないのが予約・視聴側だけか（本文の言い方が変わる） */
  reserveOnly: boolean;
  /** マシンは答えるが、チューナーが使えない（本文の言い方が変わる） */
  tunersStuck?: boolean;
}

/** マシンごとの使われ方（全録する局に割り当てたチューナーがあるか、予約・視聴用か） */
interface HostUsage {
  /** このマシンのチューナーで録っている、全録する局の名前 */
  channelNames: string[];
  /** 全録のrecorderの名前（`ch_<サービスID>`） */
  recorders: string[];
  /** 予約・視聴用のチューナーを使っているか（Miruneが予約・視聴を用意する構成のとき） */
  reserve: boolean;
  /** 全録用のチューナーを持っているか（使っていなくても） */
  hasTimeshiftTuner: boolean;
  /** 「使わない」以外のチューナーの、相手のマシンでの番号（ネットワーク越しのマシンのみ） */
  remoteIndexes: number[];
  /** このマシンのチューナーで全録している局の電波（型と物理チャンネル） */
  timeshiftChannels: { type: string; channel: string }[];
}

/**
 * Promiseに時間切れを付ける。
 *
 * @param promise - 待つPromise
 * @param ms - 上限（ミリ秒）
 * @returns 上限までに解決したら元の値。時間切れなら拒否される
 */
const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('応答がない'));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });

/**
 * 処理が上限までに成功するかを確かめる。
 *
 * @param task - 確かめる処理
 * @returns 成功したら`true`。失敗または時間切れなら`false`
 */
const alive = (task: () => Promise<unknown>): Promise<boolean> =>
  withTimeout(task(), PROBE_TIMEOUT_MS).then(
    () => true,
    () => false,
  );

/**
 * ネットワーク越しのマシンの`/api/version`に答えるかを確かめる。
 *
 * @param baseUrl - マシンの接続先
 * @returns 答えたら`true`
 */
async function probeRemote(baseUrl: string): Promise<boolean> {
  return alive(async () => {
    const response = await fetch(new URL('/api/version', baseUrl), {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await response.body?.cancel();
  });
}

/**
 * Miruneが使うチューナーがすべて使えない状態かを調べる。読めない・形が違う・該当のチューナーがないときは`false`にして、
 * `/api/version`の確認に任せる（誤報を出さない）。
 *
 * @param baseUrl - マシンの接続先
 * @param remoteIndexes - Miruneが使うチューナーの、相手のマシンでの番号
 * @param doFetch - HTTPの取得関数（テストで差し替える）
 * @returns 使うチューナーがすべて使えなければ`true`
 */
export async function remoteTunersStuck(
  baseUrl: string,
  remoteIndexes: readonly number[],
  doFetch: typeof fetch = fetch,
): Promise<boolean> {
  if (remoteIndexes.length === 0) return false;
  try {
    const response = await doFetch(new URL('/api/tuners', baseUrl), {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const parsed = z.array(tunerSchema).safeParse(await response.json());
    if (!parsed.success) return false;
    const used = parsed.data.filter((t) => remoteIndexes.includes(t.index));
    return used.length > 0 && used.every((t) => t.isAvailable === false || t.isFault === true);
  } catch {
    return false;
  }
}

/**
 * マシンごとの使われ方を求める。`assignTuners`はmirakcの設定を作るときと同じ割り当てを出す（同じ入力なら同じ結果）。
 *
 * @param deps - coordinatorの依存
 * @returns マシンのIDごとの使われ方と、全録する局があるか、MiruneがBを用意する構成か
 */
async function loadUsage(deps: Deps): Promise<{
  usage: Map<number, HostUsage>;
  hasEnabledChannel: boolean;
  managesB: boolean;
}> {
  const { db } = deps;
  const [tunerRows, channelRows, pattern, manageMirakcB, pinned] = await Promise.all([
    db.select().from(tuners),
    db.select().from(channels).where(eq(channels.timeshiftEnabled, true)),
    readSetting(db, 'deployment.pattern'),
    readSetting(db, 'deployment.manage_mirakc_b'),
    loadPinnedTuners(db),
  ]);
  const managesB = managedTargets({ pattern, manageMirakcB }).includes('mirakc_b');
  const timeshiftTuners = tunerRows.filter((t) => t.role === 'timeshift');
  const { assignments } = assignTuners(
    channelRows.map((c) => ({
      mirakcServiceId: c.mirakcServiceId,
      type: c.type,
      transportGroup: c.transportGroup,
    })),
    timeshiftTuners.map((t) => ({ id: t.id, band: t.band, sortOrder: t.sortOrder })),
    pinned,
  );
  const hostOfTuner = new Map(tunerRows.map((t) => [t.id, t.hostId]));
  const channelByService = new Map(channelRows.map((c) => [c.mirakcServiceId, c]));

  const usage = new Map<number, HostUsage>();
  const of = (hostId: number): HostUsage => {
    const found = usage.get(hostId);
    if (found !== undefined) return found;
    const created: HostUsage = {
      channelNames: [],
      recorders: [],
      reserve: false,
      hasTimeshiftTuner: false,
      remoteIndexes: [],
      timeshiftChannels: [],
    };
    usage.set(hostId, created);
    return created;
  };
  for (const tuner of tunerRows) {
    if (tuner.role === 'timeshift') of(tuner.hostId).hasTimeshiftTuner = true;
    if (tuner.role === 'reserve' && managesB) of(tuner.hostId).reserve = true;
    if (tuner.role !== 'unused' && tuner.remoteIndex !== null) {
      of(tuner.hostId).remoteIndexes.push(tuner.remoteIndex);
    }
  }
  for (const assignment of assignments) {
    const hostId = hostOfTuner.get(assignment.tunerId);
    if (hostId === undefined) continue;
    const entry = of(hostId);
    for (const serviceId of assignment.mirakcServiceIds) {
      const channel = channelByService.get(serviceId);
      if (channel === undefined) continue;
      entry.channelNames.push(channel.name);
      entry.recorders.push(`ch_${serviceId}`);
      entry.timeshiftChannels.push({ type: channel.type, channel: channel.channel });
    }
  }
  return { usage, hasEnabledChannel: channelRows.length > 0, managesB };
}

/**
 * 1台のマシンが応答するかを確認する。
 *
 * @param deps - coordinatorの依存
 * @param host - マシン
 * @param usage - マシンの使われ方
 * @param hasEnabledChannel - 全録する局があるか
 * @returns 確認の結果。確認の対象がないマシンは`null`
 */
async function probeHost(
  deps: Deps,
  host: typeof tunerHosts.$inferSelect,
  usage: HostUsage,
  hasEnabledChannel: boolean,
): Promise<Probe | null> {
  if (host.kind !== 'local') {
    if (host.baseUrl === null) return null;
    if (!(await probeRemote(host.baseUrl))) {
      return { ok: false, notifiable: true, reserveOnly: false };
    }
    const stuck = await remoteTunersStuck(host.baseUrl, usage.remoteIndexes);
    return { ok: !stuck, notifiable: true, reserveOnly: false, tunersStuck: stuck };
  }
  // このマシン：使っている仕組みだけを見る。全録の設定がなければmirakc Aは設定前で答えないのが普通なので見ない
  const { client, clientB } = deps;
  const checkB = usage.reserve && clientB !== undefined;
  const checkA = hasEnabledChannel && (usage.hasTimeshiftTuner || !checkB);
  if (!checkA && !checkB) return null;
  const [aliveA, aliveB] = await Promise.all([
    checkA ? alive(() => client.getVersion()) : Promise.resolve(true),
    checkB ? alive(() => clientB.getVersion()) : Promise.resolve(true),
  ]);
  return {
    ok: aliveA && aliveB,
    notifiable: !aliveB,
    reserveOnly: !aliveB,
  };
}

/**
 * Redisからマシンの停止の状態を読む。
 *
 * @param deps - coordinatorの依存
 * @param hostId - マシンのID
 * @returns 状態。止まりを見ていなければ`null`
 */
async function loadState(deps: Deps, hostId: number): Promise<HostState | null> {
  const raw = await deps.redis.hgetall(redisKeys.healthHost(hostId));
  if (raw.downSince === undefined) return null;
  const downSince = Number(raw.downSince);
  if (!Number.isFinite(downSince)) return null;
  return {
    downSince,
    notified: raw.notified === '1',
    checkedAt: Number(raw.checkedAt ?? downSince),
    tunersStuck: raw.tunersStuck === '1',
  };
}

/**
 * マシンの停止の状態をRedisに書く。
 *
 * @param deps - coordinatorの依存
 * @param hostId - マシンのID
 * @param state - 書く状態
 */
async function saveState(deps: Deps, hostId: number, state: HostState): Promise<void> {
  const key = redisKeys.healthHost(hostId);
  await deps.redis
    .multi()
    .hset(key, {
      downSince: String(state.downSince),
      notified: state.notified ? '1' : '0',
      checkedAt: String(state.checkedAt),
      tunersStuck: state.tunersStuck ? '1' : '0',
    })
    .expire(key, STATE_TTL_SECONDS)
    .exec();
}

/**
 * マシンの停止の通知の本文を作る。ですます調。
 *
 * @param input - マシンの名前、止まっている全録の局、予約・視聴を使うか、予約・視聴だけか、チューナーが使えないか、経過時間（ミリ秒）
 * @returns 通知の本文
 */
export function hostDownMessage(input: {
  label: string;
  channelNames: readonly string[];
  reserve: boolean;
  reserveOnly: boolean;
  tunersStuck?: boolean;
  elapsedMs: number;
}): string {
  const length = describeDuration(input.elapsedMs);
  if (input.reserveOnly) {
    return `「${input.label}」の予約・視聴用のチューナーが応答しなくなってから、${length}が経過しました。予約録画とライブ視聴ができないおそれがあります。`;
  }
  const effects: string[] = [];
  if (input.channelNames.length > 0) {
    effects.push(`${input.channelNames.join('、')}の全録が止まっているおそれがあります。`);
  }
  if (input.reserve) effects.push('予約録画とライブ視聴もできないおそれがあります。');
  if (input.channelNames.length > 0) {
    effects.push(
      '予備のチューナーがある場合は、設定の「全録の設定」で割り当てを変更して反映してください。',
    );
  }
  if (input.tunersStuck === true) {
    return `「${input.label}」のチューナーが使用できない状態になってから、${length}が経過しました。${effects.join('')}マシンのチューナーのソフトを再起動すると解消することがあります。`;
  }
  return `「${input.label}」が応答しなくなってから、${length}が経過しました。${effects.join('')}`;
}

/**
 * マシンの復旧の通知の本文を作る。ですます調。
 *
 * @param label - マシンの名前
 * @param elapsedMs - 止まっていた時間（ミリ秒）
 * @param tunersStuck - 止まりの中身が「チューナーが使えない」だったか
 * @returns 通知の本文
 */
export function hostRecoveredMessage(
  label: string,
  elapsedMs: number,
  tunersStuck = false,
): string {
  const head = tunersStuck
    ? `「${label}」のチューナーが使用できるようになりました。`
    : `「${label}」が応答するようになりました。`;
  return `${head}停止していた時間は${describeDuration(elapsedMs)}です。全録が再開したかどうかは、全録の状態の画面で確認できます。`;
}

/**
 * いま応答が途絶えているマシンで録っている局のrecorderの名前を求める。healthの`recording_down`が、原因の分かる停止を
 * 重ねて通知しないために使う（応答が途絶えている状態の記録があるマシンのみ。しきい値に届く前も含む）。
 *
 * @param deps - coordinatorの依存
 * @returns recorderの名前
 */
export async function failingRecorders(deps: Deps): Promise<Set<string>> {
  const { usage } = await loadUsage(deps);
  const blamed = new Set<string>();
  for (const [hostId, entry] of usage) {
    if (entry.recorders.length === 0) continue;
    const [host] = await deps.db.select().from(tunerHosts).where(eq(tunerHosts.id, hostId));
    // このマシン（local）の全録はmirakc Aそのものなので、原因とは見なさない（recording_downが知らせる）
    if (host === undefined || host.kind === 'local') continue;
    if ((await loadState(deps, hostId)) !== null) {
      for (const recorder of entry.recorders) blamed.add(recorder);
    }
  }
  return blamed;
}

/**
 * マシンのチューナーで全録している局の電波を求める。復号する場所の判定で先に試す（同じ電波なら、チューナーを
 * 全録と分け合って受けられる）。
 *
 * @param deps - coordinatorの依存
 * @param hostId - マシンのID
 * @returns 全録している局の電波（型と物理チャンネル）
 */
export async function timeshiftChannelsOnHost(
  deps: Deps,
  hostId: number,
): Promise<{ type: string; channel: string }[]> {
  const { usage } = await loadUsage(deps);
  return usage.get(hostId)?.timeshiftChannels ?? [];
}

/**
 * 1台分の確認を進める。状態を進め、`tuner_hosts`を更新し、必要なら通知する。
 *
 * @param deps - coordinatorの依存
 * @param host - マシン
 * @param probe - 確認の結果
 * @param usage - マシンの使われ方
 * @param summary - 結果を書き込む要約
 */
async function checkOne(
  deps: Deps,
  host: typeof tunerHosts.$inferSelect,
  probe: Probe,
  usage: HostUsage,
  summary: HostHealthSummary,
): Promise<void> {
  const { db, now, log } = deps;
  const nowMs = now().getTime();
  const state = await loadState(deps, host.id);
  const label = hostLabel(host);

  if (probe.ok) {
    await db
      .update(tunerHosts)
      .set({ status: 'online', lastSeenAt: now() })
      .where(eq(tunerHosts.id, host.id));
    if (state === null) return;
    // 応答が戻った変わり目を出来事として残す（通知のしきい値に届かない短い停止も含む）
    await recordEvent(deps, { kind: 'host_reachable', hostId: host.id });
    if (state.notified) {
      const elapsed = nowMs - state.downSince;
      const result = await raiseNotification(deps, {
        kind: 'host_recovered',
        severity: 'info',
        message: hostRecoveredMessage(label, elapsed, state.tunersStuck),
        payload: { hostId: host.id, downSince: state.downSince, downMs: elapsed },
        dedupeKey: `host_recovered:${host.id}:${state.downSince}`,
      });
      if (result === 'failed') return;
      if (result === 'queued') summary.recoveredNotified += 1;
      log.info({ hostId: host.id, downMs: elapsed }, 'チューナーのあるマシンが戻った');
    }
    await deps.redis.del(redisKeys.healthHost(host.id));
    return;
  }

  // 応答しなくなった変わり目を出来事として残す（通知のしきい値に届く前から）
  if (state === null) await recordEvent(deps, { kind: 'host_unreachable', hostId: host.id });

  const thresholdMs = (await readSetting(db, 'health.host_down_minutes')) * MINUTE_MS;
  // このマシンのmirakcは、設定の反映で数十秒〜1分半止まる（AとBのどちらの反映も見る）
  const anchor =
    host.kind === 'local'
      ? Math.max(
          await applyAnchor(deps.mirakcStateDir, nowMs),
          await applyAnchor(deps.mirakcBStateDir, nowMs),
        )
      : 0;

  const gapped = state !== null && !state.notified && nowMs - state.checkedAt > GAP_RESET_MS;
  const downSince = state === null || gapped ? nowMs : state.downSince;
  const next: HostState = {
    downSince,
    notified: state?.notified ?? false,
    checkedAt: nowMs,
    tunersStuck: probe.tunersStuck === true,
  };

  const elapsed = nowMs - Math.max(downSince, anchor);
  if (elapsed >= thresholdMs) {
    summary.offline += 1;
    if (host.status !== 'offline') {
      await db.update(tunerHosts).set({ status: 'offline' }).where(eq(tunerHosts.id, host.id));
    }
    const inUse = usage.channelNames.length > 0 || usage.reserve;
    if (probe.notifiable && inUse) {
      const result = await raiseNotification(deps, {
        kind: 'host_down',
        severity: 'error',
        message: hostDownMessage({
          label,
          channelNames: probe.reserveOnly ? [] : usage.channelNames,
          reserve: usage.reserve,
          reserveOnly: probe.reserveOnly,
          tunersStuck: probe.tunersStuck === true,
          elapsedMs: nowMs - downSince,
        }),
        payload: {
          hostId: host.id,
          channels: usage.channelNames,
          reserve: usage.reserve,
          tunersStuck: probe.tunersStuck === true,
          downSince,
          downMs: nowMs - downSince,
        },
        // 止まりの1回ごとにキーを変える。続く間は同じキーで、30分に1回だけ出る
        dedupeKey: `host_down:${host.id}:${downSince}`,
      });
      if (result === 'queued') {
        next.notified = true;
        summary.downNotified += 1;
        log.error(
          { hostId: host.id, channels: usage.channelNames, downMs: nowMs - downSince },
          'チューナーのあるマシンが応答しない',
        );
      }
    }
  }
  await saveState(deps, host.id, next);
}

/**
 * チューナーのあるマシンの確認と通知を行う（healthの一部）。マシンごとに独立して進め、1台の失敗で他を止めない。
 *
 * @param deps - coordinatorの依存
 * @param summary - 結果を書き込む要約
 * @throws どれかのマシンの確認が失敗したとき、最初の例外（ほかのマシンの確認は続けてから投げる）
 */
export async function checkHosts(deps: Deps, summary: { hosts: HostHealthSummary }): Promise<void> {
  const hosts = await deps.db.select().from(tunerHosts).orderBy(tunerHosts.id);
  if (hosts.length === 0) return;
  const { usage, hasEnabledChannel } = await loadUsage(deps);
  const empty: HostUsage = {
    channelNames: [],
    recorders: [],
    reserve: false,
    hasTimeshiftTuner: false,
    remoteIndexes: [],
    timeshiftChannels: [],
  };

  const probes = await Promise.all(
    hosts.map((host) => probeHost(deps, host, usage.get(host.id) ?? empty, hasEnabledChannel)),
  );
  const failures: unknown[] = [];
  const reachable = new Set<number>();
  for (const [index, host] of hosts.entries()) {
    const probe = probes[index];
    if (probe === null || probe === undefined) continue;
    summary.hosts.checked += 1;
    if (probe.ok) reachable.add(host.id);
    try {
      await checkOne(deps, host, probe, usage.get(host.id) ?? empty, summary.hosts);
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    await refreshTunerPcVersions(deps, hosts, reachable, await loadServerTunerPc());
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0) throw failures[0];
}

/**
 * 空いたチューナーを予約・視聴用へ戻す（メンテナンス時刻の処理）。
 *
 * 用途を「自動」にしている環境で、全録する局を減らすと、全録用のチューナーが余る。保存のときには下げない
 * （すぐ予約・視聴用に戻すと、予約・視聴の設定が変わって予約録画が途切れるため）。ここで、次のメンテナンス時刻に
 * まとめて戻す。戻すのは、チューナー別のmirakcの形で、予約録画と視聴もMiruneで行う構成のみ
 * （1つの形のままの環境と、予約・視聴の仕組みを準備しない構成では、戻さない）。
 * 戻すと予約・視聴（mirakc B）の設定が変わるので、版を作ってすぐ反映する。
 * 反映は`mirakcConfigPayloadSchema`（`@mirune/shared/queue`）のペイロードで、mirakc-configキューに積む。
 * 何度呼んでも同じ結果になる（戻すものがなければ何も変えない）。
 *
 * 全録する局がないときは、全録用を1台残して戻す（全録用が0台だと全録の設定を作れない。decideTunerRoles）。
 * 戻せない日が続いたら通知する（FAILURES_BEFORE_NOTIFY日目から）。反映のジョブを積めなかった版は、次に呼ばれたとき
 * （と、反映待ちの確認）に積み直す。
 *
 * @see docs/design/settings-rethink.md §6.3
 * @module
 */
import {
  createRevision,
  loadMirakcSnapshot,
  lockTunerSettings,
  readSetting,
  tuners,
} from '@mirune/shared/db';
import { decideTunerRoles } from '@mirune/shared/domain';
import { applyEdits, planRevisions } from '@mirune/shared/mirakc-plan';
import { jobIds, redisKeys } from '@mirune/shared/queue';
import { eq } from 'drizzle-orm';
import type { Deps } from './deps';
import { raiseNotification } from './notify';
import { requeueLostRevisions } from './revision-requeue';

/** 戻せない日がこの回数続いたら通知する */
const FAILURES_BEFORE_NOTIFY = 2;
/** 戻せない日数のカウンターをRedisに残す期間（秒）。7日 */
const FAILURE_COUNT_TTL_SECONDS = 7 * 24 * 3600;

/**
 * 1回の処理の結果。
 * `skipped`は対象外の構成（`manual`は用途が手動、`not_shards`はチューナー別のmirakcでない、`no_reserve`は予約・視聴の仕組みを準備しない）、
 * `unchanged`は戻すものがない、`settled`は戻した（戻した台数と、作った版のID）、`failed`は戻した構成を作れない（理由の一覧）。
 */
export type SettleOutcome =
  | { status: 'skipped'; reason: 'manual' | 'not_shards' | 'no_reserve' }
  | { status: 'unchanged' }
  | { status: 'settled'; released: number; revisionIds: number[] }
  | { status: 'failed'; issues: string[] };

/**
 * 空いた全録用のチューナーを予約・視聴用へ戻し、戻せない日が続けば通知する。
 *
 * @param deps coordinatorの依存
 * @returns 処理の結果。戻せなかった日数はRedisに数える
 * @throws 反映のジョブを積めなかったとき（版は`pending`のまま残り、次の呼び出しで積み直す）
 */
export async function settleTunerRoles(deps: Deps): Promise<SettleOutcome> {
  const outcome = await settle(deps);
  await trackFailures(deps, outcome);
  return outcome;
}

/**
 * 戻せない日が続いたら通知し、戻せた日（戻すものがない日を含む）に数を消す。失敗はログに残すだけで、例外にしない。
 *
 * @param deps coordinatorの依存
 * @param outcome 今回の処理の結果
 */
async function trackFailures(deps: Deps, outcome: SettleOutcome): Promise<void> {
  const { redis, log } = deps;
  try {
    if (outcome.status !== 'failed') {
      await redis.del(redisKeys.tunerSettleFailures);
      return;
    }
    const days = await redis.incr(redisKeys.tunerSettleFailures);
    await redis.expire(redisKeys.tunerSettleFailures, FAILURE_COUNT_TTL_SECONDS);
    if (days < FAILURES_BEFORE_NOTIFY) return;
    await raiseNotification(deps, {
      kind: 'config_apply_failed',
      severity: 'warning',
      message:
        '空いたチューナーを予約・視聴用へ戻すことができない状態が続いています。設定の「マシンとチューナー」で用途を確認してください。',
      payload: { days, issues: outcome.issues },
      dedupeKey: 'tuner_roles_settle_failed',
    });
  } catch (error) {
    log.warn({ err: error }, '空いたチューナーを戻せない日数を記録できなかった');
  }
}

/**
 * 余った全録用のチューナーを、1つのトランザクションで予約・視聴用へ戻し、版を作ってmirakc-configキューに積む。
 *
 * @param deps coordinatorの依存
 * @returns 処理の結果
 * @throws 積み直せなかった版が残っているとき、または反映のジョブを積めなかったとき
 */
async function settle(deps: Deps): Promise<SettleOutcome> {
  const { db, now, log } = deps;
  // 前の回に積めなかった反映があれば、先に積み直す
  const lost = await requeueLostRevisions(deps);
  const [mode, layout, manageMirakcB, pattern, minGr, minBs] = await Promise.all([
    readSetting(db, 'tuners.role_mode'),
    readSetting(db, 'mirakc.timeshift_layout'),
    readSetting(db, 'deployment.manage_mirakc_b'),
    readSetting(db, 'deployment.pattern'),
    readSetting(db, 'tuners.min_reserve_gr'),
    readSetting(db, 'tuners.min_reserve_bs_cs'),
  ]);
  if (mode !== 'auto') return { status: 'skipped', reason: 'manual' };
  if (layout !== 'shards') return { status: 'skipped', reason: 'not_shards' };
  if (!manageMirakcB) return { status: 'skipped', reason: 'no_reserve' };

  const options = { remoteTunerPriority: 0, upstreamDecoded: false };
  const deployment = { pattern, manageMirakcB, upstreamDecoded: pattern === 4 };

  const out = await db.transaction(async (tx) => {
    // 設定の保存と重ならないよう、保存が終わるまで待ってから読む
    await lockTunerSettings(tx);
    const before = await loadMirakcSnapshot(tx, options);
    const hostById = new Map(before.hosts.map((h) => [h.id, h]));
    const decision = decideTunerRoles({
      tuners: before.tuners.map((t) => {
        const host = hostById.get(t.hostId);
        return {
          id: t.id,
          band: t.band,
          sortOrder: t.sortOrder,
          role: t.role,
          deferred:
            host !== undefined && (host.yieldToOthers || (pattern === 4 && host.kind !== 'local')),
        };
      }),
      channels: before.channels.map((c) => ({
        id: c.id,
        name: c.name,
        mirakcServiceId: c.mirakcServiceId,
        type: c.type,
        transportGroup: c.transportGroup,
        timeshiftEnabled: c.timeshiftEnabled,
      })),
      pinned: before.pinnedTuners ?? [],
      reserveManaged: true,
      minReserve: { gr: minGr, bsCs: minBs },
      settle: true,
    });
    const released = decision.changes.filter((c) => c.from === 'timeshift' && c.to === 'reserve');
    if (released.length === 0) return { status: 'unchanged' as const };

    // 戻した構成を作れないときは、何も変えない（次の日にもう一度見る）
    const after = applyEdits(before, { tuners: decision.roles, channels: [] });
    const plan = planRevisions(before, after, deployment, {});
    if (!plan.ok) return { status: 'failed' as const, issues: plan.issues };
    for (const change of decision.changes) {
      await tx.update(tuners).set({ role: change.to }).where(eq(tuners.id, change.id));
    }
    const scheduledAt = now();
    const created = [];
    for (const revision of plan.revisions) {
      created.push(
        await createRevision(tx, {
          target: revision.target,
          yaml: revision.yaml,
          ringPlan: revision.ringPlan,
          shards: revision.shards,
          createdBy: null,
          applyMode: 'now',
          scheduledAt,
          warnings: plan.warnings.map((w) => JSON.stringify(w)),
        }),
      );
    }
    return { status: 'settled' as const, released: released.length, created, scheduledAt };
  });

  if (out.status === 'unchanged') {
    // 戻すものがなくても、積み損ねた反映があれば失敗として扱う
    if (lost.failed > 0) throw new Error('設定の反映を積み直せなかった');
    return out;
  }
  if (out.status === 'failed') {
    log.warn(
      { issues: out.issues },
      '空いたチューナーを予約・視聴用へ戻せなかった（設定を作れない）',
    );
    return out;
  }
  for (const revision of out.created) {
    for (const id of revision.supersededIds) {
      await deps.queues.mirakcConfig.remove(jobIds.mirakcConfig(id)).catch(() => undefined);
    }
  }
  let notQueued = 0;
  for (const revision of out.created) {
    try {
      await deps.queues.mirakcConfig.add(
        'mirakc-config',
        { revisionId: revision.id },
        { jobId: jobIds.mirakcConfig(revision.id), delay: 0 },
      );
    } catch (error) {
      notQueued += 1;
      log.error(
        { err: error, revisionId: revision.id },
        '空いたチューナーの設定の反映を積めなかった',
      );
    }
  }
  // 積めなかった版は、版がpendingのまま残る。ジョブを失敗にして気づけるようにし、次の回（と反映待ちの確認）で積み直す
  if (notQueued > 0) throw new Error('空いたチューナーの設定の反映を積めなかった');
  log.info({ released: out.released }, '空いたチューナーを予約・視聴用へ戻した');
  return {
    status: 'settled',
    released: out.released,
    revisionIds: out.created.map((r) => r.id),
  };
}

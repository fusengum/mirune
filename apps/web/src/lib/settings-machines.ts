/**
 * 設定画面「マシンとチューナー」からの変更の保存。
 *
 * マシンの追加・名前の変更と、保存先の追加は全録の設定に関わらない（専用のAPIは`/api/settings/machines/*`。
 * 初期設定のAPIは完了後に受け付けない）。ここにあるのは、mirakcの設定が変わりうる3つ：
 * チューナーの一覧の置き換え（機種プリセットや検出の結果）、マシンの削除、「ほかの録画に譲る」と「復号する場所」の切り替え。
 * どれも、変更を行に当てる、当てた後の状態から台数を検証してmirakcの設定を作り直せるか確かめる、
 * 通ればリビジョンを作る、を1つのトランザクションで行い、通らなければ巻き戻して何も保存しない。
 * 当てた後の状態は実際の行から読む（新しいチューナーのIDや並びまで、保存後と同じになる）。
 *
 * @see docs/design/settings.md §10
 * @module
 */
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  type Database,
  carryPendingRevisions,
  createRevision,
  loadMirakcSnapshot,
  lockTunerSettings,
  pendingRevisions,
  readSettings,
  storages,
  tunerHosts,
  tuners,
} from '@mirune/shared/db';
import {
  type DecideTunerRolesResult,
  decideTunerRoles,
  hostLabel,
  planTuners,
  switchesToAutoWithoutDetection,
} from '@mirune/shared/domain';
import {
  type RevisionWarning,
  applyEdits,
  nextMaintenanceAt,
  planRevisions,
} from '@mirune/shared/mirakc-plan';
import { withUnconverted } from './detached-unconverted';
import { normalizeDisplayName } from './host-label';
import { autoDecodeNeedsDetectionText } from './setup-messages';
import { type ApplyImpact, appliesImmediately } from './apply-impact';
import { loadReserveWindows } from './reservations';
import { reserveKeepIssue, toRoleTuners } from './settings-plan';
import { type RecordingSaveDeps, applyImpactOf, tunerIssueTexts } from './settings-recording';
import { loadTunerCommandRules, tunerListSchema, validateTunerList, writeTunerList } from './setup';

/** マシンの変更のスキーマ。`type`で変更の種類を分ける */
export const machineChangeSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('replace_tuners'),
    hostId: z.number().int().positive(),
    preset: tunerListSchema.shape.preset,
    tuners: tunerListSchema.shape.tuners,
  }),
  z.object({ type: z.literal('delete_host'), hostId: z.number().int().positive() }),
  /** ほかの録画に譲る（ネットワーク越しのマシンへの受信の優先度を -1にする。docs/design/tuner-pc.md §5） */
  z.object({
    type: z.literal('set_yield'),
    hostId: z.number().int().positive(),
    yieldToOthers: z.boolean(),
  }),
  /** 復号する場所（ネットワーク越しのマシンのみ） */
  z.object({
    type: z.literal('set_decode'),
    hostId: z.number().int().positive(),
    decodeSetting: z.enum(['auto', 'upstream', 'server']),
  }),
]);
export type MachineChange = z.infer<typeof machineChangeSchema>;

/** マシンの変更の保存の入力のスキーマ */
export const machineSaveSchema = z.object({
  change: machineChangeSchema,
  applyMode: z.enum(['now', 'maintenance']),
  /** trueなら、保存せずに結果（警告、全録が途切れるか）だけを返す。確認の文に使う */
  dryRun: z.boolean().optional(),
});
export type MachineSave = z.infer<typeof machineSaveSchema>;

/** マシンの変更の保存の結果 */
export type MachineSaveResult =
  | {
      ok: true;
      dryRun: boolean;
      /** 作ったリビジョン。空ならmirakcの設定は変わらない（反映なし） */
      revisions: { id: number; target: 'mirakc_a' | 'mirakc_b'; scheduledAt: Date }[];
      supersededIds: number[];
      warnings: RevisionWarning[];
      restartsTimeshift: boolean;
      /** mirakcの設定が変わるか（dryRunでも返す） */
      changes: boolean;
      scheduledAt: Date | null;
      /** 反映が何を途切れさせるか（apply-impact.ts。確認の文に使う） */
      impact: ApplyImpact;
      /** 途切れる局がないので、時刻を選ばせずにすぐ反映する（した） */
      immediate: boolean;
    }
  | { ok: false; error: 'invalid'; issues: string[] }
  | { ok: false; error: 'not_found'; issues: string[] };

/** 検証に通らなかった（または確かめるだけだった）ときに、トランザクションを巻き戻すために投げる例外 */
class Rollback extends Error {
  constructor(readonly result: MachineSaveResult) {
    super('rollback');
  }
}

/**
 * 同じ原因の理由を1つにする。台数の不足（「足りない」）を挙げたら、同じ用途の「チューナーがない」は重ねない
 * （台数の検証とmirakcの設定の検証が、同じ不足を別の言い方で返すため）
 *
 * @param issues - 検証が返した理由
 * @returns 重ねを除いた理由
 */
export function tidyIssues(issues: readonly string[]): string[] {
  const unique = [...new Set(issues)];
  const short = (role: string) =>
    unique.some((i) => i.includes(`${role}のチューナーが`) && i.includes('足りない'));
  return unique.filter((issue) => !(issue.includes('全録用のチューナーがない') && short('全録用')));
}

const SNAPSHOT_OPTIONS = { remoteTunerPriority: 0, upstreamDecoded: false };

/**
 * チューナーの一覧の置き換えか、マシンの削除を保存する。mirakcの設定が変わるときはリビジョンを作り、反映を頼む。
 * すでに足りない構成だった場合でも、足りなさを増やさない変更は保存できる（直すための変更を止めないため）。
 *
 * @param db - DBの接続
 * @param userId - 変更したユーザーの番号。記録しないときはnull
 * @param input - 保存する変更
 * @param deps - リビジョンの反映を頼む・取り消す関数と、現在の時刻
 * @returns 保存の結果（`dryRun`なら保存せず見込みだけ）。対象のマシンがなければ`not_found`、検証に通らなければ`invalid`
 */
export async function saveMachineChange(
  db: Database,
  userId: number | null,
  input: MachineSave,
  deps: RecordingSaveDeps,
): Promise<MachineSaveResult> {
  const now = deps.now ?? (() => new Date());
  const [pattern, manageMirakcB, minGr, minBs, maintenanceTime, layoutSetting, roleMode] =
    await readSettings(db, [
      'deployment.pattern',
      'deployment.manage_mirakc_b',
      'tuners.min_reserve_gr',
      'tuners.min_reserve_bs_cs',
      'maintenance.time',
      'mirakc.timeshift_layout',
      'tuners.role_mode',
    ]);
  const deployment = { pattern, manageMirakcB, upstreamDecoded: pattern === 4 };
  const dryRun = input.dryRun === true;

  let created: Awaited<ReturnType<typeof createRevision>>[];
  let summary: Extract<MachineSaveResult, { ok: true }>;
  try {
    const out = await db.transaction(async (tx) => {
      // 全録の設定の保存や、空いたチューナーを戻す処理と重ならないよう、1つずつ通す
      await lockTunerSettings(tx);
      const [host] = await tx
        .select()
        .from(tunerHosts)
        .where(eq(tunerHosts.id, input.change.hostId));
      if (host === undefined) {
        throw new Rollback({ ok: false, error: 'not_found', issues: [] });
      }
      const before = await loadMirakcSnapshot(tx, SNAPSHOT_OPTIONS);

      if (input.change.type === 'replace_tuners') {
        const list = { preset: input.change.preset, tuners: input.change.tuners };
        const listIssues = validateTunerList(host, list, await loadTunerCommandRules(tx, host.id));
        if (listIssues.length > 0) {
          throw new Rollback({ ok: false, error: 'invalid', issues: listIssues });
        }
        await writeTunerList(tx, host, host.id, list);
      } else if (input.change.type === 'set_yield') {
        // 優先度を付けるのは、ネットワーク越しのマシンへの受信のみ（このマシンには効かない）
        if (host.kind === 'local' && input.change.yieldToOthers) {
          throw new Rollback({
            ok: false,
            error: 'invalid',
            issues: ['このマシン（録画サーバー）には、ほかの録画に譲る設定は利用できません'],
          });
        }
        await tx
          .update(tunerHosts)
          .set({ yieldToOthers: input.change.yieldToOthers })
          .where(eq(tunerHosts.id, host.id));
      } else if (input.change.type === 'set_decode') {
        // 録画サーバー自身のチューナーは、いつも録画サーバーで復号する
        if (host.kind === 'local') {
          throw new Rollback({
            ok: false,
            error: 'invalid',
            issues: ['このマシン（録画サーバー）では、復号する場所を選択できません'],
          });
        }
        // 判定の結果がない自動は録画サーバーで復号する。チューナーのあるマシンで復号しているマシンを、
        // 判定の結果がないまま自動に変えると全録が止まるので、先に検出してもらう
        if (switchesToAutoWithoutDetection(host, input.change.decodeSetting)) {
          throw new Rollback({
            ok: false,
            error: 'invalid',
            issues: [autoDecodeNeedsDetectionText(hostLabel(host))],
          });
        }
        await tx
          .update(tunerHosts)
          .set({ decodeSetting: input.change.decodeSetting })
          .where(eq(tunerHosts.id, host.id));
      } else {
        await tx.delete(tuners).where(eq(tuners.hostId, host.id));
        await tx.delete(tunerHosts).where(eq(tunerHosts.id, host.id));
      }
      const afterRaw = await loadMirakcSnapshot(tx, SNAPSHOT_OPTIONS);

      const decideAuto = (snapshot: typeof afterRaw): DecideTunerRolesResult | null =>
        roleMode !== 'auto'
          ? null
          : decideTunerRoles({
              tuners: toRoleTuners(snapshot.tuners, snapshot.hosts, pattern),
              channels: snapshot.channels.map((c) => ({
                id: c.id,
                name: c.name,
                mirakcServiceId: c.mirakcServiceId,
                type: c.type,
                transportGroup: c.transportGroup,
                timeshiftEnabled: c.timeshiftEnabled,
              })),
              pinned: snapshot.pinnedTuners ?? [],
              reserveManaged: manageMirakcB,
              minReserve: { gr: minGr, bsCs: minBs },
            });
      const planOf = (snapshot: typeof afterRaw) =>
        planTuners({
          tuners: snapshot.tuners.map((t) => ({
            id: t.id,
            band: t.band,
            sortOrder: t.sortOrder,
            role: t.role,
          })),
          channels: snapshot.channels.map((c) => ({
            id: c.id,
            name: c.name,
            mirakcServiceId: c.mirakcServiceId,
            type: c.type,
            transportGroup: c.transportGroup,
            timeshiftEnabled: c.timeshiftEnabled,
          })),
          minReserve: { gr: minGr, bsCs: minBs },
          pinned: snapshot.pinnedTuners ?? [],
        });

      // 変更の後で新しく生じる不足のみを理由にする（前から足りない構成でも、悪くしない変更は保存できる）
      const decidedBefore = decideAuto(before);
      const beforeTuners = planOf(before);
      const beforePlan = planRevisions(before, before, deployment);
      const known = new Set([
        ...tunerIssueTexts(beforeTuners.issues),
        ...(beforePlan.ok ? [] : beforePlan.issues),
        ...(decidedBefore?.overKeep === true ? [reserveKeepIssue(decidedBefore)] : []),
      ]);
      const assess = (snapshot: typeof afterRaw, decision: DecideTunerRolesResult | null) => {
        const plan = planRevisions(before, snapshot, deployment);
        const issues = [
          ...tunerIssueTexts(planOf(snapshot).issues),
          ...(plan.ok ? [] : plan.issues),
          ...(decision?.overKeep === true ? [reserveKeepIssue(decision)] : []),
        ].filter((issue) => !known.has(issue));
        return { snapshot, plan, issues, decision };
      };

      // 用途が自動なら、変更のあとのチューナーで用途を決め直す（全録に使っているチューナーを外す・消すときに、
      // 予約・視聴用の空きを全録用に上げる。決め直さないと、空きがあっても「全録用が足りない」で断ってしまう）。
      // 決め直した構成で新しい不足が出て、決め直さない構成なら出ないときは、決め直さない（悪くしない変更は保存できる）
      const decidedAfter = decideAuto(afterRaw);
      const decidedSnapshot =
        decidedAfter !== null && decidedAfter.changes.length > 0
          ? applyEdits(afterRaw, { tuners: decidedAfter.roles, channels: [] })
          : afterRaw;
      let chosen = assess(decidedSnapshot, decidedAfter);
      if (chosen.issues.length > 0 && decidedSnapshot !== afterRaw) {
        const plain = assess(afterRaw, null);
        if (plain.issues.length === 0) chosen = plain;
      }
      const { plan, issues } = chosen;
      if (issues.length > 0) {
        throw new Rollback({ ok: false, error: 'invalid', issues: tidyIssues(issues) });
      }
      if (chosen.snapshot === decidedSnapshot && decidedAfter !== null) {
        for (const change of decidedAfter.changes) {
          await tx.update(tuners).set({ role: change.to }).where(eq(tuners.id, change.id));
        }
      }

      // チューナーごとの全録で、途切れる局がなく予約・視聴も変わらない変更は、時刻を選ばせずにすぐ反映する。
      // そのときは、ほかの反映待ちのリビジョンを前倒ししない
      const pending = await pendingRevisions(tx);
      const shards = layoutSetting === 'shards';
      const impact: ApplyImpact = plan.ok
        ? applyImpactOf(shards, plan, pending, await loadReserveWindows(tx, now()))
        : {
            shards: false,
            restartsTimeshift: false,
            restartsReserve: false,
            interrupted: [],
            pendingTimeshift: false,
          };
      const immediate = appliesImmediately(impact);
      const applyMode: 'now' | 'maintenance' = immediate ? 'now' : input.applyMode;
      // 「今すぐ」を選んだなら、この保存で変わらなかった対象の反映待ちも今すぐ反映する
      const { revisions: revisionsPlanned } = carryPendingRevisions(
        plan.ok ? plan.revisions : [],
        input.applyMode === 'now' && !immediate ? pending : [],
        applyMode,
      );
      const changes = revisionsPlanned.length > 0;
      const scheduledAt = !changes
        ? null
        : applyMode === 'now'
          ? now()
          : nextMaintenanceAt(maintenanceTime, now());
      const base = {
        ok: true as const,
        dryRun,
        warnings: plan.ok ? await withUnconverted(tx, plan.warnings) : [],
        restartsTimeshift: revisionsPlanned.some((r) => r.target === 'mirakc_a'),
        changes,
        scheduledAt,
        impact: {
          ...impact,
          // 「今すぐ」で前倒しする反映待ちのリビジョンも、途切れるものに数える
          restartsTimeshift: revisionsPlanned.some((r) => r.target === 'mirakc_a'),
          restartsReserve: revisionsPlanned.some((r) => r.target === 'mirakc_b'),
        },
        immediate,
        supersededIds: [] as number[],
      };
      if (dryRun) throw new Rollback({ ...base, revisions: [] });

      const warnings = base.warnings.map((w) => JSON.stringify(w));
      const results = [];
      for (const revision of revisionsPlanned) {
        results.push(
          await createRevision(tx, {
            target: revision.target,
            yaml: revision.yaml,
            ringPlan: revision.ringPlan,
            shards: revision.shards,
            createdBy: userId,
            applyMode,
            scheduledAt: scheduledAt ?? now(),
            warnings,
          }),
        );
      }
      return { base, results };
    });
    created = out.results;
    summary = {
      ...out.base,
      revisions: out.results.map((r) => ({
        id: r.id,
        target: r.target,
        scheduledAt: r.scheduledAt,
      })),
      supersededIds: out.results.flatMap((r) => r.supersededIds),
    };
  } catch (error) {
    if (error instanceof Rollback) return error.result;
    throw error;
  }

  if (summary.supersededIds.length > 0) {
    await deps.cancel(summary.supersededIds).catch(() => undefined);
  }
  for (const revision of created) await deps.enqueue(revision.id, revision.scheduledAt);
  return summary;
}

/* ---------- 名前の変更 ---------- */

/** 保存先の名前の変更の入力のスキーマ。空（null）で解除する */
export const storageRenameSchema = z.object({ displayName: z.string().max(80).nullable() });

/**
 * 保存先の名前を付ける・解除する（空で解除）。mirakcの設定には関わらない。
 *
 * @param db - DBの接続
 * @param id - 保存先の番号
 * @param displayName - 付ける名前。解除するときはnull
 * @returns 保存先があって更新できたときtrue
 */
export async function renameStorage(
  db: Database,
  id: number,
  displayName: string | null,
): Promise<boolean> {
  const updated = await db
    .update(storages)
    .set({ displayName: normalizeDisplayName(displayName) })
    .where(eq(storages.id, id))
    .returning({ id: storages.id });
  return updated.length > 0;
}

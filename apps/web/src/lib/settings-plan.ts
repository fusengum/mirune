/**
 * 全録の設定のうち、ブラウザ（設定画面・初期設定ウィザード）とサーバーが同じものを使う純粋な部分。
 *
 * DBにはつながない（クライアントの部品はここから読む）。
 *
 * @module
 */
import {
  type DecideTunerRolesResult,
  type EpgGap,
  type PlanChannel,
  type PlanTuner,
  type RoleTuner,
  type TunerPlan,
  decideTunerRoles,
  epgCollectionGaps,
  hostDecodesUpstream,
  planTuners,
} from '@mirune/shared/domain';
import { guideNeedsReserveTuner } from '@mirune/shared/mirakc-plan';
import type { RecordingSettings } from './settings-recording';
import type { TuningContext } from './settings-summary';

/** DR（放送画質）を視聴できる期間の選択肢（日。画面のselectと、保存の検証で同じものを使う） */
export const RING_DAYS_OPTIONS = [1, 1.5, 2, 3, 4, 5, 7] as const;
/** 変換済みの保持期間の選択肢（日。画面のselectと、保存の検証で同じものを使う） */
export const RETENTION_DAYS_OPTIONS = [7, 14, 21, 30, 60, 90] as const;

/**
 * チューナーの割り当てを求める。
 *
 * @param input - チューナー・局・予約・視聴用に残す台数・用途を固定したチューナー
 * @returns チューナーの割り当て
 */
export const planTunersOf = (
  input: Pick<RecordingSettings, 'tuners' | 'channels' | 'minReserve'> &
    Partial<Pick<RecordingSettings, 'pinnedTuners'>>,
): TunerPlan =>
  planTuners({
    tuners: input.tuners.map((t): PlanTuner => ({
      id: t.id,
      band: t.band,
      sortOrder: t.sortOrder,
      role: t.role,
    })),
    channels: input.channels.map((c): PlanChannel => ({
      id: c.id,
      name: c.name,
      mirakcServiceId: c.mirakcServiceId,
      type: c.type,
      transportGroup: c.transportGroup,
      timeshiftEnabled: c.timeshiftEnabled,
    })),
    minReserve: input.minReserve,
    pinned: input.pinnedTuners ?? [],
  });

/**
 * チューナーを、用途の自動の入力（RoleTuner）にする。ほかの録画に譲るマシンと、既存のMirakurunと共用するマシン
 * （配置パターン4のネットワーク越しのマシン）は、全録用に上げる順を後にする
 *
 * @param tuners - チューナー
 * @param hosts - マシン
 * @param pattern - 配置パターン。決まっていなければnull
 * @returns 用途の自動の入力
 */
export function toRoleTuners(
  tuners: readonly {
    id: number;
    hostId: number;
    band: RoleTuner['band'];
    sortOrder: number;
    role: RoleTuner['role'];
  }[],
  hosts: readonly { id: number; kind: 'local' | 'mirakc' | 'mirakurun'; yieldToOthers: boolean }[],
  pattern: number | null,
): RoleTuner[] {
  const hostById = new Map(hosts.map((h) => [h.id, h]));
  return tuners.map((t) => {
    const host = hostById.get(t.hostId);
    return {
      id: t.id,
      band: t.band,
      sortOrder: t.sortOrder,
      role: t.role,
      deferred:
        host !== undefined && (host.yieldToOthers || (pattern === 4 && host.kind !== 'local')),
    };
  });
}

/** マシンの「ほかの録画に譲る」と「復号する場所」の変更（ネットワーク越しのマシンのみ） */
export interface HostEdit {
  id: number;
  yieldToOthers?: boolean | undefined;
  decodeSetting?: 'auto' | 'upstream' | 'server' | undefined;
}

/**
 * マシンに変更を当てる。「復号する場所」を変えたら、マシン側で復号済みか（upstreamDecoded）も決め直す。
 * 画面の見積もりと、サーバーの保存が同じものを使う
 *
 * @param hosts - マシン
 * @param edits - 当てる変更
 * @returns 変更を当てたマシン
 */
export function withHostEdits<
  H extends {
    id: number;
    kind: 'local' | 'mirakc' | 'mirakurun';
    yieldToOthers: boolean;
    decodeSetting: 'auto' | 'upstream' | 'server';
    decodeDetected: 'upstream' | 'server' | null;
  },
>(hosts: readonly H[], edits: readonly HostEdit[]): (H & { upstreamDecoded: boolean })[] {
  const byId = new Map(edits.map((e) => [e.id, e]));
  return hosts.map((h) => {
    const e = byId.get(h.id);
    const next = {
      ...h,
      yieldToOthers: e?.yieldToOthers ?? h.yieldToOthers,
      decodeSetting: e?.decodeSetting ?? h.decodeSetting,
    };
    return { ...next, upstreamDecoded: hostDecodesUpstream(next) };
  });
}

/**
 * 用途の自動の決め直し（サーバーの保存と同じ関数）。画面の見積もりと、保存の確認が使う。
 * `settle`は、使っていない全録用を予約・視聴用へ戻す決め直し（手動から自動に切り替えるとき）
 *
 * @param input - チューナー・マシン・局・予約・視聴用に残す台数・配置
 * @param options - 決め直し方。`settle`は上の決め直し、`reassign`は用途を固定したチューナーを無視して決め直す
 * @returns 決めた用途
 */
export function decideRolesOf(
  input: Pick<RecordingSettings, 'tuners' | 'hosts' | 'channels' | 'minReserve' | 'deployment'> &
    Partial<Pick<RecordingSettings, 'pinnedTuners'>>,
  options: { settle?: boolean; reassign?: boolean } = {},
): DecideTunerRolesResult {
  return decideTunerRoles({
    tuners: toRoleTuners(input.tuners, input.hosts, input.deployment.pattern),
    channels: input.channels.map((c): PlanChannel => ({
      id: c.id,
      name: c.name,
      mirakcServiceId: c.mirakcServiceId,
      type: c.type,
      transportGroup: c.transportGroup,
      timeshiftEnabled: c.timeshiftEnabled,
    })),
    pinned: options.reassign === true ? [] : (input.pinnedTuners ?? []),
    reserveManaged: input.deployment.manageMirakcB,
    minReserve: input.minReserve,
    settle: options.settle === true,
  });
}

/**
 * 全録している放送の種類の分の、予約録画と視聴に使うチューナーが足りない（画面の文は configIssueText）。
 * 足りない放送の種類を名指しする（「BS・CSの予約録画と視聴に使うチューナーが足りない」）。種類が分からなければ名指ししない
 *
 * @param decision - 用途の決め直しの結果
 * @returns 足りない理由
 */
export function reserveKeepIssue(
  decision: Pick<DecideTunerRolesResult, 'reserveLackBands'>,
): string {
  const bands = decision.reserveLackBands
    .map((band) => (band === 'gr' ? '地デジ' : 'BS・CS'))
    .join('と');
  return `${bands === '' ? '' : `${bands}の`}予約録画と視聴に使うチューナーが足りない`;
}

/**
 * 全録に、共用のマシン（既存のMirakurunと共用、ほかの録画に譲る）のチューナーも使うかを調べる。
 *
 * @param decision - 用途の決め直しの結果。自動でなければnull
 * @param input - チューナー・マシン・配置
 * @returns 使うときtrue
 */
export function usesSharedTuner(
  decision: DecideTunerRolesResult | null,
  input: Pick<RecordingSettings, 'tuners' | 'hosts' | 'deployment'>,
): boolean {
  if (decision === null) return false;
  const deferred = new Set(
    toRoleTuners(input.tuners, input.hosts, input.deployment.pattern)
      .filter((t) => t.deferred === true)
      .map((t) => t.id),
  );
  return decision.assignment.assignments.some((a) => deferred.has(a.tunerId));
}

/**
 * 予約・視聴用のチューナーが全体で0台か（予約録画と視聴をMiruneで行う構成のみ）と、そのとき全録していない局の
 * 番組表も更新されなくなるか。`tuners`は用途を決めたあとのもの
 *
 * @param input - チューナー・マシン・局・配置
 * @returns 予約・視聴用が0台か（`reserveNone`）と、番組表が更新されなくなるか（`guide`）
 */
export function noReserveOf(
  input: Pick<RecordingSettings, 'tuners' | 'hosts' | 'channels' | 'deployment'>,
): { reserveNone: boolean; guide: boolean } {
  const { manageMirakcB, pattern } = input.deployment;
  const managed = manageMirakcB && pattern !== 3 && pattern !== 4;
  const reserveNone = managed && !input.tuners.some((t) => t.role === 'reserve');
  return { reserveNone, guide: reserveNone && guideNeedsReserveTuner(input) };
}

/**
 * 結果のバナーが、チューナーの使い方について言うための情報。保存してある設定の用途から作る
 * （用途が自動なら、使っていない全録用のチューナーを数える）
 *
 * @param settings - 保存してある設定
 * @returns チューナーの使い方についての情報
 */
export function tuningContextOf(
  settings: Pick<
    RecordingSettings,
    | 'roleMode'
    | 'tuners'
    | 'hosts'
    | 'channels'
    | 'minReserve'
    | 'deployment'
    | 'pinnedTuners'
    | 'timeshiftLayout'
    | 'maintenanceTime'
  >,
): TuningContext {
  const decided = settings.roleMode === 'auto' ? decideRolesOf(settings) : null;
  return {
    roleMode: settings.roleMode,
    reserveManaged: settings.deployment.manageMirakcB,
    shards: settings.timeshiftLayout === 'shards',
    pattern: settings.deployment.pattern,
    maintenanceTime: settings.maintenanceTime,
    releasable: decided?.releasable.length ?? 0,
    usesShared: usesSharedTuner(decided, settings),
    ...noReserveOf({
      ...settings,
      tuners: settings.tuners.map((t) => ({
        ...t,
        role: decided?.roles.find((r) => r.id === t.id)?.role ?? t.role,
      })),
    }),
  };
}

/**
 * 用途を自動で決めるときの、全録する局の判定：決めた用途で台数が足りて、予約録画と視聴のために残す台数も守れるか。
 * 設定画面の保存の検証と同じ判定（初期設定の手順4が使う）
 *
 * @param settings - チューナー・マシン・予約・視聴用に残す台数・配置
 * @param channels - 全録する局を含む局
 * @returns 決めた用途、チューナーの割り当て、足りて守れるか、全録していない局の番組情報を集めるチューナーの不足
 */
export function autoPlanOf(
  settings: Pick<RecordingSettings, 'tuners' | 'hosts' | 'minReserve' | 'deployment'> &
    Partial<Pick<RecordingSettings, 'pinnedTuners'>>,
  channels: RecordingSettings['channels'],
): { decided: DecideTunerRolesResult; plan: TunerPlan; ok: boolean; epgGaps: EpgGap[] } {
  const decided = decideRolesOf({ ...settings, channels });
  const decidedRole = new Map(decided.roles.map((r) => [r.id, r.role]));
  const plan = planTunersOf({
    tuners: settings.tuners.map((t) => ({ ...t, role: decidedRole.get(t.id) ?? t.role })),
    channels,
    minReserve: settings.minReserve,
    pinnedTuners: settings.pinnedTuners ?? [],
  });
  const tuners = settings.tuners.map((t) => ({ ...t, role: decidedRole.get(t.id) ?? t.role }));
  return {
    decided,
    plan,
    ok: plan.ok && !decided.overKeep,
    epgGaps: epgGapsOf({ hosts: settings.hosts, tuners, channels }, plan),
  };
}

/**
 * 全録していない局の番組情報を集められないチューナーの構成（画面の文は`epgGapTexts`）。
 * 割り当ては今の用途で数えた台数の判定（plan）のものを使う
 *
 * @param input - マシン・用途を決めたあとのチューナー・局
 * @param plan - 台数の判定。全録に割り当てたチューナーを読む
 * @returns 放送の種類ごとの不足。予約・視聴用が1台もないときは、ネットワーク越しのマシンの分のみ
 */
export function epgGapsOf(
  input: {
    hosts: readonly { id: number; kind: 'local' | 'mirakc' | 'mirakurun' }[];
    tuners: readonly {
      id: number;
      hostId: number;
      band: RoleTuner['band'];
      role: RoleTuner['role'];
    }[];
    channels: readonly {
      type: PlanChannel['type'];
      timeshiftEnabled: boolean;
      mirakcServiceId?: number;
    }[];
  },
  plan: Pick<TunerPlan, 'assignment'>,
): EpgGap[] {
  const gaps = epgCollectionGaps({
    hosts: input.hosts,
    tuners: input.tuners,
    channels: input.channels,
    assignedTunerIds: new Set(plan.assignment.assignments.map((a) => a.tunerId)),
  });
  // 予約・視聴用が1台もないときは、このマシンの番組表のことを予約・視聴用がない注意（noReserveTunerText）が言うので、重ねない
  return input.tuners.some((t) => t.role === 'reserve')
    ? gaps
    : gaps.filter((g) => g.scope !== 'local');
}

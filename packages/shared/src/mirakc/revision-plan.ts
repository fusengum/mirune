/**
 * 設定画面の保存を、mirakcの設定の版（config_revisions）に変える純粋な部分。
 *
 * 入力はDBのスナップショットと利用者の変更。出力は、対象ごとのYAMLとリング計画、保存前に見せる警告。
 * 台数が足りないなどで設定を作れないときはissuesを返し、呼び出し側は何も保存しない。
 *
 * webはこのファイルを`@mirune/shared/mirakc-plan`で読む（`@mirune/shared/mirakc`はNodeのストリームを使う
 * events.tsを含み、ブラウザ向けの型の設定では通らないため）。webが要る型もここから出す。
 *
 * @see docs/design/skeleton.md §6.4
 * @module
 */
import { assignTuners } from '../domain/assign-tuners';
import type { QualityTier } from '../domain/profiles';
import {
  type MirakcTarget,
  buildMirakcConfig,
  guideNeedsReserveTuner,
  managedTargets,
} from './config';
import { MirakcConfigError } from './errors';
import { type RingPlan, buildRingPlan } from './ring-plan';
import { type TimeshiftLayout, buildTimeshiftLayout, interruptedServiceIds } from './shards';
import type { MirakcSnapshot } from './snapshot';
import { nextJstTime } from '../domain/jst';

export type { MirakcSnapshot, PreviousRing, ShardPort } from './snapshot';
export { MirakcConfigError } from './errors';
export { guideNeedsReserveTuner } from './config';
export {
  type TimeshiftLayout,
  type TimeshiftShard,
  buildTimeshiftLayout,
  parseTimeshiftLayout,
} from './shards';

/** チューナーの役割の変更 */
export interface TunerEdit {
  /** チューナーのID */
  id: number;
  /** 変更後の役割（全録、予約・視聴、使わない） */
  role: 'timeshift' | 'reserve' | 'unused';
}

/** 局の全録の設定の変更 */
export interface ChannelEdit {
  /** 局のID */
  id: number;
  /** 全録するか */
  timeshiftEnabled: boolean;
  /** DR（放送画質）を残す日数 */
  ringDays: number;
  /** 変換の画質。mirakcの設定には関わらない */
  quality: QualityTier;
  /** 変換済みを残す日数。mirakcの設定には関わらない */
  retentionDays: number;
  /** 全録の録画先のID。未設定ならnull */
  ringStorageId: number | null;
}

/** 設定画面で保存した、チューナーと局の変更 */
export interface RecordingEdits {
  tuners: readonly TunerEdit[];
  channels: readonly ChannelEdit[];
}

/**
 * 変更をスナップショットに当てる（元は変えない）。画質と保持期間はmirakcの設定に関わらないので、ここでは持ち越さない
 *
 * @param snapshot 元のスナップショット
 * @param edits チューナーと局の変更
 * @returns 変更を当てたスナップショット
 */
export function applyEdits(snapshot: MirakcSnapshot, edits: RecordingEdits): MirakcSnapshot {
  const tunerRole = new Map(edits.tuners.map((t) => [t.id, t.role]));
  const channelEdit = new Map(edits.channels.map((c) => [c.id, c]));
  return {
    ...snapshot,
    tuners: snapshot.tuners.map((tuner) => ({
      ...tuner,
      role: tunerRole.get(tuner.id) ?? tuner.role,
    })),
    channels: snapshot.channels.map((channel) => {
      const edit = channelEdit.get(channel.id);
      return edit === undefined
        ? channel
        : {
            ...channel,
            timeshiftEnabled: edit.timeshiftEnabled,
            ringDays: edit.ringDays,
            ringStorageId: edit.ringStorageId,
          };
    }),
  };
}

/** 保存の前の確認に出す警告 */
export type RevisionWarning =
  /** 放送画質の期間（リングの大きさ）が変わる局。未変換の番組が消える */
  | { kind: 'ring_resize'; channelName: string; beforeDays: number; afterDays: number }
  /** 全録から外す局。残っているDR（放送画質）は期間が過ぎるまで再生でき、そのあと削除される */
  | {
      kind: 'detached';
      channelId: number;
      channelName: string;
      /**
       * この局の、まだ変換していない番組の数（保存の前の確認に出す。webが数えて足す。planRevisionsは足さない）。
       * 外したあとも、期限（リングを削除する時期）までに急いで変換する
       */
      unconverted?: number;
    }
  /** 全録の録画先が変わる局。新しい録画先で録り直しになり、これまでのDR（放送画質）は外した局と同じ扱い */
  | { kind: 'ring_moved'; channelName: string }
  /**
   * 全録に使うチューナーが変わる局（割り当て直し、チューナーを全録用から外した、など）。反映でこの局の全録が途切れる
   * （docs/design/timeshift-hot-change.md §4.2）
   */
  | { kind: 'tuner_moved'; channelName: string }
  /**
   * 予約・視聴用のチューナーが全体で0台になる。予約録画と視聴ができなくなる。guideは、全録していない局の番組表も
   * 更新されなくなるか。reservationsは、これから始まるチューナーで録画する予約の数（webが数えて足す。planRevisionsは足さない）
   */
  | { kind: 'no_reserve_tuner'; guide: boolean; reservations?: number };

/** 作る設定の版1つ分 */
export interface PlannedRevision {
  /** 設定の対象 */
  target: MirakcTarget;
  /** config.ymlの文字列 */
  yaml: string;
  /** リング計画。Bはnull */
  ringPlan: RingPlan | null;
  /** Aのチューナー別のmirakcの一覧（docs/design/timeshift-hot-change.md §4.6）。Bはnull */
  shards: TimeshiftLayout | null;
}

/** {@link planRevisions}の結果。設定を作れたら`ok: true` */
export type RevisionPlanResult =
  | {
      ok: true;
      /** 変わる対象のみ。空ならmirakcの設定は変わらない（反映も途切れもない） */
      revisions: PlannedRevision[];
      warnings: RevisionWarning[];
      /** 全録（A）の設定が変わる＝全録が途切れる */
      restartsTimeshift: boolean;
      /**
       * チューナー別のmirakcの形で反映したときに、全録が途切れる局の名前。中身が変わるチューナー別のmirakcで、反映のあとも
       * 全録を続ける局（全録から外す局は含まない）。1プロセスの形のあいだは、反映するとこれに関わらず全局が途切れる
       */
      interruptedTimeshift: string[];
    }
  /** 設定を作れない理由（台数が足りないなど）。呼び出し側は何も保存しない */
  | { ok: false; issues: string[] };

function safeRingPlan(snapshot: MirakcSnapshot): RingPlan | null {
  try {
    return buildRingPlan(snapshot);
  } catch {
    return null;
  }
}

function safeLayout(snapshot: MirakcSnapshot): TimeshiftLayout | null {
  try {
    return buildTimeshiftLayout(snapshot);
  } catch {
    return null;
  }
}

function safeYaml(target: MirakcTarget, snapshot: MirakcSnapshot): string | null {
  try {
    return buildMirakcConfig(target, snapshot);
  } catch {
    return null;
  }
}

/** {@link planRevisions}の引数 */
export interface PlanRevisionsOptions {
  /**
   * 前と同じYAMLでも版を作る。初期設定ウィザードの「全録を始める」で使う：まだ一度も反映していないので、
   * DBの前後の比較では「変わらない」と出る対象（予約・視聴のBなど）にも設定を作って反映する
   */
  forceAll?: boolean;
  /**
   * 全録のチューナーの割り当てを、今の割り当て（pinnedTuners）を使わずに、電波の名前順とチューナーの順番で決め直す。
   * 「割り当てを順番どおりにやり直す」の操作。移る局はtuner_movedの警告で返す
   */
  reassign?: boolean;
}

/**
 * 今の割り当て（snapshotのpinnedTuners）から別のチューナーへ移る局の名前
 *
 * @param pinnedFrom 今の割り当て（pinnedTuners）を持つスナップショット
 * @param after 変更後のスナップショット
 * @returns 別のチューナーへ移る局の名前
 */
function movedChannelNames(pinnedFrom: MirakcSnapshot, after: MirakcSnapshot): string[] {
  const pinned = new Map((pinnedFrom.pinnedTuners ?? []).map((p) => [p.transportGroup, p.tunerId]));
  if (pinned.size === 0) return [];
  const channels = after.channels.filter((c) => c.timeshiftEnabled);
  const { assignments } = assignTuners(
    channels,
    after.tuners.filter((t) => t.role === 'timeshift'),
    after.pinnedTuners ?? [],
  );
  const moved = new Set(
    assignments
      .filter((a) => {
        const before = pinned.get(a.transportGroup);
        return before !== undefined && before !== a.tunerId;
      })
      .map((a) => a.transportGroup),
  );
  return channels.filter((c) => moved.has(c.transportGroup)).map((c) => c.name);
}

/**
 * 変更前と変更後のスナップショットから、対象ごとの設定の版と警告を作る。
 * 前と同じYAMLの対象は版を作らない（`forceAll`を除く）。設定を作れない対象があれば、版を1つも返さない。
 *
 * @param before 変更前のスナップショット
 * @param edited 変更後のスナップショット
 * @param deployment 配置パターンと、mirakc Bを管理するか
 * @param options 前と同じでも版を作るか、割り当てをやり直すか
 * @returns 作った版と警告。設定を作れなければ理由
 * @throws {@link MirakcConfigError}以外の例外（想定外のエラー）はそのまま投げる
 */
export function planRevisions(
  before: MirakcSnapshot,
  edited: MirakcSnapshot,
  deployment: { pattern: number | null; manageMirakcB: boolean },
  options: PlanRevisionsOptions = {},
): RevisionPlanResult {
  const pinnedFrom = edited;
  const after: MirakcSnapshot =
    options.reassign === true ? { ...edited, pinnedTuners: [] } : edited;
  const targets = managedTargets(deployment);
  const revisions: PlannedRevision[] = [];
  const issues: string[] = [];
  let afterPlan: RingPlan | null = null;
  let afterLayout: TimeshiftLayout | null = null;

  for (const target of targets) {
    try {
      const yaml = buildMirakcConfig(target, after);
      if (target === 'mirakc_a') {
        afterPlan = buildRingPlan(after);
        afterLayout = buildTimeshiftLayout(after);
      }
      if (options.forceAll !== true && safeYaml(target, before) === yaml) continue;
      revisions.push({
        target,
        yaml,
        ringPlan: target === 'mirakc_a' ? afterPlan : null,
        shards: target === 'mirakc_a' ? afterLayout : null,
      });
    } catch (error) {
      if (error instanceof MirakcConfigError) issues.push(...error.issues);
      else throw error;
    }
  }
  if (issues.length > 0) return { ok: false, issues: [...new Set(issues)] };

  const warnings: RevisionWarning[] = [];
  const beforePlan = safeRingPlan(before);
  const beforeById = new Map(before.channels.map((c) => [c.id, c]));
  for (const channel of after.channels) {
    const prev = beforeById.get(channel.id);
    if (prev?.timeshiftEnabled !== true) continue;
    if (!channel.timeshiftEnabled) {
      warnings.push({ kind: 'detached', channelId: channel.id, channelName: channel.name });
      continue;
    }
    if (prev.ringStorageId !== channel.ringStorageId) {
      warnings.push({ kind: 'ring_moved', channelName: channel.name });
      continue;
    }
    const beforeSize = beforePlan?.entries.find(
      (e) => e.mirakcServiceId === channel.mirakcServiceId,
    )?.sizeBytes;
    const afterSize = afterPlan?.entries.find(
      (e) => e.mirakcServiceId === channel.mirakcServiceId,
    )?.sizeBytes;
    if (beforeSize !== undefined && afterSize !== undefined && beforeSize !== afterSize) {
      warnings.push({
        kind: 'ring_resize',
        channelName: channel.name,
        beforeDays: prev.ringDays,
        afterDays: channel.ringDays,
      });
    }
  }

  if (revisions.some((r) => r.target === 'mirakc_a')) {
    for (const channelName of movedChannelNames(pinnedFrom, after)) {
      warnings.push({ kind: 'tuner_moved', channelName });
    }
  }

  const reserveCount = (snapshot: MirakcSnapshot) =>
    snapshot.tuners.filter((t) => t.role === 'reserve').length;
  if (
    targets.includes('mirakc_b') &&
    reserveCount(after) === 0 &&
    (options.forceAll === true || reserveCount(before) > 0)
  ) {
    warnings.push({ kind: 'no_reserve_tuner', guide: guideNeedsReserveTuner(after) });
  }

  return {
    ok: true,
    revisions,
    warnings,
    restartsTimeshift: revisions.some((r) => r.target === 'mirakc_a'),
    interruptedTimeshift: interruptedNames(before, after, afterLayout, revisions),
  };
}

/**
 * チューナー別のmirakcの形で反映したときに全録が途切れる局（{@link RevisionPlanResult}のinterruptedTimeshift）
 *
 * @param before 変更前のスナップショット
 * @param after 変更後のスナップショット
 * @param afterLayout 変更後のチューナー別のmirakcの一覧
 * @param revisions 作った版
 * @returns 途切れる局の名前
 */
function interruptedNames(
  before: MirakcSnapshot,
  after: MirakcSnapshot,
  afterLayout: TimeshiftLayout | null,
  revisions: readonly PlannedRevision[],
): string[] {
  if (afterLayout === null || !revisions.some((r) => r.target === 'mirakc_a')) return [];
  const ids = new Set(interruptedServiceIds(safeLayout(before), afterLayout));
  return after.channels
    .filter((c) => c.timeshiftEnabled && ids.has(c.mirakcServiceId))
    .map((c) => c.name);
}

/** メンテナンス時刻（日本時間のHH:MM）の次の到来を返す。いまがちょうどその時刻なら翌日 */
export const nextMaintenanceAt = nextJstTime;

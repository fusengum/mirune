/**
 * 設定画面の「この設定の結果」の文を作る（副作用のない関数のみ）。
 *
 * 全録する局、日数、画質、残す時間帯、保存先の容量から、結果を1つの文にまとめる。
 * 容量は、残す時間帯の画面と初期設定と同じ見積もり（`estimateCapacity`）を使う。
 *
 * @see docs/design/settings-rethink.md §3
 * @module
 */
import {
  type CapacityEstimate,
  type EstimateChannel,
  type StoreMode,
  type TunerPlan,
  estimateCapacity,
} from '@mirune/shared/domain';
import type { RevisionWarning } from '@mirune/shared/mirakc-plan';
import type { ApplyImpact } from './apply-impact';
import { approxBytes, formatBytes } from './format';
import { daysRangeText } from './how-it-works';
import { isSameDisk, storageSpaceOf } from './setup-plan';
import {
  APPLY_IMMEDIATE_NOTE,
  SHARED_TUNER_NOTE,
  freedTunersText,
  noReserveTunerText,
  interruptedNoteText,
  planChannelCount,
  planIssueText,
  planOkText,
  unusedByTimeshiftText,
  warningText,
} from './settings-messages';

/** 24ビットすべて（1日中） */
const ALL_HOURS = 16_777_215;

/** 日数の項目名（docs/design/ui-wording.md §4） */
export const RING_DAYS_TERM = 'DR（放送画質）で視聴できる日数';

/** 結果のバナーの見出し */
export const RESULT_LABEL = 'この設定の結果';
/** 全録する局がないときの結果の文 */
export const RESULT_NO_CHANNELS =
  '全録する局がありません。局を選択すると、ここに結果が表示されます。';

/** 結果の文の元になる局（`EstimateChannel`に放送の種類を足したもの） */
export interface SummaryChannel extends EstimateChannel {
  type: 'GR' | 'BS' | 'CS';
}

const TYPE_ORDER = ['GR', 'BS', 'CS'] as const;
const TYPE_LABELS: Record<(typeof TYPE_ORDER)[number], string> = {
  GR: '地デジ',
  BS: 'BS',
  CS: 'CS',
};

/**
 * 局の数の言い方を作る（「地デジ8局」「BS 4局」。英字の名前と数字のあいだは空白で区切る）。
 *
 * @param type - 放送の種類
 * @param count - 局の数
 * @returns 文
 */
function countLabel(type: (typeof TYPE_ORDER)[number], count: number): string {
  const label = TYPE_LABELS[type];
  return `${label}${/[A-Za-z]$/.test(label) ? ' ' : ''}${count}局`;
}

/**
 * 全録する局の数の言い方。放送の種類が複数あるときは「地デジ8局とBS 4局」「地デジ8局、BS 4局、CS 2局」
 * （docs/design/settings-rethink.md §3「残る判断」）
 *
 * @param channels - 全録する局
 * @returns 文。局がなければ空文字
 */
export function stationsText(channels: readonly SummaryChannel[]): string {
  const parts = stationParts(channels);
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join('、')}と${parts[parts.length - 1] ?? ''}`;
}

/**
 * 放送の種類ごとの局の数（「地デジ8局」「BS 4局」）を作る。局のない種類は除く。
 *
 * @param channels - 全録する局
 * @returns 放送の種類ごとの文
 */
export function stationParts(channels: readonly SummaryChannel[]): string[] {
  return TYPE_ORDER.map((type) => ({
    type,
    count: channels.filter((c) => c.type === type).length,
  }))
    .filter((p) => p.count > 0)
    .map((p) => countLabel(p.type, p.count));
}

/**
 * 選ばれた時間が連なった区間（0時と23時はつながる）を求める。
 *
 * @param mask - 24時間のビットマスク
 * @returns 区間の開始の時と長さ（時間）
 */
function hourRuns(mask: number): { start: number; length: number }[] {
  const on = (hour: number) => (mask & (1 << ((hour + 24) % 24))) !== 0;
  const runs: { start: number; length: number }[] = [];
  for (let hour = 0; hour < 24; hour += 1) {
    if (!on(hour) || on(hour - 1)) continue;
    let length = 0;
    while (on(hour + length) && length < 24) length += 1;
    runs.push({ start: hour, length });
  }
  return runs;
}

/**
 * 区間を文にする（「19時から翌1時」）。
 *
 * @param run - 区間の開始の時と長さ（時間）
 * @returns 文
 */
function runText(run: { start: number; length: number }): string {
  const end = run.start + run.length;
  if (end > 24) return `${run.start}時から翌${end - 24}時`;
  return `${run.start}時から${end}時`;
}

/**
 * 残す時間帯の言い方。すべて／区間が2つまでなら「19時から翌1時」／それ以外は「選んだ時間帯」。
 * 1つも選んでいなければnull
 *
 * @param mask - 24時間のビットマスク
 * @returns 文と、すべてかどうか
 */
export function keepHoursText(mask: number): { text: string; all: boolean } | null {
  const bits = mask & ALL_HOURS;
  if (bits === 0) return null;
  if (bits === ALL_HOURS) return { text: 'すべて', all: true };
  const runs = hourRuns(bits);
  if (runs.length > 2) return { text: '選択した時間帯', all: false };
  return { text: runs.map(runText).join('と'), all: false };
}

/**
 * 全録の状態の画面の「残す時間帯」の文。全録しているすべての局が同じ時間帯ならその時間帯（「19時から翌1時」）、
 * 局によって違えば「局ごとに異なります」。
 *
 * @param masks - 全録している局の残す時間帯（24時間のビットマスク）
 * @returns 文
 */
export function keepHoursBandText(masks: readonly number[]): string {
  const unique = new Set(masks.map((mask) => mask & ALL_HOURS));
  if (unique.size > 1) return '局ごとに異なります';
  const [mask = ALL_HOURS] = unique;
  const hours = keepHoursText(mask);
  if (hours === null) return '残さない';
  return hours.all ? '24時間' : hours.text;
}

/**
 * 残す期間の言い方を作る。同じなら「30日」、違えば「局によって7日から30日」。
 *
 * @param days - 局ごとの残す期間（日）
 * @returns 文
 */
export function keepDaysText(days: readonly number[]): string {
  const range = daysRangeText(days) ?? '';
  return new Set(days).size > 1 ? `局によって${range}` : range;
}

/**
 * 結果の文。さかのぼって見られる日数は、変換して残す番組の日数も含めて言う
 * （DR（放送画質）の日数だけを「さかのぼって視聴できます」と言うと、変換済みで見られる日数と読み違えるため）。
 * - すべての時間帯を、DR（放送画質）より長く変換して残すとき：「地デジ1局とBS 1局を、7日さかのぼって視聴できます。
 *   直近1日はDR（放送画質）で、それより前は変換済みで視聴できます。必要な容量は約…です。」
 * - それ以外：「地デジ8局を、DR（放送画質）で2日さかのぼって視聴できます。19時から翌1時の番組は、変換して30日視聴できます。…」
 * 局によって違うときは「局によって1日から3日」、残す時間帯が局によって違うときは、違うと言う。
 * DR（放送画質）のまま残すときは、「変換して」「変換済みで」の代わりに「DR（放送画質）のまま」と言う
 *
 * @param channels - 局
 * @param mode - 番組の残し方。省けば変換して残す
 * @returns 結果の文
 */
export function resultSentence(
  channels: readonly SummaryChannel[],
  mode: StoreMode = 'convert',
): string {
  const enabled = channels.filter((c) => c.timeshiftEnabled);
  if (enabled.length === 0) return RESULT_NO_CHANNELS;
  const ringDays = daysRangeText(enabled.map((c) => c.ringDays)) ?? '';
  const ringVaries = new Set(enabled.map((c) => c.ringDays)).size > 1;
  const stations = stationsText(enabled);
  const lookBackDr = `${stations}を、DR（放送画質）で${ringVaries ? '局によって' : ''}${ringDays}さかのぼって視聴できます。`;

  const kept = enabled.filter((c) => (c.keepHoursMask & ALL_HOURS) !== 0);
  const dr = mode === 'dr';
  let sentence: string;
  if (kept.length === 0) {
    sentence = `${lookBackDr}${dr ? 'そのあとも残す番組' : '変換して残す番組'}はありません。`;
  } else {
    const masks = new Set(kept.map((c) => c.keepHoursMask & ALL_HOURS));
    const uniform = masks.size === 1 && kept.length === enabled.length;
    const days = keepDaysText(kept.map((c) => c.retentionDays));
    const band = uniform ? keepHoursText(kept[0]?.keepHoursMask ?? 0) : null;
    const sameRetention = new Set(kept.map((c) => c.retentionDays)).size === 1;
    const longerThanDr = kept.every((c) => c.retentionDays > c.ringDays);
    if (!uniform) {
      // 局によって時間帯が違うとき
      sentence = `${lookBackDr}${dr ? '' : '変換して'}残す時間帯は、局によって異なります。番組は${days}視聴できます。`;
    } else if (band?.all === true && !ringVaries && sameRetention && longerThanDr) {
      sentence = dr
        ? `${stations}を、DR（放送画質）で${days}さかのぼって視聴できます。`
        : `${stations}を、${days}さかのぼって視聴できます。直近${ringDays}はDR（放送画質）で、それより前は変換済みで視聴できます。`;
    } else {
      sentence = `${lookBackDr}${band?.text ?? '選択した時間帯'}の番組は、${dr ? 'DR（放送画質）のまま' : '変換して'}${days}視聴できます。`;
    }
  }
  const estimate = estimateCapacity(enabled, mode);
  return `${sentence}必要な容量は${approxBytes(estimate.ringBytes + estimate.convertedBytes)}です。`;
}

/**
 * 台数の文：全録する局をすべて録画できるか、予約録画と視聴は同時に何番組までか。足りないとき、局がないときはnull。
 * 予約録画と視聴をMiruneで行わない構成（reserveManagedがfalse）は、予約・視聴用の台数を言わず、
 * 全録に使っていないチューナーの台数を言う
 *
 * @param plan - チューナーの割り当て
 * @param reserveManaged - 予約録画と視聴をMiruneで行うか
 * @param guide - 予約・視聴用が0台のとき、全録していない局の番組表も更新されなくなるか
 * @returns 台数の文
 */
export function tunerSentence(
  plan: TunerPlan,
  reserveManaged = true,
  guide = false,
): string | null {
  if (!plan.ok || planChannelCount(plan) === 0) return null;
  if (!reserveManaged) return `${planOkText(plan)}${unusedByTimeshiftText(plan.timeshiftSpare)}`;
  const { gr, bsCs, any } = plan.reserve;
  const total = gr + bsCs + any;
  let reserve: string;
  if (total === 0) {
    reserve = noReserveTunerText(guide);
  } else if (any > 0) {
    reserve = `地デジとBS・CSを合わせて、同時に${total}番組まで、予約録画と視聴ができます。`;
  } else if (bsCs === 0) {
    reserve = `同時に${gr}番組まで、予約録画と視聴ができます。`;
  } else if (gr === 0) {
    reserve = `BS・CSのみ、同時に${bsCs}番組まで、予約録画と視聴ができます。`;
  } else if (gr === bsCs) {
    reserve = `同時に${gr}番組まで、予約録画と視聴ができます。`;
  } else {
    reserve = `地デジは同時に${gr}番組まで、BS・CSは同時に${bsCs}番組まで、予約録画と視聴ができます。`;
  }
  return `${planOkText(plan)}${reserve}`;
}

/** 容量の目盛り1つ */
export interface BandMeter {
  label: string;
  /** 必要な容量（バイト） */
  usedBytes: number;
  /** 保存先の大きさ（バイト） */
  capBytes: number;
  /** 「6.7 TB／8 TB」 */
  text: string;
  over: boolean;
}

/** バナーに出す案内1つ */
export interface BandNotice {
  tone: 'ok' | 'warn' | 'danger';
  text: string;
}

/** 容量の目盛りの元になる保存先 */
export interface BandStorage {
  kind: 'ring' | 'archive';
  enabled: boolean;
  totalBytes: number;
  usedBytes: number;
}

/**
 * 録画先と保存先の空き容量の合計。同じディスクなら1回だけ数える。
 *
 * @param storages - 保存先
 * @returns バイト数。登録した保存先がなければnull
 */
export function freeBytesOf(storages: readonly BandStorage[]): number | null {
  const ring = storageSpaceOf(storages, 'ring');
  const archive = storageSpaceOf(storages, 'archive');
  if (ring === null || archive === null) return (ring ?? archive)?.freeBytes ?? null;
  return isSameDisk(ring, archive) ? ring.freeBytes : ring.freeBytes + archive.freeBytes;
}

/**
 * 録画先と保存先の目盛りと、足りないときの文。容量は登録した保存先の大きさ（空きではなく全体）と比べる
 * （使用中の分は、いま録っているDR（放送画質）と変換済みの番組を含むため）。
 * 録画先と保存先が同じディスクなら、1つの目盛りにまとめる
 *
 * @param estimate - 必要な容量の見積もり
 * @param storages - 保存先
 * @param mode - 番組の残し方。省けば変換して残す（保存先の名前と、足りないときの文が変わる）
 * @returns 目盛りと、足りないときの文
 */
export function capacityBand(
  estimate: CapacityEstimate,
  storages: readonly BandStorage[],
  mode: StoreMode = 'convert',
): { meters: BandMeter[]; notices: BandNotice[] } {
  const ring = storageSpaceOf(storages, 'ring');
  const archive = storageSpaceOf(storages, 'archive');
  const meters: BandMeter[] = [];
  const notices: BandNotice[] = [];
  const meter = (label: string, usedBytes: number, capBytes: number): BandMeter => ({
    label,
    usedBytes,
    capBytes,
    text: `${formatBytes(usedBytes)}／${formatBytes(capBytes)}`,
    over: usedBytes > capBytes,
  });
  const danger = (text: string) => notices.push({ tone: 'danger', text });
  if (estimate.channels === 0) return { meters, notices };

  if (ring !== null && archive !== null && isSameDisk(ring, archive)) {
    const need = estimate.ringBytes + estimate.convertedBytes;
    meters.push(meter('録画先と保存先', need, ring.totalBytes));
    if (need > ring.totalBytes) {
      danger(
        `録画先と保存先の容量が${approxBytes(need - ring.totalBytes)}足りません。${RING_DAYS_TERM}を短くするか、残す時間帯を絞るか、ディスクを追加してください。`,
      );
    }
    return { meters, notices };
  }
  if (ring !== null) {
    meters.push(meter('全録の録画先（DR（放送画質））', estimate.ringBytes, ring.totalBytes));
    if (estimate.ringBytes > ring.totalBytes) {
      danger(
        `全録の録画先の容量が${approxBytes(estimate.ringBytes - ring.totalBytes)}足りません。${RING_DAYS_TERM}を短くするか、ディスクを追加してください。`,
      );
    }
  }
  if (archive !== null) {
    const dr = mode === 'dr';
    const label = dr ? '残す番組の保存先' : '変換済みの保存先';
    meters.push(meter(label, estimate.convertedBytes, archive.totalBytes));
    if (estimate.convertedBytes > archive.totalBytes) {
      danger(
        `${label}の容量が${approxBytes(estimate.convertedBytes - archive.totalBytes)}足りません。残す時間帯を絞るか、${dr ? '番組' : '変換済み'}の保持期間を短くしてください。`,
      );
    }
  }
  return { meters, notices };
}

/**
 * 反映の文（保存の前の確認と同じ関数で作る）。チューナーごとの全録のとき、変更があれば、
 * すぐ反映するか、途切れる局があるかを言う。DR（放送画質）が削除される局などの警告も並べる
 *
 * @param input - 変更があるか、チューナーごとの全録か、すぐ反映するか、反映が途切れさせるもの、警告
 * @returns 案内
 */
export function reflectionNotices(input: {
  changes: boolean;
  shards: boolean;
  immediate: boolean;
  impact: ApplyImpact;
  warnings: readonly RevisionWarning[];
}): BandNotice[] {
  const notices: BandNotice[] = [];
  if (input.changes && input.shards) {
    notices.push(
      input.immediate
        ? { tone: 'ok', text: APPLY_IMMEDIATE_NOTE }
        : { tone: 'warn', text: interruptedNoteText(input.impact) },
    );
  }
  for (const warning of input.warnings) notices.push({ tone: 'warn', text: warningText(warning) });
  return notices;
}

/** 結果のバナーが、チューナーの使い方について言うための情報 */
export interface TuningContext {
  roleMode: 'auto' | 'manual';
  /** 予約録画と視聴もMiruneで行う（予約・視聴の仕組みを準備している） */
  reserveManaged: boolean;
  /** 全録がチューナー別のmirakcの形（空いたチューナーをメンテナンス時刻に戻せる） */
  shards: boolean;
  /** 配置パターン（4は既存のMirakurunと共用） */
  pattern: number | null;
  maintenanceTime: string;
  /** 全録に使っておらず、予約・視聴用へ戻せる全録用のチューナーの台数（自動のとき） */
  releasable: number;
  /** 予約録画と視聴をMiruneで行う構成で、予約・視聴用のチューナーが全体で0台 */
  reserveNone?: boolean;
  /** 予約・視聴用が0台のとき、全録していない局の番組表も更新されなくなる */
  guide?: boolean;
  /** 全録に、共用のマシン（既存のMirakurun、ほかの録画に譲るマシン）のチューナーも使う */
  usesShared: boolean;
}

/** `TuningContext`を渡さないときの既定。予約・視聴をMiruneで行う手動の構成として扱う */
const DEFAULT_TUNING: TuningContext = {
  roleMode: 'manual',
  reserveManaged: true,
  shards: false,
  pattern: null,
  maintenanceTime: '04:00',
  releasable: 0,
  usesShared: false,
};

/**
 * チューナーの使い方の案内（空きが出たこと、共用のチューナーを使うこと）を作る。自動のときのみ。
 *
 * @param tuning - チューナーの使い方
 * @param tunerTextShown - 台数の文がすでに同じことを言っているか
 * @returns 案内
 */
export function tuningNotices(tuning: TuningContext, tunerTextShown = false): BandNotice[] {
  const notices: BandNotice[] = [];
  // 台数の文（tunerSentence）が同じことを言っているときは重ねない
  if (tuning.reserveNone === true && !tunerTextShown) {
    notices.push({ tone: 'warn', text: noReserveTunerText(tuning.guide === true) });
  }
  if (tuning.roleMode !== 'auto') return notices;
  if (tuning.reserveManaged && tuning.releasable > 0) {
    notices.push({
      tone: 'warn',
      text: freedTunersText(tuning.releasable, tuning.shards ? tuning.maintenanceTime : null),
    });
  }
  if (tuning.pattern === 4 && tuning.usesShared)
    notices.push({ tone: 'warn', text: SHARED_TUNER_NOTE });
  return notices;
}

/** 結果のバナーに出す内容 */
export interface ResultBand {
  /** 結果の文 */
  text: string;
  /** 変更前の文。変更がないとき、または文が同じときはnull */
  before: string | null;
  meters: BandMeter[];
  /** 台数の文。足りないとき、全録する局がないときはnull */
  tunerText: string | null;
  /** バナーに出す案内。容量・台数が足りない文（danger）と、反映の文 */
  notices: BandNotice[];
}

/**
 * バナーに出す内容をまとめる。
 *
 * @param input - 変更後の局・変更前の局・保存先・チューナーの割り当て・台数以外の理由・反映の案内・チューナーの使い方
 * @returns バナーに出す内容
 */
export function buildResultBand(input: {
  channels: readonly SummaryChannel[];
  /** 保存してある設定の局（変更前の文の元） */
  before: readonly SummaryChannel[];
  storages: readonly BandStorage[];
  plan: TunerPlan;
  /** 台数以外で設定を作れない理由（画面の言葉にしたもの） */
  configIssues: readonly string[];
  reflection: readonly BandNotice[];
  /** チューナーの使い方（用途の決め方、構成）。省けば、予約・視聴をMiruneで行う手動の構成として扱う */
  tuning?: TuningContext;
  /** 番組の残し方。省けば変換して残す */
  storeMode?: StoreMode;
}): ResultBand {
  const tuning = input.tuning ?? DEFAULT_TUNING;
  const mode = input.storeMode ?? 'convert';
  const text = resultSentence(input.channels, mode);
  const previous = resultSentence(input.before, mode);
  const capacity = capacityBand(estimateCapacity(input.channels, mode), input.storages, mode);
  const issueNotices: BandNotice[] = [
    ...input.configIssues.map((issue): BandNotice => ({ tone: 'danger', text: issue })),
    ...input.plan.issues.map((issue): BandNotice => ({
      tone: 'danger',
      text: planIssueText(
        issue,
        input.plan,
        tuning.roleMode === 'manual' && input.tuning !== undefined,
      ),
    })),
  ];
  const tunerText = tunerSentence(input.plan, tuning.reserveManaged, tuning.guide === true);
  return {
    text,
    before: previous === text ? null : previous,
    meters: capacity.meters,
    tunerText,
    notices: [
      ...capacity.notices,
      ...issueNotices,
      ...tuningNotices(tuning, tunerText !== null),
      ...input.reflection,
    ],
  };
}

/** 変更前の行の見出し */
export const BEFORE_LABEL = '変更前：';

/**
 * 変更前の行（「変更前：地デジ8局を…」）を作る。
 *
 * @param before - 変更前の文
 * @returns 見出しを付けた文
 */
export function beforeText(before: string): string {
  return `${BEFORE_LABEL}${before}`;
}

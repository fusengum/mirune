/**
 * 設定の概要の画面（`/settings`）の中身を組み立てる。
 *
 * 「確認が必要な項目」は、ホームの上のバー・全録の状態と同じ判定（`summarizeHomeStatus`）を使い、
 * 「現在の設定」の容量は結果のバナー（`settings-summary.ts`）の目盛りを使い回す。副作用なし。
 *
 * @see docs/design/settings-rethink.md §4
 * @module
 */
import type { StoreMode, TunerPlan } from '@mirune/shared/domain';
import type { HomeStatus } from './home-messages';
import { formatBytes } from './format';
import { daysRangeText } from './how-it-works';
import { type SummaryChannel, keepDaysText, keepHoursText, stationParts } from './settings-summary';

/** 設定の概要の画面のタイトル */
export const OVERVIEW_PAGE_TITLE = '設定';
/** 「現在の設定」の見出し */
export const CURRENT_SETTINGS_LABEL = '現在の設定';
/** 容量の行の名前 */
export const CAPACITY_LABEL = '容量';
/** 「確認が必要な項目」の見出し */
export const ATTENTION_TITLE = '確認が必要な項目';
/** 確認が必要な項目がないときの文 */
export const ATTENTION_NONE = '確認が必要な項目はありません。';
/** 「よく行う変更」の見出し */
export const SHORTCUTS_TITLE = 'よく行う変更';
/** ホームの上のバーの異常から全録の状態を開くリンクの名前 */
export const STATUS_LINK = '全録の状態を確認';
/** 反映の失敗から全録の設定を開くリンクの名前 */
export const REVISION_FAILED_LINK = '全録の設定を開く';

/** 「確認が必要な項目」の1行 */
export interface AttentionItem {
  tone: 'info' | 'warn' | 'danger';
  text: string;
  /** 行き先のパス */
  href: string;
  linkLabel: string;
}

/** 「よく行う変更」の1行 */
export interface Shortcut {
  id: string;
  title: string;
  /** 「現在：地デジ8局」 */
  current: string;
  href: string;
}

/** 概要を組み立てる入力 */
export interface OverviewInput {
  /** ホームの上のバーと同じ判定（lib/home-messages.ts） */
  home: HomeStatus;
  /** 保存した設定の局 */
  channels: readonly SummaryChannel[];
  /** 反映に失敗したままの設定のリビジョンの数 */
  failedRevisions: number;
  /** 登録した保存先（有効なもの） */
  storages: readonly { kind: 'ring' | 'archive'; totalBytes: number }[];
  /** 通知先（Webhook）を設定済みか */
  notifyConfigured: boolean;
  /** 番組の残し方。省けば変換して残す */
  storeMode?: StoreMode;
}

/** 設定の概要の画面に出す内容 */
export interface Overview {
  attention: AttentionItem[];
  shortcuts: Shortcut[];
}

/**
 * 反映に失敗した設定がある（保存はしたが、全録に届いていない）ことを知らせる文を作る。
 *
 * @param count - 反映に失敗したままのリビジョンの数
 * @returns 文
 */
export function revisionFailedText(count: number): string {
  return count === 1
    ? '保存した設定の反映に失敗しています。設定をもう一度保存してください。'
    : `保存した設定の反映に${count}回失敗しています。設定をもう一度保存してください。`;
}

/**
 * 確認が必要な項目を作る。ホームの上のバーの異常（止まっている局、空き容量、変換の失敗など）と、反映の失敗。
 *
 * @param home - ホームの上のバーの状態
 * @param failedRevisions - 反映に失敗したままのリビジョンの数
 * @returns 項目
 */
function attentionOf(home: HomeStatus, failedRevisions: number): AttentionItem[] {
  const tone = home.tone === 'danger' ? 'danger' : 'warn';
  const items: AttentionItem[] = home.alerts.map((text) => ({
    tone,
    text,
    href: home.href,
    linkLabel: STATUS_LINK,
  }));
  if (failedRevisions > 0) {
    items.push({
      tone: 'danger',
      text: revisionFailedText(failedRevisions),
      href: '/settings/recording',
      linkLabel: REVISION_FAILED_LINK,
    });
  }
  for (const notice of home.notices) {
    items.push({
      tone: notice.tone,
      text: notice.text,
      href: notice.href,
      linkLabel: notice.linkLabel,
    });
  }
  return items;
}

const NONE_YET = '全録する局はありません';

/**
 * 全録する局の数の言い方（「地デジ1局・BS 1局」）を作る。
 *
 * @param enabled - 全録する局
 * @returns 文。局がなければ「全録する局はありません」
 */
function stationsListText(enabled: readonly SummaryChannel[]): string {
  return enabled.length === 0 ? NONE_YET : stationParts(enabled).join('・');
}

/** 「現在の設定」の1行。値（太字）と、値に添える補足 */
export interface CurrentRow {
  id: 'stations' | 'look-back' | 'reserve';
  label: string;
  value: string;
  /** 値に添える補足。なければnull */
  note: string | null;
}

/**
 * 全録の局の、DR（放送画質）と変換済みを合わせて視聴できる期間の行を作る。
 * DR（放送画質）のまま残すときは、「変換して」「変換済み」の代わりに「DR（放送画質）のまま」と言う（docs/design/dr-store.md §8）。
 *
 * @param enabled - 全録する局
 * @param dr - DR（放送画質）のまま残す設定か
 * @returns 値と補足
 */
function lookBackRow(
  enabled: readonly SummaryChannel[],
  dr: boolean,
): Omit<CurrentRow, 'id' | 'label'> {
  const ringDays = daysRangeText(enabled.map((c) => c.ringDays));
  if (ringDays === null) return { value: NONE_YET, note: null };
  const ringVaries = new Set(enabled.map((c) => c.ringDays)).size > 1;
  const ring = `${ringVaries ? '局によって' : ''}${ringDays}`;
  const kept = enabled.filter((c) => keepHoursText(c.keepHoursMask) !== null);
  if (kept.length === 0) return { value: ring, note: '（DR（放送画質）のみ）' };
  const masks = new Set(kept.map((c) => c.keepHoursMask));
  const uniform = masks.size === 1 && kept.length === enabled.length;
  const band = uniform ? keepHoursText(kept[0]?.keepHoursMask ?? 0) : null;
  const days = keepDaysText(kept.map((c) => c.retentionDays));
  const sameRetention = new Set(kept.map((c) => c.retentionDays)).size === 1;
  if (
    band?.all === true &&
    !ringVaries &&
    sameRetention &&
    kept.every((c) => c.retentionDays > c.ringDays)
  ) {
    return {
      value: days,
      note: dr ? '（DR（放送画質））' : `（直近${ringDays}はDR（放送画質）、それより前は変換済み）`,
    };
  }
  const how = dr ? 'DR（放送画質）のまま' : '変換して';
  if (!uniform) {
    return { value: ring, note: `（DR（放送画質）。残す時間帯の番組は、${how}${days}）` };
  }
  return { value: ring, note: `（DR（放送画質）。${band?.text ?? ''}の番組は、${how}${days}）` };
}

/**
 * 予約録画と視聴を同時に何番組まで行えるか（予約・視聴用のチューナーの台数）の行を作る。
 *
 * @param plan - チューナーの割り当て
 * @returns 値と補足
 */
function reserveRow(plan: TunerPlan): Omit<CurrentRow, 'id' | 'label'> {
  const { gr, bsCs, any } = plan.reserve;
  const total = gr + bsCs + any;
  if (total === 0) return { value: 'できません', note: '（予約・視聴用のチューナーがありません）' };
  if (any > 0) return { value: `同時に${total}番組`, note: '（地デジとBS・CSを合わせて）' };
  if (bsCs === 0) return { value: `同時に${gr}番組`, note: '（地デジ）' };
  if (gr === 0) return { value: `同時に${bsCs}番組`, note: '（BS・CS）' };
  if (gr === bsCs) return { value: `同時に${gr}番組`, note: '（地デジ、BS・CSそれぞれ）' };
  return { value: `地デジは同時に${gr}番組`, note: `（BS・CSは同時に${bsCs}番組）` };
}

/**
 * 概要の「現在の設定」の行（容量の行は目盛りと一緒に画面で描く）。
 * 予約録画と視聴をMiruneで行わない構成では、その行を出さない
 *
 * @param input - 全録の局・チューナーの割り当て・予約録画と視聴をMiruneで行うか・番組の残し方（省けば変換して残す）
 * @returns 行
 */
export function currentSettingsRows(input: {
  channels: readonly SummaryChannel[];
  plan: TunerPlan;
  reserveManaged: boolean;
  storeMode?: StoreMode;
}): CurrentRow[] {
  const enabled = input.channels.filter((c) => c.timeshiftEnabled);
  const rows: CurrentRow[] = [
    { id: 'stations', label: '全録する局', value: stationsListText(enabled), note: null },
    { id: 'look-back', label: '視聴できる期間', ...lookBackRow(enabled, input.storeMode === 'dr') },
  ];
  if (input.reserveManaged) {
    rows.push({ id: 'reserve', label: '予約録画と視聴', ...reserveRow(input.plan) });
  }
  return rows;
}

/**
 * 「残す番組を変える」の現在の値を作る（「19時から翌1時の番組を30日」）。
 *
 * @param enabled - 全録する局
 * @param dr - DR（放送画質）のまま残す設定か
 * @returns 文
 */
export function keepShortcutText(enabled: readonly SummaryChannel[], dr = false): string {
  const none = dr ? 'そのあとも残す番組はありません' : '変換して残す番組はありません';
  const kept = enabled.filter((c) => keepHoursText(c.keepHoursMask) !== null);
  if (kept.length === 0) return none;
  const masks = new Set(kept.map((c) => c.keepHoursMask));
  if (masks.size > 1 || kept.length !== enabled.length) return '残す時間帯は局によって異なります';
  const band = keepHoursText(kept[0]?.keepHoursMask ?? 0);
  const days = keepDaysText(kept.map((c) => c.retentionDays));
  if (band === null) return none;
  return `${band.all ? 'すべての番組' : `${band.text}の番組`}を${days}`;
}

/**
 * 保存先の合計の言い方を作る（「全録の録画先6 TB、変換済みの保存先8 TB」）。
 * DR（放送画質）のまま残すときは「残す番組の保存先」と言う。
 *
 * @param storages - 登録した保存先
 * @param dr - DR（放送画質）のまま残す設定か
 * @returns 文
 */
export function storageShortcutText(
  storages: readonly { kind: 'ring' | 'archive'; totalBytes: number }[],
  dr = false,
): string {
  const sum = (kind: 'ring' | 'archive') =>
    storages.filter((s) => s.kind === kind).reduce((acc, s) => acc + s.totalBytes, 0);
  const parts: string[] = [];
  if (sum('ring') > 0) parts.push(`全録の録画先${formatBytes(sum('ring'))}`);
  if (sum('archive') > 0) {
    parts.push(`${dr ? '残す番組の保存先' : '変換済みの保存先'}${formatBytes(sum('archive'))}`);
  }
  return parts.length === 0 ? '保存先を確認できません' : parts.join('、');
}

/**
 * 「よく行う変更」の行を作る。
 *
 * @param input - 概要の入力
 * @returns 行
 */
function shortcutsOf(input: OverviewInput): Shortcut[] {
  const dr = input.storeMode === 'dr';
  const enabled = input.channels.filter((c) => c.timeshiftEnabled);
  const stations = stationsListText(enabled);
  const ringDays = daysRangeText(enabled.map((c) => c.ringDays));
  const ringVaries = new Set(enabled.map((c) => c.ringDays)).size > 1;
  const lookBack = ringDays === null ? NONE_YET : ringVaries ? `局によって${ringDays}` : ringDays;
  return [
    {
      id: 'stations',
      title: '全録する局を変更する',
      current: `現在：${stations}`,
      href: '/settings/recording',
    },
    {
      id: 'look-back',
      title: 'DR（放送画質）で視聴できる日数を変更する',
      current: `現在：${lookBack}`,
      href: '/settings/recording',
    },
    {
      id: 'keep',
      title: '残す番組を変更する',
      current: `現在：${enabled.length === 0 ? NONE_YET : keepShortcutText(enabled, dr)}`,
      href: '/settings/keep-hours',
    },
    {
      id: 'notify',
      title: '通知先を変更する',
      current: `現在：${input.notifyConfigured ? 'Discordに通知' : '通知しない'}`,
      href: '/settings/notify',
    },
    {
      id: 'storage',
      title: 'ディスクを追加する',
      current: `現在：${storageShortcutText(input.storages, dr)}`,
      href: '/settings/storage',
    },
  ];
}

/**
 * 概要の画面に出す、確認が必要な項目とよく行う変更を作る。
 *
 * @param input - 概要の入力
 * @returns 概要の内容
 */
export function buildOverview(input: OverviewInput): Overview {
  return {
    attention: attentionOf(input.home, input.failedRevisions),
    shortcuts: shortcutsOf(input),
  };
}

/**
 * 反映に失敗したままのリビジョンの数を数える。同じ対象で、あとに反映できたリビジョンがあれば、
 * 失敗は解消したものとして数えない。
 *
 * @param revisions - 設定のリビジョン
 * @returns 失敗したままの数
 */
export function countFailedRevisions(
  revisions: readonly { id: number; target: string; status: string }[],
): number {
  const latestApplied = new Map<string, number>();
  for (const r of revisions) {
    if (r.status === 'applied') {
      latestApplied.set(r.target, Math.max(latestApplied.get(r.target) ?? 0, r.id));
    }
  }
  return revisions.filter((r) => r.status === 'failed' && r.id > (latestApplied.get(r.target) ?? 0))
    .length;
}

/**
 * 設定画面（全録の設定、マシンとチューナーの用途、保存と反映の確認、再生と表示、通知、おすすめなど）の文言。
 *
 * 副作用のない関数と定数にまとめ、単体テストで内部用語と文末を見る。
 *
 * @see docs/design/ui-wording.md
 * @see docs/design/settings-rethink.md
 * @module
 */

import {
  CAPTION_FONT_INFO,
  type CaptionFontKind,
  type EpgGap,
  type ReserveOverlap,
  type TunerPlan,
  type TunerPlanIssue,
  findReserveOverlap,
  reserveOverlapText,
} from '@mirune/shared/domain';
import type { RevisionWarning } from '@mirune/shared/mirakc-plan';
import { type ApplyImpact, appliesImmediately } from './apply-impact';
import { formatStart } from './format';
import { AUTO_NEXT_LABEL } from './watch-messages';

export const SETTINGS_TITLE = '設定';
export const STATUS_TITLE = '全録の状態';

/** 全録の設定の説明。しくみの説明は「全録のしくみ」の図に集め、ここは短くする（`docs/design/settings-rethink.md §2`） */
export const RECORDING_LEAD =
  '全録する局、DR（放送画質）で視聴できる日数、そのあとも残す番組を選択します。局ごとの値などは「詳しい設定」から変更できます。';

/** 割り当て直し（`docs/design/timeshift-hot-change.md §4.2`） */
export const REASSIGN_LABEL = '保存のときに、全録する局のチューナーを順番どおりに割り当て直す';
export const REASSIGN_NOTE =
  'ふだんは、全録している局のチューナーを変更しません（変更すると、その局の全録が途切れるため）。新しく全録を開始する局には、この順番でチューナーを割り当てます。';

export const TUNER_LEAD =
  '1台ずつ、全録用か予約・視聴用かを選択します。どの局をどのチューナーで録画するかはMiruneが決定します。共用のチューナーは地デジとBS・CSのどちらにも利用できます。';

export const KEEP_HOURS_LEAD =
  '青い時間帯の番組を、変換して残します。局名や時刻を選択すると、列や行をまとめて切り替えることができます。';

export const KEEP_HOURS_NOTE =
  '時間帯を絞ることで減るのは、変換の処理量と変換済みの容量のみです。チューナーとDR（放送画質）の容量は減りません。';

/**
 * 全録する局の数（割り当てた分と足りない分の合計）。
 *
 * @param plan チューナーの割り当ての計画
 * @returns 局の数
 */
export function planChannelCount(plan: TunerPlan): number {
  return (
    plan.assignment.assignments.reduce((n, a) => n + a.mirakcServiceIds.length, 0) +
    plan.assignment.shortages.reduce((n, a) => n + a.mirakcServiceIds.length, 0)
  );
}

/**
 * 台数が足りないときの文（赤）。全録のトグルや用途を変更した直後に表示されるので、何が起きるかと、何をすれば直るかを言う
 * （用途ごとの台数や「必要N台」は並べない）。
 *
 * @param issue 台数の問題
 * @param plan チューナーの割り当ての計画
 * @param suggestAuto 用途を「自動」にするよう案内を添えるか
 * @returns 文
 */
export function planIssueText(issue: TunerPlanIssue, plan: TunerPlan, suggestAuto = false): string {
  if (issue.kind === 'timeshift_shortage') {
    const base = `全録する${planChannelCount(plan)}局を録画するには、チューナーがあと${issue.shortage}台足りません。全録する局を減らすか、チューナーを追加してください。`;
    return suggestAuto ? `${base}${AUTO_SUGGEST_TEXT}` : base;
  }
  return `予約録画と視聴のために確保する台数を${issue.shortage}台下回っています。チューナーを予約・視聴用に変更するか、確保する台数を減らしてください。`;
}

/**
 * 設定を作れない理由（サーバーの検証の文。である調の短い句）を、画面の言葉にする。
 * 知らない句はそのまま「。」で閉じる。
 *
 * @param issue サーバーの検証の文
 * @returns 画面に出す文
 */
export function configIssueText(issue: string): string {
  // 全録している放送の種類の分の予約・視聴用が足りない。足りない種類を名指しして、足りないことをはっきり言う
  // （「チューナーを2台残しています」は、足りているように読めた）
  const keep = /^(?:(.+)の)?予約録画と視聴に使うチューナーが足りない$/.exec(issue);
  if (keep !== null) {
    const band = keep[1];
    return band === undefined
      ? '予約録画と視聴に使用するチューナーが足りません。全録する局を解除するか、チューナーを追加してください。'
      : `${band}の予約録画と視聴に使用するチューナーが足りません。${band}で全録する局を解除するか、${band}のチューナーを追加してください。`;
  }
  if (issue.includes('全録用のチューナーがない')) {
    return '全録用のチューナーがありません。全録する局があるときは、1台以上を全録用にしてください。';
  }
  if (issue.includes('受信コマンドがない')) {
    return `${issue.split('：')[0] ?? ''}の受信の設定が足りません。チューナーの登録を確認してください。`;
  }
  if (issue.includes('録画先が決定していない')) {
    return `${issue.split('：')[0] ?? ''}の全録の録画先が設定されていないか、利用できない状態です。`;
  }
  if (issue.includes('DR（放送画質）の期間が短すぎる')) {
    return `${issue.split('：')[0] ?? ''}のDR（放送画質）で視聴できる日数が短すぎます。`;
  }
  if (issue.includes('足りない')) return `${issue.replace(/足りない.*$/, '足りません')}。`;
  return /[。？]$/.test(issue) ? issue : `${issue}。`;
}

/** 用途を自動で決めているときの、チューナーの割り当ての説明 */
export const AUTO_ROLES_NOTE =
  'チューナーの用途は、Miruneが自動で決定しています。1台ずつ決定したいときは、上で「手動」を選択してください。';

/** 「マシンとチューナー」の画面：用途の決定方法 */
export const ROLE_MODE_LABEL = 'チューナーの用途の決定方法';
export const ROLE_MODE_AUTO_NOTE =
  '全録する局に合わせて、Miruneが決定します。全録に必要な台数を全録用にし、残りのチューナーは予約録画と視聴に使用します。';
export const ROLE_MODE_MANUAL_NOTE =
  'チューナーを1台ずつ、「全録用」「予約・視聴用」「使用しない」から選択します。全録する局を増やしたときも、自動では変わりません。';

/**
 * 手動から自動に切り替える前に見せる、変わる用途の見出し。
 *
 * @param count 用途が変わるチューナーの数。0なら変わらない旨
 * @returns 見出し
 */
export const autoChangesTitle = (count: number): string =>
  count > 0
    ? '自動にすると、次のように変わります。'
    : '自動にしても、チューナーの用途は変わりません。';

/**
 * 用途が変わるチューナーの1行（「チューナー3を予約・視聴用に変更します。」）。
 *
 * @param name チューナーの名前
 * @param role 変更後の用途。`timeshift`は全録用、`reserve`は予約・視聴用、`unused`は使用しない
 * @returns 1行の文
 */
export const roleChangeText = (name: string, role: 'timeshift' | 'reserve' | 'unused'): string =>
  `${name}を${{ timeshift: '全録用', reserve: '予約・視聴用', unused: '使用しない' }[role]}に変更します。`;

/** チューナーの用途の入口（全録の設定の「詳しい設定」） */
export const TUNERS_ENTRY_TITLE = 'チューナーの用途';
/**
 * チューナーの用途の入口に出す、現在の決定方法の文。
 *
 * @param mode 用途の決定方法
 * @returns 文
 */
export const tunersEntryText = (mode: 'auto' | 'manual'): string =>
  mode === 'auto' ? '現在：自動（Miruneが決定します）' : '現在：手動（1台ずつ決定しています）';

/** 手動のまま全録する局を増やして足りないとき、「自動にする」へ案内する文 */
export const AUTO_SUGGEST_TEXT =
  '設定の「マシンとチューナー」で用途を「自動」にすると、Miruneが全録用のチューナーを決定します。';

/**
 * 予約・視聴用のチューナーがないときの注意（橙）。
 *
 * @param guide 全録していない局の番組表も更新されなくなるか
 * @returns 注意の文
 */
export const noReserveTunerText = (guide: boolean): string =>
  `予約・視聴用のチューナーがありません。予約録画と視聴はできません。${guide ? '全録していない局の番組表も更新されません。' : ''}`;

/** 「マシンとチューナー」の用途の決定方法の欄：自動で、予約・視聴用が0台のとき、説明の後ろに添える */
export const NO_RESERVE_AUTO_NOTE =
  '現在は、すべてのチューナーを全録に使用しています。予約録画と視聴に使用できるチューナーはありません。';

/**
 * 全録していない局の番組表が更新されない構成への警告。放送の種類ごとではなく、このマシンとネットワーク越しのマシンで1文ずつにまとめる。
 *
 * @param gaps 番組情報を集めるチューナーがない構成（`epgCollectionGaps`の結果）
 * @returns 文の一覧。不足がなければ空
 */
export function epgGapTexts(gaps: readonly EpgGap[]): string[] {
  const bandsOf = (scope: EpgGap['scope']): string =>
    [...new Set(gaps.filter((g) => g.scope === scope).map((g) => g.band))]
      .map((band) => ({ gr: '地デジ', bs: 'BS', cs: 'CS' })[band])
      .join('・');
  const texts: string[] = [];
  const local = bandsOf('local');
  if (local !== '')
    texts.push(
      `${local}は、予約・視聴用のチューナーがないため、全録していない局の番組表が更新されません。`,
    );
  const remote = bandsOf('remote');
  if (remote !== '')
    texts.push(
      `接続先のマシンのチューナーをすべて全録に使用しているため、${remote}の全録していない局の番組表が更新されません。`,
    );
  return texts;
}

/**
 * 全録に使用していないチューナーの台数（予約録画と視聴をMiruneで行わない構成の、結果のバナー）。
 *
 * @param count 台数
 * @returns 文。0台なら空文字列
 */
export const unusedByTimeshiftText = (count: number): string =>
  count > 0 ? `全録に使用していないチューナー：${count}台` : '';

/**
 * 空いたチューナーを予約・視聴用へ戻すと知らせる文。
 *
 * @param count 空いたチューナーの台数
 * @param time 予約・視聴用へ戻す時刻（`HH:MM`）。nullなら戻さず、案内のみ
 * @returns 文
 */
export function freedTunersText(count: number, time: string | null): string {
  return time === null
    ? `チューナーが${count}台空きました。設定の「マシンとチューナー」で、予約・視聴用に変更できます。`
    : `チューナーが${count}台空きました。${maintenanceTimeText(time)}から、予約録画と視聴に利用できるようになります。`;
}

/**
 * 時刻を読みやすい形にする（「04:00」→「午前4時」、「16:30」→「午後4時30分」）。
 *
 * @param time 時刻（`HH:MM`）
 * @returns 表示の文字
 */
export function maintenanceTimeText(time: string): string {
  const [h, m] = time.split(':').map(Number) as [number, number];
  const minutes = m === 0 ? '' : `${m}分`;
  return `${h < 12 ? '午前' : '午後'}${h % 12}時${minutes}`;
}

/** 共用のチューナーも全録に使うとき（配置パターン4）の注意。結果のバナーに出す */
export const SHARED_TUNER_NOTE =
  '共用しているマシンのチューナーも全録に使用します。ほかの録画が先に使用すると、全録が途切れることがあります。';

/**
 * 自動で決定するとき、予約録画と視聴のために残すチューナー（全録する局の上限）の文。
 *
 * @param keep 残す台数
 * @returns 文
 */
export const reserveKeepText = (keep: number): string =>
  `予約録画と視聴、番組表の更新のために、チューナーを${keep}台残しています。`;

/**
 * 自動で決定するとき、その放送の種類を受信できるチューナーが1台しかない（全録すると予約・視聴用が残らない）ときの文。
 *
 * @param label 放送の種類の表示名
 * @returns 文
 */
export const singleTunerText = (label: string): string =>
  `${label}を受信できるチューナーは1台です。${label}を全録すると、${label}の予約録画と視聴はできません。`;

/**
 * 台数が足りているときの文（緑）。全録する局がなければ、局を選択するよう案内する。
 *
 * @param plan チューナーの割り当ての計画
 * @returns 文
 */
export function planOkText(plan: TunerPlan): string {
  const channels = planChannelCount(plan);
  if (channels === 0) {
    return '全録する局がありません。局を選択すると、チューナーが足りるかをここで確認できます。';
  }
  // 1局のときは「すべて」と言わない
  return channels === 1
    ? '全録する局を録画できます。'
    : `全録する${channels}局をすべて録画できます。`;
}

/**
 * 全録用が余るときの文（橙）。予約・視聴用に変更すると何が増えるかを言う。
 *
 * @param spare 余っている全録用のチューナーの台数
 * @returns 文。余りがなければnull
 */
export function planSpareText(spare: number): string | null {
  return spare > 0
    ? `全録用のチューナーが${spare}台余っています。予約・視聴用に変更すると、予約録画と視聴ができる番組が増えます。`
    : null;
}

/**
 * 「全録」の項目：何局を何台で録画するか。同じ電波の局をまとめているときはそれを添え、足りないときは録画できる局の数を言う。
 *
 * @param plan チューナーの割り当ての計画
 * @returns 1行ずつの文
 */
export function planTimeshiftLines(plan: TunerPlan): string[] {
  const channels = planChannelCount(plan);
  if (channels === 0) return ['全録する局がありません。'];
  const used = plan.assignment.assignments.length;
  const recorded = plan.assignment.assignments.reduce((n, a) => n + a.mirakcServiceIds.length, 0);
  const lines = [
    recorded === channels
      ? `${channels}局を、チューナー${used}台で録画しています。`
      : `${channels}局のうち${recorded}局を録画できます（チューナー${used}台）。`,
  ];
  if (recorded > used) lines.push('同じ電波の局は1台でまとめて録画します。');
  return lines;
}

/**
 * 「予約録画と視聴」の項目：放送ごとに同時に何番組まで使えるか（1行ずつ。名詞句なので「。」は付けない）。
 * 地デジとBS・CSのどちらにも利用できるチューナーは両方の数に含め、合わせた上限を添える。1台もなければ、できないことを言う。
 *
 * @param plan チューナーの割り当ての計画
 * @returns 1行ずつの文
 */
export function planReserveLines(plan: TunerPlan): string[] {
  const { gr, bsCs, any } = plan.reserve;
  const total = gr + bsCs + any;
  const bandLine = (label: string, count: number) =>
    count === 0 ? `${label}：利用できるチューナーがありません` : `${label}：同時に${count}番組まで`;
  const lines = [bandLine('地デジ', gr + any), bandLine('BS・CS', bsCs + any)];
  if (total === 0) lines.push('予約・視聴用のチューナーがないため、予約録画と視聴はできません。');
  else if (any > 0) {
    lines.push(
      `どちらにも利用できるチューナーを含むため、同時に利用できるのは合わせて${total}番組までです。`,
    );
  }
  return lines;
}

/**
 * 使用していないチューナーがあるときの文。
 *
 * @param unused 使用していないチューナーの台数
 * @returns 文。なければnull
 */
export function planUnusedText(unused: number): string | null {
  return unused > 0 ? `使用していないチューナーが${unused}台あります。` : null;
}

/** 「詳しい設定」の中の、予約・視聴用に最低限残す台数 */
export const MIN_RESERVE_SUMMARY = '詳しい設定（予約録画と視聴のために確保する台数）';
export const MIN_RESERVE_TITLE = '予約録画と視聴のために確保する台数';
export const MIN_RESERVE_NOTE =
  '全録する局を増やしても、この台数は予約録画と視聴のために確保します。';

/**
 * 設定の変更の警告を、画面に出す文にする。
 *
 * @param warning 警告
 * @returns 文
 */
export function warningText(warning: RevisionWarning): string {
  switch (warning.kind) {
    case 'ring_resize':
      return `${warning.channelName}：DR（放送画質）で視聴できる日数を約${formatDays(warning.beforeDays)}から約${formatDays(warning.afterDays)}に変更するため、この局のまだ変換していない番組は削除されます。`;
    case 'detached':
      return `${warning.channelName}：全録を解除します。残っているDR（放送画質）は、期間が過ぎるまで再生でき、そのあと削除されます。${unconvertedText(warning.unconverted)}`;
    case 'ring_moved':
      return `${warning.channelName}：全録の録画先を変更するため、新しい録画先で録画し直しになります。これまでのDR（放送画質）は、期間が過ぎるまで再生でき、そのあと削除されます。`;
    case 'tuner_moved':
      return `${warning.channelName}：全録に使用するチューナーが変わります。`;
    case 'no_reserve_tuner':
      return `予約・視聴用のチューナーがなくなります。予約録画と視聴はできなくなります。${warning.guide ? '全録していない局の番組表は更新されなくなります。' : ''}${tunerReservationsText(warning.reservations)}`;
  }
}

/** 予約・視聴用が0台になる保存の確認の見出し。起きることを見出しにし、結果は項目に分ける */
export const NO_RESERVE_TITLE = '予約・視聴用のチューナーがなくなります';

/**
 * 予約・視聴用が0台になる保存の確認の項目。
 *
 * @param warning 警告。`guide`は全録していない局の番組表も更新されなくなるか、`reservations`は録画されなくなる予約の数
 * @returns 項目ごとの文
 */
export function noReserveItems(warning: { guide: boolean; reservations?: number }): string[] {
  const count = warning.reservations ?? 0;
  return [
    '予約録画と視聴ができなくなります。',
    ...(warning.guide ? ['全録していない局の番組表が更新されなくなります。'] : []),
    ...(count > 0
      ? [`予約が${count}件あります。${count === 1 ? 'この予約' : 'これらの予約'}は録画されません。`]
      : []),
  ];
}

/**
 * 保存の確認の見出し・項目・文。予約・視聴用が0台になるときは、それを見出しにして結果を項目に分け、
 * ほかの警告と反映の説明を文で続ける。
 *
 * @param warnings 警告
 * @param apply 反映の説明の文
 * @param title 予約・視聴用が0台にならないときの見出し
 * @param reservations 反映のあとに始まり録画されなくなる予約の数。省略すると警告の数
 * @returns 見出し`title`、項目`items`、文`lines`
 */
export function saveConfirmContent(
  warnings: readonly RevisionWarning[],
  apply: string,
  title: string,
  reservations?: number,
): { title: string; items: string[]; lines: string[] } {
  const noReserve = warnings.find((w) => w.kind === 'no_reserve_tuner');
  const others = warnings.filter((w) => w.kind !== 'no_reserve_tuner').map(warningText);
  return noReserve === undefined
    ? { title, items: [], lines: [...others, apply] }
    : {
        title: NO_RESERVE_TITLE,
        items: noReserveItems(
          reservations === undefined ? noReserve : { ...noReserve, reservations },
        ),
        lines: [...others, apply],
      };
}

/**
 * 予約・視聴用のチューナーが0台になるとき、すでにあるチューナーで録画する予約の数の文。
 *
 * @param count 予約の数
 * @returns 文。0件か分からないときは空文字列
 */
export function tunerReservationsText(count: number | undefined): string {
  if (count === undefined || count <= 0) return '';
  return `チューナーで録画する予約が${count}件あります。これらの予約は録画されません。`;
}

/**
 * 全録から外す局の、まだ変換していない番組の数の文。0本か分からないときは出さない。
 * 解除したあとは、DR（放送画質）が削除される期限が近い番組から、急いで変換する（`docs/design/retention.md §7.6`）。
 *
 * @param count まだ変換していない番組の数
 * @returns 文。0本か分からないときは空文字列
 */
export function unconvertedText(count: number | undefined): string {
  if (count === undefined || count <= 0) return '';
  return `まだ変換していない番組が${count}本あります。解除したあとは、期限が近い番組から優先して変換します。`;
}

/**
 * 日数の表示（「2日」「1.5日」）。
 *
 * @param days 日数
 * @returns 表示の文字
 */
export function formatDays(days: number): string {
  return `${Number.isInteger(days) ? days : days.toFixed(1)}日`;
}

/** 反映で全録が途切れる長さ（実測は37〜51秒。最大で数秒＋約80秒） */
export const OUTAGE_TEXT =
  '反映のあいだ、すべての局の全録と予約録画が途切れます。途切れる長さは数十秒から約85秒です。';

/**
 * 設定を今すぐ反映するときの確認の文。
 *
 * @param options 反映の条件
 * @param options.restartsTimeshift 全録が途切れるか
 * @returns 確認の文
 */
export function applyNowConfirmText(options: { restartsTimeshift: boolean }): string {
  return options.restartsTimeshift
    ? `設定を今すぐ反映します。${OUTAGE_TEXT}よろしいですか？`
    : '設定を今すぐ反映します。全録は途切れません（予約・視聴の設定のみが変わります）。よろしいですか？';
}

/**
 * 設定を指定の時刻に反映するときの確認の文。
 *
 * @param scheduledAt 反映の予定時刻
 * @returns 確認の文
 */
export function applyLaterConfirmText(scheduledAt: Date): string {
  return `設定を${formatStart(scheduledAt)}に反映します。その時刻に、すべての局の全録と予約録画が数十秒から約85秒途切れます。よろしいですか？`;
}

/**
 * 途切れる局の名前を並べる。6局以上は「ほかN局」にまとめる。
 *
 * @param names 局の名前
 * @returns 並べた文字列
 */
function stationNames(names: readonly string[]): string {
  return names.length <= 5
    ? names.join('、')
    : `${names.slice(0, 5).join('、')}ほか${names.length - 5}局`;
}

/**
 * チューナーごとの全録の、反映のときの説明（途切れる局だけを示す）。
 *
 * @param impact 反映の影響
 * @param when 説明の頭に付ける、いつの話かの句
 * @param overlap 反映の時刻に重なる予約録画。なければnull
 * @returns 説明の文
 */
function shardsOutage(impact: ApplyImpact, when: string, overlap: ReserveOverlap | null): string {
  const parts: string[] = [];
  if (impact.interrupted.length > 0) {
    parts.push(
      `${when}${stationNames(impact.interrupted)}の全録が、数秒から約85秒途切れます。ほかの局の全録は途切れません。`,
    );
  } else {
    parts.push('全録は途切れません。');
  }
  if (impact.restartsReserve && overlap !== null) {
    parts.push(reserveOverlapText(overlap));
  } else if (impact.restartsReserve && impact.reserveWindows === undefined) {
    // 予約の時間を調べられなかったときのみ。調べて重ならなければ、途切れる予約録画はない
    parts.push(
      `予約録画${impact.interrupted.length > 0 ? 'も' : 'が'}途切れます（予約・視聴の設定が変わるため）。`,
    );
  }
  if (impact.pendingTimeshift) parts.push('反映待ちの全録の設定も、あわせて反映します。');
  return parts.join('');
}

/** 保存の前に出す、すぐ反映するときの説明（`appliesImmediately`） */
export const APPLY_IMMEDIATE_NOTE =
  'この変更では録画は途切れないため、保存するとすぐに反映します（反映のタイミングは選択できません）。';

/**
 * 保存の前に出す、反映で途切れるものの説明（チューナーごとの全録）。
 *
 * @param impact 反映の影響
 * @returns 説明の文
 */
export function interruptedNoteText(impact: ApplyImpact): string {
  return `反映すると、${shardsOutage(impact, '', null)}`;
}

/** 反映の時刻を選択させずにすぐ反映するときの確認の文（`appliesImmediately`） */
export const APPLY_IMMEDIATE_TEXT =
  'この変更では録画は途切れないため、保存するとすぐに反映します。よろしいですか？';

/**
 * 反映の時刻に、予約・視聴用のmirakcで録る予約録画と重なるか（予約・視聴の設定が変わるときだけ。reserve-overlap.ts）。
 *
 * @param impact 反映の影響
 * @param at 反映の時刻
 * @returns 重なる予約録画。重ならなければnull
 */
function overlapAt(impact: ApplyImpact, at: Date): ReserveOverlap | null {
  if (!impact.restartsReserve || impact.reserveWindows === undefined) return null;
  return findReserveOverlap(impact.reserveWindows, at, new Date());
}

/**
 * 保存の確認の文。チューナーごとの全録なら途切れる局だけを示し、1つのmirakcで全録している環境なら、
 * すべての局が途切れることを示す。
 *
 * @param impact 反映の影響
 * @param mode 反映のタイミング。`now`は今すぐ、`maintenance`はメンテナンスの時刻
 * @param scheduledAt メンテナンスの反映の予定時刻。今すぐならnull
 * @returns 確認の文
 */
export function applyConfirmText(
  impact: ApplyImpact,
  mode: 'now' | 'maintenance',
  scheduledAt: Date | null,
): string {
  if (!impact.restartsTimeshift && !impact.restartsReserve) return NO_RESTART_TEXT;
  if (appliesImmediately(impact)) return APPLY_IMMEDIATE_TEXT;
  const later = mode === 'now' || scheduledAt === null ? null : scheduledAt;
  const overlap = overlapAt(impact, later ?? new Date());
  if (!impact.shards) {
    const base =
      later === null
        ? applyNowConfirmText({ restartsTimeshift: impact.restartsTimeshift })
        : applyLaterConfirmText(later);
    // 末尾の「よろしいですか？」の前に、重なる予約の文を入れる
    return overlap === null
      ? base
      : base.replace('よろしいですか？', `${reserveOverlapText(overlap)}よろしいですか？`);
  }
  return later === null
    ? shardsOutage(impact, '反映のあいだ、', overlap)
    : `設定を${formatStart(later)}に反映します。${shardsOutage(impact, 'その時刻に、', overlap)}`;
}

/**
 * 「保存と反映」の説明（1〜2文）。途切れる局と長さ、削除される番組は、保存の前の確認で伝える
 * （`docs/design/settings-rethink.md §2`）。
 *
 * @param shards チューナーごとの全録か
 * @param maintenanceTime メンテナンスの時刻（`HH:MM`）
 * @returns 説明の文
 */
export function applyLeadText(shards: boolean, maintenanceTime: string): string {
  return shards
    ? `保存すると、録画が途切れにくい${maintenanceTimeText(maintenanceTime)}に反映します。途切れない変更はすぐに反映し、途切れる局は保存の前に表示します。`
    : `保存すると、録画が途切れにくい${maintenanceTimeText(maintenanceTime)}に反映します。途切れる長さは保存の前に表示します。`;
}

/**
 * 反映のタイミングの「今すぐ」の選択肢の文字。
 *
 * @param shards チューナーごとの全録か
 * @returns 選択肢の文字
 */
export function applyNowOptionText(shards: boolean): string {
  return shards ? '今すぐ' : '今すぐ（数十秒、すべての局の録画が途切れます）';
}

export const NO_RESTART_TEXT =
  'この変更では全録の設定は変わらないため、すぐに反映され、録画は途切れません。';

/**
 * 設定を保存したあとの知らせ。
 *
 * @param options 保存の結果
 * @param options.scheduledAt 反映の予定時刻。すぐ反映するならnull
 * @param options.restarts 全録の反映（再起動）を開始したか
 * @returns 知らせの文
 */
export function savedText(options: { scheduledAt: Date | null; restarts: boolean }): string {
  if (options.scheduledAt === null) {
    return options.restarts
      ? '設定を保存し、反映を開始しました。反映が完了すると「全録の状態」に録画中と表示されます。'
      : '設定を保存しました。';
  }
  return `設定を保存しました。${formatStart(options.scheduledAt)}に反映します。`;
}

export const SAVE_FAILED_TEXT = '操作を完了できませんでした。もう一度お試しください。';

/**
 * 設定の反映の状態の表示名。
 *
 * @param status 反映の状態
 * @returns 表示名。未知の状態はその値のまま
 */
export function revisionStatusText(status: string): string {
  switch (status) {
    case 'pending':
      return '反映待ち';
    case 'applied':
      return '反映済み';
    case 'failed':
      return '反映に失敗しました';
    case 'superseded':
      return '取り消し（その後の保存で置き換えられました）';
    default:
      return status;
  }
}

/**
 * 設定の反映の対象の表示名。
 *
 * @param target 反映の対象（`mirakc_a`は全録）
 * @returns 表示名
 */
export function revisionTargetText(target: string): string {
  return target === 'mirakc_a' ? '全録' : '予約・視聴';
}

/**
 * DR（放送画質）で視聴できる日数の表示（「約2日」）。換算なので目安として出す。
 *
 * @param days 日数
 * @returns 表示の文字
 */
export function ringDaysText(days: number): string {
  return `約${formatDays(days)}`;
}

/**
 * 変換済みの保持期間の表示（「2週間」「1か月」など）。区切りのよい日数は週・月で表す。
 *
 * @param days 日数
 * @returns 表示の文字
 */
export function retentionDaysText(days: number): string {
  if (days % 7 === 0 && days >= 7 && days < 60) return `${days / 7}週間`;
  if (days === 30 || days === 31) return '1か月';
  if (days === 60 || days === 61) return '2か月';
  if (days === 90 || days === 91) return '3か月';
  return `${days}日`;
}

/** エンコーダーの種類ごとの表示名 */
export const ENCODER_LABELS: Record<string, string> = {
  auto: '自動',
  nvenc: 'NVIDIAのGPU',
  qsv: 'IntelのGPU',
  amf: 'AMDのGPU',
  software: 'ソフトウェア（GPUを使用しない）',
};

export const ENCODER_NOT_READY = '準備中';
/** このマシンのGPUなどが見つからず、選択できないエンコーダーのラベル */
export const ENCODER_UNAVAILABLE = 'このマシンでは使用できません';

export const ENCODE_STREAM_BACKEND_LABEL = '再生のための映像の変換に使用するエンコーダー';
export const ENCODE_STREAM_BACKEND_NOTE =
  '再生の開始時に、端末が再生できる形へ映像を変換するときに使用します。「自動」は、NVIDIAのGPU、IntelまたはAMDのGPUの順に、使用できるものを使用し、どれもなければGPUを使用しない方式にします。このマシンで使用できないGPUを選択したときは、GPUを使用しない方式にします。変更は、次に開始する再生から反映されます。';
export const ENCODER_NOT_READY_TEXT = 'このエンコーダーは準備中のため、まだ選択できません。';
export const ENCODER_UNAVAILABLE_TEXT =
  'このマシンでは、選択したエンコーダーを使用できません。別のエンコーダーを選択してください。';
export const ENCODE_SOFTWARE_NOTE =
  'ソフトウェアは、GPUを使用せずにCPUで変換します。GPUを使用するときよりも時間がかかるため、1日分の番組を処理しきれない場合があります。';
export const ENCODE_SOFTWARE_FALLBACK_LABEL = '変換の失敗が続いたときは、ソフトウェアで変換する';
export const ENCODE_SOFTWARE_FALLBACK_NOTE =
  'GPUでの変換が失敗し続けた番組のみ、最後の試行をソフトウェアで行います。時間はかかりますが、変換できないまま元の録画が削除されるのを防止できます。ソフトウェアでの変換への切り替えが続いたときは通知します。';

/**
 * 変換を行う時間帯の説明（時刻は日本時間）。日をまたぐときは「翌日」と書く。
 *
 * @param start 開始の時（0〜23）
 * @param end 終了の時（0〜23）
 * @returns 説明の文
 */
export function encodeWindowText(start: number, end: number): string {
  if (start === end) {
    return '開始と終了が同じ場合は、時間帯を指定しない設定になります（常に変換します）。';
  }
  const hours = end > start ? end - start : 24 - start + end;
  const endText = `${end > start ? '' : '翌日の'}${end}:00`;
  return `${start}:00から${endText}までの${hours}時間に変換します（日本時間）。`;
}

export const ENCODE_WINDOW_NOTE =
  '指定した時間帯以外は、変換を開始しません。ただし、DR（放送画質）がまもなく上書きされる番組と、残した番組は、時間帯に関係なく変換します。変換中の番組は、時間帯が終了しても最後まで変換します。';

/** マシンのカードの、CMの位置を同時に調べる数（`docs/design/cm-detection.md §4.22`の10） */
export const CM_DETECT_CONCURRENCY_LABEL = 'CM解析を同時に行う番組数';
export const CM_DETECT_CONCURRENCY_NOTE =
  '変換の順番待ちがなく、視聴のための変換を行っていないときのみ、この数までCM解析を同時に行います。それ以外のときは1本ずつ行います。解析中の番組は、条件が変わっても最後まで解析します。';

export const ENCODE_VIEWING_NOTE =
  '再生のために映像を変換している間は、同時に変換する数を、再生している本数分減らします（最少1本）。変換中の番組は停止せず、次の番組の変換の開始を遅らせます。';

/**
 * 1日分の番組を変換しきれるかの見積もりの文。
 *
 * @param input 見積もり
 * @param input.ok 1日分を1日以内に処理できるか
 * @param input.noWorker 変換に使用できるマシンがないか
 * @param input.contentHoursPerDay 1日に変換する番組の長さ（時間）
 * @param input.capacityHoursPerDay この設定で1日に変換できる長さ（時間）
 * @param input.estimated 変換の実測がなく、目安の速さで計算したか
 * @param input.windowed 変換する時間帯を決定しているマシンがあるか
 * @returns 見積もりの文
 */
export function encodeCapacityText(input: {
  /** 1日分を1日以内に処理できる */
  ok: boolean;
  /** 変換に使用できるマシンがない */
  noWorker: boolean;
  /** 1日に変換する番組の長さ（時間） */
  contentHoursPerDay: number;
  /** この設定で1日に変換できる長さ（時間） */
  capacityHoursPerDay: number;
  /** 変換の実測がなく、目安の速さで計算した */
  estimated: boolean;
  /** 変換する時間帯を決定しているワーカーがある */
  windowed?: boolean;
}): string {
  if (input.noWorker) {
    return '変換に使用できるマシンがありません。マシンが起動すると、ここに見積もりが表示されます。';
  }
  const basis = input.estimated
    ? '（変換の実測がないため、目安の速さで計算）'
    : '（直近の変換の速さで計算）';
  const amounts = `1日に変換する番組は約${Math.round(input.contentHoursPerDay)}時間分、この設定で1日に変換できるのは約${Math.round(input.capacityHoursPerDay)}時間分です${basis}。`;
  if (input.ok) return `1日分を1日以内に処理できます。${amounts}`;
  const spill =
    input.windowed === true
      ? '処理しきれない分は、DR（放送画質）がまもなく上書きされる番組から順に、時間帯に関係なく変換します。'
      : '';
  return `1日分を1日以内に処理しきれません。${amounts}変換を行う時間帯を拡大するか、同時に変換する数を増やしてください。${spill}`;
}

/**
 * ドロップとエラーの通知の説明（「最近の通知」の欄）。基準は1分あたりの件数。局ごとに1日1回、
 * 翌朝（日本時間の8時以降）に前の日の分をまとめて送る（`docs/design/retention.md §3`）。
 *
 * @param perMinute 基準にする1分あたりの件数
 * @param hour 送信を始める時（日本時間）
 * @returns 説明の文
 */
export function signalErrorNote(perMinute: number, hour: number): string {
  return `ドロップとエラーの通知は、合計が1分あたり${perMinute}以上になった番組がある局に、翌朝${hour}時以降、前の日の分を1回まとめて送信します。`;
}

export const WEBHOOK_SET_TEXT = 'Discordの通知先を設定しました。通知先の値は表示されません。';
export const WEBHOOK_CLEARED_TEXT = 'Discordの通知先を削除しました。通知は記録のみになります。';
export const WEBHOOK_INVALID_TEXT =
  'DiscordのWebhookのURLではありません。https://discord.com/api/webhooks/ で始まるURLを入力してください。';
export const WEBHOOK_TEST_SENT_TEXT =
  'テスト通知の送信を開始しました。しばらくしてDiscordで受信できれば、通知の設定は正しく行われています。';
export const WEBHOOK_TEST_NO_URL_TEXT =
  'Discordの通知先が設定されていないため、テスト通知を送信できません。';

export const PURGE_CONFIRM_ALL_TEXT =
  '全録を解除したすべての局のDR（放送画質）を今すぐ削除します。残っている番組は再生できなくなります。この操作は取り消しできません。よろしいですか？';
/**
 * 局のDR（放送画質）を今すぐ削除するときの確認の文。
 *
 * @param channelName 局の名前
 * @returns 確認の文
 */
export function purgeConfirmText(channelName: string): string {
  return `${channelName}のDR（放送画質）を今すぐ削除します。残っている番組は再生できなくなります。この操作は取り消しできません。よろしいですか？`;
}
export const PURGE_REQUESTED_TEXT =
  '削除を開始しました。完了すると、この一覧に表示されなくなります。';

/**
 * 全録を解除した局のDR（放送画質）を、変換・残す処理が済むまで削除できない理由。
 * `copy`は、DRのまま残す設定と、変換の代わりにDRを残す処理（保存先へのコピー）。
 *
 * @param waiting 待っている番組の数。変換待ち・変換中（`convert`）と、DRを残す準備中・処理中（`copy`）
 * @returns 理由の文。待っている番組がなければnull
 */
export function purgeWaitingText(waiting: { convert: number; copy: number }): string | null {
  const convert = `変換待ち・変換中の番組が${waiting.convert}本`;
  const copy = `DR（放送画質）を残す準備中・処理中の番組が${waiting.copy}本`;
  if (waiting.convert > 0 && waiting.copy > 0) {
    return `${convert}、${copy}あります。完了すると削除できます。`;
  }
  if (waiting.convert > 0) return `${convert}あります。変換が完了すると削除できます。`;
  if (waiting.copy > 0) return `${copy}あります。残す処理が完了すると削除できます。`;
  return null;
}

/**
 * 「再生と表示」の設定の題。画面の表示（通常／イマーシブ）は端末ごとで、目次から画面の表示が見つかるよう、題に「表示」を入れている。
 */
export const PLAYBACK_SETTINGS_TITLE = '再生と表示';
/**
 * 再生の設定の冒頭の文。再生の設定はユーザーごと（`docs/design/users.md §13`）で、右上のユーザーのメニュー（「個人設定」。`/user`）で変更する。
 * 画面の表示（通常／イマーシブ）は端末ごとで、そのカードが別に断る。
 *
 * @param name ユーザーの名前
 * @returns 文
 */
export const playbackSettingsLead = (name: string): string =>
  `この設定は、${name}さんの設定です。どの端末でも同じです。`;
export const CAPTION_FONT_TITLE = '字幕のフォント';
export const CAPTION_FONT_NOTE =
  '字幕の文字に使用するフォントを選択します。Windows TVのフォントを使用するときは、WindowsのFontsフォルダーにあるWTVGOTHIC-R.ttc、WTVGOTHIC-RB.ttc、WTVGOTHIC-S.ttcを選択して追加してください（3つまとめて選択できます）。追加したフォントは、このMiruneのすべての端末で利用できます。どのフォントを使用するかは人ごとに選択できます。天気などの記号は、選択したフォントに関係なく、同梱のフォントで表示します。';
export const CAPTION_FONT_NOT_INSTALLED_SUFFIX = '（追加されていません）';
export const CAPTION_FONT_SAVED_TEXT = '字幕のフォントを保存しました。';
export const CAPTION_FONT_TOO_MANY = '一度に追加できるファイルは3つまでです。';

/**
 * 字幕のフォントを追加したときの知らせ。
 *
 * @param kinds 追加したフォントの種類
 * @returns 知らせの文
 */
export function captionFontInstalledText(kinds: readonly CaptionFontKind[]): string {
  return `フォントを追加しました（${kinds.map((k) => CAPTION_FONT_INFO[k].label).join('、')}）。`;
}

/**
 * 字幕のフォントを削除したときの知らせ。
 *
 * @param kind 削除したフォントの種類
 * @returns 知らせの文
 */
export const captionFontRemovedText = (kind: CaptionFontKind): string =>
  `${CAPTION_FONT_INFO[kind].label}を削除しました。`;

/**
 * 字幕のフォントを追加できなかったときの文。
 *
 * @param reason APIの応答の`error`の値（`too_large`、`not_font`、`no_match`）
 * @returns 文。ほかの値は保存の失敗の文
 */
export function captionFontInstallFailedText(reason: string | undefined): string {
  if (reason === 'too_large') {
    return 'ファイルが大きすぎます。Windows TVのフォントのファイル（数MBほど）を選択してください。';
  }
  if (reason === 'not_font') {
    return 'フォントのファイルとして認識できませんでした。WTVGOTHIC-R.ttcなどのファイルを選択してください。';
  }
  if (reason === 'no_match') {
    return 'Windows TV丸ゴシック、太丸ゴシック、ゴシックのどれも含まれていません。WTVGOTHIC-R.ttc、WTVGOTHIC-RB.ttc、WTVGOTHIC-S.ttcのいずれかを選択してください。';
  }
  return SAVE_FAILED_TEXT;
}

export const RESOLUTION_SAVED_TEXT = '既定の解像度を保存しました。';
export const COMPATIBILITY_SAVED_TEXT =
  '互換性の設定を保存しました。次に開始する再生から反映されます。';
export const COMPATIBILITY_NOTE =
  'オンにすると、新しい形式の映像を再生できる端末でも、どの端末でも再生できる形式に変換して再生します。変換のため、再生の開始に少し時間がかかる場合があります。古い端末のように、新しい形式を再生できない端末向けの変換を確認するときに使用します。';

/** 「再生と表示」の「CMスキップ」（`docs/design/cm-detection.md §4.11`・`§4.16`） */
export const AUTO_SKIP_CM_TITLE = 'CMスキップ';
export const AUTO_SKIP_CM_NOTE =
  'オンにすると、再生がCMの区間に入ったときに、区間の終わりへ自動で移動します。対象は、CM解析が完了した番組のみです。スキップしたあとに表示される「戻る」で、CMの先頭へ戻ることができます。再生画面の操作部でも切り替えることができます。';
export const AUTO_SKIP_CM_SAVED_TEXT = 'CMを自動でスキップする設定を保存しました。';

/** 再生の設定の「字幕」（ユーザーごと。どの端末でも同じ） */
export const CAPTIONS_TITLE = '字幕';
export const CAPTIONS_NOTE = 'オンにすると、字幕のある番組で、再生の最初から字幕を表示します。';
export const CAPTIONS_LABEL = '字幕を表示する';
export const CAPTIONS_SAVED_TEXT = '字幕の設定を保存しました。';

/** 「再生と表示」の「データ放送」（`docs/design/playback.md §11.10`） */
export const DATA_BROADCAST_AUTO_TITLE = 'データ放送';
export const DATA_BROADCAST_AUTO_NOTE =
  'オンにすると、番組の中でデータ放送の画面が自動で表示される場面で、テレビと同じように表示します。再生の開始からデータ放送を読み込むため、回線が細いときは映像が途切れやすくなります。オフのときは、プレーヤーの「d」を選択したときのみ表示します。';
export const DATA_BROADCAST_AUTO_LABEL = 'データ放送を自動で表示する';
export const DATA_BROADCAST_AUTO_SAVED_TEXT = 'データ放送の設定を保存しました。';

/** 「再生と表示」の「シリーズの連続再生」（`docs/design/series-playthrough.md §8.4`） */
export const SERIES_PLAYTHROUGH_TITLE = 'シリーズの連続再生';
export const AUTO_NEXT_NOTE =
  '番組を最後まで再生したあと、同じシリーズの次の回を10秒後に開始します。';
export const SKIP_WATCHED_LABEL = '視聴済みの回をスキップする';
export const SKIP_WATCHED_NOTE = '次の回を選択するとき、視聴済みの回をスキップします。';

/**
 * 切り替えを保存したときの文。
 *
 * @param change どちらの設定を変更したか（`setting`）と、オンかオフか（`value`）
 * @returns 知らせの文
 */
export function seriesPlaythroughSavedText(change: {
  setting: 'autoNext' | 'skipWatched';
  value: boolean;
}): string {
  const label = change.setting === 'autoNext' ? AUTO_NEXT_LABEL : SKIP_WATCHED_LABEL;
  return `「${label}」を${change.value ? 'オン' : 'オフ'}にしました。`;
}

/** 「保存先と自動削除」の自動削除の説明（変換して残すとき） */
export const RETENTION_NOTE =
  '変換済みの番組は、局ごとの「変換済みの保持期間」を過ぎたら削除します。空き容量がしきい値を下回ったら、変換済みのある番組のDR（放送画質）のコピーを先に削除し、そのあとは画質によらず古い番組から削除します。残した番組は削除しません。';
/** 同じ説明の、DR（放送画質）のまま残すとき（docs/design/dr-store.md §5） */
export const RETENTION_NOTE_DR =
  'DR（放送画質）のまま残した番組は、局ごとの「番組の保持期間」を過ぎたら削除します。空き容量がしきい値を下回ったら、変換済みのある番組のDR（放送画質）のコピーを先に削除し、そのあとは変換済みとDR（放送画質）の別によらず古い番組から削除します。残した番組は削除しません。';

export const RETENTION_SAVED_TEXT =
  '保存しました。時刻の変更は、次に録画サーバーを再起動したあとに反映されます。';

/**
 * 全録を解除した局のDR（放送画質）が削除される時期の文。
 *
 * @param expiresAt 削除される日時。分からなければnull
 * @returns 文
 */
export function detachedExpiryText(expiresAt: Date | null): string {
  return expiresAt === null
    ? '期間が過ぎると削除されます。'
    : `${formatStart(expiresAt)}ごろに削除されます。`;
}

/** 「全録の設定」の3つの問い（`docs/design/settings-rethink.md §5`） */
export const STATIONS_TITLE = '全録する局';
export const STATIONS_LEAD = 'どの局を全録しますか。選択した局は24時間録画し続けます。';
export const RING_QUESTION_TITLE = 'DR（放送画質）で視聴できる日数';
export const RING_QUESTION_LEAD =
  '何日前の番組まで、さかのぼって視聴しますか。この日数のあいだは、すべての番組をDR（放送画質）で視聴できます。';
export const KEEP_QUESTION_TITLE = 'そのあとも残す番組';
export const KEEP_QUESTION_LEAD =
  'DR（放送画質）で視聴できる日数を過ぎた番組は削除されます。そのあとも視聴したい番組は、容量を抑えて変換し、残します。';
export const KEEP_HOURS_FIELD = '残す時間帯';
export const KEEP_PERIOD_FIELD = '変換済みの保持期間';
export const QUALITY_FIELD = '変換後の画質';
/** 「残す時間帯」の選択肢の表示名 */
export const HOURS_CHOICE_LABELS = {
  all: 'すべて',
  night: '夜（19時から翌1時）',
  custom: '自分で選択する',
} as const;
export const KEEP_PRESSED_NOTE = '「残す」を選択した番組は、期間を過ぎても削除されません。';

/** 「全録の設定」の問い「そのあとも残す番組」の、DR（放送画質）のまま残すときの文（`docs/design/dr-store.md` §8） */
export const KEEP_QUESTION_LEAD_DR =
  'DR（放送画質）で視聴できる日数を過ぎた番組は削除されます。そのあとも視聴したい番組は、DR（放送画質）のまま残します。';
export const KEEP_PERIOD_FIELD_DR = '番組の保持期間';
export const QUALITY_UNUSED_NOTE =
  'DR（放送画質）のまま残す設定のため、画質と変換の設定は使用しません。';

/** DR（放送画質）のまま残す間の、「変換」の画面の説明（`docs/design/dr-store.md` §16.4） */
export const ENCODING_UNUSED_TEXT =
  'DR（放送画質）のまま残す設定のため、番組の変換は行いません。視聴に使用するエンコーダーとCM解析の設定は使用します。';
/** DR（放送画質）のまま残す間の、ルールの「変換しない」の注記（D8） */
export const RULE_SKIP_UNUSED_NOTE =
  'DR（放送画質）のまま残す設定のため、「変換しない」は使用しません。番組は保持期間まで残ります。';

/** 「番組の残し方」の区画（`docs/design/dr-store.md` §8） */
export const STORE_MODE_TITLE = '番組の残し方';
/** 「番組の残し方」の選択肢の名前と説明 */
export const STORE_MODE_CHOICES = {
  convert: {
    label: '変換して残す',
    lead: '放送が終了するごとに、容量を抑えた映像に変換して残します。必要な容量は少なくなりますが、変換にGPUを使用します。',
  },
  dr: {
    label: 'DR（放送画質）のまま残す',
    lead: '変換せずに、放送のままの映像を残します。必要な容量は多くなりますが、変換の処理は行いません。視聴するときに、その都度変換して配信します。',
  },
} as const;
export const STORE_MODE_SAVED = '変更しました。これから放送が終了する番組に適用されます。';

/**
 * 「番組の残し方」の、両方の方式の必要な容量の文。
 *
 * @param convertNeed - 変換して残すときの必要な容量の文（「約10.0 TB」）
 * @param drNeed - DR（放送画質）のまま残すときの必要な容量の文
 * @returns 文
 */
export const storeModeNeedText = (convertNeed: string, drNeed: string): string =>
  `必要な容量の目安は、変換して残すとき${convertNeed}、DR（放送画質）のまま残すとき${drNeed}です。`;

/**
 * 「番組の残し方」を変えるときの確認の文。DR（放送画質）のまま残すに変えると、まだ始まっていない変換待ちは取り下げる
 * （変換中のものは最後まで行う。docs/design/dr-store.md §6）ので、その本数を言う。変換して残すに戻すと、
 * DR（放送画質）を残す処理を待っている番組は変換の対象に戻る（処理中のものは最後まで行い、変換しない）ので、その本数を言う。
 *
 * @param to - 変更後の方式
 * @param need - 変更後の方式の必要な容量の文（「約23.0 TB」）
 * @param free - 録画先と保存先の空き容量の文。保存先がなければnull
 * @param waiting - 変更で扱いが変わる、まだ始まっていない番組の数。DR（放送画質）のまま残すに変えるときは変換待ちの数、
 * 変換して残すに変えるときはDR（放送画質）を残す処理を待っている数
 * @returns 確認の文（1行ずつ）
 */
export function storeModeConfirmLines(
  to: 'convert' | 'dr',
  need: string,
  free: string | null,
  waiting: number,
): string[] {
  const label = `番組の残し方を「${STORE_MODE_CHOICES[to].label}」に変更します。`;
  const space = `必要な容量は${need}${free === null ? '' : `、空き容量は${free}`}です。`;
  return to === 'dr'
    ? [
        `${label}これから放送が終了する番組${waiting > 0 ? `と、変換待ちの番組${waiting}本` : ''}に適用されます。変換済みの番組はそのまま残ります。`,
        space,
        'よろしいですか？',
      ]
    : [
        `${label}これから放送が終了する番組${waiting > 0 ? `と、DR（放送画質）を残す処理が順番待ちの番組${waiting}本` : ''}に適用されます。`,
        'DR（放送画質）のまま残した番組と、残す処理中の番組は、変換せずにそのまま残ります。',
        space,
        'よろしいですか？',
      ];
}
export const HOURS_CUSTOM_NOTE = '残す時間帯は、局ごとに設定されています。';
export const HOURS_CUSTOM_LINK = '「残す時間帯」の画面で変更できます。';
export const DETAILS_TITLE = '詳しい設定';
export const DETAIL_PER_CHANNEL =
  '局ごとに変更する（DR（放送画質）で視聴できる日数、画質、変換済みの保持期間）';
/** 「詳しい設定」の行の見出しと補足 */
export const DETAIL_ROWS = {
  storages: { title: '録画先と保存先', sub: '全録の録画先、変換済みの番組の保存先' },
  encoding: { title: '変換', sub: '変換を行う時間帯、ジャンル別の変換の設定' },
} as const;
export const SAVE_BUTTON = '設定を保存';
export const UNDO_BUTTON = '変更を取り消す';
/**
 * 保存のボタンの下の文。すぐに反映する変更（録画が途切れない変更、または「今すぐ」を選択したとき）では、
 * 上の案内（`APPLY_IMMEDIATE_NOTE`）と食い違わないよう、メンテナンス時刻を言わない。
 *
 * @param maintenanceTime メンテナンスの時刻（`HH:MM`）
 * @param now すぐに反映するか
 * @returns 文
 */
export const saveBarNote = (maintenanceTime: string, now = false): string =>
  now
    ? '保存すると、すぐに反映します。'
    : `保存すると、録画が途切れにくい${maintenanceTimeText(maintenanceTime)}に反映します。`;

/**
 * 全録する局の数の文（「地デジ8局のうち8局を全録します。」）。局がなければ全録する局がないと言う。
 * 全体の数は、タブに並ぶ局の数（サブチャンネルは、全録しているもののみ数える）を渡す。
 *
 * @param label 放送の種類の表示名
 * @param total タブに並ぶ局の数
 * @param enabled 全録する局の数
 * @returns 文
 */
export function stationsCountText(label: string, total: number, enabled: number): string {
  return enabled === 0
    ? '全録する局がありません。'
    : `${label}${total}局のうち${enabled}局を全録します。`;
}
export const AUTO_ASSIGN_NOTE = 'チューナーは自動で割り当てます。';
/**
 * 全録する局を、あと何局選択できるか（用途が自動で、予約録画と視聴のためにチューナーを残すとき）。
 *
 * @param remaining あと選択できる局の数
 * @returns 文。0以下なら空文字列
 */
export const selectableText = (remaining: number): string =>
  remaining > 0 ? `あと${remaining}局選択できます。` : '';

/**
 * 用途を自動で決定するとき、全録する局を選択できる数の文（初期設定の手順4）：「あと2局選択できます。予約録画と視聴、番組表の更新のために、
 * チューナーを1台残しています。」。全録に使用できるチューナーをすべて使用しているときは、そのことを言う。
 *
 * @param decision 判定の結果。あと選択できる局の数（`remaining`）と、残すチューナーの台数（`keep`）
 * @returns 文
 */
export function autoLimitText(decision: { remaining: number; keep: number }): string {
  const keep = decision.keep > 0 ? reserveKeepText(decision.keep) : '';
  if (decision.remaining > 0) return `${selectableText(decision.remaining)}${keep}`;
  return decision.keep > 0 ? keep : '全録に使用できるチューナーをすべて使用しています。';
}

/** 「変換」の設定の「データ放送を残す」（`docs/design/data-broadcast-setting.md`） */
export const DATA_BROADCAST_TITLE = 'データ放送を残す';
export const DATA_BROADCAST_NOTE =
  'オフにすると、これから変換する番組からデータ放送を除外します。番組によっては、変換済みの容量を大幅に削減できます。DR（放送画質）には影響しません。変換済みの番組は、そのままです。';
export const DATA_BROADCAST_ON_DONE_TEXT =
  'オンにしました。これから変換する番組にデータ放送を残します。';
export const DATA_BROADCAST_OFF_DONE_TEXT =
  'オフにしました。これから変換する番組からデータ放送を除外します。';

/** 個人設定の「おすすめ」（`docs/design/recommendations.md §14.3`の10） */
export const RECOMMEND_SETTINGS_TITLE = 'おすすめ';
export const HIDE_ROUTINE_LABEL = '毎日のニュースと通販の番組を表示しない';
export const HIDE_ROUTINE_NOTE =
  '定時のニュース・天気・交通情報、15分未満のニュース、ショッピング・通販の番組を、おすすめとよく視聴するシリーズに表示しません。特集や経済のニュース番組は表示します。';
/**
 * 「毎日のニュースと通販の番組を表示しない」を保存したときの知らせ。
 *
 * @param value オンにしたか
 * @returns 知らせの文
 */
export const hideRoutineSavedText = (value: boolean): string =>
  `「${HIDE_ROUTINE_LABEL}」を${value ? 'オン' : 'オフ'}にしました。`;

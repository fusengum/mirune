/**
 * 設定画面「処理の状況」の変換の区画の文言と、待機している理由の判定（副作用のない関数）。
 *
 * 画面の題と、CMスキップ・残した番組のDR（放送画質）の区画の文言はprocessing-status-messages.tsにある。
 * 画面の言葉は docs/design/ui-wording.md に従う。単体テストはconvert-status-messages.test.ts。
 *
 * @module
 */

import { isWithinWindow } from '@mirune/shared/domain';
import type { ConvertMachine, ConvertStage } from './convert-status';
import { formatStart } from './format';

export const CONVERTING_TITLE = '変換中の番組';
export const CONVERTING_EMPTY = '現在、変換中の番組はありません。';

export const QUEUE_TITLE = '変換待ちの番組';
export const QUEUE_EMPTY = '変換待ちの番組はありません。';
export const URGENT_LABEL = '急ぎ';
export const URGENT_NOTE =
  '「急ぎ」は、DR（放送画質）がまもなく上書きされる番組と、残した番組です。先に変換し、変換を行う時間帯以外でも変換します。';

export const RECENT_TITLE = '最近完了した変換';
export const RECENT_EMPTY = '完了した変換はまだありません。';

export const FAILED_TITLE = '変換に失敗した番組';
export const FAILED_NONE = '変換に失敗した番組はありません。';
export const FAILED_LINK_LABEL = '全録の状態を開く';

export const SUMMARY_CONVERTING = '変換中';
export const SUMMARY_QUEUED = '変換待ち';
export const SUMMARY_FAILED = '変換に失敗';

/** 変換の段階ごとの表示。 */
export const stageLabels: Record<ConvertStage, string> = {
  extracting: '録画データの取り出し中',
  encoding: '映像の変換中',
  verifying: '変換した映像の確認中',
};

/** 変換の段階。進み具合の割合が分からない間（変換の始まりなど）の案内 */
export const ENCODING_STARTING = '変換の準備中';

/** 録画データの取り出しが済み、元の映像を確認している間（取り出しの割合が100のまま） */
export const SOURCE_CHECKING = '録画データの確認中';

/** 暗号のまま録られた録画を、B-CASカードで解き直している間（docs/design/ui-wording.md） */
export const REDECODING = '暗号の解除を再実行中';

/** 取り出しが済んだ（元の映像の確認に入った）ことを示す割合。encoderが切り出しの完了で1回送る */
export const EXTRACT_DONE_PERCENT = 100;

/**
 * 取り出しが済み、元の映像を確認している間か判定する。バーは満ちた状態で、割合と残りの目安は出さない。
 *
 * @param stage 変換の段階
 * @param percent 進み具合（%）。分からなければnull
 * @returns 確認している間はtrue
 */
export function isCheckingSource(stage: ConvertStage, percent: number | null): boolean {
  return stage === 'extracting' && percent !== null && percent >= EXTRACT_DONE_PERCENT;
}

/**
 * 変換中の番組の段階の文を作る。確認の間（取り出しが済んだあと）は専用の文にする。
 *
 * @param stage 変換の段階
 * @param percent 進み具合（%）。分からなければnull
 * @param redecoding 暗号の解除をやり直しているか
 * @returns 段階の文
 */
export function stageText(stage: ConvertStage, percent: number | null, redecoding = false): string {
  if (isCheckingSource(stage, percent)) return SOURCE_CHECKING;
  if (redecoding) return REDECODING;
  if (stage === 'encoding' && percent === null) return ENCODING_STARTING;
  return stageLabels[stage];
}

/**
 * 本数の表示を作る。
 *
 * @param count 本数
 * @returns `3本`の形の文
 */
export function countText(count: number): string {
  return `${count}本`;
}

/**
 * 進み具合の割合を表示する形にする（`35 %`）。
 *
 * @param percent 進み具合（%）。分からなければnull
 * @returns 割合の文字列。分からなければnull
 */
export function percentText(percent: number | null): string | null {
  return percent === null ? null : `${Math.floor(percent)} %`;
}

/**
 * 残りの目安を作る（`あと約12分`、`あと約1時間5分`）。1分に満たなければ「まもなく完了」にする。
 *
 * @param etaSec 残りの秒数。分からなければnull
 * @returns 目安の文字列。分からなければnull
 */
export function etaText(etaSec: number | null): string | null {
  if (etaSec === null) return null;
  if (etaSec < 60) return 'まもなく完了';
  const minutes = Math.round(etaSec / 60);
  if (minutes < 60) return `あと約${minutes}分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `あと約${hours}時間` : `あと約${hours}時間${rest}分`;
}

/**
 * 変換にかかった時間を作る（`12分`、`1時間5分`）。1分に満たなければ「1分未満」にする。
 *
 * @param totalSeconds かかった秒数。分からなければnull
 * @returns 時間の文字列。分からなければnull
 */
export function tookText(totalSeconds: number | null): string | null {
  if (totalSeconds === null) return null;
  if (totalSeconds < 60) return '1分未満';
  const minutes = Math.round(totalSeconds / 60);
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}時間` : `${hours}時間${rest}分`;
}

/**
 * 完了した変換の1行を作る。所要時間があれば添える。
 *
 * @param finishedAt 完了の日時の表示
 * @param took 所要時間の表示。分からなければnull
 * @returns 1行の文
 */
export function finishedText(finishedAt: string, took: string | null): string {
  return took === null ? `${finishedAt}に完了` : `${finishedAt}に完了（所要${took}）`;
}

/**
 * 表示しきれない変換待ちの本数を知らせる文を作る。
 *
 * @param rest 表示していない本数
 * @returns 知らせの文
 */
export function moreQueuedText(rest: number): string {
  return `ほか${rest}本が変換待ちです。`;
}

/**
 * 変換に失敗した番組があることを知らせる文を作る。
 *
 * @param count 失敗した番組の本数
 * @returns 知らせの文
 */
export function failedText(count: number): string {
  return `変換に失敗した番組が${count}本あります。「全録の状態」で内容を確認し、変換を再実行できます。`;
}

/** 変換待ちの番組がいま始まらない理由。 */
export type WaitingReason =
  | { kind: 'no-machine' }
  | { kind: 'machine-down' }
  | { kind: 'outside-window'; windows: string[]; nextStartHour: number }
  | { kind: 'full'; concurrency: number }
  | null;

/**
 * 時の表示を作る。
 *
 * @param hour 0〜24の時
 * @returns `9:00`の形の文字列
 */
export const hourText = (hour: number): string => `${hour}:00`;

/**
 * すべてのマシンが変換を行う時間帯以外のときの、時間帯の表記（重なりを除く）と、次に時間帯が始まる時刻（始まるまでが最も短いマシンの開始時刻）を求める。
 *
 * @param machines 時間帯を持つ（すべて時間帯以外の）マシン。1台以上
 * @param hour 現在の時（日本時間）
 * @returns 時間帯の表記の配列と、次に始まる時
 */
export function outsideWindowOf(
  machines: readonly Pick<ConvertMachine, 'windowStart' | 'windowEnd'>[],
  hour: number,
): { windows: string[]; nextStartHour: number } {
  const windows = [
    ...new Set(
      machines.flatMap((m) =>
        m.windowStart === null || m.windowEnd === null
          ? []
          : [`${hourText(m.windowStart)}〜${hourText(m.windowEnd)}`],
      ),
    ),
  ];
  const starts = machines.flatMap((m) => (m.windowStart === null ? [] : [m.windowStart]));
  const nextStartHour = starts.reduce(
    (best, start) => ((start - hour + 24) % 24 < (best - hour + 24) % 24 ? start : best),
    starts[0] ?? hour,
  );
  return { windows, nextStartHour };
}

/**
 * 変換待ちの番組が、いま始まらない理由を決める。変換待ちがなければnull。
 * 優先順：変換マシンがない／止まっている → 変換を行う時間帯以外 → 同時に変換できる数に達している。
 * 視聴のための映像の変換で同時数を減らしているかは、この画面では分からないので判定しない。
 *
 * @param input 変換待ちの本数、変換中の本数、変換マシン、現在の時
 * @returns 理由。待っていない（始まる見込みの）ときはnull
 */
export function waitingReason(input: {
  queuedCount: number;
  activeCount: number;
  machines: readonly ConvertMachine[];
  hour: number;
}): WaitingReason {
  const { queuedCount, activeCount, machines, hour } = input;
  if (queuedCount === 0) return null;
  if (machines.length === 0) return { kind: 'no-machine' };
  const alive = machines.filter((m) => m.available);
  if (alive.length === 0) return { kind: 'machine-down' };

  const open = alive.filter((m) => isWithinWindow(hour, m.windowStart, m.windowEnd));
  if (open.length === 0) return { kind: 'outside-window', ...outsideWindowOf(alive, hour) };

  const concurrency = open.reduce((sum, m) => sum + m.concurrency, 0);
  if (activeCount >= concurrency) return { kind: 'full', concurrency };
  return null;
}

/**
 * 待機している理由の文を作る。
 *
 * @param reason 待機している理由
 * @returns 理由の文
 */
export function waitingText(reason: Exclude<WaitingReason, null>): string {
  switch (reason.kind) {
    case 'no-machine':
      return '変換を行うマシンが登録されていません。変換待ちの番組は、マシンが登録されると変換されます。';
    case 'machine-down':
      return '変換を行うマシンが応答していません。変換待ちの番組は、マシンが応答すると変換されます。';
    case 'outside-window': {
      const range = reason.windows.length === 1 ? `（${reason.windows[0]}）` : '';
      return `変換を行う時間帯${range}以外のため、変換待ちの番組は待機中です。次は${hourText(reason.nextStartHour)}から変換を開始します。`;
    }
    case 'full':
      return `同時に変換できる数（${reason.concurrency}本）に達しているため、残りの番組は待機中です。`;
  }
}

/**
 * 待機している理由の見せ方を決める。
 *
 * @param reason 待機している理由
 * @returns 利用者の対応が要るとき`warn`、待てば解消するとき`plain`
 */
export function waitingTone(reason: Exclude<WaitingReason, null>): 'warn' | 'plain' {
  return reason.kind === 'no-machine' || reason.kind === 'machine-down' ? 'warn' : 'plain';
}

/* 変換の取り消しと、取り消した変換を始め直す */

export const CONVERT_CANCEL_LABEL = '変換を取り消す';
export const CONVERT_CANCEL_BUSY_LABEL = '取り消し中';
export const CONVERT_CANCEL_DIALOG_TITLE = '変換の取り消し';
export const CONVERT_CANCEL_CONFIRM_LABEL = '取り消す';
export const CONVERT_CANCEL_ABORT_LABEL = 'やめる';
export const CONVERT_CANCEL_DONE_TEXT = '変換を取り消しました。';
export const CONVERT_CANCEL_ALREADY_TEXT = 'この番組の変換はすでに取り消されています。';
export const CONVERT_CANCEL_NOT_CANCELLABLE_TEXT =
  'この番組は変換待ちでも変換中でもないため（変換が完了しているなど）、取り消しできません。';
export const CONVERT_CANCEL_FAILED_TEXT = '操作を完了できませんでした。もう一度お試しください。';

/** DR（放送画質）が上書きされる見込みがこれより近いときは、取り消しの確認で知らせる */
export const OVERWRITE_WARN_HOURS = 24;

/**
 * 取り消しの確認の文を1行ずつ作る。取り消しても、DR（放送画質）が残っているあいだは変換を開始できる。
 * DRがまもなく上書きされる番組は、取り消したままだと再生できなくなるので知らせる。残した番組は設定が変わらないことを添える。
 *
 * @param input 番組名、DR（放送画質）が上書きされる見込みの日時（`overwriteAt`。分からなければnull）、残した番組か、現在の日時
 * @returns 確認の文の配列
 */
export function cancelConfirmLines(input: {
  programName: string;
  overwriteAt: Date | null;
  kept: boolean;
  now: Date;
}): string[] {
  const lines = [
    `「${input.programName}」の変換を取り消します。DR（放送画質）が残っているあいだは、あとから変換を開始できます。`,
  ];
  const { overwriteAt } = input;
  if (
    overwriteAt !== null &&
    overwriteAt.getTime() - input.now.getTime() < OVERWRITE_WARN_HOURS * 3_600_000
  ) {
    lines.push(
      `この番組のDR（放送画質）は${formatStart(overwriteAt)}ごろに上書きされる見込みです。それまでに変換を開始しない場合は、再生できなくなります。`,
    );
  }
  if (input.kept) {
    lines.push('残した番組のため、変換を取り消しても「残す」の設定は変わりません。');
  }
  return lines;
}

export const CANCELLED_TITLE = '取り消した変換';
export const CANCELLED_NOTE =
  '取り消した変換です。DR（放送画質）が残っているあいだは、変換を開始できます。DR（放送画質）が上書きされた番組は、変換できないため表示しません。';
export const CONVERT_RESTART_LABEL = '変換を開始する';
export const CONVERT_RESTART_BUSY_LABEL = '受付中';
export const CONVERT_RESTART_STARTED_TEXT =
  '変換待ちに追加しました。順番が来ると変換を開始します。';
export const CONVERT_RESTART_ALREADY_TEXT = 'この番組はすでに変換待ちか変換中です。';
export const CONVERT_RESTART_GONE_TEXT =
  'DR（放送画質）がすでに上書きされているため、変換を開始できません。';
export const CONVERT_RESTART_NOT_CANCELLED_TEXT = 'この番組は変換を取り消した状態ではありません。';
export const CONVERT_RESTART_FAILED_TEXT =
  '変換を開始する操作を受け付けることができませんでした。しばらくしてから、もう一度お試しください。';

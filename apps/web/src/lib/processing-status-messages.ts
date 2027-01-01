/**
 * 設定画面「処理の状況」の文言と、待機している理由の判定。
 *
 * 画面の題、区画の見出し、CMスキップと残した番組のDR（放送画質）の区画の文言を含む（副作用のない関数）。
 * 変換の区画の文言はconvert-status-messages.ts。
 * 画面の言葉は`docs/design/ui-wording.md`に従う（番組に対しては「CM解析」、ロゴに対しては「ロゴの解析」。状態は「解析中」「順番待ち」のように名詞の形）。
 * 単体テストはprocessing-status-messages.test.ts。
 *
 * @see docs/design/settings.md §12
 * @see docs/design/ui-wording.md
 * @module
 */

import { isWithinWindow } from '@mirune/shared/domain';
import type { CmFailureReason, CmMachine } from './cm-status';
import { hourText, outsideWindowOf } from './convert-status-messages';

export const PROCESSING_STATUS_TITLE = '処理の状況';

export const PROCESSING_STATUS_LEAD =
  '番組の放送が終了したあとに行う、変換やCM解析などの現在の状況です。画面は数秒おきに自動で更新されます。処理はMiruneが自動で行うため、この画面を開いていなくても進みます。';

export const CONVERT_GROUP_TITLE = '変換';
export const CM_GROUP_TITLE = 'CMスキップ';
export const KEEP_COPY_GROUP_TITLE = '残した番組のDR（放送画質）';

/* ---- CMスキップ ---- */

export const CM_UNUSED_TEXT = 'CMスキップを使用すると、ここにCM解析の状況が表示されます。';
export const CM_QUEUE_UNREADABLE_TEXT =
  '処理の状況の読み込みに失敗したため、CM解析中の番組とロゴの解析の進み具合を表示できません。しばらくしてから、もう一度開いてください。';

export const CM_SUMMARY_DETECTING = '解析中';
export const CM_SUMMARY_WAITING = '解析待ち';
export const CM_SUMMARY_FAILED = 'CMの位置が不明（直近7日）';

export const CM_SKIP_LINK_LABEL = 'CMスキップを開く';

/**
 * ロゴが合わなくなった疑いのある局の注意（全録の状態の画面と同じ文）。
 *
 * @param names 疑いのある局の名前
 * @returns 注意の文
 */
export function cmMismatchText(names: readonly string[]): string {
  return `${names.join('、')}の透かしロゴが一致していない可能性があります。局がロゴを変更した場合は、設定の「CMスキップ」で作成し直してください。`;
}

export const LOGO_TITLE = 'ロゴの解析';
export const LOGO_EMPTY = '現在、解析中のロゴはありません。';
export const LOGO_DETAIL_LABEL = '詳細を表示';

/**
 * ロゴを作るジョブの段階の文。
 *
 * @param work ジョブの種類（`kind`）、段階（`stage`）、確認中の録画の番号（`recording`）と録画の本数（`recordings`）
 * @returns 段階の文
 */
export function logoStageText(work: {
  kind: string;
  stage: string | null;
  recording: number | null;
  recordings: number | null;
}): string {
  switch (work.kind) {
    case 'logo-frames':
      return 'ロゴ候補の場面の準備中';
    case 'logo-scan':
      return work.stage === 'all-frames'
        ? 'ロゴの解析中（すべての場面で再解析中）'
        : 'ロゴの解析中';
    case 'logo-check':
      return work.recording !== null && work.recordings !== null
        ? `ほかの録画で確認中（録画${work.recording}本目／${work.recordings}本）`
        : 'ほかの録画で確認中';
    default:
      return 'ロゴのデータの作成中';
  }
}

/**
 * 解析の、利用できた場面の数（解析のときのみ）。
 *
 * @param uniform 利用できた場面の数
 * @param scenes 解析した場面の数
 * @returns 表示の文。どちらかが不明ならnull
 */
export function logoScenesText(uniform: number | null, scenes: number | null): string | null {
  return uniform === null || scenes === null
    ? null
    : `利用できた場面：${uniform}枚（解析した場面：${scenes}枚）`;
}

/**
 * ロゴの解析の順番待ちの文。
 *
 * @param waiting 順番待ちの局の数
 * @param active 解析中の局の数
 * @returns 文。順番待ちがなければnull
 */
export function logoWaitingText(waiting: number, active: number): string | null {
  if (waiting === 0) return null;
  return active > 0
    ? `ほかに${waiting}局のロゴが、解析の順番待ちです。`
    : `${waiting}局のロゴが、解析の順番待ちです。`;
}

export const DETECT_TITLE = 'CM解析中の番組';
export const DETECT_EMPTY = '現在、CM解析中の番組はありません。';
export const DETECT_UNNAMED = '番組情報のない録画';
export const DETECT_NOTE =
  'ロゴのデータを作成した局の、残す時間帯の番組をCM解析します。変換と視聴を優先するため、空いているときに解析します。変換の順番待ちがなく、視聴のための変換を行っていないときは、マシンごとに設定した数までCM解析を同時に行います。';

/** 番組ごとにCMの位置を調べる手順（encoderの`job.progress`の`stage`。cm-detect.tsとadapters/cm/pipeline.ts） */
export const CM_DETECT_STAGES = ['extract', 'index', 'chapter', 'logo', 'structure'] as const;

/** CMの位置を調べる手順ごとの表示の文 */
const detectStageLabels: Record<(typeof CM_DETECT_STAGES)[number], string> = {
  extract: '録画データの取り出し中',
  index: '録画データの確認中',
  chapter: '音声と場面の切れ目の解析中',
  logo: '透かしロゴが映っている部分の解析中',
  structure: 'CMの区間の判定中',
};

/**
 * 手順の名前かを判定する。
 *
 * @param stage 手順の名前
 * @returns `CM_DETECT_STAGES`のどれかならtrue
 */
const isDetectStage = (stage: string): stage is (typeof CM_DETECT_STAGES)[number] =>
  (CM_DETECT_STAGES as readonly string[]).includes(stage);

/**
 * CM解析の手順の何番目かと、その文。
 *
 * @param stage 手順の名前。まだ届いていなければnull
 * @returns 何番目か（`index`、1始まり。まだ届いていない・知らない段階は0）、手順の数（`total`）、その文（`text`）
 */
export function detectStep(stage: string | null): { index: number; total: number; text: string } {
  const total = CM_DETECT_STAGES.length;
  if (stage === null) return { index: 0, total, text: 'CM解析の準備中' };
  if (!isDetectStage(stage)) return { index: 0, total, text: 'CM解析中' };
  return { index: CM_DETECT_STAGES.indexOf(stage) + 1, total, text: detectStageLabels[stage] };
}

/**
 * 手順の番号の表示（例：`手順2／5`）。
 *
 * @param index 何番目か
 * @param total 手順の数
 * @returns 表示の文
 */
export const stepText = (index: number, total: number): string => `手順${index}／${total}`;

/**
 * CM解析の順番待ちの文。
 *
 * @param waiting 順番待ちの番組の数
 * @param active 解析中の番組の数
 * @returns 文
 */
export function detectWaitingText(waiting: number, active: number): string {
  if (waiting === 0) return 'CM解析の順番待ちの番組はありません。';
  return active > 0
    ? `ほかに${waiting}本の番組が、CM解析の順番待ちです。`
    : `${waiting}本の番組が、CM解析の順番待ちです。`;
}

export const FAILED_TITLE = 'CMの位置を特定できなかった番組';
export const FAILED_NOTE =
  '最近7日間に、CM解析を完了できなかった番組や、解析の結果を使用しなかった番組です。これらの番組では、再生中に「スキップ」が表示されません。';
export const FAILED_NONE = '最近7日間に、CMの位置を特定できなかった番組はありません。';

/** CMの位置を特定できなかった理由ごとの表示の文 */
export const cmFailureReasonLabels: Record<CmFailureReason, string> = {
  failed: '解析の途中でエラーが発生しました',
  logo_absent: '透かしロゴがほとんど映っていませんでした',
  implausible: 'CMと判定した部分が長すぎるため、結果を使用しませんでした',
  size_mismatch: '録画の映像の解像度が、ロゴのデータと異なりました',
  overwritten: 'CM解析の前に、DR（放送画質）が上書きされました',
  copy_unreadable: '残したDR（放送画質）のコピーの読み込みに失敗しました',
};

/**
 * 一覧に載せきれなかった、CMの位置を特定できなかった番組の数の文。
 *
 * @param rest 載せきれなかった番組の数
 * @returns 文
 */
export function moreFailuresText(rest: number): string {
  return `ほか${rest}本の番組でも、CMの位置を特定できませんでした。`;
}

/* ---- 待機の理由 ---- */

/** CM解析（またはロゴの解析）が待機している理由。待機していなければnull */
export type CmWaitingReason =
  | { kind: 'no-machine' }
  | { kind: 'machine-down' }
  | { kind: 'draining' }
  | { kind: 'urgent' }
  | { kind: 'cm-logo' }
  | { kind: 'viewing' }
  | { kind: 'outside-window'; windows: string[]; nextStartHour: number }
  | { kind: 'at-limit'; limit: number }
  | { kind: 'after-convert' }
  | null;

/** CM解析が始められるかの判定の材料。encoderの判定と同じ値 */
export interface CmGateInput {
  /** Miruneの更新の準備中で、新しい処理を始めない */
  draining: boolean;
  /** 急ぎ（DRがまもなく上書きされる）の変換の待ちの数 */
  urgentWaiting: number;
  /** ロゴの解析を行っている */
  cmLogoBusy: boolean;
  /** マシン（workers.name）ごとの、視聴のために動いているトランスコードの数 */
  transcodes: Record<string, number>;
  /**
   * マシンごとの、いま新しい番組を受け付けている数（調べている数は引かない。止める理由と時間帯の外は0）。
   * ないマシンは1本とみなす（`docs/design/cm-detection.md §4.22`の7・9）
   */
  slots?: Record<string, number>;
  /** 変換の実行中と順番待ちの数 */
  convertPending?: number;
}

/**
 * CMの位置を調べる番組が待っているのに、始まらない理由。
 *
 * encoderの判定（apps/worker/src/roles/encoder/cm-detect-gate.ts）と同じ材料で、画面に出す1つを選ぶ：
 * マシンがない／応答していない → 更新の準備 → 急ぎの変換の待ち → ロゴの解析 → すべてのマシンが時間帯以外 →
 * 視聴のための変換 → 同時に調べる数に達している → 変換が終わるのを待っている（同じ番組の変換が残す録画データを
 * 使用するため。`docs/design/cm-detection.md §4.22`の8）。DRの上書きが近い番組は時間帯以外でも調べるが、ここでは区別しない。
 *
 * @param input 判定の材料
 * @param input.waiting CM解析の順番待ちの番組の数
 * @param input.active CM解析中の番組の数
 * @param input.machines 変換を行うマシン
 * @param input.gate 判定の材料。読めなければnull
 * @param input.hour 現在の時（0〜23）
 * @returns 待機の理由。待ちがない・読めないときはnull
 */
export function cmDetectWaitingReason(input: {
  waiting: number;
  active: number;
  machines: readonly CmMachine[];
  gate: CmGateInput | null;
  hour: number;
}): CmWaitingReason {
  const { waiting, active, machines, gate, hour } = input;
  if (waiting === 0) return null;
  if (machines.length === 0) return { kind: 'no-machine' };
  const alive = machines.filter((m) => m.available);
  if (alive.length === 0) return { kind: 'machine-down' };
  if (gate === null) return null;
  if (gate.draining) return { kind: 'draining' };
  if (gate.urgentWaiting > 0) return { kind: 'urgent' };
  if (gate.cmLogoBusy) return { kind: 'cm-logo' };

  const inWindow = alive.filter((m) => isWithinWindow(hour, m.windowStart, m.windowEnd));
  if (inWindow.length === 0) return { kind: 'outside-window', ...outsideWindowOf(alive, hour) };
  const free = inWindow.filter((m) => (gate.transcodes[m.name] ?? 0) === 0);
  if (free.length === 0) return { kind: 'viewing' };
  // 同時に調べてよい数は、変換の順番待ちがなく視聴がないときだけマシンの上限まで（encoderが書く）
  const limit = free.reduce((sum, m) => sum + Math.max(1, gate.slots?.[m.name] ?? 1), 0);
  if (active >= limit) return { kind: 'at-limit', limit };
  if ((gate.convertPending ?? 0) > 0) return { kind: 'after-convert' };
  return null;
}

/**
 * ロゴの解析が待っているのに始まらない理由（解析は時間帯に関係なく行い、急ぎの変換と更新の準備のみ待つ）。
 *
 * @param input 判定の材料
 * @param input.waiting ロゴの解析の順番待ちの局の数
 * @param input.active ロゴを解析中の局の数
 * @param input.machines 変換を行うマシン
 * @param input.gate 判定の材料。読めなければnull
 * @returns 待機の理由。待ちがない・解析中・読めないときはnull
 */
export function cmLogoWaitingReason(input: {
  waiting: number;
  active: number;
  machines: readonly CmMachine[];
  gate: CmGateInput | null;
}): CmWaitingReason {
  const { waiting, active, machines, gate } = input;
  if (waiting === 0 || active > 0) return null;
  if (machines.length === 0) return { kind: 'no-machine' };
  if (!machines.some((m) => m.available)) return { kind: 'machine-down' };
  if (gate === null) return null;
  if (gate.draining) return { kind: 'draining' };
  if (gate.urgentWaiting > 0) return { kind: 'urgent' };
  return null;
}

/**
 * 待機の理由の文。
 *
 * @param reason 待機の理由
 * @param what 待っているもの。`detect`はCMの位置を調べる番組、`logo`はロゴの解析
 * @returns 理由の文
 */
export function cmWaitingText(
  reason: Exclude<CmWaitingReason, null>,
  what: 'detect' | 'logo',
): string {
  const subject = what === 'detect' ? 'CM解析' : 'ロゴの解析';
  switch (reason.kind) {
    case 'no-machine':
      return `CMスキップに必要なプログラムを持つマシンがないため、${subject}は待機中です。マシンを最新のバージョンに更新してください。`;
    case 'machine-down':
      return `変換を行うマシンが応答していないため、${subject}は待機中です。マシンが応答すると開始します。`;
    case 'draining':
      return `Miruneの更新の準備中のため、${subject}は待機中です。`;
    case 'urgent':
      return `DR（放送画質）がまもなく上書きされる番組の変換を先に行っているため、${subject}は待機中です。`;
    case 'cm-logo':
      return `ロゴの解析を先に行っているため、${subject}は待機中です。`;
    case 'viewing':
      return `視聴のための変換を行っているため、${subject}は待機中です。視聴が終了すると開始します。`;
    case 'outside-window': {
      const range = reason.windows.length === 1 ? `（${reason.windows[0]}）` : '';
      return `変換を行う時間帯${range}以外のため、${subject}は待機中です。次は${hourText(reason.nextStartHour)}から開始します。DR（放送画質）がまもなく上書きされる番組は、時間帯に関係なく解析します。`;
    }
    case 'at-limit':
      return `CM解析を同時に行う番組数（${reason.limit}本）に達しているため、残りの番組は待機中です。`;
    case 'after-convert':
      return '変換中・変換待ちの番組は、変換の完了後にCM解析を行います。';
  }
}

/**
 * 待機の理由の文の色調。マシンがない・応答していないときは警告にする。
 *
 * @param reason 待機の理由
 * @returns `warn`（警告）または`plain`
 */
export function cmWaitingTone(reason: Exclude<CmWaitingReason, null>): 'warn' | 'plain' {
  return reason.kind === 'no-machine' || reason.kind === 'machine-down' ? 'warn' : 'plain';
}

/* ---- 残した番組のDR（放送画質） ---- */

export const KEEP_COPY_TITLE = '残す処理中の番組';
export const KEEP_COPY_NOTE =
  '「残す」を選択した番組は、変換済みに加えて、DR（放送画質）も上書きされる前に保存先へ残します。';
export const KEEP_COPY_EMPTY = '現在、DR（放送画質）を残す処理中の番組はありません。';
export const KEEP_COPY_STAGE = 'DR（放送画質）を残す処理中';

/**
 * DR（放送画質）を残す準備中の番組の数の文。
 *
 * @param pending 準備中の番組の数
 * @param copying コピー中の番組の数
 * @returns 文。準備中の番組がなければnull
 */
export function keepCopyPendingText(pending: number, copying: number): string | null {
  if (pending === 0) return null;
  return copying > 0
    ? `ほかに${pending}本の番組が、DR（放送画質）を残す準備中です。`
    : `${pending}本の番組が、DR（放送画質）を残す準備中です。`;
}

/** DR（放送画質）のまま残す間の、残した番組の区画の説明（変換済みがないので「変換済みに加えて」と言わない） */
export const KEEP_COPY_NOTE_DR =
  '「残す」を選択した番組は、DR（放送画質）を上書きされる前に保存先へ残し、自動では削除しません。';

/* ---- DR（放送画質）のまま残す（docs/design/dr-store.md §16.2） ---- */

/** DR（放送画質）のまま残す間の、変換の区画の1文 */
export const CONVERT_UNUSED_TEXT = 'DR（放送画質）のまま残す設定のため、変換は行いません。';
export const STORE_COPY_GROUP_TITLE = 'DR（放送画質）を残す処理';
export const STORE_COPY_NOTE =
  '放送が終了した番組のDR（放送画質）を、上書きされる前に保存先へ残します。残した番組は、番組の保持期間が過ぎると削除されます。';
/** 「DR（放送画質）を残す処理」の件数の並びの名前 */
export const STORE_COPY_SUMMARY = {
  active: '処理中',
  pending: '順番待ち',
  failed: '失敗した番組',
} as const;
export const STORE_COPY_ACTIVE_TITLE = '処理中の番組';
export const STORE_COPY_ACTIVE_EMPTY = '現在、処理中の番組はありません。';
export const STORE_COPY_FAILED_TITLE = 'DR（放送画質）を残す処理に失敗した番組';
export const STORE_COPY_FAILED_EMPTY = '過去7日間に、処理に失敗した番組はありません。';
export const STORE_COPY_RETRY_LABEL = '再実行する';
export const STORE_COPY_RETRYING_LABEL = '受付中';
export const STORE_COPY_FAILED_RETRYABLE =
  'DR（放送画質）を残す処理に失敗しました。DR（放送画質）は全録に残っているため、再実行できます。';
export const STORE_COPY_FAILED_GONE = 'DR（放送画質）を残す前に上書きされました。';
export const STORE_COPY_RETRY_DONE = '再実行を受け付けました。順番が来ると処理を開始します。';
export const STORE_COPY_RETRY_GONE_TEXT =
  'DR（放送画質）がすでに上書きされたため、再実行できません。';
export const STORE_COPY_RETRY_NOT_FAILED_TEXT = 'この番組は、処理に失敗した状態ではありません。';
export const STORE_COPY_RETRY_ERROR_TEXT =
  '再実行に失敗しました。時間をおいて、もう一度お試しください。';

/**
 * 「DR（放送画質）を残す処理」の、表に出しきれない残せなかった番組の数の文
 *
 * @param rest 出していない数
 * @returns 文。0ならnull
 */
export function storeCopyMoreFailedText(rest: number): string | null {
  return rest > 0 ? `ほかに${rest}本あります。` : null;
}

/* ---- 上の要約と、区画の開け閉め ---- */

/** 上の要約の読み上げの名前 */
export const OVERVIEW_LABEL = '処理ごとの状況';
/** 区画の状態のラベル（要約のタイルと、区画の見出しの横に出す） */
export const SECTION_STATE_LABELS = {
  failed: '失敗あり',
  unreadable: '読み込みに失敗',
  warn: '確認が必要',
  busy: '処理中',
  waiting: '順番待ち',
  idle: '処理なし',
  off: '使用していません',
} as const;
/** 区画を開くボタンの読み上げ */
export const SECTION_EXPAND_LABEL = '詳細を表示';
/** 区画を閉じるボタンの読み上げ */
export const SECTION_COLLAPSE_LABEL = '詳細を閉じる';
/** 残した番組のDR（放送画質）の件数の名前 */
export const KEEP_COPY_SUMMARY = { active: '残す処理中', pending: '準備中' } as const;
/** 字幕の取り出し・音声の文字起こし・テロップの読み取りの件数の名前 */
export const JOB_SUMMARY = { active: '実行中', pending: '待ち' } as const;
/** 長い一覧の、残りを閉じるボタン */
export const LIST_COLLAPSE_LABEL = '一部のみ表示';

/**
 * 長い一覧を広げるボタンの文
 *
 * @param total 一覧の全部の数
 * @param unit 数の単位（「本」「局」など）
 * @returns ボタンの文
 */
export const listExpandText = (total: number, unit = '本'): string =>
  `すべてを表示（${total}${unit}）`;

/**
 * 上の要約に出す、ロゴの解析の名前
 *
 * @param channelName 局の名前
 * @returns 「<局>のロゴ」
 */
export const cmLogoWorkName = (channelName: string): string => `${channelName}のロゴ`;

/**
 * 上の要約で、同時に処理しているほかの数
 *
 * @param n ほかの数
 * @param unit 単位（本、件）
 * @returns 「ほか1本」
 */
export const overviewOthersText = (n: number, unit: string): string => `ほか${n}${unit}`;

/**
 * 上の要約の進捗バーの読み上げの名前
 *
 * @param name 処理中の番組名
 * @returns 「<番組名>の進み具合」
 */
export const overviewProgressLabel = (name: string): string => `${name}の進み具合`;

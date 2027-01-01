/**
 * 初期設定ウィザードの進み具合と、途中の入力（下書き）。
 *
 * 副作用のない関数で、webの画面・APIと、ウィザードを出すかどうかの判定が同じものを使う。
 *
 * - 手順の番号は1〜7（ようこそ → チューナー → チャンネルの検出 → 全録する局と残す時間帯 → 変換 → 通知 → 確認と開始）。
 *   「保存先」の手順はない（インストーラーが決めたディレクトリを保存先として自動で登録する）。
 *   それより前の並び（1〜8）で残っている進み具合は、読むときに今の番号へ読み替える（parseSetupState）
 * - 入力のうち、マシン・チューナー・局（検出の結果）・保存先・変換ワーカー・通知先は、そのまま各テーブルに書く。
 *   局ごとの全録のオン・オフ、DR（放送画質）の期間、画質、残す期間、残す時間帯は、全録を始めるまで下書き（この設定）に持つ。
 *   局の表にtimeshift_enabledを先に書くと、全録が止まっているという通知（health）が誤って出るため。
 *
 * @see docs/design/setup-wizard.md
 * @module
 */
import { z } from 'zod';
import { qualityTiers } from './profiles';

/** ウィザードの手順の一覧。`id`は手順の番号、`slug`はURLに使う名前、`label`は画面の見出し */
export const SETUP_STEPS = [
  { id: 1, slug: 'welcome', label: 'ようこそ' },
  { id: 2, slug: 'tuners', label: 'チューナー' },
  { id: 3, slug: 'channels', label: 'チャンネルの検出' },
  { id: 4, slug: 'recording', label: '全録する局と残す時間帯' },
  { id: 5, slug: 'encoding', label: '変換' },
  { id: 6, slug: 'notify', label: '通知' },
  { id: 7, slug: 'confirm', label: '確認と開始' },
] as const;

/** 手順の番号（1〜7） */
export type SetupStepId = (typeof SETUP_STEPS)[number]['id'];
/** 最初の手順の番号 */
export const FIRST_STEP: SetupStepId = 1;
/** 最後の手順の番号 */
export const LAST_STEP: SetupStepId = 7;
/** 手順の並びの番号。2 = 今の7手順。番号のない進み具合は、それより前の8手順（保存先が手順5） */
export const SETUP_LAYOUT = 2;
/** 前の並びの最後の手順（読むときにのみ受け付ける） */
const LEGACY_LAST_STEP = 8;
/** 前の並びで「保存先」だった手順。これ以降の番号を1つ詰める */
const LEGACY_STORAGE_STEP = 5;

/**
 * 値が手順の番号か判定する。
 *
 * @param value 判定する値
 * @returns 手順の番号ならtrue
 */
export const isSetupStep = (value: unknown): value is SetupStepId =>
  typeof value === 'number' && Number.isInteger(value) && value >= FIRST_STEP && value <= LAST_STEP;

/** 局ごとの下書きのスキーマ。これを入れるキーはchannels.id（JSONなので文字列） */
export const setupChannelDraftSchema = z.object({
  /** 全録するか */
  timeshiftEnabled: z.boolean(),
  /** DR（放送画質）を残す日数 */
  ringDays: z.number().positive().max(30),
  /** 変換の画質 */
  quality: z.enum(qualityTiers),
  /** 変換済みを残す日数 */
  retentionDays: z.number().int().positive().max(3650),
  /** 24ビット。bit0 = 0時台 */
  keepHoursMask: z.number().int().min(0).max(16_777_215),
  /** DR（放送画質）の保存先のID。未選択ならnull */
  ringStorageId: z.number().int().positive().nullable(),
});
/** 局ごとの下書き */
export type SetupChannelDraft = z.infer<typeof setupChannelDraftSchema>;

/** ウィザードの途中の入力（下書き）のスキーマ */
export const setupDraftSchema = z.object({
  /** 全局まとめての値（初期設定では局ごとの値を聞かない） */
  defaults: z.object({
    ringDays: z.number().positive().max(30),
    quality: z.enum(qualityTiers),
    retentionDays: z.number().int().positive().max(3650),
  }),
  /** 局ごとの下書き。キーはchannels.id */
  channels: z.record(z.string(), setupChannelDraftSchema),
  /** 「BS・CSの局も使う」を選んだか（取り込む放送の種類。検出は常にBS・CSも調べる） */
  scanBsCs: z.boolean(),
  /**
   * 残す時間帯の決め方。all：1日中残す（おすすめ）、pick：残す時間帯を選ぶ（局×24時間の表を開く）。
   * 前のバージョンの下書きにはないので、読むときにallを入れる
   */
  keepHoursMode: z.enum(['all', 'pick']).default('all'),
  /** 検出のときに、このマシンのBS・CSのチューナーからアンテナへ給電するか。前のバージョンの下書きにはないので、読むときにfalseを入れる */
  scanLnbPower: z.boolean().default(false),
  /** 動いている（または最後の）検出の作業。setup_tasks.id */
  scanTaskId: z.number().int().positive().nullable(),
  /**
   * 番組の残し方（convert：変換して残す、dr：DR（放送画質）のまま残す）。既定は決めず、手順4で選択するまでnull
   * （docs/design/dr-store.md D3）。前のバージョンの下書きにはないので、読むときにnullを入れる
   */
  storeMode: z.enum(['convert', 'dr']).nullable().default(null),
});
/** ウィザードの途中の入力（下書き） */
export type SetupDraft = z.infer<typeof setupDraftSchema>;

/** ウィザードの進み具合のスキーマ */
export const setupStateSchema = z.object({
  /** 未着手（not_started）、途中（in_progress）、完了（completed） */
  status: z.enum(['not_started', 'in_progress', 'completed']),
  /** 手順の並びの番号（SETUP_LAYOUT）。ないものは前の並び（8手順）で、読むときに読み替える */
  layout: z.number().int().optional(),
  /** いま開いている手順（前の並びの8まで読める。parseSetupStateが今の番号に直す） */
  step: z.number().int().min(FIRST_STEP).max(LEGACY_LAST_STEP),
  /** 到達した最も先の手順（ここまでは手順の一覧から直接開ける） */
  reached: z.number().int().min(FIRST_STEP).max(LEGACY_LAST_STEP),
  /** 完了のマーカー（ISO 8601）。nullなら未完了 */
  completedAt: z.string().nullable(),
  /**
   * 設定済みの環境（ウィザードを通さずに管理コマンドで全録を始めた環境）だったので、完了したとみなしたマーカー。
   * 完了の判定に使うのではなく、記録のため
   */
  assumedFromExisting: z.boolean(),
  /** 途中の入力 */
  draft: setupDraftSchema,
});
/** ウィザードの進み具合 */
export type SetupState = z.infer<typeof setupStateSchema>;

/** 下書きの初期値 */
export const DEFAULT_SETUP_DRAFT: SetupDraft = {
  // おすすめの値（DR（放送画質）2日、標準、2週間）
  defaults: { ringDays: 2, quality: 'standard', retentionDays: 14 },
  channels: {},
  // BS・CSは、最初は検出しない
  scanBsCs: false,
  keepHoursMode: 'all',
  scanLnbPower: false,
  scanTaskId: null,
  storeMode: null,
};

/** 進み具合の初期値 */
export const DEFAULT_SETUP_STATE: SetupState = {
  status: 'not_started',
  layout: SETUP_LAYOUT,
  step: FIRST_STEP,
  reached: FIRST_STEP,
  completedAt: null,
  assumedFromExisting: false,
  draft: DEFAULT_SETUP_DRAFT,
};

/** ウィザードを出すかの判定の結果 */
export type SetupGate =
  /** ほかの画面を出してよい */
  | { kind: 'done' }
  /** 管理コマンドで設定済みの環境。完了のマーカーを付けてdoneと同じに扱う */
  | { kind: 'assume_done' }
  /** 初期設定が終わっていない。開いた人にはウィザード */
  | { kind: 'setup'; step: SetupStepId };

/**
 * ウィザードを出すかどうかを判定する。完了のマーカーがあれば出さない。マーカーがなくても、全録している局があれば
 * 「設定済みの環境」とみなして出さない（マーカーを付けてから使う）。
 * ウィザードの途中（in_progress）では、下書きの局が全録になっていても（局の表には書いていない）ウィザードを続ける。
 *
 * @param input 判定の入力
 * @returns 判定の結果
 */
export function decideSetupGate(input: {
  state: SetupState;
  /** channelsにtimeshift_enabled = trueの行があるか */
  hasTimeshiftChannels: boolean;
}): SetupGate {
  const { state } = input;
  if (state.status === 'completed' || state.completedAt !== null) return { kind: 'done' };
  if (state.status === 'not_started' && input.hasTimeshiftChannels) return { kind: 'assume_done' };
  return { kind: 'setup', step: clampStep(state.step) };
}

/**
 * 手順の番号を範囲に収める。
 *
 * @param step 手順の番号
 * @returns 1〜7に収めた番号。数でなければ最初の手順
 */
export function clampStep(step: number): SetupStepId {
  if (!Number.isFinite(step)) return FIRST_STEP;
  return Math.min(LAST_STEP, Math.max(FIRST_STEP, Math.round(step))) as SetupStepId;
}

/**
 * 前の並び（8手順）の番号を今の番号に直す。保存先（5）は全録する局（4）へ、それより後ろは1つ減らす。
 *
 * @param step 前の並びの手順の番号
 * @returns 今の手順の番号
 */
export function legacyStepToCurrent(step: number): SetupStepId {
  return clampStep(step >= LEGACY_STORAGE_STEP ? step - 1 : step);
}

/**
 * 手順の並びの番号がない（前の並びの）進み具合を、今の並びに読み替える。今の並びなら範囲に収めるのみ。
 *
 * @param state 進み具合
 * @returns 今の並びの進み具合
 */
function normalizeLayout(state: SetupState): SetupState {
  const legacy = state.layout === undefined || state.layout < SETUP_LAYOUT;
  const convert = legacy ? legacyStepToCurrent : clampStep;
  return {
    ...state,
    layout: SETUP_LAYOUT,
    step: convert(state.step),
    reached: convert(state.reached),
  };
}

/**
 * 手順の一覧から直接開けるか判定する（到達した手順まで。先の手順は「次へ」で進む）。
 *
 * @param step 開きたい手順の番号
 * @param state 進み具合（到達した手順を使う）
 * @returns 直接開けるならtrue
 */
export function canOpenStep(step: number, state: Pick<SetupState, 'reached'>): boolean {
  return isSetupStep(step) && step <= state.reached;
}

/**
 * 手順を移す。reachedは後ろに戻らない。statusはin_progressにする（完了済みは変えない）。
 *
 * @param state 今の進み具合
 * @param step 移る手順の番号
 * @returns 移ったあとの進み具合
 */
export function moveToStep(state: SetupState, step: number): SetupState {
  const next = clampStep(step);
  return {
    ...state,
    status: state.status === 'completed' ? 'completed' : 'in_progress',
    layout: SETUP_LAYOUT,
    step: next,
    reached: Math.max(clampStep(state.reached), next),
  };
}

/**
 * ウィザードを完了にする。
 *
 * @param state 今の進み具合
 * @param at 完了した時刻
 * @returns 完了にした進み具合
 */
export function completeSetup(state: SetupState, at: Date): SetupState {
  return {
    ...state,
    status: 'completed',
    layout: SETUP_LAYOUT,
    step: LAST_STEP,
    reached: LAST_STEP,
    completedAt: at.toISOString(),
  };
}

/**
 * 設定済みの環境とみなして完了にする（{@link decideSetupGate}がassume_doneのとき）。
 *
 * @param state 今の進み具合
 * @param at 完了とみなした時刻
 * @returns 完了にした進み具合。assumedFromExistingがtrueになる
 */
export function assumeSetupFromExisting(state: SetupState, at: Date): SetupState {
  return { ...completeSetup(state, at), assumedFromExisting: true };
}

/**
 * 保存した進み具合（JSON）から安全に読む。形が崩れていれば既定に戻す
 * （下書きだけ壊れていても、手順の位置は保つ）。前の並び（8手順）の番号は今の番号に読み替える。
 *
 * @param value 保存した値
 * @returns 進み具合
 */
export function parseSetupState(value: unknown): SetupState {
  const parsed = setupStateSchema.safeParse(value);
  if (parsed.success) return normalizeLayout(parsed.data);
  const partial = z
    .object({
      status: setupStateSchema.shape.status,
      layout: setupStateSchema.shape.layout,
      step: setupStateSchema.shape.step,
      reached: setupStateSchema.shape.reached.optional(),
      completedAt: setupStateSchema.shape.completedAt.optional(),
    })
    .safeParse(value);
  if (!partial.success) return DEFAULT_SETUP_STATE;
  return normalizeLayout({
    ...DEFAULT_SETUP_STATE,
    layout: partial.data.layout,
    status: partial.data.status,
    step: partial.data.step,
    reached: partial.data.reached ?? partial.data.step,
    completedAt: partial.data.completedAt ?? null,
  });
}

/**
 * 進めない理由（「次へ」を押したときに出す）。手順ごとの条件を、画面の入力（まだ保存していないものを含む）から
 * 判定する。足りない点の種類を返す（文はwebのsetup-messagesで作る）。
 * 「次へ」は押せるままにしておき、押したときに理由を出す
 */
export type StepBlocker =
  /** このマシンのチューナーを確認している最中 */
  | 'tuner_checking'
  /** 接続先のチューナーを確認していない（ネットワーク越しのマシン） */
  | 'remote_not_checked'
  | 'no_tuner'
  /** 全録に使うチューナーが0本 */
  | 'no_timeshift_tuner'
  | 'scan_running'
  | 'no_channel'
  | 'no_timeshift_channel'
  | 'tuner_plan'
  /** 番組の残し方（変換して残す・DR（放送画質）のまま残す）をまだ選択していない */
  | 'store_mode_unset'
  /** 録画先か変換済みの保存先を、まだ確認できていない（確認中、書き込めない、見つからない） */
  | 'storage_not_ready'
  /** DR（放送画質）に必要な容量が、録画先の空きより大きい */
  | 'ring_short'
  /** 通知を「いま設定する」にしたが、URLが空か形が違う */
  | 'webhook_invalid';

/** {@link stepBlockers}が見る、画面の入力の状態 */
export interface StepFacts {
  /** 手順2：チューナーの場所 */
  tunerPlace?: 'local' | 'remote';
  /** 手順2：このマシンのチューナーを確認している最中か */
  tunerChecking?: boolean;
  /** 手順2：接続先のチューナーを確認できたか（ネットワーク越し） */
  remoteChecked?: boolean;
  /** 手順2：登録したチューナーの本数 */
  tunerCount?: number;
  /** 手順2：全録に使うチューナーの本数 */
  timeshiftTunerCount?: number;
  /** 手順3：検出の作業が動いているか */
  scanRunning?: boolean;
  /** 手順3：取り込んだ局の数 */
  channelCount?: number;
  /** 手順4：全録する局の数 */
  timeshiftCount?: number;
  /** 手順4：チューナーの割り当てが成り立つか */
  tunerPlanOk?: boolean;
  /** 手順4：番組の残し方を選択したか（省けば選択したものとみなす） */
  storeModeChosen?: boolean;
  /** 手順4：録画先と変換済みの保存先を確認できたか */
  storageReady?: boolean;
  /** 手順4：DR（放送画質）に必要な容量が録画先の空きより大きいか */
  ringShort?: boolean;
  /** 手順6：「いま設定する」で、保存できるURLがない */
  webhookInvalid?: boolean;
}

/**
 * 手順ごとに、進めない理由を判定する。
 *
 * @param step 手順の番号
 * @param facts 画面の入力の状態
 * @returns 進めない理由。進めるなら空の配列
 */
export function stepBlockers(step: SetupStepId, facts: StepFacts): StepBlocker[] {
  const blockers: StepBlocker[] = [];
  switch (step) {
    case 2:
      if (facts.tunerPlace === 'remote' && facts.remoteChecked !== true) {
        blockers.push('remote_not_checked');
      } else if (facts.tunerPlace === 'local' && facts.tunerChecking === true) {
        blockers.push('tuner_checking');
      } else if ((facts.tunerCount ?? 0) === 0) blockers.push('no_tuner');
      else if ((facts.timeshiftTunerCount ?? 0) === 0) blockers.push('no_timeshift_tuner');
      break;
    case 3:
      if (facts.scanRunning === true) blockers.push('scan_running');
      else if ((facts.channelCount ?? 0) === 0) blockers.push('no_channel');
      break;
    case 4:
      if ((facts.timeshiftCount ?? 0) === 0) blockers.push('no_timeshift_channel');
      else if (facts.tunerPlanOk !== true) blockers.push('tuner_plan');
      else if (facts.storeModeChosen === false) blockers.push('store_mode_unset');
      else if (facts.storageReady !== true) blockers.push('storage_not_ready');
      else if (facts.ringShort === true) blockers.push('ring_short');
      break;
    case 6:
      if (facts.webhookInvalid === true) blockers.push('webhook_invalid');
      break;
    default:
      break;
  }
  return blockers;
}

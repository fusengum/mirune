/**
 * CMスキップのロゴを作る画面の状態の決め方。副作用なし。
 *
 * 画面の状態は、ロゴの状態（`cm_logos.status`）と、画面の中での選び直し（{@link WizardLocal}）から決める。
 *
 * @see docs/design/cm-detection.md §4.10
 * @see docs/design/cm-detection.md §4.15
 * @module
 */
import {
  type CmCheckLike,
  type CmLogoVerdict,
  type ImportedLogoFitProblem,
  checkImportedLogoFit,
  cmCheckRole,
  judgeCmLogo,
} from '@mirune/shared/domain';
import type { CmLogoProgress } from '@mirune/shared/queue';
import type { CmLogoDetail, CmLogoWait, CmSkipChannel, CmSkipRecording } from './cm-skip';
import {
  CONFLICT_TEXT,
  CREATE_LABEL,
  FAILED_ACTION_TEXT,
  IMPORT_STEPS,
  MISMATCH_TEXT,
  NOT_REQUESTED_TEXT,
  NO_RECORDING_TEXT,
  RECREATE_LABEL,
  RESUME_LABEL,
  SEE_RESULT_LABEL,
  STATUS_NONE,
  STATUS_READY,
  WIZARD_STEPS,
  WORKING_EXISTS_TEXT,
  type WizardStep,
  type WizardSteps,
  fileErrorText,
  activeStatusText,
  workingStatusText,
} from './cm-skip-messages';

/** 局の一覧と局のページで使う、ロゴの値（APIの{@link CmLogoDetail}のうち画面が読むもの） */
export type LogoState = Pick<
  CmLogoDetail,
  'id' | 'status' | 'verdict' | 'canActivate' | 'frames' | 'rect' | 'error' | 'checks'
> & { imported?: CmLogoDetail['imported'] };

/**
 * ロゴのデータの用意のしかた。録画から作る（`scan`、解析）か、ロゴのデータを読み込む（`import`）
 *
 * @see docs/design/cm-detection.md §4.17
 */
export type WizardMethod = 'scan' | 'import';

/** 画面の中での選び直し。nullならロゴの状態のとおり */
export interface WizardLocal {
  /** 選び直している手順。選び直していなければnull */
  pick: 'recording' | 'frame' | 'rect' | null;
  /** 「別の場面にする」で頼んだ回。届くまで待つ（前の場面は薄くして出しておく） */
  requestedRound: number | null;
  /** ロゴがまだないときの用意のしかた。決めていなければ最初の選択を出す */
  method?: WizardMethod | null;
}

/** 選び直しのない最初の状態 */
export const INITIAL_LOCAL: WizardLocal = { pick: null, requestedRound: null };

/** 画面の状態。`kind`ごとに出す手順が決まる */
export type WizardView =
  | { kind: 'method' }
  | { kind: 'import-file' }
  | { kind: 'import-recording' }
  | { kind: 'place'; reason: string | null }
  | { kind: 'recording' }
  | { kind: 'frames-wait' }
  | { kind: 'frames-failed'; reason: string | null }
  | { kind: 'frame'; canRequestMore: boolean; reason: string | null }
  | { kind: 'rect' }
  | { kind: 'scanning' }
  | { kind: 'checking' }
  | { kind: 'result' }
  | { kind: 'failed'; reason: string | null }
  | { kind: 'used' };

/**
 * 候補の場面が届いているか
 *
 * @param logo ロゴの値
 * @returns 1枚以上あればtrue
 */
const hasFrames = (logo: LogoState): boolean => (logo.frames?.items.length ?? 0) > 0;

/**
 * 範囲を選ぶ台の場面を決める（選び直しで選んだもの、なければ前に選んだもの）
 *
 * @param logo ロゴの値
 * @param picked 選び直しで選んだ場面の番号
 * @returns 場面の番号。なければnull
 */
export function selectedFrameIndex(logo: LogoState, picked: number | null): number | null {
  const items = logo.frames?.items ?? [];
  const index = picked ?? logo.frames?.selected ?? null;
  return index !== null && items.some((item) => item.index === index) ? index : null;
}

/**
 * 読み込んだロゴのデータか判定する
 *
 * @param logo ロゴの値
 * @returns 読み込んだものならtrue
 */
export const isImportedLogo = (logo: LogoState | null): boolean =>
  logo?.imported !== undefined && logo.imported !== null;

/**
 * 手順のしかたを決める（ロゴがあればロゴから、なければ画面で選んだもの）
 *
 * @param logo ロゴの値。まだなければnull
 * @param local 画面の中での選び直し
 * @returns しかた。まだ選んでいなければnull
 */
export function methodOf(logo: LogoState | null, local: WizardLocal): WizardMethod | null {
  if (logo !== null) return isImportedLogo(logo) ? 'import' : 'scan';
  return local.method ?? null;
}

/**
 * ロゴの状態と選び直しから、画面の状態を決める
 *
 * @param logo ロゴの値。まだなければnull
 * @param local 画面の中での選び直し
 * @param pickedFrame 範囲を選ぶ台に選んだ場面の番号
 * @returns 画面の状態
 */
export function deriveWizardView(
  logo: LogoState | null,
  local: WizardLocal,
  pickedFrame: number | null,
): WizardView {
  if (logo === null) {
    const method = local.method ?? null;
    if (method === null) return { kind: 'method' };
    if (method === 'import') {
      return local.pick === 'recording' ? { kind: 'import-recording' } : { kind: 'import-file' };
    }
    return { kind: 'recording' };
  }
  if (isImportedLogo(logo)) return deriveImportView(logo, local);
  if (local.pick === 'recording') return { kind: 'recording' };
  const frames = hasFrames(logo);
  const canRect = frames && selectedFrameIndex(logo, pickedFrame) !== null;
  switch (logo.status) {
    case 'draft': {
      const waiting =
        local.requestedRound !== null && (logo.frames?.round ?? -1) < local.requestedRound;
      if (logo.error !== null) {
        // 候補の場面を作れなかった（ほかの場面を頼んだときは、前の場面を残して理由を添える）
        return frames
          ? { kind: 'frame', canRequestMore: true, reason: logo.error }
          : { kind: 'frames-failed', reason: logo.error };
      }
      if (!frames || waiting) return { kind: 'frames-wait' };
      if (local.pick === 'rect' && canRect) return { kind: 'rect' };
      if (local.pick === 'frame') return { kind: 'frame', canRequestMore: true, reason: null };
      // 中止して戻ったとき・読み込み直したとき：範囲を描いてあれば範囲の手順から
      if (local.pick === null && logo.rect !== null && canRect) return { kind: 'rect' };
      return { kind: 'frame', canRequestMore: true, reason: null };
    }
    case 'scanning':
      return { kind: 'scanning' };
    case 'checking':
      return { kind: 'checking' };
    case 'ready':
    case 'failed': {
      // 範囲を選び直す（下書きに戻さずに解析をやり直せる。ほかの場面は下書きのときのみ）
      if (local.pick === 'rect' && canRect) return { kind: 'rect' };
      if (local.pick === 'frame' && frames)
        return { kind: 'frame', canRequestMore: false, reason: null };
      return logo.status === 'ready' ? { kind: 'result' } : { kind: 'failed', reason: logo.error };
    }
    default:
      return { kind: 'used' };
  }
}

/**
 * 読み込んだロゴのデータの画面の状態を決める。場面が届いたら位置の確認、確かめ、結果（解析と範囲の手順はない）
 *
 * @param logo 読み込んだロゴの値
 * @param local 画面の中での選び直し
 * @returns 画面の状態
 */
function deriveImportView(logo: LogoState, local: WizardLocal): WizardView {
  const frames = hasFrames(logo);
  switch (logo.status) {
    case 'draft': {
      const waiting =
        local.requestedRound !== null && (logo.frames?.round ?? -1) < local.requestedRound;
      if (logo.error !== null) {
        return frames
          ? { kind: 'place', reason: logo.error }
          : { kind: 'frames-failed', reason: logo.error };
      }
      if (!frames || waiting) return { kind: 'frames-wait' };
      return { kind: 'place', reason: null };
    }
    case 'scanning':
    case 'checking':
      return { kind: 'checking' };
    case 'ready':
      return { kind: 'result' };
    case 'failed':
      return { kind: 'failed', reason: logo.error };
    default:
      return { kind: 'used' };
  }
}

/**
 * しかたごとの手順のラベルを返す
 *
 * @param method 手順のしかた
 * @returns 手順のラベル
 */
export const stepsOf = (method: WizardMethod | null): WizardSteps =>
  method === 'import' ? IMPORT_STEPS : WIZARD_STEPS;

/**
 * いまの手順を決める。最初の選択のあいだはnull（手順のラベルを出さない）
 *
 * @param view 画面の状態
 * @param method 手順のしかた
 * @returns いまの手順。出さないときはnull
 */
export function stepOfView(
  view: WizardView,
  method: WizardMethod | null = 'scan',
): WizardStep | null {
  if (method === 'import') {
    switch (view.kind) {
      case 'method':
        return null;
      case 'import-file':
        return 'file';
      case 'import-recording':
      case 'recording':
        return 'recording';
      case 'frames-wait':
      case 'frames-failed':
      case 'frame':
      case 'rect':
      case 'place':
        return 'place';
      case 'scanning':
      case 'checking':
      case 'failed':
        return 'check';
      case 'result':
      case 'used':
        return 'result';
    }
  }
  switch (view.kind) {
    case 'method':
      return null;
    case 'import-file':
    case 'import-recording':
    case 'place':
      return 'recording';
    case 'recording':
      return 'recording';
    case 'frames-wait':
    case 'frames-failed':
    case 'frame':
      return 'frame';
    case 'rect':
      return 'rect';
    case 'scanning':
    case 'checking':
    case 'failed':
      return 'scan';
    case 'result':
    case 'used':
      return 'result';
  }
}

/**
 * 読み込んだロゴが、この局の録画（候補の場面の大きさ）に合うか確かめる
 *
 * @param logo ロゴの値
 * @returns 合わない理由。合うか、場面がまだならnull
 */
export function importFitProblem(
  logo: Pick<CmLogoDetail, 'rect' | 'frame' | 'imported'>,
): ImportedLogoFitProblem | null {
  if (logo.rect === null || logo.frame === null) return null;
  return checkImportedLogoFit(logo.rect, logo.frame, logo.imported?.sourceFrame ?? null);
}

/**
 * 状態を読み直す画面か判定する（場面の用意・解析・確認のあいだのみ）
 *
 * @param view 画面の状態
 * @returns 読み直すならtrue
 */
export const needsPolling = (view: WizardView): boolean =>
  view.kind === 'frames-wait' || view.kind === 'scanning' || view.kind === 'checking';

/**
 * 読み直しの間隔を決める。画面が隠れているときは間を空ける。場面の1枚は数秒で出るので、用意しているあいだは短く読む
 *
 * @param hidden 画面が隠れているか
 * @param viewKind 画面の状態の種類
 * @returns 間隔（ミリ秒）
 */
export const pollIntervalMs = (hidden: boolean, viewKind?: WizardView['kind']): number =>
  hidden ? 10_000 : viewKind === 'frames-wait' ? 1_000 : 2_000;

/**
 * 「やめる」で確認を挟むか判定する（解析の結果を捨てるとき）
 *
 * @param logo ロゴの値
 * @returns 挟むならtrue
 */
export const discardNeedsConfirm = (logo: LogoState | null): boolean =>
  logo !== null && (logo.status === 'ready' || logo.status === 'failed');

// ---- 録画 ----

/** 既定で選ぶ録画の最短の長さ（ミリ秒。30分） */
export const PREFERRED_RECORDING_MS = 30 * 60_000;
/** 録画の一覧で初めに出す数 */
export const VISIBLE_RECORDINGS = 8;

/**
 * 既定の録画を選ぶ。30分以上の最も新しい番組、なければ先頭
 *
 * @param list 録画の一覧（新しい順）
 * @returns 既定の録画。一覧が空ならnull
 */
export function defaultRecording(list: readonly CmSkipRecording[]): CmSkipRecording | null {
  return list.find((r) => r.durationMs >= PREFERRED_RECORDING_MS) ?? list[0] ?? null;
}

/**
 * 録画を選ぶときのキー（録画のID）を作る
 *
 * @param r 録画
 * @returns キー
 */
export const recordingKey = (r: { recordingId: number }): string => String(r.recordingId);

/**
 * 確認の結果の録画の名前と開始の日時を決める。一覧になければ、録画のIDのない古い項目に限り、記録の番号（開始のUNIX秒）から求める
 *
 * @param check 確認の結果
 * @param list 録画の一覧
 * @returns 名前（分からなければnull）と開始の日時
 */
export function recordingOf(
  check: { recordingId?: number | undefined; recordId?: number | undefined },
  list: readonly CmSkipRecording[],
): { name: string | null; startAt: Date } {
  const found =
    check.recordingId === undefined
      ? undefined
      : list.find((r) => r.recordingId === check.recordingId);
  return found === undefined
    ? { name: null, startAt: new Date((check.recordId ?? 0) * 1000) }
    : { name: found.name, startAt: new Date(found.startAt) };
}

// ---- 局の一覧 ----

/** 局の一覧の行の色合い */
export type RowTone = 'muted' | 'ok' | 'warn' | 'plain';

/** 局の一覧の1行 */
export interface ChannelRow {
  /** 局のID */
  channelId: number;
  /** 局の名前 */
  name: string;
  /** 状態の文 */
  status: string;
  /** 行の色合い */
  tone: RowTone;
  /** 合わなくなった疑いの注意。なければnull */
  warning: string | null;
  /** 行の操作。`primary`は主な操作として目立たせるか */
  action: { label: string; href: string; primary: boolean };
}

/**
 * 局のページの移動先を作る
 *
 * @param channelId 局のID
 * @param query クエリ（`?`付き）
 * @returns 移動先
 */
export const channelHref = (channelId: number, query = ''): string =>
  `/settings/cm-skip/${channelId}${query}`;

/**
 * 局の一覧の1行を作る
 *
 * @param channel 局のロゴの状況
 * @returns 行
 */
export function channelRow(channel: CmSkipChannel): ChannelRow {
  const base = { channelId: channel.channelId, name: channel.name };
  const view = (query: string, label: string, primary: boolean) => ({
    label,
    href: channelHref(channel.channelId, query),
    primary,
  });
  if (channel.working !== null) {
    return {
      ...base,
      status: workingStatusText(channel.working.status),
      tone: 'plain',
      warning: null,
      action: view(`?logo=${channel.working.id}`, RESUME_LABEL, true),
    };
  }
  if (channel.ready !== null && channel.active === null) {
    return {
      ...base,
      status: STATUS_READY,
      tone: 'plain',
      warning: null,
      action: view(`?logo=${channel.ready.id}`, SEE_RESULT_LABEL, true),
    };
  }
  if (channel.active !== null) {
    const mismatch = channel.mismatchSince !== null;
    return {
      ...base,
      status: activeStatusText(channel.active.activatedAt, channel.active.matchRate),
      tone: 'ok',
      warning: mismatch ? MISMATCH_TEXT : null,
      action:
        channel.ready !== null
          ? view(`?logo=${channel.ready.id}`, SEE_RESULT_LABEL, true)
          : {
              label: RECREATE_LABEL,
              href: channelHref(channel.channelId, '?new=1'),
              primary: mismatch,
            },
    };
  }
  return {
    ...base,
    status: STATUS_NONE,
    tone: 'muted',
    warning: null,
    action: { label: CREATE_LABEL, href: channelHref(channel.channelId, '?new=1'), primary: false },
  };
}

/**
 * CMのある局とない局に分ける（並びは一覧のまま）。CMのない局かは、一覧のAPIが決めて返す（`noCm`。BSはサービスID、
 * 地デジとCSは局名。`packages/shared/src/domain/cm-no-cm-channel.ts`）
 *
 * @param channels 局の一覧
 * @returns CMのある局とない局
 */
export function splitChannels<T extends { noCm: boolean }>(
  channels: readonly T[],
): { withCm: T[]; noCm: T[] } {
  return {
    withCm: channels.filter((c) => !c.noCm),
    noCm: channels.filter((c) => c.noCm),
  };
}

// ---- 進み具合 ----

/** ロゴ作りのジョブの進み具合の見え方 */
export interface ProgressView {
  /** ジョブがまだ始まっていない（中断して、やり直しを待っているときも） */
  waiting: boolean;
  /**
   * 途中で中断して、やり直しを待っている（workerの停止。更新の入れ替えなど）。待ちの状態に前の進み具合が残っているもの。
   * やり直しは最初からなので、前の割合・残りの時間は出さない（docs/design/cm-detection.md §4.7）
   */
  interrupted: boolean;
  /** 始まらずに待っている理由（ほかの局のロゴの解析など）。分からなければnull */
  waitingFor: CmLogoWait | null;
  /** 進み具合（0〜100 %）。分からなければnull */
  percent: number | null;
  /** 場面の数。`uniform`は周りが単色の場面の数。分からなければnull */
  scenes: { uniform: number; total: number } | null;
  /** 残りの時間（秒）。分からなければnull */
  etaSec: number | null;
  /** 何本目の録画か。分からなければnull */
  recording: { index: number; total: number } | null;
}

/** 始まっていないジョブの状態 */
const WAITING_STATES = new Set(['waiting', 'delayed', 'prioritized', 'waiting-children']);

/**
 * ジョブの状態と進み具合から、画面の見え方を決める
 *
 * @param job ジョブの状態・進み具合・待っている理由。ジョブがなければnull
 * @returns 進み具合の見え方
 */
export function progressView(
  job: { state: string; progress: CmLogoProgress | null; waitingFor?: CmLogoWait | null } | null,
): ProgressView {
  const waiting = job === null || WAITING_STATES.has(job.state);
  // 待ちの状態の進み具合は、中断した前の試行のもの（encoderは始めるときに空にする）
  const interrupted = job !== null && waiting && job.progress !== null;
  const progress = waiting ? null : job.progress;
  return {
    waiting,
    interrupted,
    waitingFor: waiting ? (job?.waitingFor ?? null) : null,
    percent: progress?.percent ?? null,
    scenes:
      progress?.scenes === undefined
        ? null
        : { uniform: progress.uniformScenes ?? 0, total: progress.scenes },
    etaSec: progress?.etaSec ?? null,
    recording:
      progress?.recording === undefined || progress.recordings === undefined
        ? null
        : { index: progress.recording, total: progress.recordings },
  };
}

// ---- 確認の結果 ----

/** 録画全体のバーの上のCMの区間 */
export interface SegmentBar {
  /** 左端の位置（0〜100 %） */
  left: number;
  /** 幅（0〜100 %） */
  width: number;
}

/**
 * CMの区間を、録画全体のバーの上の位置（0〜100 %）にする。録画の外にはみ出す分は切る
 *
 * @param segments CMの区間（ミリ秒）
 * @param durationMs 録画の長さ（ミリ秒）
 * @returns バーの上の位置
 */
export function segmentBars(
  segments: readonly { startMs: number; endMs: number }[],
  durationMs: number,
): SegmentBar[] {
  if (durationMs <= 0) return [];
  return segments.flatMap((segment) => {
    const start = Math.max(0, Math.min(durationMs, segment.startMs));
    const end = Math.max(0, Math.min(durationMs, segment.endMs));
    if (end <= start) return [];
    return [{ left: (start / durationMs) * 100, width: ((end - start) / durationMs) * 100 }];
  });
}

/**
 * CMの区間の合計の長さを求める
 *
 * @param segments CMの区間（ミリ秒）
 * @returns 合計（ミリ秒）
 */
export const totalSegmentMs = (segments: readonly { startMs: number; endMs: number }[]): number =>
  segments.reduce((sum, s) => sum + Math.max(0, s.endMs - s.startMs), 0);

/**
 * 録画1本の判定を決める（目安は判定の定数のまま）。失敗した録画と、ロゴが出ていないので判定から外した録画はnull
 *
 * @param check 録画1本の確認の結果
 * @returns 判定。判定から外すときはnull
 * @see docs/design/cm-detection.md §4.19
 */
export const checkVerdict = (check: CmCheckLike): CmLogoVerdict | null =>
  cmCheckRole(check) === 'judged' ? judgeCmLogo([check.matchRate]) : null;

/**
 * ロゴが出ていないので判定から外した録画か判定する
 *
 * @param check 録画1本の確認の結果
 * @returns 外した録画ならtrue
 * @see docs/design/cm-detection.md §4.19
 */
export const isAbsentCheck = (check: CmCheckLike): boolean => cmCheckRole(check) === 'absent';

/**
 * バーの色（判定のラベルの色）を決める
 *
 * @param verdict 判定
 * @returns 色合い。判定がなければnull
 */
export const verdictTone = (verdict: CmLogoVerdict | null): 'ok' | 'warn' | 'danger' | null =>
  verdict === 'good' ? 'ok' : verdict === 'caution' ? 'warn' : verdict === 'poor' ? 'danger' : null;

// ---- 操作のエラー ----

/**
 * APIの失敗を画面の文にする（何が起きたか＋できること）
 *
 * @param status 応答のHTTPのステータス
 * @param error 応答の`error`
 * @param reason ファイルの不備の理由
 * @returns 画面に出す文
 */
export function actionErrorText(
  status: number,
  error: string | undefined,
  reason?: string,
): string {
  if (error === 'bad_file' || error === 'bad_logo') return fileErrorText(reason);
  if (error === 'working_exists') return WORKING_EXISTS_TEXT;
  if (error === 'no_recording') return NO_RECORDING_TEXT;
  if (error === 'not_requested') return NOT_REQUESTED_TEXT;
  if (status === 409 || status === 404) return CONFLICT_TEXT;
  return FAILED_ACTION_TEXT;
}

/**
 * 候補の場面・ロゴの絵・サムネイルの画像のURLを作る
 *
 * @param logoId ロゴのID
 * @param name ファイル名
 * @returns URL
 */
export const logoFileUrl = (logoId: number, name: string): string =>
  `/api/settings/cm-skip/logos/${logoId}/files/${encodeURIComponent(name)}`;

/**
 * ロゴのデータ（Miruneの形）のURLを作る。読み込んだロゴの絵と位置を画面で描くのに使う
 *
 * @param logoId ロゴのID
 * @returns URL
 */
export const logoDataUrl = (logoId: number): string => `/api/settings/cm-skip/logos/${logoId}/data`;

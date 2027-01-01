/**
 * 「処理の状況」の上の要約（処理ごとの件数と状態）と、区画の並び順・開け閉めの既定を組み立てる。
 * ブラウザでも使うので、DBには触れない（副作用のない関数）。単体テストはprocessing-overview.test.ts。
 *
 * @see docs/design/settings.md §12.5
 * @module
 */
import { CAPTION_GROUP_TITLE } from './caption-search-messages';
import {
  SUMMARY_CONVERTING,
  SUMMARY_FAILED,
  SUMMARY_QUEUED,
  countText,
  waitingReason,
  waitingTone,
} from './convert-status-messages';
import { PROCESSING_SUMMARY, PROCESSING_TITLE as EXPORT_GROUP_TITLE } from './export-messages';
import {
  CM_GROUP_TITLE,
  CM_SUMMARY_DETECTING,
  CM_SUMMARY_FAILED,
  CM_SUMMARY_WAITING,
  CONVERT_GROUP_TITLE,
  JOB_SUMMARY,
  KEEP_COPY_GROUP_TITLE,
  KEEP_COPY_SUMMARY,
  SECTION_STATE_LABELS,
  STORE_COPY_GROUP_TITLE,
  STORE_COPY_SUMMARY,
  cmDetectWaitingReason,
  cmLogoWorkName,
  overviewOthersText,
  cmLogoWaitingReason,
  cmWaitingTone,
} from './processing-status-messages';
import type { ProcessingStatus } from './processing-status-wire';
import type { RunningRecording } from './transcript-status-wire';
import { TELOP_PROCESSING_GROUP_TITLE } from './telop-messages';
import { PROCESSING_GROUP_TITLE as TRANSCRIPT_GROUP_TITLE } from './transcript-messages';

/** 区画の種類（もとの並び順） */
export const PROCESSING_SECTION_KEYS = [
  'convert',
  'storeCopy',
  'cm',
  'keepCopy',
  'caption',
  'transcript',
  'telop',
  'export',
] as const;
/** 区画の種類 */
export type ProcessingSectionKey = (typeof PROCESSING_SECTION_KEYS)[number];

/**
 * 区画の状態。`failed`（失敗がある）・`unreadable`（状況を読めない）・`warn`（処理が進まない理由がある）は問題があるものとして先に出す。
 * `busy`は実行中がある、`waiting`は待ちのみ、`idle`は何もない、`off`は使用していない
 */
export type ProcessingSectionState = keyof typeof SECTION_STATE_LABELS;

/** 要約の1つの件数 */
export interface OverviewCount {
  /** 件数の名前（「変換中」など） */
  label: string;
  /** 件数の文（「3本」など） */
  text: string;
  /** 0でなければ色を付ける（失敗は赤、CMの位置が不明は注意の色）。色を付けないならnull */
  tone: 'danger' | 'warn' | null;
}

/** 要約に出す、処理中の1本と進み具合 */
export interface OverviewNow {
  /** 処理中の番組名（ロゴの解析は局の名前） */
  name: string;
  /** 進み具合（0〜100 %）。分からなければnull（バーを出さない） */
  percent: number | null;
  /** 残りの秒数。分からなければnull */
  etaSec: number | null;
  /** 同時に処理しているほかの数（「ほか1本」）。1本のみならnull */
  othersText: string | null;
}

/** 要約の1つの処理 */
export interface ProcessingOverviewItem {
  key: ProcessingSectionKey;
  /** 区画の見出し */
  title: string;
  state: ProcessingSectionState;
  /** 状態のラベル */
  stateText: string;
  /** 処理中の1本。処理中がない・番組名が分からないときはnull */
  now: OverviewNow | null;
  /** 件数。処理中の1本を出すときは、実行中の数を含めない。使用していない・読めないときは空 */
  counts: OverviewCount[];
}

/** 問題のある状態 */
const PROBLEM_STATES: ReadonlySet<ProcessingSectionState> = new Set([
  'failed',
  'unreadable',
  'warn',
]);

/**
 * 状態が問題のあるもの（失敗・読み込みの失敗・確認が必要）か
 *
 * @param state 区画の状態
 * @returns 問題があればtrue
 */
export const isProblemState = (state: ProcessingSectionState): boolean => PROBLEM_STATES.has(state);

/**
 * 区画を最初に開いておくか。広い画面では、問題がある・実行中・待ちがある区画を開き、何もない・使用していない区画は閉じる。
 * スマートフォンの幅では縦に長くなりやすいので、問題がある区画のみを開く（ほかは上の要約で件数を確かめられる）
 *
 * @param state 区画の状態
 * @param narrow スマートフォンの幅か
 * @returns 開いておくならtrue
 */
export const sectionOpenByDefault = (state: ProcessingSectionState, narrow = false): boolean =>
  narrow ? isProblemState(state) : state !== 'idle' && state !== 'off';

/**
 * 区画のアンカー（要約のタイルから飛ぶ先）のid
 *
 * @param key 区画の種類
 * @returns id
 */
export const sectionAnchor = (key: ProcessingSectionKey): string => `processing-${key}`;

const count = (label: string, n: number, tone: 'danger' | 'warn' | null = null, unit = '本') => ({
  label,
  text: unit === '本' ? countText(n) : `${n}${unit}`,
  tone: n > 0 ? tone : null,
});

/**
 * 数から、問題のないときの状態を決める
 *
 * @param running 実行中の数
 * @param waiting 待ちの数
 * @returns 状態
 */
const activityState = (running: number, waiting: number): ProcessingSectionState =>
  running > 0 ? 'busy' : waiting > 0 ? 'waiting' : 'idle';

/**
 * 要約の1つの処理を作る。処理中の1本を出すときは、件数の先頭（実行中の数）を外す（番組名の行が代わりに示す）
 *
 * @param key 区画の種類
 * @param title 区画の見出し
 * @param state 区画の状態
 * @param counts 件数（先頭が実行中の数）
 * @param now 処理中の1本。なければnull
 * @returns 要約の1つの処理
 */
const item = (
  key: ProcessingSectionKey,
  title: string,
  state: ProcessingSectionState,
  counts: OverviewCount[],
  now: OverviewNow | null = null,
): ProcessingOverviewItem => ({
  key,
  title,
  state,
  stateText: SECTION_STATE_LABELS[state],
  now,
  counts: now === null ? counts : counts.slice(1),
});

/**
 * 処理中の一覧の1本目から、要約に出す1本を作る
 *
 * @param list 処理中の一覧（番組名と進み具合）
 * @param unit ほかの数の単位（本、件）
 * @returns 1本目と、ほかの本数。一覧が空ならnull
 */
const nowOf = (
  list: readonly { name: string; percent: number | null; etaSec?: number | null }[],
  unit = '本',
): OverviewNow | null => {
  const [first] = list;
  if (first === undefined) return null;
  return {
    name: first.name,
    percent: first.percent,
    etaSec: first.etaSec ?? null,
    othersText: list.length > 1 ? overviewOthersText(list.length - 1, unit) : null,
  };
};

/**
 * 処理中の録画（字幕・文字起こし・テロップ）を、番組名の分かるものだけ一覧にする
 *
 * @param running 処理中の録画
 * @param names 録画の番号から番組名への対応
 * @returns 番組名と進み具合の一覧
 */
const namedRunning = (
  running: readonly RunningRecording[] | undefined,
  names: Record<number, string>,
): { name: string; percent: number | null }[] =>
  (running ?? []).flatMap((r) => {
    const name = names[r.recordingId];
    return name === undefined ? [] : [{ name, percent: r.percent }];
  });

/**
 * 処理の状況から、上の要約を組み立てる。出さない区画（追加していない文字起こし、バックアップ先がない、
 * 変換して残す間のDR（放送画質）を残す処理）は含めない。並びは{@link orderOverview}で問題のあるものを先にする
 *
 * @param data 処理の状況
 * @returns 処理ごとの要約（問題のあるものを先、使用していないものを最後）
 */
export function buildProcessingOverview(data: ProcessingStatus): ProcessingOverviewItem[] {
  const items: ProcessingOverviewItem[] = [];
  const dr = data.storeMode === 'dr';

  const c = data.convert;
  const convertCounts = [
    count(SUMMARY_CONVERTING, c.active.length),
    count(SUMMARY_QUEUED, c.queuedCount),
    count(SUMMARY_FAILED, c.failedCount, 'danger'),
  ];
  if (dr && c.active.length === 0 && c.queuedCount === 0 && c.failedCount === 0) {
    items.push(item('convert', CONVERT_GROUP_TITLE, 'off', []));
  } else {
    const reason = waitingReason({
      queuedCount: c.queuedCount,
      activeCount: c.active.length,
      machines: c.machines,
      hour: c.hour,
    });
    const state: ProcessingSectionState =
      c.failedCount > 0
        ? 'failed'
        : reason !== null && waitingTone(reason) === 'warn'
          ? 'warn'
          : activityState(c.active.length, c.queuedCount);
    items.push(
      item(
        'convert',
        CONVERT_GROUP_TITLE,
        state,
        convertCounts,
        nowOf(c.active.map((a) => ({ name: a.programName, percent: a.percent, etaSec: a.etaSec }))),
      ),
    );
  }

  if (dr) {
    const s = data.storeCopy;
    items.push(
      item(
        'storeCopy',
        STORE_COPY_GROUP_TITLE,
        s.failedCount > 0 ? 'failed' : activityState(s.activeCount, s.pendingCount),
        [
          count(STORE_COPY_SUMMARY.active, s.activeCount),
          count(STORE_COPY_SUMMARY.pending, s.pendingCount),
          count(STORE_COPY_SUMMARY.failed, s.failedCount, 'danger'),
        ],
        nowOf(s.active.map((a) => ({ name: a.programName, percent: a.percent }))),
      ),
    );
  }

  const cm = data.cm;
  if (!cm.used) {
    items.push(item('cm', CM_GROUP_TITLE, 'off', []));
  } else {
    const detectReason = cmDetectWaitingReason({
      waiting: cm.detect.waiting,
      active: cm.detect.active.length,
      machines: cm.machines,
      gate: cm.gate,
      hour: cm.hour,
    });
    const logoReason = cmLogoWaitingReason({
      waiting: cm.logo.waiting,
      active: cm.logo.active.length,
      machines: cm.machines,
      gate: cm.gate,
    });
    const warn =
      cm.mismatch.length > 0 ||
      (detectReason !== null && cmWaitingTone(detectReason) === 'warn') ||
      (logoReason !== null && cmWaitingTone(logoReason) === 'warn');
    // CMの位置が分からなかった番組はふつうにあるので、それだけでは問題としない（数に注意の色を付けるのみ）
    const state: ProcessingSectionState = !cm.queueReadable
      ? 'unreadable'
      : warn
        ? 'warn'
        : activityState(
            cm.detect.active.length + cm.logo.active.length,
            cm.detect.waiting + cm.logo.waiting,
          );
    items.push(
      item(
        'cm',
        CM_GROUP_TITLE,
        state,
        [
          count(CM_SUMMARY_DETECTING, cm.detect.active.length),
          count(CM_SUMMARY_WAITING, cm.detect.waiting),
          count(CM_SUMMARY_FAILED, cm.failures.count, 'warn'),
        ],
        // 番組ごとの解析は進み具合を持たない。ロゴの解析は局の名前と進み具合を出す
        nowOf([
          ...cm.detect.active.map((a) => ({ name: a.programName ?? a.channelName, percent: null })),
          ...cm.logo.active.map((a) => ({
            name: cmLogoWorkName(a.channelName),
            percent: a.percent,
            etaSec: a.etaSec,
          })),
        ]),
      ),
    );
  }

  const k = data.keepCopy;
  items.push(
    item(
      'keepCopy',
      KEEP_COPY_GROUP_TITLE,
      activityState(k.copying.length, k.pendingCount),
      [
        count(KEEP_COPY_SUMMARY.active, k.copying.length),
        count(KEEP_COPY_SUMMARY.pending, k.pendingCount),
      ],
      nowOf(k.copying.map((a) => ({ name: a.programName, percent: a.percent }))),
    ),
  );

  const jobLine = (
    key: ProcessingSectionKey,
    title: string,
    line: {
      readable: boolean;
      waiting: number;
      running: number;
      current?: RunningRecording[] | undefined;
    },
  ) =>
    line.readable
      ? item(
          key,
          title,
          activityState(line.running, line.waiting),
          [
            count(JOB_SUMMARY.active, line.running, null, '件'),
            count(JOB_SUMMARY.pending, line.waiting, null, '件'),
          ],
          nowOf(namedRunning(line.current, data.recordingNames), '件'),
        )
      : item(key, title, 'unreadable', []);
  items.push(
    jobLine('caption', CAPTION_GROUP_TITLE, {
      readable: data.caption.readable,
      waiting: data.caption.waiting,
      running: data.caption.active,
      current: data.caption.current,
    }),
  );
  if (data.transcript.visible)
    items.push(jobLine('transcript', TRANSCRIPT_GROUP_TITLE, data.transcript));
  if (data.telop.visible) items.push(jobLine('telop', TELOP_PROCESSING_GROUP_TITLE, data.telop));

  const e = data.export;
  if (e.visible) {
    items.push(
      item(
        'export',
        EXPORT_GROUP_TITLE,
        e.failedCount > 0
          ? 'failed'
          : e.held
            ? 'warn'
            : activityState(e.active.length, e.pendingCount),
        [
          count(PROCESSING_SUMMARY.active, e.active.length),
          count(PROCESSING_SUMMARY.pending, e.pendingCount),
          count(PROCESSING_SUMMARY.failed, e.failedCount, 'danger'),
        ],
        nowOf(e.active.map((a) => ({ name: a.programName, percent: a.percent }))),
      ),
    );
  }

  return orderOverview(items);
}

/**
 * 要約の並びを決める。問題のあるもの → ほか → 使用していないもの。同じ組の中はもとの並びのまま
 * （数秒おきの取り直しで、実行中と何もないの間を行き来しても並びが動かないようにする）
 *
 * @param items 処理ごとの要約（もとの並び）
 * @returns 並べ替えた新しい配列
 */
export function orderOverview(items: readonly ProcessingOverviewItem[]): ProcessingOverviewItem[] {
  const rank = (state: ProcessingSectionState): number =>
    isProblemState(state) ? 0 : state === 'off' ? 2 : 1;
  return items
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => rank(a.entry.state) - rank(b.entry.state) || a.index - b.index)
    .map(({ entry }) => entry);
}

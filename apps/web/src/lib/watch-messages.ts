/**
 * 再生画面の文言。続きから再生、連続再生、視聴済み、CMスキップ、チャプター送り、録画がない区間の案内を含む。
 *
 * 副作用なし。単体テストで内部用語の混入と文末を確かめる。
 *
 * @see docs/design/ui-wording.md
 * @see docs/design/cm-detection.md §4.11
 * @see docs/design/split-recordings.md §4.1
 * @module
 */

import { formatClock } from './format';
import { formatPlayTime } from './player-seek';
import type { TimelineGap } from './watch-timeline';
import type { WatchProgress } from './watch-resume';

/**
 * 再生画面の、続きの位置があるときのボタンの文字。位置を添える（「続きから再生（12:34）」）。
 *
 * @param positionSec 続きの位置（秒）
 * @returns ボタンの文字
 */
export function resumeLabel(positionSec: number): string {
  return `続きから再生（${formatPlayTime(positionSec, positionSec)}）`;
}

/**
 * 場面から開いたとき（`?t=`）の主のボタンの文字（`docs/design/capture.md §7.3`、`docs/design/caption-search.md §6.3`）。
 *
 * @param positionSec 場面の位置（秒）
 * @returns ボタンの文字
 */
export function sceneLabel(positionSec: number): string {
  return `${formatPlayTime(positionSec, positionSec)}から再生`;
}

/**
 * `?t=`の値を、シークバー上の秒（0 ≦ t < 全長の整数）にする。
 *
 * @param raw `?t=`の値
 * @param totalSec 全長（秒）
 * @returns 秒。読めない値や全長以上はnull
 */
export function parseSceneSec(raw: string | string[] | undefined, totalSec: number): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || !/^\d{1,6}$/.test(value)) return null;
  const sec = Number(value);
  return sec < totalSec ? sec : null;
}

export const RESTART_LABEL = '最初から';

/** 音声の文字起こしを字幕として出し始めたときに、少しの間出す1文（`docs/design/playback.md §11.8`） */
export const TRANSCRIPT_NOTICE =
  'この字幕は、番組の音声を文字に起こしたものです。誤りが含まれることがあります。';

/** 最後まで再生したあとの案内と、もう一度始めから見るボタン */
export const ENDED_NOTICE = '最後まで再生しました。';
export const REPLAY_LABEL = 'もう一度視聴';

/** 連続再生：見終わったときの次の回の予告（`docs/design/series-playthrough.md §6`、`§8.4`） */
export const NEXT_EPISODE_LABEL = '次の回';
export const PLAY_NOW_LABEL = '今すぐ再生';
export const CANCEL_NEXT_LABEL = '取り消す';
export const PLAY_NEXT_LABEL = '次の回を再生';
export const UNATTENDED_STOPPED_NOTICE =
  '操作がないまま次の回の自動再生が3回続いたため、自動再生を停止しました。';
/** 次の回を続きの位置から始めたとき、映像の上に3秒出す */
export const CONTINUED_NOTICE = '前回の続きから再生しています。';
/** 「同じシリーズ」のカードの小見出しと切り替え。切り替えは設定「シリーズの連続再生」と同じ値 */
export const OTHER_EPISODES_LABEL = 'ほかの回';
export const AUTO_NEXT_LABEL = '次の回を自動で再生する';

/**
 * 次の回が始まるまでの秒数の表示（1秒ごとに減る。読み上げない）。
 *
 * @param seconds 始まるまでの秒数
 * @returns 表示の文
 */
export function nextEpisodeCountdown(seconds: number): string {
  return `${seconds}秒後に再生します。`;
}

/**
 * 予告が出たときに1回だけ読み上げる文。
 *
 * @param title 次の回のタイトル
 * @param seconds 始まるまでの秒数
 * @returns 読み上げる文
 */
export function nextEpisodeAnnouncement(title: string, seconds: number): string {
  return `${NEXT_EPISODE_LABEL}、${title}。${nextEpisodeCountdown(seconds)}`;
}

/** 見終わった番組のバッジ（録画一覧） */
export const FINISHED_BADGE = '視聴済み';

/** 録画一覧の行と番組の詳細のボタン（1つで切り替える） */
export const MARK_WATCHED_LABEL = '視聴済みにする';
export const MARK_UNWATCHED_LABEL = '未視聴に戻す';
export const WATCHED_SAVE_FAILED = '視聴の状態を保存できませんでした。もう一度お試しください。';

/**
 * 見た割合（0〜100の整数。1 %未満は1 %、見終わる手前は99 %）。
 *
 * @param ratio 見た割合（0〜1）
 * @returns パーセント
 */
export function watchPercent(ratio: number): number {
  return Math.min(99, Math.max(1, Math.round(ratio * 100)));
}

/**
 * 録画一覧の見た割合のバーの読み上げ・ツールチップ。
 *
 * @param progress 視聴の進捗
 * @returns 読み上げの文
 */
export function progressBarLabel(progress: WatchProgress): string {
  return `視聴の進み具合${watchPercent(progress.ratio)} %`;
}

/*
 * CMの区間（docs/design/cm-detection.md §4.11・§4.14・§4.16）。番宣もCMと呼ぶ
 */

/** 区間の中で出すボタン（キーは当てない）と、その読み上げ */
export const CM_SKIP_LABEL = 'スキップ';
export const CM_SKIP_ARIA_LABEL = 'CMをスキップ';
/** 操作部の列と「その他」の切り替え（ユーザーごと、既定オフ） */
export const CM_AUTO_SKIP_LABEL = 'CMを自動でスキップする';
/** 自動でスキップしたときに3秒出す知らせと、スキップした区間の先頭へ戻るボタン */
export const CM_SKIPPED_NOTICE = 'CMをスキップしました';
export const CM_SKIP_BACK_LABEL = '戻る';
export const CM_SKIP_BACK_ARIA_LABEL = 'スキップしたCMの先頭に戻る';
/** 切り替えを保存できなかったとき（映像の上に短く出す） */
export const CM_AUTO_SKIP_SAVE_FAILED = '設定を保存できませんでした';

/*
 * チャプター送り（docs/design/cm-detection.md §4.21）。CMの区間のある番組のみ、30秒戻る・進むの代わりに出すアイコンのボタンの
 * 読み上げと、ポインタを載せたときの説明。キーは当てない。「チャプター」は利用者の言葉（レコーダーと同じ）で、このボタンのみに使う
 */
export const CHAPTER_PREV_LABEL = '前のチャプター';
export const CHAPTER_NEXT_LABEL = '次のチャプター';
/** 最後のチャプターで、次のチャプターのボタンにポインタを載せたときの説明（ボタンは押せない） */
export const CHAPTER_NEXT_NONE = '次のチャプターはありません';

/*
 * 録画がない区間（docs/design/split-recordings.md §4.1、§7.2）。放送の途中で録画が中断して録画が分かれたとき、
 * シークバーの途中にできる空きの文。時刻は放送の時刻
 */

/** 放送の時刻にした、録画がない区間 */
export interface GapClock {
  /** 区間の先頭の時刻 */
  startAt: Date;
  /** 区間の終わりの時刻 */
  endAt: Date;
}

/**
 * シークバー上の秒の区間を放送の時刻にする。
 *
 * @param gap シークバー上の録画がない区間
 * @param programStart 番組の放送開始の日時
 * @param offsetMs シークバーの先頭のずれ（ミリ秒）
 * @returns 放送の時刻にした区間
 */
export function gapClock(gap: TimelineGap, programStart: Date, offsetMs: number): GapClock {
  const at = (sec: number) => new Date(programStart.getTime() + offsetMs + sec * 1000);
  return { startAt: at(gap.startSec), endAt: at(gap.endSec) };
}

/**
 * 区間の長さ（秒）。1秒未満は1秒にする。
 *
 * @param gap 録画がない区間
 * @returns 秒数
 */
const gapSeconds = (gap: TimelineGap): number => Math.max(1, Math.round(gap.endSec - gap.startSec));

/**
 * 区間の長さの表示。1分に満たなければ秒（「約30秒」）、それ以上は分（「約2分」）。
 *
 * @param gap 録画がない区間
 * @returns 表示の文
 */
export function gapDurationLabel(gap: TimelineGap): string {
  const sec = gapSeconds(gap);
  return sec < 60 ? `約${sec}秒` : `約${Math.round(sec / 60)}分`;
}

/**
 * 区間の時刻の表示。1分に満たなければ「21:14ごろ」、それ以上は「21:14〜21:16」。
 *
 * @param gap 録画がない区間
 * @param clock 放送の時刻にした区間
 * @returns 表示の文
 */
export function gapRangeLabel(gap: TimelineGap, clock: GapClock): string {
  return gapSeconds(gap) < 60
    ? `${formatClock(clock.startAt)}ごろ`
    : `${formatClock(clock.startAt)}〜${formatClock(clock.endAt)}`;
}

/**
 * 空白にポインタを載せたときの吹き出しと、バーの読み上げ（`aria-valuetext`）。
 *
 * @param gap 録画がない区間
 * @param clock 放送の時刻にした区間
 * @returns 吹き出しの文
 */
export function gapTooltip(gap: TimelineGap, clock: GapClock): string {
  return `録画がない区間（${gapRangeLabel(gap, clock)}）`;
}

/**
 * 番組のカードと詳細に出す文。
 * 1か所：「放送の途中で録画が中断したため、21:14〜21:16（約2分）は録画がありません。」
 * 2か所以上：「録画がない区間が2か所あります（21:14〜21:16、21:40〜21:41）。」
 *
 * @param gaps 録画がない区間
 * @param programStart 番組の放送開始の日時
 * @param offsetMs シークバーの先頭のずれ（ミリ秒）
 * @returns 文。録画がない区間がなければnull
 */
export function describeGaps(
  gaps: readonly TimelineGap[],
  programStart: Date,
  offsetMs: number,
): string | null {
  const first = gaps[0];
  if (first === undefined) return null;
  const label = (gap: TimelineGap) => gapRangeLabel(gap, gapClock(gap, programStart, offsetMs));
  if (gaps.length === 1) {
    return `放送の途中で録画が中断したため、${label(first)}（${gapDurationLabel(first)}）は録画がありません。`;
  }
  return `録画がない区間が${gaps.length}か所あります（${gaps.map(label).join('、')}）。`;
}

/*
 * 録画の境目の案内（docs/design/split-recordings.md §4.2、§5.2、§6.1）。映像の上に3秒出す
 */

/** バーで録画がない区間を選んだとき */
export const GAP_SELECTED_NOTICE = '録画がない区間です。続きの録画から再生します。';
/** 録画中の番組で、まだ録画していない位置を選んだとき（録画できているところの手前へ移動する） */
export const LIVE_EDGE_NOTICE = '最もリアルタイムに近い位置から再生します。';
/** 録画の終わりから次の録画へ切り替える間 */
export const NEXT_PART_LOADING = '続きの録画を読み込み中です。';
/**
 * 次の録画が始まったとき、スキップした録画がない区間の案内（2秒未満の境目では出さない）。
 *
 * @param gap スキップした録画がない区間
 * @returns 案内の文
 */
export function gapSkippedNotice(gap: TimelineGap): string {
  return `録画がない区間（${gapDurationLabel(gap)}）をスキップしました。`;
}
/** 境目で映像の種類が変わるとき */
export const SWITCHED_TO_CONVERTED_NOTICE =
  'ここからはDR（放送画質）の録画がないため、変換済みの映像で再生します。';
export const SWITCHED_TO_BROADCAST_NOTICE =
  'ここからは変換済みの映像がないため、DR（放送画質）で再生します。';
/** 「再生する映像」の一覧で、一部の録画にしかない映像に添える */
export const PARTIAL_SOURCE_HINT = '一部のみ';

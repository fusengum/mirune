/**
 * 設定「テロップの読み取り」の状態のカード1枚ぶんの組み立て。
 *
 * 文字起こし（transcript-card.ts）と同じ形で、取得の進みのバー・量・速さ・残りは持たない。副作用なし。
 *
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
import { FALLING_BEHIND_MIN_BACKLOG } from './transcript-card';
import {
  ABSENT_BADGE,
  FETCH_FAILED_BADGE,
  IDLE_BADGE,
  OFF_BADGE,
  PREPARING_BADGE,
  RUNNING_BADGE,
  WAITING_BADGE,
} from './transcript-messages';
import {
  blockedHasTranscriptLink,
  telopBlockedText,
  telopFetchFailureText,
} from './telop-messages';
import type { TelopStatus, TelopWorker } from './telop-status-wire';

/** カードの種類（状態） */
export type TelopCardKind =
  'absent' | 'preparing' | 'downloading' | 'fetch-failed' | 'off' | 'waiting' | 'running' | 'idle';

/** カード1枚ぶんの表示の指示 */
export interface TelopCard {
  kind: TelopCardKind;
  /** 状態を示すバッジの文言 */
  badge: string;
  /** バッジの色合い */
  tone: 'ok' | 'line' | 'warn' | 'danger';
  /** 追加していない（設定のカードと一覧のカードを出さない） */
  absent: boolean;
  /** 待ち・今日完了・長さの3つの数を出す */
  tiles: boolean;
  /** 「処理の方法」と「読み取り済み」の行を出す */
  facts: boolean;
  /** 止まっている理由の文（なければnull） */
  blockedText: string | null;
  /** 止まっている理由に、文字起こしの画面へのリンクを添える */
  transcriptLink: boolean;
  /** 取得の失敗の文（取得に失敗のときのみ） */
  fetchFailure: string | null;
  /** 今の番組の進みを出す。止まっているときは灰色にして「一時停止中」 */
  current: 'running' | 'paused' | null;
  /** 読み取りが放送に追いついていない、と注意する */
  fallingBehind: boolean;
  /** NVIDIAのGPUを使っているか（cudaのとき） */
  gpu: boolean;
}

const base = {
  absent: false,
  tiles: false,
  facts: false,
  blockedText: null,
  transcriptLink: false,
  fetchFailure: null,
  current: null,
  fallingBehind: false,
} as const;

/**
 * マシン1台ぶんのカードの表示を決める
 *
 * @param worker テロップの読み取りを受けるマシンの状態
 * @param status 全体の状況
 * @returns カードの表示の指示
 */
export function deriveTelopCard(worker: TelopWorker, status: TelopStatus): TelopCard {
  const gpu = worker.provider === 'cuda';
  if (worker.state === 'absent') {
    return { ...base, kind: 'absent', badge: ABSENT_BADGE, tone: 'line', absent: true, gpu };
  }
  if (worker.state === 'unreachable') {
    return { ...base, kind: 'preparing', badge: PREPARING_BADGE, tone: 'warn', gpu };
  }
  if (worker.state === 'downloading') {
    return { ...base, kind: 'downloading', badge: PREPARING_BADGE, tone: 'warn', gpu };
  }
  if (worker.state === 'error') {
    return {
      ...base,
      kind: 'fetch-failed',
      badge: FETCH_FAILED_BADGE,
      tone: 'danger',
      fetchFailure: telopFetchFailureText(worker.error),
      gpu,
    };
  }

  // 使える（ready）
  if (!status.settings.enabled) {
    return { ...base, kind: 'off', badge: OFF_BADGE, tone: 'line', facts: true, gpu };
  }
  if (worker.blocked !== null) {
    return {
      ...base,
      kind: 'waiting',
      badge: WAITING_BADGE,
      tone: 'line',
      tiles: true,
      facts: true,
      blockedText: telopBlockedText(worker.blocked, worker.window),
      transcriptLink: blockedHasTranscriptLink(worker.blocked),
      current: worker.current === null ? null : 'paused',
      gpu,
    };
  }
  if (status.backlog === 0 && worker.current === null) {
    return { ...base, kind: 'idle', badge: IDLE_BADGE, tone: 'ok', tiles: true, facts: true, gpu };
  }
  return {
    ...base,
    kind: 'running',
    badge: RUNNING_BADGE,
    tone: 'ok',
    tiles: true,
    facts: true,
    current: worker.current === null ? null : 'running',
    fallingBehind:
      !gpu &&
      status.backlog !== null &&
      status.backlog >= FALLING_BEHIND_MIN_BACKLOG &&
      status.backlog > status.today.count,
    gpu,
  };
}

/**
 * 最近の読み取りのカードに出すものを決める
 *
 * 使える状態（待ち・動作中・完了待ち）のマシンが1台でもあれば、読み取り中の番組のセクションを出す。
 * 完了した番組があれば、オフや取得中でもカードを出す。追加していない・取得中・取得に失敗のみで
 * 完了した番組もなければ、カードごと出さない。
 *
 * @param workers テロップの読み取りを受けるマシン
 * @param status 全体の状況
 * @returns `show`はカードを出すか、`live`は読み取り中の番組のセクションを出すか
 */
export function telopRecentSections(
  workers: readonly TelopWorker[],
  status: TelopStatus,
): { show: boolean; live: boolean } {
  const live = workers.some((w) => {
    const kind = deriveTelopCard(w, status).kind;
    return kind === 'waiting' || kind === 'running' || kind === 'idle';
  });
  return { show: live || status.recent.length > 0, live };
}

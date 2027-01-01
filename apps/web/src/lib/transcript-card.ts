/**
 * 設定「音声の文字起こし」の状態のカード1枚ぶんの組み立て。
 *
 * Redisのキーの`state`・`blocked`、設定のオン・オフ、待ちの数から、カードのバッジ、色、出すもの、取得の進みを決める。副作用なし。
 *
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
import {
  ABSENT_BADGE,
  FETCH_FAILED_BADGE,
  IDLE_BADGE,
  OFF_BADGE,
  PREPARING_BADGE,
  RUNNING_BADGE,
  WAITING_BADGE,
  blockedText,
  downloadEtaSec,
  downloadPercent,
  downloadSizeText,
  downloadSpeedText,
  etaText,
  fetchFailureText,
} from './transcript-messages';
import type { TranscriptStatus, TranscriptWorker } from './transcript-status-wire';

/** カードの種類（状態） */
export type TranscriptCardKind =
  'absent' | 'preparing' | 'downloading' | 'fetch-failed' | 'off' | 'waiting' | 'running' | 'idle';

/** モデルの取得の進みの表示 */
export interface TranscriptCardDownload {
  /** 割合（0〜100）。全体が分からなければnull */
  percent: number | null;
  /** 「2.1 GB／4.8 GB」。全体が分からなければnull */
  size: string | null;
  /** 取得の速さの文。分からなければnull */
  speed: string | null;
  /** 残りの時間の文。分からなければnull */
  eta: string | null;
}

/** カード1枚ぶんの表示の指示 */
export interface TranscriptCard {
  kind: TranscriptCardKind;
  /** 状態を示すバッジの文言 */
  badge: string;
  /** バッジの色合い */
  tone: 'ok' | 'line' | 'warn' | 'danger';
  /** 追加していない（設定を操作できない形にする） */
  absent: boolean;
  /** 待ち・今日完了・長さの3つの数を出す */
  tiles: boolean;
  /** 「処理の方法」と「文字起こし済み」の行を出す */
  facts: boolean;
  /** 止まっている理由の文（なければnull） */
  blockedText: string | null;
  /** 取得の進み（取得中と、取得に失敗して中断したとき） */
  download: TranscriptCardDownload | null;
  /** 取得の失敗の文（取得に失敗のときのみ） */
  fetchFailure: string | null;
  /** 追加していない環境にNVIDIAのGPUがない、と案内する */
  noGpuWarning: boolean;
  /** 今の番組の進みを出す。止まっているときは灰色にして「一時停止中」 */
  current: 'running' | 'paused' | null;
  /** 文字起こしが放送に追いついていない、と注意する */
  fallingBehind: boolean;
  /** NVIDIAのGPUを使っているか（cudaのとき） */
  gpu: boolean;
}

/** GPUなしで、待ちがこの数以上かつ今日済んだ数より多いとき、追いついていないと見る（待ちの履歴を持たないための目安なので、この値にした） */
export const FALLING_BEHIND_MIN_BACKLOG = 20;

const base = {
  absent: false,
  tiles: false,
  facts: false,
  blockedText: null,
  download: null,
  fetchFailure: null,
  noGpuWarning: false,
  current: null,
  fallingBehind: false,
} as const;

/**
 * 取得の進みを表示用の文にする
 *
 * @param worker マシンの状態
 * @returns 取得の進み。取得していなければ`null`
 */
function downloadOf(worker: TranscriptWorker): TranscriptCardDownload | null {
  const d = worker.download;
  if (d === null) return null;
  const known = d.totalBytes > 0;
  const eta = downloadEtaSec(d);
  return {
    percent: downloadPercent(d),
    size: known ? downloadSizeText(d) : null,
    speed: downloadSpeedText(d.bytesPerSec),
    eta: eta === null ? null : etaText(eta),
  };
}

/**
 * マシン1台ぶんのカードの表示を決める
 *
 * @param worker 文字起こしを受けるマシンの状態
 * @param status 全体の状況
 * @returns カードの表示の指示
 */
export function deriveCard(worker: TranscriptWorker, status: TranscriptStatus): TranscriptCard {
  const gpu = worker.device === 'cuda';
  if (!worker.configured || worker.state === 'absent') {
    return {
      ...base,
      kind: 'absent',
      badge: ABSENT_BADGE,
      tone: 'line',
      absent: true,
      noGpuWarning: !worker.nvidia,
      gpu,
    };
  }
  if (worker.state === 'unreachable') {
    return { ...base, kind: 'preparing', badge: PREPARING_BADGE, tone: 'warn', gpu };
  }
  if (worker.state === 'downloading') {
    return {
      ...base,
      kind: 'downloading',
      badge: PREPARING_BADGE,
      tone: 'warn',
      download: downloadOf(worker),
      gpu,
    };
  }
  if (worker.state === 'error') {
    return {
      ...base,
      kind: 'fetch-failed',
      badge: FETCH_FAILED_BADGE,
      tone: 'danger',
      download: downloadOf(worker),
      fetchFailure: fetchFailureText(worker.error),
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
      blockedText: blockedText(worker.blocked, worker.window),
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
 * 最近の文字起こしのカードに出すものを決める
 *
 * 使える状態（待ち・動作中・完了待ち）のマシンが1台でもあれば、文字起こし中の番組のセクションを出す。
 * 完了した番組があれば、オフや取得中でもカードを出す。追加していない・取得中・取得に失敗のみで
 * 完了した番組もなければ、カードごと出さない。待ちのセクションは、待ちの番組があるときのみ（オフでは空）。
 *
 * @param workers 文字起こしを受けるマシン
 * @param status 全体の状況
 * @returns `show`はカードを出すか、`live`は文字起こし中の番組のセクションを出すか
 */
export function recentCardSections(
  workers: readonly TranscriptWorker[],
  status: TranscriptStatus,
): { show: boolean; live: boolean } {
  const live = workers.some((w) => {
    const kind = deriveCard(w, status).kind;
    return kind === 'waiting' || kind === 'running' || kind === 'idle';
  });
  return { show: live || status.recent.length > 0, live };
}

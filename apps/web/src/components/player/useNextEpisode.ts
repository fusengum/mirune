/**
 * 連続再生のフック（再生画面）。
 *
 * 見終わったら次の回をサーバーに聞き直し、予告を出して数え、0秒か「今すぐ再生」で次の回の再生画面へ移る
 * （`router.replace`。戻るで見終わった回をさかのぼらない）。取り消しは、「取り消す」、Esc、映像の面を押す
 * （面の側で`cancel`を呼ぶ）、「もう一度見る」（面の側が`ended`を外す）。
 *
 * @see docs/design/series-playthrough.md §6
 * @module
 */

'use client';

import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { writePlayNext } from '../../lib/play-next';
import { NEXT_EPISODE_COUNTDOWN_SEC, shouldAutoAdvance } from '../../lib/series-next';

/** 見終わったときに出す次の回（`GET /api/programs/<番組>/next-episode`の`next`） */
export interface NextEpisodeInfo {
  /** 次の回の番組id */
  programId: number;
  /** 次の回の再生に使うメディアid */
  mediaId: number;
  /** 次の回の番組名 */
  title: string;
  /** 次の回の放送開始時刻 */
  startAt: Date;
  /** サムネイルがあるか */
  hasThumbnail: boolean;
  /** 録画のない回を飛ばしたときの案内文。飛ばしていなければ`null` */
  skippedText: string | null;
}

/**
 * 予告の出し方：counting＝秒数を数えている、waiting＝押すまで待つ（自動がオフ、または取り消したあと）、
 * stopped＝操作がないまま続いたので自動では始めない（押すまで待つ）
 */
export type NextPhase = 'counting' | 'waiting' | 'stopped';

/** 次の回の予告の表示状態と操作 */
export interface NextEpisodeView {
  /** 見終わっているか。falseは終わりの前に出している予告（秒読みも自動の移動もしない） */
  ended: boolean;
  /** 次の回の情報 */
  info: NextEpisodeInfo;
  /** 予告の出し方 */
  phase: NextPhase;
  /** 自動で移るまでの残り秒数（0以上） */
  secondsLeft: number;
  /** 「今すぐ再生」「次の回を再生」 */
  play: () => void;
  /** 「取り消す」（秒数を止めて、押すまで待つ） */
  cancel: () => void;
}

/** {@link useNextEpisode}の引数 */
interface Options {
  /** いま再生している番組のid */
  programId: number;
  /** 最後まで再生して「見終わった」面になっているか */
  ended: boolean;
  /**
   * 見終わる前に予告を出すか（イマーシブの再生画面。終わりの30秒前から。docs/design/immersive-mode.md §19）。
   * 次の回を聞いて見せるのみで、秒読みは見終わってから始まる。既定はfalse（見終わってから）
   */
  preview?: boolean;
  /** この回へ自動で移ってくるまでに、操作がないまま続けて移った回数 */
  arrivedUnattended: number;
  /** 操作（クリック、タッチ、キー）を見張る範囲 */
  rootRef: RefObject<HTMLElement | null>;
  /** 再生している映像の要素（次の回へ音量・消音を引き継ぐ） */
  videoRef: RefObject<HTMLVideoElement | null>;
  /** 選択している再生の速さ（次の回へ引き継ぐ） */
  speed: number;
}

/**
 * 次の回の応答を検証して読み取る。
 *
 * @param body `GET /api/programs/{id}/next-episode`の応答本文
 * @returns 次の回と自動で移る設定。形が合わなければ`null`
 */
function parseResponse(body: unknown): { next: NextEpisodeInfo | null; autoNext: boolean } | null {
  if (typeof body !== 'object' || body === null) return null;
  const { next, autoNext } = body as { next?: unknown; autoNext?: unknown };
  if (typeof autoNext !== 'boolean') return null;
  if (next === null) return { next: null, autoNext };
  if (typeof next !== 'object') return null;
  const n = next as Record<string, unknown>;
  const startAt = typeof n.startAt === 'string' ? new Date(n.startAt) : null;
  if (
    typeof n.programId !== 'number' ||
    typeof n.mediaId !== 'number' ||
    typeof n.title !== 'string' ||
    typeof n.hasThumbnail !== 'boolean' ||
    startAt === null ||
    Number.isNaN(startAt.getTime())
  ) {
    return null;
  }
  const skippedText = typeof n.skippedText === 'string' ? n.skippedText : null;
  return {
    autoNext,
    next: {
      programId: n.programId,
      mediaId: n.mediaId,
      title: n.title,
      startAt,
      hasThumbnail: n.hasThumbnail,
      skippedText,
    },
  };
}

/**
 * 連続再生の状態を作る。見終わったら次の回をサーバーに聞き直し、予告を出して秒数を数え、自動で次の回へ移る。
 *
 * @param input 番組のid、見終わったか、予告を先に出すか、操作を見張る範囲、映像の要素、再生の速さ
 * @returns 予告の表示状態と操作。次の回がない・予告を出す時でないときは`null`
 */
export function useNextEpisode({
  programId,
  ended,
  preview = false,
  arrivedUnattended,
  rootRef,
  videoRef,
  speed,
}: Options): NextEpisodeView | null {
  const router = useRouter();
  const [loaded, setLoaded] = useState<{
    info: NextEpisodeInfo;
    phase: NextPhase;
    unattended: number;
  } | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(NEXT_EPISODE_COUNTDOWN_SEC);
  /** この回を見ている間に、利用者の操作があったか（あれば続けた回数を0に戻す） */
  const interactedRef = useRef(false);
  const movedRef = useRef(false);

  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    const mark = () => {
      interactedRef.current = true;
    };
    root.addEventListener('pointerdown', mark);
    root.addEventListener('keydown', mark);
    return () => {
      root.removeEventListener('pointerdown', mark);
      root.removeEventListener('keydown', mark);
    };
  }, [rootRef]);

  // 見終わった時点で、次の回を聞き直す（予告のあとで消えた回を指さないように）。終わりの前の予告は、出し始めるときに聞く
  const active = ended || preview;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`/api/programs/${programId}/next-episode`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) return;
        const parsed = parseResponse(await response.json());
        if (parsed?.next == null) return;
        const unattended = interactedRef.current ? 0 : arrivedUnattended;
        setSecondsLeft(NEXT_EPISODE_COUNTDOWN_SEC);
        setLoaded({
          info: parsed.next,
          unattended,
          phase: !parsed.autoNext
            ? 'waiting'
            : shouldAutoAdvance(unattended)
              ? 'counting'
              : 'stopped',
        });
      } catch {
        // 聞けなかったときは、ふだんの面（もう一度見る）
      }
    })();
    return () => {
      controller.abort();
      setLoaded(null);
    };
  }, [active, programId, arrivedUnattended]);

  const go = useCallback(
    (auto: boolean) => {
      if (loaded === null || movedRef.current) return;
      movedRef.current = true;
      const video = videoRef.current;
      writePlayNext({
        programId: loaded.info.programId,
        // 自動で移ったときだけ数える。「今すぐ再生」「次の回を再生」は利用者の操作なので0に戻す
        unattended: auto ? loaded.unattended + 1 : 0,
        speed,
        muted: video?.muted ?? false,
        volume: video?.volume ?? 1,
      });
      const query = new URLSearchParams(window.location.search);
      query.set('via', 'next');
      router.replace(`/watch/${loaded.info.mediaId}?${query.toString()}`);
    },
    [loaded, router, speed, videoRef],
  );

  // 秒読みと自動の移動は見終わってから
  const counting = ended && loaded?.phase === 'counting';
  useEffect(() => {
    if (!counting) return;
    const timer = setInterval(() => {
      setSecondsLeft((value) => value - 1);
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [counting]);
  useEffect(() => {
    if (counting && secondsLeft <= 0) go(true);
  }, [counting, secondsLeft, go]);

  const cancel = useCallback(() => {
    setLoaded((value) => (value === null ? value : { ...value, phase: 'waiting' }));
  }, []);

  // Escで取り消す
  useEffect(() => {
    if (!counting) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancel();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [counting, cancel]);

  const play = useCallback(() => {
    go(false);
  }, [go]);

  return active && loaded !== null
    ? {
        ended,
        info: loaded.info,
        phase: loaded.phase,
        secondsLeft: Math.max(0, secondsLeft),
        play,
        cancel,
      }
    : null;
}

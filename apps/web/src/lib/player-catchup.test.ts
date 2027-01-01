import { describe, expect, it } from 'vitest';
import {
  CATCHUP_AHEAD_SEC,
  CATCHUP_GIVE_UP_MS,
  SLOWDOWN_ENTER_SEC,
  SLOWDOWN_LEAVE_SEC,
  STUCK_MS,
  THROTTLE_NOTICE,
  CATCHUP_GAVE_UP_MESSAGE,
  catchupGaveUp,
  catchupReady,
  classifyEnded,
  decideAutoplay,
  decideGiveUp,
  decideThrottle,
  throttleAheadSec,
  effectiveRate,
  isAtEdge,
  isMoving,
  isStuck,
  shouldEnterCatchup,
  isUserPaused,
  PLAYED_MIN_SEC,
  trackMotion,
  trackPlayed,
} from './player-catchup';

const growing = (availableSec: number, totalSec = 1800) => ({
  totalSec,
  availableSec,
  complete: false,
});

describe('decideAutoplay', () => {
  it('利用者が止めていたなら、移動のあとも止めたままにする', () => {
    expect(decideAutoplay({ userPaused: true, pending: false, resumeAfterPending: true })).toBe(
      false,
    );
  });

  it('移動の保留中は、プレーヤーが自分で止めたので、保留に入る前に再生していたかで決める', () => {
    expect(decideAutoplay({ userPaused: false, pending: true, resumeAfterPending: true })).toBe(
      true,
    );
    expect(decideAutoplay({ userPaused: false, pending: true, resumeAfterPending: false })).toBe(
      false,
    );
  });

  it('再生中、追いつきを待って止めている間は、続ける', () => {
    expect(decideAutoplay({ userPaused: false, pending: false, resumeAfterPending: false })).toBe(
      true,
    );
  });
});

describe('isUserPaused', () => {
  it('一時停止で、保留中でも追いつきの待ちでもなければ、利用者が止めている', () => {
    expect(isUserPaused({ paused: true, pending: false, waiting: false })).toBe(true);
    expect(isUserPaused({ paused: true, pending: true, waiting: false })).toBe(false);
    expect(isUserPaused({ paused: true, pending: false, waiting: true })).toBe(false);
    expect(isUserPaused({ paused: false, pending: false, waiting: false })).toBe(false);
  });
});

describe('classifyEnded', () => {
  it('伸びている途中のプレイリストの端なら、追いついただけ（録画中かどうかは問わない）', () => {
    for (const recording of [true, false]) {
      expect(classifyEnded({ positionSec: 600, availability: growing(600), recording })).toBe(
        'caught-up',
      );
    }
  });

  it('番組の終わりの近くなら、最後まで再生した', () => {
    expect(
      classifyEnded({ positionSec: 1797, availability: growing(1798), recording: false }),
    ).toBe('finished');
  });

  it('録画中の番組は、全長の近くでも終わりとは限らない（できあがっていなければ追いついただけ）', () => {
    expect(classifyEnded({ positionSec: 1797, availability: growing(1797), recording: true })).toBe(
      'caught-up',
    );
  });

  it('プレイリストが閉じていれば、最後まで再生した', () => {
    expect(
      classifyEnded({
        positionSec: 900,
        availability: { totalSec: 1800, availableSec: 900, complete: true },
        recording: false,
      }),
    ).toBe('finished');
  });

  it('見られる範囲が全長に届いていれば、最後まで再生した', () => {
    expect(classifyEnded({ positionSec: 1500, availability: growing(1800), recording: true })).toBe(
      'finished',
    );
  });
});

describe('isAtEdge と catchupReady', () => {
  it('位置が範囲の先の近くなら端。先に余裕があれば、ただの読み込み待ち', () => {
    expect(isAtEdge(100, growing(101))).toBe(true);
    expect(isAtEdge(100, growing(110))).toBe(false);
  });

  it('できあがっていれば端ではない', () => {
    expect(isAtEdge(100, { totalSec: 1800, availableSec: 100, complete: true })).toBe(false);
  });

  it('先が貯まるまで待ち、貯まったら続ける', () => {
    expect(catchupReady(100, growing(100 + CATCHUP_AHEAD_SEC - 0.5))).toBe(false);
    expect(catchupReady(100, growing(100 + CATCHUP_AHEAD_SEC))).toBe(true);
  });

  it('できあがっていれば待たない', () => {
    expect(catchupReady(100, { totalSec: 1800, availableSec: 100, complete: true })).toBe(true);
  });
});

describe('catchupGaveUp', () => {
  it('見られる範囲が一定時間伸びなければ、待つのをやめる', () => {
    expect(catchupGaveUp(1000, 1000 + CATCHUP_GIVE_UP_MS - 1)).toBe(false);
    expect(catchupGaveUp(1000, 1000 + CATCHUP_GIVE_UP_MS)).toBe(true);
  });
});

describe('trackMotion と isStuck', () => {
  it('位置が進めば覚え直し、進まなければ前の覚えのまま', () => {
    const first = trackMotion(null, 10, 1000);
    expect(first).toEqual({ positionSec: 10, at: 1000 });
    expect(trackMotion(first, 10.01, 1500)).toBe(first);
    expect(trackMotion(first, 10.5, 1500)).toEqual({ positionSec: 10.5, at: 1500 });
  });

  it('再生しているのに、一定時間位置が進まなければ止まっている', () => {
    const memory = trackMotion(null, 0, 1000);
    expect(isStuck(memory, 1000 + STUCK_MS - 1, true)).toBe(false);
    expect(isStuck(memory, 1000 + STUCK_MS, true)).toBe(true);
  });

  it('一時停止なら止まっているとはみなさない', () => {
    expect(isStuck(trackMotion(null, 0, 0), 10_000, false)).toBe(false);
    expect(isStuck(null, 10_000, true)).toBe(false);
  });
});

describe('decideThrottle と effectiveRate', () => {
  const base = { native: true, recording: true, speed: 2, throttled: false };

  it('Safariのそのままの再生で、録画中の番組の端の近くなら、等速に落とす', () => {
    expect(decideThrottle({ ...base, aheadSec: SLOWDOWN_ENTER_SEC - 1 })).toBe(true);
    expect(decideThrottle({ ...base, aheadSec: SLOWDOWN_ENTER_SEC })).toBe(false);
  });

  it('落としたあとは、離れるまで戻さない（行き来しない）', () => {
    const throttled = { ...base, throttled: true };
    expect(decideThrottle({ ...throttled, aheadSec: SLOWDOWN_ENTER_SEC + 1 })).toBe(true);
    expect(decideThrottle({ ...throttled, aheadSec: SLOWDOWN_LEAVE_SEC })).toBe(false);
  });

  it('等速のとき、hls.jsのとき、録画中でないときは落とさない', () => {
    expect(decideThrottle({ ...base, speed: 1, aheadSec: 0 })).toBe(false);
    expect(decideThrottle({ ...base, native: false, aheadSec: 0 })).toBe(false);
    expect(decideThrottle({ ...base, recording: false, aheadSec: 0 })).toBe(false);
  });

  it('追いつきのあとの再開など、すでに落としているときは、録画中でなくても離れるまで続ける', () => {
    expect(decideThrottle({ ...base, recording: false, throttled: true, aheadSec: 3 })).toBe(true);
  });

  it('落としているときは等速、そうでなければ選んだ速さ', () => {
    expect(effectiveRate(2, true)).toBe(1);
    expect(effectiveRate(2, false)).toBe(2);
  });

  it('案内の文はですます調で、内部用語を含まない', () => {
    expect(THROTTLE_NOTICE).toBe('生放送に近いため、等速で再生しています。');
    expect(THROTTLE_NOTICE.endsWith('。')).toBe(true);
  });
});

describe('decideGiveUp', () => {
  it('端での止まりは、再生を続ける', () => {
    expect(decideGiveUp({ kind: 'stall', nearEnd: false })).toBe('resume');
    expect(decideGiveUp({ kind: 'stall', nearEnd: true })).toBe('resume');
  });

  it('endedの待ちは、番組の終わりの近くのときだけ見終わった扱いにする', () => {
    expect(decideGiveUp({ kind: 'ended', nearEnd: true })).toBe('finish');
  });

  it('endedの待ちが番組の途中なら、見終わったことにせずエラーにする（続きの位置を消さない）', () => {
    expect(decideGiveUp({ kind: 'ended', nearEnd: false })).toBe('fail');
    expect(CATCHUP_GAVE_UP_MESSAGE.endsWith('。')).toBe(true);
  });
});

describe('throttleAheadSec', () => {
  it('録画中は、生放送の端までの長さで見る（変換の先が短くても、生放送から離れていれば短くならない）', () => {
    const ahead = throttleAheadSec({
      recording: true,
      readableSec: 1800,
      positionSec: 600,
      availableSec: 605,
    });
    expect(ahead).toBe(1200);
    expect(
      decideThrottle({
        native: true,
        recording: true,
        speed: 2,
        aheadSec: ahead,
        throttled: false,
      }),
    ).toBe(false);
  });

  it('生放送の端に近ければ、等速に落ちる', () => {
    const ahead = throttleAheadSec({
      recording: true,
      readableSec: 1800,
      positionSec: 1795,
      availableSec: 1796,
    });
    expect(ahead).toBe(5);
    expect(
      decideThrottle({
        native: true,
        recording: true,
        speed: 2,
        aheadSec: ahead,
        throttled: false,
      }),
    ).toBe(true);
  });

  it('生放送の端が分からない・録画中でないときは、見られる範囲の先までで見る', () => {
    expect(
      throttleAheadSec({ recording: true, readableSec: null, positionSec: 10, availableSec: 14 }),
    ).toBe(4);
    expect(
      throttleAheadSec({ recording: false, readableSec: 99, positionSec: 10, availableSec: 14 }),
    ).toBe(4);
  });
});

describe('trackPlayed：始め・移動のあとに再生で進んだ長さ', () => {
  it('前の位置からの小さな進みだけを足す', () => {
    let memory = trackMotion(null, 0, 1000);
    let played = trackPlayed(0, null, 0);
    for (const [position, at] of [
      [0.25, 1250],
      [0.5, 1500],
      [0.75, 1750],
      [1.01, 2000],
    ] as const) {
      played = trackPlayed(played, memory, position);
      memory = trackMotion(memory, position, at);
    }
    expect(played).toBeCloseTo(1.01);
    expect(played >= PLAYED_MIN_SEC).toBe(true);
  });

  it('Safariが端の近くから始めたときの位置の飛び（0秒→26秒）は、再生で進んだ分に数えない', () => {
    const atHead = trackMotion(null, 0, 1000);
    expect(trackPlayed(0, atHead, 26.03)).toBe(0);
  });

  it('続きの位置合わせ（1.08秒）で止まったままなら、何度見回しても0のまま', () => {
    const aligned = trackMotion(null, 1.08, 1000);
    let played = 0;
    for (let i = 0; i < 40; i += 1) played = trackPlayed(played, aligned, 1.08 + 0.03);
    expect(played).toBe(0);
  });

  it('戻る移動は足さない', () => {
    expect(trackPlayed(0.5, trackMotion(null, 30, 1000), 10)).toBe(0.5);
  });
});

describe('isMoving', () => {
  const base = { pending: false, seeking: false, paused: false, waiting: false };
  it('再生中で、保留・移動中・止め・待ちのどれでもなければ動いている', () => {
    expect(isMoving(base)).toBe(true);
  });
  it.each(['pending', 'seeking', 'paused', 'waiting'] as const)('%sなら動きを見ない', (key) => {
    expect(isMoving({ ...base, [key]: true })).toBe(false);
  });
});

describe('shouldEnterCatchup：端での待ちに入る条件', () => {
  const base = {
    pending: false,
    paused: false,
    seeking: false,
    ended: false,
    playedSec: PLAYED_MIN_SEC,
    starved: true,
    stuck: false,
    positionSec: 100,
    availability: growing(101),
  };

  it('再生が進んだあと、端の近くで先が足りなければ入る', () => {
    expect(shouldEnterCatchup(base)).toBe(true);
    expect(shouldEnterCatchup({ ...base, starved: false, stuck: true })).toBe(true);
  });

  it('再生が進む前（始め・移動の直後）は、端の近くでも入らない', () => {
    expect(shouldEnterCatchup({ ...base, playedSec: PLAYED_MIN_SEC - 0.01 })).toBe(false);
    expect(shouldEnterCatchup({ ...base, playedSec: 0 })).toBe(false);
  });

  it('端から離れていれば、ただの読み込み待ちなので入らない', () => {
    expect(shouldEnterCatchup({ ...base, availability: growing(110) })).toBe(false);
  });

  it('先が足りていて止まってもいなければ入らない', () => {
    expect(shouldEnterCatchup({ ...base, starved: false, stuck: false })).toBe(false);
  });

  it.each(['pending', 'paused', 'seeking', 'ended'] as const)('%sなら入らない', (key) => {
    expect(shouldEnterCatchup({ ...base, [key]: true })).toBe(false);
  });

  it('できあがったプレイリストでは入らない', () => {
    expect(shouldEnterCatchup({ ...base, availability: { ...growing(101), complete: true } })).toBe(
      false,
    );
  });
});

describe('端での待ちの始まり（Safariが伸びている途中のプレイリストを端の近くから始める流れ）', () => {
  /** watchCatchupの見回しと同じ順：進みを数え、動きを覚え、待ちに入るか見る */
  function run(steps: { position: number; at: number; availableSec: number; starved: boolean }[]) {
    let memory: ReturnType<typeof trackMotion> | null = null;
    let played = 0;
    const entered: boolean[] = [];
    for (const step of steps) {
      played = trackPlayed(played, memory, step.position);
      memory = trackMotion(memory, step.position, step.at);
      entered.push(
        shouldEnterCatchup({
          pending: false,
          paused: false,
          seeking: false,
          ended: false,
          playedSec: played,
          starved: step.starved,
          stuck: isStuck(memory, step.at, true),
          positionSec: step.position,
          availability: growing(step.availableSec),
        }),
      );
    }
    return entered;
  }

  it('続きの位置合わせ（0→26秒）と読み込み中の止まりでは、まだ待ちに入らない', () => {
    const entered = run([
      { position: 0, at: 1000, availableSec: 27, starved: true },
      { position: 26.03, at: 1250, availableSec: 27, starved: true },
      { position: 26.03, at: 1500, availableSec: 27, starved: true },
      { position: 26.03, at: 2500, availableSec: 27, starved: true },
    ]);
    expect(entered).toEqual([false, false, false, false]);
  });

  it('再生で1秒以上進んだあと、端で止まれば待ちに入る', () => {
    const entered = run([
      { position: 26, at: 1000, availableSec: 28, starved: false },
      { position: 26.5, at: 1500, availableSec: 28, starved: false },
      { position: 27.1, at: 2100, availableSec: 28, starved: false },
      { position: 27.1, at: 2600, availableSec: 28, starved: true },
    ]);
    expect(entered).toEqual([false, false, false, true]);
  });
});

import { describe, expect, it } from 'vitest';
import { decideWatchSave } from './watch-resume';
import {
  END_NEAR_SEC,
  finishedPositionSec,
  isNearEnd,
  isStalledAtEnd,
  shouldEndWhenHidden,
  shouldTrackPosition,
} from './player-end';

describe('isNearEnd', () => {
  it('残りがEND_NEAR_SEC以内なら終わりの近く', () => {
    expect(isNearEnd(84.8, 89.8, false)).toBe(true);
    expect(isNearEnd(89.8 - END_NEAR_SEC, 89.8, false)).toBe(true);
    expect(isNearEnd(89.8, 89.8, false)).toBe(true);
  });

  it('全長を過ぎた位置も終わりの近く', () => {
    expect(isNearEnd(91, 89.8, false)).toBe(true);
  });

  it('それより手前は終わりの近くではない', () => {
    expect(isNearEnd(80, 89.8, false)).toBe(false);
    expect(isNearEnd(0, 89.8, false)).toBe(false);
  });

  it('録画中の番組は、全長が終わりではないので終わりの近くにしない', () => {
    expect(isNearEnd(89, 89.8, true)).toBe(false);
  });

  it('全長や位置が不明ならfalse', () => {
    expect(isNearEnd(10, 0, false)).toBe(false);
    expect(isNearEnd(Number.NaN, 90, false)).toBe(false);
  });
});

describe('finishedPositionSec', () => {
  it('全長をそのまま送る', () => {
    expect(finishedPositionSec(89.8)).toBe(89.8);
    expect(finishedPositionSec(-1)).toBe(0);
  });

  it('サーバーは全長の位置を「見終わった」と判定する（短い番組でも）', () => {
    const basis = { offsetMs: 0, totalSec: 89.8, recording: false };
    expect(decideWatchSave(finishedPositionSec(89.8), basis)).toEqual({ finished: true });
    // 録画の頭が番組の先頭より遅い録画でも、録画の長さが基準なので同じ
    expect(decideWatchSave(finishedPositionSec(3600), { ...basis, totalSec: 3600 })).toEqual({
      finished: true,
    });
  });
});

describe('shouldTrackPosition', () => {
  it('再生中の位置は覚える', () => {
    expect(shouldTrackPosition({ currentTime: 84.2, readyState: 4, errored: false })).toBe(true);
  });

  it('エラーのあと・emptiedで0に戻ったあとは覚えない', () => {
    expect(shouldTrackPosition({ currentTime: 0, readyState: 0, errored: false })).toBe(false);
    expect(shouldTrackPosition({ currentTime: 84.2, readyState: 4, errored: true })).toBe(false);
  });

  it('位置が有限でなければ覚えない', () => {
    expect(shouldTrackPosition({ currentTime: Number.NaN, readyState: 4, errored: false })).toBe(
      false,
    );
  });
});

describe('isStalledAtEnd（読み込み済みの終わりで待ちのまま止まった）', () => {
  const base = {
    positionSec: 3225.67,
    bufferedEndSec: 3225.749,
    totalSec: 3225.9,
    playlistComplete: true,
    recording: false,
  };
  it('プレイリストが終わり、読み込み済みの終わりが録画の終わりの近くで、位置もその近くなら終わり', () => {
    expect(isStalledAtEnd(base)).toBe(true);
  });
  it('プレイリストが終わっていない、録画中、読み込み済みがなければ終わりではない', () => {
    expect(isStalledAtEnd({ ...base, playlistComplete: false })).toBe(false);
    expect(isStalledAtEnd({ ...base, recording: true })).toBe(false);
    expect(isStalledAtEnd({ ...base, bufferedEndSec: null })).toBe(false);
  });
  it('読み込み済みの終わりが録画の終わりより遠ければ、まだ途中', () => {
    expect(isStalledAtEnd({ ...base, bufferedEndSec: 3000, positionSec: 2999.8 })).toBe(false);
  });
  it('位置が読み込み済みの終わりより0.5秒より手前なら、まだ読み込み待ち', () => {
    expect(isStalledAtEnd({ ...base, positionSec: 3224.5 })).toBe(false);
    expect(isStalledAtEnd({ ...base, positionSec: 3225.3 })).toBe(true);
  });
});

describe('shouldEndWhenHidden', () => {
  it('隠れていて、映像が止まっていて、再生中のセッションがあるときだけ終える', () => {
    expect(shouldEndWhenHidden({ hidden: true, paused: true, active: true })).toBe(true);
  });

  it('映像が動いたまま隠れた（タブを替えて音だけ視聴する、ピクチャーインピクチャー）なら続ける', () => {
    expect(shouldEndWhenHidden({ hidden: true, paused: false, active: true })).toBe(false);
  });

  it('見えている一時停止は、長い一時停止の時計に任せる', () => {
    expect(shouldEndWhenHidden({ hidden: false, paused: true, active: true })).toBe(false);
  });

  it('セッションがない（もう終えた）なら何もしない', () => {
    expect(shouldEndWhenHidden({ hidden: true, paused: true, active: false })).toBe(false);
  });
});

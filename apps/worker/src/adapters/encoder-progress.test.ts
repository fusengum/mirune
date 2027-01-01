import { describe, expect, it } from 'vitest';
import { estimateProgress, expectedOutputFrames, parseEncoderProgress } from './encoders/progress';

describe('parseEncoderProgress', () => {
  it('入力の長さが分かる行：割合・フレーム数・速度・残り時間を読む', () => {
    expect(
      parseEncoderProgress(
        '[12.3%] 5000 frames: 580.95 fps, 2451 kb/s, remain 0:01:23, GPU 20%, VE 40%, VD 5%',
      ),
    ).toEqual({ percent: 12.3, frames: 5000, fps: 580.95, remainSec: 83 });
  });

  it('標準入力から読む行（一括の方式）：割合と残り時間は付かない', () => {
    expect(
      parseEncoderProgress('30000 frames: 600.00 fps, 2451 kb/s, GPU 20%, VE 40%, VD 5%'),
    ).toEqual({ percent: null, frames: 30000, fps: 600, remainSec: null });
  });

  it('ffmpegの行（ソフトウェアの変換）：フレーム数と速度を読む。fps= の値をフレーム数と取り違えない', () => {
    expect(
      parseEncoderProgress(
        'frame=  409 fps= 57 q=-0.0 size=    2048kB time=00:00:06.80 bitrate=2466.2kbits/s speed=0.95x',
      ),
    ).toEqual({ percent: null, frames: 409, fps: 57, remainSec: null });
    // tsreplaceの一括では、行の頭に色の指定や別の行の残りが付く（実測）
    expect(
      parseEncoderProgress(
        '\u001b[39mReading 9.0 MB.\u001b[39mframe=  361 fps= 13 q=31.5 q=27.2 size=    4651kB',
      ),
    ).toMatchObject({ frames: 361, fps: 13 });
    expect(parseEncoderProgress('frame=  12 fps=0.0 q=-0.0 size=       0kB')).toMatchObject({
      frames: 12,
      fps: 0,
    });
  });

  it('進み具合でない行はnull（開始時の情報、終了時のまとめ、警告）', () => {
    expect(parseEncoderProgress('Input Info avsw: mpeg2video(yv12)->nv12, 1440x1080')).toBeNull();
    expect(parseEncoderProgress('encoded 89170 frames, 580.95 fps, 2451.47 kbps')).toBeNull();
    expect(parseEncoderProgress('CHECKPTS: Not implmented yet!')).toBeNull();
    expect(parseEncoderProgress('')).toBeNull();
  });
});

describe('expectedOutputFrames', () => {
  it('インターレース解除は1フレームを2つにするので、フレームレートの2倍', () => {
    expect(
      expectedOutputFrames({ durationSec: 100, sourceFps: 29.97, deinterlace: 'bwdif' }),
    ).toBeCloseTo(5994, 0);
    expect(
      expectedOutputFrames({ durationSec: 100, sourceFps: 29.97, deinterlace: 'bob' }),
    ).toBeCloseTo(5994, 0);
  });

  it('解除しないときは元のフレームレートのまま', () => {
    expect(
      expectedOutputFrames({ durationSec: 100, sourceFps: 23.976, deinterlace: 'none' }),
    ).toBeCloseTo(2397.6, 1);
  });

  it('フレームレートが分からなければ29.97とみなし、長さが分からなければnull', () => {
    expect(
      expectedOutputFrames({ durationSec: 10, sourceFps: null, deinterlace: 'none' }),
    ).toBeCloseTo(299.7, 1);
    expect(
      expectedOutputFrames({ durationSec: null, sourceFps: 29.97, deinterlace: 'bwdif' }),
    ).toBe(null);
    expect(expectedOutputFrames({ durationSec: 0, sourceFps: 29.97, deinterlace: 'bwdif' })).toBe(
      null,
    );
  });
});

describe('estimateProgress', () => {
  it('行に割合があればそれを使い、残り時間も行から取る', () => {
    expect(
      estimateProgress({ percent: 40, frames: 4000, fps: 500, remainSec: 12 }, 10_000),
    ).toEqual({ percent: 40, etaSec: 12 });
  });

  it('割合だけで残り時間がなければ、フレーム数と速度から求める', () => {
    // 4000フレームが40 % なら全体は10000、残り6000フレームを500 fpsで12秒
    expect(
      estimateProgress({ percent: 40, frames: 4000, fps: 500, remainSec: null }, null),
    ).toEqual({ percent: 40, etaSec: 12 });
  });

  it('割合がなければ、フレーム数を見込みの総数で割る', () => {
    expect(
      estimateProgress({ percent: null, frames: 30_000, fps: 600, remainSec: null }, 150_000),
    ).toEqual({ percent: 20, etaSec: 200 });
  });

  it('見込みを超えても99で止める（完了は検証のあと）。負の残りは0', () => {
    expect(
      estimateProgress({ percent: null, frames: 200_000, fps: 600, remainSec: null }, 150_000),
    ).toEqual({ percent: 99, etaSec: 0 });
    expect(
      estimateProgress({ percent: 100, frames: null, fps: null, remainSec: null }, null),
    ).toEqual({ percent: 99, etaSec: null });
  });

  it('速度が分からなければ残り時間はnull', () => {
    expect(
      estimateProgress({ percent: null, frames: 30_000, fps: null, remainSec: null }, 150_000),
    ).toEqual({ percent: 20, etaSec: null });
  });

  it('割合も見込みの総数もなければ求められない（null）', () => {
    expect(
      estimateProgress({ percent: null, frames: 30_000, fps: 600, remainSec: null }, null),
    ).toBeNull();
    expect(
      estimateProgress({ percent: null, frames: null, fps: 600, remainSec: null }, 150_000),
    ).toBeNull();
  });
});

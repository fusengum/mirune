import { describe, expect, it } from 'vitest';
import type { ProgramMap } from '../../adapters/playback/pmt';
import { forTsreadex, resolveAudio } from './audio-choice';

const map = (audioPids: number[]): ProgramMap => ({
  programNumber: 1,
  pmtPid: 0x110,
  version: 1,
  pcrPid: 0x100,
  video: { pid: 0x111, streamType: 0x24, componentTag: 0 },
  audios: audioPids.map((pid, i) => ({ pid, streamType: 0x0f, componentTag: 0x10 + i })),
  captions: [],
  dataBroadcast: false,
  streams: [],
});

describe('resolveAudio', () => {
  it('主音声：PIDが分かればPIDで選ぶ。指定がなければ主音声', () => {
    expect(resolveAudio(undefined, map([0x112, 0x113]), map([0x112]))).toEqual({
      choice: { index: 0, pid: 0x112 },
      fallback: false,
    });
    expect(resolveAudio({ index: 0, dualMono: 'sub' }, map([0x112]), map([0x112]))).toEqual({
      choice: { index: 0, dualMono: 'sub', pid: 0x112 },
      fallback: false,
    });
  });

  it('副音声が始める位置にもあれば、そのPIDで選ぶ', () => {
    expect(resolveAudio({ index: 1 }, map([0x112, 0x113]), map([0x112, 0x113]))).toEqual({
      choice: { index: 1, pid: 0x113 },
      fallback: false,
    });
  });

  it('副音声が記録のどこかにはあるが始める位置にはない：主音声で始め、fallbackを立てる', () => {
    expect(resolveAudio({ index: 1 }, map([0x112, 0x113]), map([0x112]))).toEqual({
      choice: { index: 0, pid: 0x112 },
      fallback: true,
    });
  });

  it('PMTに見つからない番号：主音声で始め、fallbackを立てる。PMTが読めなければ順番のまま', () => {
    expect(resolveAudio({ index: 2 }, map([0x112, 0x113]), map([0x112, 0x113]))).toEqual({
      choice: { index: 0, pid: 0x112 },
      fallback: true,
    });
    expect(resolveAudio({ index: 1 }, null, null)).toEqual({
      choice: { index: 0 },
      fallback: true,
    });
    expect(resolveAudio({ index: 0 }, null, null)).toEqual({
      choice: { index: 0 },
      fallback: false,
    });
  });

  it('始める位置のPMTが読めなければ（null）、あるものとしてPIDで選ぶ', () => {
    expect(resolveAudio({ index: 1 }, map([0x112, 0x113]), null).choice).toEqual({
      index: 1,
      pid: 0x113,
    });
  });
});

describe('forTsreadex', () => {
  it('PIDを外し、順番で選ぶ（tsreadexが主音声0x110・副音声0x111に固定する）', () => {
    expect(forTsreadex({ choice: { index: 1, pid: 0x113 }, fallback: false })).toEqual({
      choice: { index: 1 },
      fallback: false,
    });
    expect(
      forTsreadex({ choice: { index: 0, pid: 0x112, dualMono: 'sub' }, fallback: true }),
    ).toEqual({ choice: { index: 0, dualMono: 'sub' }, fallback: true });
  });

  it('3本目以降の音声はtsreadexが通さないので、主音声に代える', () => {
    expect(forTsreadex({ choice: { index: 2, pid: 0x114 }, fallback: false })).toEqual({
      choice: { index: 0 },
      fallback: true,
    });
  });
});

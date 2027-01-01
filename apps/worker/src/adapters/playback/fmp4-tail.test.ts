import { describe, expect, it } from 'vitest';
import { audioTrackIds, dropLastAudioSample } from './fmp4-tail';

/*
 * 作り物のfMP4で、最後の音声サンプルを落とす書き直しを確かめる。箱の形はffmpegのhls（movflags dash、
 * default-base-is-moof、トラックごとのsidx）に合わせる。読み直しは自前の小さな読み手で行う
 */

const u32 = (value: number): number[] => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];
const u16 = (value: number): number[] => [(value >>> 8) & 0xff, value & 0xff];
const ascii = (text: string): number[] => Array.from(text, (c) => c.charCodeAt(0));

function box(type: string, ...parts: (number[] | Uint8Array)[]): Uint8Array {
  const body = parts.flatMap((p) => [...p]);
  return Uint8Array.from([...u32(8 + body.length), ...ascii(type), ...body]);
}
const fullBox = (
  type: string,
  version: number,
  flags: number,
  ...parts: (number[] | Uint8Array)[]
) => box(type, [version, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff], ...parts);

function init(tracks: { id: number; handler: string }[]): Uint8Array {
  return Uint8Array.from([
    ...box('ftyp', ascii('iso5'), u32(0)),
    ...box(
      'moov',
      ...tracks.map((t) =>
        box(
          'trak',
          // tkhd v0：creation(4) modification(4) track_ID(4) …
          fullBox('tkhd', 0, 7, u32(0), u32(0), u32(t.id), u32(0), u32(0)),
          box('mdia', fullBox('hdlr', 0, 0, u32(0), ascii(t.handler), u32(0))),
        ),
      ),
    ),
  ]);
}

interface Track {
  id: number;
  /** サンプルのバイト列（大きさはtrunに書く） */
  samples: Uint8Array[];
  /** tfhdの既定の長さ */
  duration: number;
  /** 映像：trunにflagsとctoも付ける */
  video?: boolean;
}

/** moofとmdat。mdatの中のデータはtracksの順に並べる（dataOrderで入れ替えられる） */
function segment(
  tracks: Track[],
  options: { dataOrder?: number[]; sidx?: boolean } = {},
): Uint8Array {
  const order = options.dataOrder ?? tracks.map((_, i) => i);
  const trunFlags = (t: Track) => (t.video === true ? 0x000e05 : 0x000201);
  const entrySize = (t: Track) => (t.video === true ? 12 : 4);
  const trunSize = (t: Track) =>
    8 + 4 + 4 + 4 + (t.video === true ? 4 : 0) + t.samples.length * entrySize(t);
  // traf = header 8 + tfhd 24 + tfdt 20 + trun
  const trafSize = (t: Track) => 8 + 24 + 20 + trunSize(t);
  const moofSize = 8 + 16 + tracks.reduce((sum, t) => sum + trafSize(t), 0);
  // データの開始位置（moofの先頭から）：moof + mdatのヘッダー + 前に並ぶトラックのデータ
  const dataOffsets = new Map<number, number>();
  let at = moofSize + 8;
  for (const index of order) {
    dataOffsets.set(index, at);
    at += tracks[index]!.samples.reduce((sum, s) => sum + s.length, 0);
  }
  const trafs = tracks.map((t, index) =>
    box(
      'traf',
      // tfhd：default-base-is-moof、default_sample_duration、default_sample_flags
      fullBox('tfhd', 0, 0x020028, u32(t.id), u32(t.duration), u32(0x01010000)),
      fullBox('tfdt', 1, 0, u32(0), u32(1000)),
      fullBox(
        'trun',
        t.video === true ? 1 : 0,
        trunFlags(t),
        u32(t.samples.length),
        u32(dataOffsets.get(index)!),
        ...(t.video === true ? [u32(0x02000000)] : []),
        ...t.samples.map((s, i) =>
          t.video === true ? [...u32(s.length), ...u32(0x01010000), ...u32(i * 10)] : u32(s.length),
        ),
      ),
    ),
  );
  const moof = box('moof', fullBox('mfhd', 0, 0, u32(1)), ...trafs);
  if (moof.length !== moofSize)
    throw new Error(`moofの大きさの計算が合わない：${moof.length} ≠ ${moofSize}`);
  const mdat = box('mdat', ...order.map((index) => tracks[index]!.samples).flat());
  const sidx = (t: Track) =>
    fullBox(
      'sidx',
      0,
      0,
      u32(t.id),
      u32(48_000),
      u32(0),
      u32(0),
      u16(0),
      u16(1),
      u32(moof.length + mdat.length),
      u32(t.samples.length * t.duration),
      u32(0x80000000),
    );
  return Uint8Array.from([
    ...box('styp', ascii('msdh'), u32(0), ascii('msdh'), ascii('msix')),
    ...(options.sidx === false ? [] : tracks.flatMap((t) => [...sidx(t)])),
    ...moof,
    ...mdat,
  ]);
}

/** 読み直し：箱の一覧と、trunごとのサンプルの大きさ・data_offset、mdatのデータ */
interface Parsed {
  sidx: { referenceId: number; referencedSize: number; duration: number }[];
  moof: { size: number; start: number };
  runs: {
    trackId: number;
    count: number;
    dataOffset: number;
    sizes: number[];
    trunSize: number;
    trafSize: number;
  }[];
  mdat: { size: number; data: Uint8Array };
}

const readU32 = (b: Uint8Array, at: number): number =>
  (b[at]! * 0x1000000 + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!) >>> 0;

function parse(seg: Uint8Array): Parsed {
  const boxesIn = (start: number, end: number) => {
    const out: { type: string; start: number; size: number }[] = [];
    for (let at = start; at < end;) {
      const size = readU32(seg, at);
      out.push({ type: String.fromCharCode(...seg.subarray(at + 4, at + 8)), start: at, size });
      at += size;
    }
    return out;
  };
  const top = boxesIn(0, seg.length);
  const parsed: Parsed = {
    sidx: [],
    moof: { size: 0, start: 0 },
    runs: [],
    mdat: { size: 0, data: new Uint8Array() },
  };
  for (const b of top) {
    if (b.type === 'sidx') {
      parsed.sidx.push({
        referenceId: readU32(seg, b.start + 12),
        referencedSize: readU32(seg, b.start + 32) & 0x7fffffff,
        duration: readU32(seg, b.start + 36),
      });
    } else if (b.type === 'moof') {
      parsed.moof = { size: b.size, start: b.start };
      for (const traf of boxesIn(b.start + 8, b.start + b.size)) {
        if (traf.type !== 'traf') continue;
        const inner = boxesIn(traf.start + 8, traf.start + traf.size);
        const tfhd = inner.find((x) => x.type === 'tfhd')!;
        const trun = inner.find((x) => x.type === 'trun')!;
        const flags = readU32(seg, trun.start + 8) & 0xffffff;
        const count = readU32(seg, trun.start + 12);
        let at = trun.start + 16;
        const dataOffset = readU32(seg, at) | 0;
        at += 4;
        if (flags & 0x4) at += 4;
        const per =
          ((flags >> 8) & 1) * 4 +
          ((flags >> 9) & 1) * 4 +
          ((flags >> 10) & 1) * 4 +
          ((flags >> 11) & 1) * 4;
        const sizeAt = flags & 0x100 ? 4 : 0;
        const sizes = Array.from({ length: count }, (_, i) => readU32(seg, at + i * per + sizeAt));
        parsed.runs.push({
          trackId: readU32(seg, tfhd.start + 12),
          count,
          dataOffset,
          sizes,
          trunSize: trun.size,
          trafSize: traf.size,
        });
      }
    } else if (b.type === 'mdat') {
      parsed.mdat = { size: b.size, data: seg.subarray(b.start + 8, b.start + b.size) };
    }
  }
  return parsed;
}

const bytes = (length: number, fill: number): Uint8Array => new Uint8Array(length).fill(fill);

const video: Track = {
  id: 1,
  samples: [bytes(100, 1), bytes(40, 2), bytes(30, 3)],
  duration: 1501,
  video: true,
};
const audio: Track = {
  id: 2,
  samples: [bytes(20, 0xa), bytes(21, 0xb), bytes(7, 0xc)],
  duration: 1024,
};
const tracks = new Set([2]);

/** data_offsetが指す位置から、そのトラックのサンプルを読み出す */
function samplesOf(seg: Uint8Array, parsed: Parsed, trackId: number): Uint8Array[] {
  const run = parsed.runs.find((r) => r.trackId === trackId)!;
  let at = parsed.moof.start + run.dataOffset;
  return run.sizes.map((size) => {
    const s = seg.subarray(at, at + size);
    at += size;
    return s;
  });
}

describe('audioTrackIds', () => {
  it('hdlrがsounのトラックのtrack_IDを集める', () => {
    expect(
      audioTrackIds(
        init([
          { id: 1, handler: 'vide' },
          { id: 2, handler: 'soun' },
          { id: 5, handler: 'soun' },
        ]),
      ),
    ).toEqual(new Set([2, 5]));
  });
  it('moovがなければ空', () => {
    expect(audioTrackIds(box('ftyp', ascii('iso5')))).toEqual(new Set());
  });
});

const trimmed = (before: Uint8Array): Uint8Array => {
  const result = dropLastAudioSample(before, tracks);
  if (result.kind !== 'trimmed') throw new Error(result.kind);
  return result.segment;
};

describe('dropLastAudioSample', () => {
  it('音声の最後のサンプルをtrunとmdatから抜き、箱の大きさ・data_offset・sidxを直す', () => {
    const before = segment([video, audio]);
    const result = dropLastAudioSample(before, tracks);
    if (result.kind !== 'trimmed') throw new Error(result.kind);
    const after = result.segment;
    expect(after.length).toBe(before.length - 4 - 7);
    const b = parse(before);
    const a = parse(after);
    expect(a.moof.size).toBe(b.moof.size - 4);
    const [v, s] = [a.runs[0]!, a.runs[1]!];
    expect(v.count).toBe(3);
    expect(s.count).toBe(2);
    expect(s.sizes).toEqual([20, 21]);
    expect(s.trunSize).toBe(b.runs[1]!.trunSize - 4);
    expect(s.trafSize).toBe(b.runs[1]!.trafSize - 4);
    expect(v.trunSize).toBe(b.runs[0]!.trunSize);
    // data_offsetはmoofの先頭からなので、moofが縮んだ4バイト分だけ小さくなる
    expect(v.dataOffset).toBe(b.runs[0]!.dataOffset - 4);
    expect(s.dataOffset).toBe(b.runs[1]!.dataOffset - 4);
    expect(a.mdat.size).toBe(b.mdat.size - 7);
    // 指し先のバイト列は元のまま（映像は全部、音声は最後の1つを除く）
    expect(samplesOf(after, a, 1)).toEqual(video.samples);
    expect(samplesOf(after, a, 2)).toEqual(audio.samples.slice(0, 2));
    // sidx：どちらもreferenced_sizeが11バイト縮み、音声の長さは1サンプル分縮む
    expect(a.sidx.map((x) => x.referencedSize)).toEqual(b.sidx.map((x) => x.referencedSize - 11));
    expect(a.sidx[0]!.duration).toBe(b.sidx[0]!.duration);
    expect(a.sidx[1]!.duration).toBe(b.sidx[1]!.duration - 1024);
  });

  it('mdatで音声のデータが映像より前にあっても、映像のdata_offsetをその分ずらす', () => {
    const before = segment([video, audio], { dataOrder: [1, 0] });
    const after = trimmed(before);
    const b = parse(before);
    const a = parse(after);
    expect(a.runs[0]!.dataOffset).toBe(b.runs[0]!.dataOffset - 4 - 7);
    expect(a.runs[1]!.dataOffset).toBe(b.runs[1]!.dataOffset - 4);
    expect(samplesOf(after, a, 1)).toEqual(video.samples);
    expect(samplesOf(after, a, 2)).toEqual(audio.samples.slice(0, 2));
  });

  it('sidxがなくても動く', () => {
    const before = segment([video, audio], { sidx: false });
    const after = trimmed(before);
    expect(parse(after).runs[1]!.sizes).toEqual([20, 21]);
    expect(samplesOf(after, parse(after), 1)).toEqual(video.samples);
  });

  it('音声のtrafがなければno_audio（前の断片を見る）。サンプルが1つだけ、壊れた箱はunsupported', () => {
    expect(dropLastAudioSample(segment([video]), tracks)).toEqual({ kind: 'no_audio' });
    expect(
      dropLastAudioSample(segment([video, { ...audio, samples: [bytes(7, 1)] }]), tracks),
    ).toEqual({
      kind: 'unsupported',
    });
    expect(dropLastAudioSample(segment([video, audio]).subarray(0, 100), tracks)).toEqual({
      kind: 'unsupported',
    });
    expect(dropLastAudioSample(new Uint8Array(), tracks)).toEqual({ kind: 'unsupported' });
  });
});

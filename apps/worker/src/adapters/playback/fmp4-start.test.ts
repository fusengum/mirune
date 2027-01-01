import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readVideoLeadSec, videoLeadSeconds } from './fmp4-start';

/*
 * 作り物のfMP4で、映像の遅れの読み取りを確かめる。値はffmpegのhls（frag_discont）が詰め替えで書く形に合わせる：
 * 映像はtimescale 90000、B-フレームの分のcomposition offsetをedit listのmedia_timeで打ち消す。音声は48000
 */

const u32 = (value: number): number[] => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];
const ascii = (text: string): number[] => Array.from(text, (c) => c.charCodeAt(0));

function box(type: string, ...parts: (number[] | Uint8Array)[]): Uint8Array {
  const body = parts.flatMap((p) => [...p]);
  return Uint8Array.from([...u32(8 + body.length), ...ascii(type), ...body]);
}
const fullBox = (type: string, version: number, flags: number, ...parts: number[][]) =>
  box(type, [version, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff], ...parts);

interface TrackSpec {
  id: number;
  handler: 'vide' | 'soun';
  timescale: number;
  /** edit listの区間（[duration, media_time]）。なければedtsを付けない */
  edits?: [number, number][];
}

function init(tracks: TrackSpec[]): Uint8Array {
  return Uint8Array.from([
    ...box('ftyp', ascii('iso5'), u32(0)),
    ...box(
      'moov',
      // mvhd v0：creation(4) modification(4) timescale(4) duration(4)
      fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(0)),
      ...tracks.map((t) =>
        box(
          'trak',
          fullBox('tkhd', 0, 7, u32(0), u32(0), u32(t.id), u32(0), u32(0)),
          ...(t.edits === undefined
            ? []
            : [
                box(
                  'edts',
                  fullBox(
                    'elst',
                    0,
                    0,
                    u32(t.edits.length),
                    ...t.edits.map(([duration, mediaTime]) => [
                      ...u32(duration),
                      ...u32(mediaTime >>> 0),
                      ...u32(0x00010000),
                    ]),
                  ),
                ),
              ]),
          box(
            'mdia',
            fullBox('mdhd', 0, 0, u32(0), u32(0), u32(t.timescale), u32(0)),
            fullBox('hdlr', 0, 0, u32(0), ascii(t.handler), u32(0)),
          ),
        ),
      ),
    ),
  ]);
}

/** trafごとの tfdt と、最初のサンプルのcomposition offset（nullならtrunにctoを付けない） */
function segment(trafs: { id: number; decodeTime: number; cto: number | null }[]): Uint8Array {
  return Uint8Array.from([
    ...box('styp', ascii('msdh'), u32(0)),
    ...box(
      'moof',
      fullBox('mfhd', 0, 0, u32(1)),
      ...trafs.map((t) =>
        box(
          'traf',
          fullBox('tfhd', 0, 0x020000, u32(t.id)),
          fullBox('tfdt', 0, 0, u32(t.decodeTime)),
          t.cto === null
            ? // data_offset、サンプルごとの大きさ
              fullBox('trun', 0, 0x000201, u32(1), u32(0), u32(10))
            : // data_offset、first_sample_flags、大きさ、cto
              fullBox('trun', 0, 0x000a05, u32(1), u32(0), u32(0), u32(10), u32(t.cto)),
        ),
      ),
    ),
    ...box('mdat', u32(0)),
  ]);
}

const VIDEO: TrackSpec = { id: 1, handler: 'vide', timescale: 90000, edits: [[0, 3003]] };
const AUDIO: TrackSpec = { id: 2, handler: 'soun', timescale: 48000, edits: [[0, 0]] };

describe('videoLeadSeconds', () => {
  it('詰め替えの断片：映像の表示の始まり（tfdt＋cto−media_time）と音声の頭の差', () => {
    const lead = videoLeadSeconds(
      init([VIDEO, AUDIO]),
      segment([
        { id: 1, decodeTime: 47904, cto: 3003 },
        { id: 2, decodeTime: 0, cto: null },
      ]),
    );
    expect(lead).toBeCloseTo(0.532267, 6);
  });

  it('映像が音声より先に始まるときは0', () => {
    const lead = videoLeadSeconds(
      init([VIDEO, AUDIO]),
      segment([
        { id: 1, decodeTime: 0, cto: 3003 },
        { id: 2, decodeTime: 4800, cto: null },
      ]),
    );
    expect(lead).toBe(0);
  });

  it('edit listの頭の空の区間（media_time −1）は、映画のtimescaleで足す', () => {
    const video: TrackSpec = {
      ...VIDEO,
      edits: [
        [500, -1],
        [0, 3003],
      ],
    };
    const lead = videoLeadSeconds(
      init([video, AUDIO]),
      segment([
        { id: 1, decodeTime: 0, cto: 3003 },
        { id: 2, decodeTime: 0, cto: null },
      ]),
    );
    expect(lead).toBeCloseTo(0.5, 6);
  });

  it('edit listがなければcomposition offsetだけ遅れる', () => {
    const video: TrackSpec = { id: 1, handler: 'vide', timescale: 90000 };
    const lead = videoLeadSeconds(
      init([video, AUDIO]),
      segment([
        { id: 1, decodeTime: 0, cto: 9000 },
        { id: 2, decodeTime: 0, cto: null },
      ]),
    );
    expect(lead).toBeCloseTo(0.1, 6);
  });

  it('音声のない断片、扱わない形のedit listはnull', () => {
    expect(
      videoLeadSeconds(init([VIDEO, AUDIO]), segment([{ id: 1, decodeTime: 0, cto: 3003 }])),
    ).toBeNull();
    const odd: TrackSpec = {
      ...VIDEO,
      edits: [
        [100, 0],
        [100, 50],
      ],
    };
    expect(
      videoLeadSeconds(
        init([odd, AUDIO]),
        segment([
          { id: 1, decodeTime: 0, cto: 0 },
          { id: 2, decodeTime: 0, cto: null },
        ]),
      ),
    ).toBeNull();
  });
});

describe('readVideoLeadSec', () => {
  let dir: string | null = null;
  afterEach(async () => {
    if (dir !== null) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it('プレイリストのEXT-X-MAPと最初の断片を読む。ファイルがなければnull', async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirune-lead-'));
    expect(await readVideoLeadSec(dir)).toBeNull();
    await writeFile(
      join(dir, 'index.m3u8'),
      '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:3.0,\nseg_00000.m4s\n',
    );
    await writeFile(join(dir, 'init.mp4'), init([VIDEO, AUDIO]));
    await writeFile(
      join(dir, 'seg_00000.m4s'),
      segment([
        { id: 1, decodeTime: 72909, cto: 3003 },
        { id: 2, decodeTime: 0, cto: null },
      ]),
    );
    expect(await readVideoLeadSec(dir)).toBeCloseTo(0.8101, 6);
  });
});

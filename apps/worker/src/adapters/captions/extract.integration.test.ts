import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTool } from '../toolchain';
import { chars, managementUnit, statementUnit } from './caption-test-data';
import { extractCaptions } from './extract';

/*
 * 字幕の取り出しを、本物のffmpegと、合成した短いMPEG-TSで通す（docs/design/caption-search.md §2.3）。
 * ffmpegで作った映像と音声のTSに、手で組んだARIB字幕のTSを足す。ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun = ffmpeg !== null && encoders.includes('mpeg2video');

const TS = 188;

function crc32Mpeg(bytes: number[]): number[] {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b << 24;
    for (let i = 0; i < 8; i += 1) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return [(crc >>> 24) & 0xff, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff];
}

/** PESや表を、PIDのTSパケットに分ける。最後のパケットはadaptation fieldで詰める */
function packets(pid: number, payload: Uint8Array, cc: { n: number }): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at < payload.length; at += 184) {
    const chunk = payload.subarray(at, at + 184);
    const p = new Uint8Array(TS);
    p[0] = 0x47;
    p[1] = (at === 0 ? 0x40 : 0) | (pid >> 8);
    p[2] = pid & 0xff;
    const stuffing = 184 - chunk.length;
    p[3] = (stuffing > 0 ? 0x30 : 0x10) | (cc.n++ & 0x0f);
    let start = 4;
    if (stuffing > 0) {
      p[4] = stuffing - 1;
      if (stuffing > 1) p[5] = 0x00;
      p.fill(0xff, 6, 4 + stuffing);
      start = 4 + stuffing;
    }
    p.set(chunk, start);
    out.push(p);
  }
  return out;
}

function section(body: number[]): Uint8Array {
  const withLength = [
    body[0] ?? 0,
    0xb0 | ((body.length - 3 + 4) >> 8),
    (body.length - 3 + 4) & 0xff,
  ];
  const all = [...withLength, ...body.slice(3)];
  return Uint8Array.from([0x00, ...all, ...crc32Mpeg(all)]);
}

function pts(value: number): number[] {
  return [
    0x21 | ((Math.floor(value / 2 ** 30) & 0x07) << 1),
    Math.floor(value / 2 ** 22) & 0xff,
    0x01 | ((Math.floor(value / 2 ** 15) & 0x7f) << 1),
    Math.floor(value / 2 ** 7) & 0xff,
    0x01 | ((value & 0x7f) << 1),
  ];
}

/** 字幕だけのTS（PAT、PMT、字幕のPES）。字幕のPIDは0x100 */
function captionTs(units: { pts: number; payload: Uint8Array }[]): Buffer {
  const pat = section([0x00, 0, 0, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xf0, 0x00]);
  const pmt = section([
    ...[0x02, 0, 0, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x00, 0xf0, 0x00],
    ...[0x06, 0xe1, 0x00, 0xf0, 0x08, 0x52, 0x01, 0x30, 0xfd, 0x03, 0x00, 0x08, 0x3d],
  ]);
  const out: Uint8Array[] = [...packets(0, pat, { n: 0 }), ...packets(0x1000, pmt, { n: 0 })];
  const cc = { n: 0 };
  for (const unit of units) {
    const length = 3 + 5 + unit.payload.length;
    out.push(
      ...packets(
        0x100,
        Uint8Array.from([
          ...[0x00, 0x00, 0x01, 0xbd, length >> 8, length & 0xff, 0x80, 0x80, 0x05],
          ...pts(Math.round(unit.pts * 90_000)),
          ...unit.payload,
        ]),
        cc,
      ),
    );
  }
  return Buffer.concat(out);
}

let dir: string;
let media: string;

beforeAll(async () => {
  if (!canRun) return;
  dir = await mkdtemp(join(tmpdir(), 'mirune-caption-'));
  const video = join(dir, 'video.ts');
  const made = spawnSync(
    ffmpeg,
    [
      ...['-hide_banner', '-loglevel', 'error', '-y'],
      ...['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30000/1001:duration=6'],
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:duration=6'],
      ...['-c:v', 'mpeg2video', '-c:a', 'mp2', '-shortest', '-f', 'mpegts', video],
    ],
    { encoding: 'utf8' },
  );
  if (made.status !== 0) throw new Error(`映像の合成に失敗した: ${made.stderr}`);
  // ffmpegのmpegtsは先頭を1.4秒から始める。字幕はその1秒後と3.5秒後に置く
  const base = 1.4;
  await writeFile(
    join(dir, 'caption.ts'),
    captionTs([
      managementUnit(base),
      statementUnit(base + 1, chars('はじめの字幕')),
      managementUnit(base + 2),
      statementUnit(base + 3.5, chars('つぎの字幕')),
    ]),
  );
  media = join(dir, 'media.ts');
  const merged = spawnSync(
    ffmpeg,
    [
      ...['-hide_banner', '-loglevel', 'error', '-y', '-copyts'],
      ...['-i', video, '-i', join(dir, 'caption.ts')],
      ...['-map', '0', '-map', '1:s:0', '-c', 'copy', '-mpegts_copyts', '1', '-f', 'mpegts', media],
    ],
    { encoding: 'utf8' },
  );
  if (merged.status !== 0) throw new Error(`字幕の合成に失敗した: ${merged.stderr}`);
});

afterAll(async () => {
  if (canRun) await rm(dir, { recursive: true, force: true });
});

describe.skipIf(!canRun)('extractCaptions（ffmpegの実物）', () => {
  it('字幕のPESを行にして、録画の頭からの時刻で返す', async () => {
    const result = await extractCaptions({
      ffmpeg: ffmpeg ?? 'ffmpeg',
      file: media,
      priority: { ionice: null, nice: null },
    });
    expect(result.outcome).toBe('done');
    expect(result.lines.map((l) => l.text)).toEqual(['はじめの字幕', 'つぎの字幕']);
    // 最初の映像PTSが1.4秒付近なので、字幕は頭から約1.0秒と約3.5秒（映像より先に始まる音声との差は0.1秒以内）
    const [first, second] = result.lines;
    expect(first?.startMs).toBeGreaterThan(900);
    expect(first?.startMs).toBeLessThan(1100);
    expect(second?.startMs).toBeGreaterThan(3400);
    expect(second?.startMs).toBeLessThan(3600);
    expect(result.metrics.units).toBe(4);
  });

  it('字幕のESがなければnoneで終わる', async () => {
    const result = await extractCaptions({
      ffmpeg: ffmpeg ?? 'ffmpeg',
      file: join(dir, 'video.ts'),
      priority: { ionice: null, nice: null },
    });
    expect(result).toMatchObject({ outcome: 'none', lines: [] });
  });
});

import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PCM_BYTES_PER_MS,
  extractPcm,
  parseAudioStartPts,
  pcmDurationMs,
  pcmExtractArgs,
  readPcmChunk,
} from './audio';

describe('pcmExtractArgs', () => {
  it('第1音声を16kHz・モノラル・s16leにし、欠けを無音で埋める', () => {
    const args = pcmExtractArgs('/in/a.ts', '/work/a.pcm');
    expect(args).toEqual(
      expect.arrayContaining(['-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le']),
    );
    // first_ptsを付けると、形式が変わってフィルターを作り直すたびに、時刻0から無音で埋め直す
    expect(args[args.indexOf('-af') + 1]).toBe('aresample=async=1');
    expect(args).not.toContain('-reinit_filter');
    expect(args.at(-1)).toBe('/work/a.pcm');
  });

  it('やり直しでは、入力の前に-reinit_filter 0を付ける', () => {
    const args = pcmExtractArgs('/in/a.ts', '/work/a.pcm', true);
    expect(args.slice(args.indexOf('-reinit_filter'), args.indexOf('-i') + 2)).toEqual([
      '-reinit_filter',
      '0',
      '-i',
      '/in/a.ts',
    ]);
  });
});

describe('extractPcm（偽のffmpeg）', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'asr-extract-test-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** 呼ばれた引数を1行ずつ記録し、-reinit_filterがなければ、渡したエラーの行を出して失敗する */
  async function fakeFfmpeg(name: string, failLine: string): Promise<string> {
    const path = join(dir, name);
    await writeFile(
      path,
      [
        '#!/bin/sh',
        `echo "$*" >> "${path}.calls"`,
        'for a; do last="$a"; done',
        'case " $* " in *" -reinit_filter 0 "*) printf "0123456789abcdef0123456789abcdef" > "$last"; exit 0;; esac',
        `echo "${failLine}" >&2`,
        'exit 234',
      ].join('\n'),
    );
    await chmod(path, 0o755);
    return path;
  }
  const calls = async (ffmpeg: string) =>
    (await readFile(`${ffmpeg}.calls`, 'utf8')).trim().split('\n');
  const priority = { ionice: null, nice: null };

  it('フィルターの作り直しで止まったら、作り直さない引数で1回やり直す', async () => {
    const ffmpeg = await fakeFfmpeg('reinit.sh', 'Error reinitializing filters!');
    const out = join(dir, 'reinit.pcm');
    expect(await extractPcm({ ffmpeg, file: '/in/a.ts', out, priority })).toBe(1);
    const lines = await calls(ffmpeg);
    expect(lines).toHaveLength(2);
    expect(lines[0]).not.toContain('-reinit_filter');
    expect(lines[1]).toContain('-reinit_filter 0');
  });

  it('ほかの失敗では、やり直さずに投げる', async () => {
    const ffmpeg = await fakeFfmpeg('other.sh', 'No such file or directory');
    const out = join(dir, 'other.pcm');
    await expect(extractPcm({ ffmpeg, file: '/in/a.ts', out, priority })).rejects.toThrow(
      /No such file/,
    );
    expect(await calls(ffmpeg)).toHaveLength(1);
  });
});

describe('parseAudioStartPts', () => {
  it('90kHzのstart_ptsをそのまま返す', () => {
    expect(parseAudioStartPts({ streams: [{ start_pts: 4_905_000, time_base: '1/90000' }] })).toBe(
      4_905_000,
    );
  });

  it('time_baseが違えば90kHzに直す', () => {
    expect(parseAudioStartPts({ streams: [{ start_pts: 1000, time_base: '1/1000' }] })).toBe(
      90_000,
    );
  });

  it('音声がなければnull', () => {
    expect(parseAudioStartPts({ streams: [] })).toBeNull();
    expect(parseAudioStartPts({})).toBeNull();
  });

  it('start_ptsが読めなければ例外', () => {
    expect(() => parseAudioStartPts({ streams: [{ time_base: '1/90000' }] })).toThrow();
  });
});

describe('readPcmChunk', () => {
  let dir: string;
  let file: string;
  // 1標本ごとに値が違うPCM（10秒ぶん）。標本の番号をそのまま値にする
  const total = 10_000;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'asr-audio-test-'));
    file = join(dir, 'a.pcm');
    const buf = Buffer.alloc(total * PCM_BYTES_PER_MS + 3); // 端数の1バイトと、さらに2バイト
    for (let i = 0; i < total * 16; i++) buf.writeInt16LE(i % 30_000, i * 2);
    await writeFile(file, buf);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('1ミリ秒は32バイト。長さは端数を捨てる', () => {
    expect(PCM_BYTES_PER_MS).toBe(32);
    expect(pcmDurationMs(total * 32 + 3)).toBe(total);
  });

  it('区切りの範囲を読む', async () => {
    const buf = await readPcmChunk(file, { index: 1, startMs: 2_000, endMs: 3_000 });
    expect(buf.length).toBe(1_000 * 32);
    expect(buf.readInt16LE(0)).toBe((2_000 * 16) % 30_000);
  });

  it('ファイルの終わりを越えたら、あるぶんだけ（2の倍数）読む', async () => {
    const buf = await readPcmChunk(file, { index: 2, startMs: 9_000, endMs: 12_000 });
    expect(buf.length).toBe(1_000 * 32 + 2);
  });
});

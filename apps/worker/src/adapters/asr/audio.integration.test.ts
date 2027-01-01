import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTool } from '../toolchain';
import { extractPcm } from './audio';

/*
 * 音声の形式が途中で変わる録画（ステレオ→5.1ch→ステレオ→32kHzのモノラル、5秒ずつ）から、本物のffmpegでPCMを作る。
 * 形式が変わるたびにffmpegはフィルターを作り直すので、そのたびに無音が足されないことを長さで確かめる。
 * ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');

describe.skipIf(ffmpeg === null)('extractPcm（音声の形式が途中で変わる）', () => {
  let dir: string;
  let file: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'asr-audio-format-test-'));
    const parts = [
      ['48000', 'pan=stereo|c0=c0|c1=c0'],
      ['48000', 'pan=5.1|FC=c0'],
      ['48000', 'pan=stereo|c0=c0|c1=c0'],
      ['32000', 'pan=mono|c0=c0'],
    ] as const;
    const buffers: Buffer[] = [];
    for (const [i, [rate, pan]] of parts.entries()) {
      const out = join(dir, `${i}.ts`);
      const r = spawnSync(ffmpeg ?? '', [
        ...[
          '-v',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          `sine=frequency=440:sample_rate=${rate}:duration=5`,
        ],
        ...['-af', pan, '-c:a', 'aac', '-output_ts_offset', String(10 + i * 5), '-muxdelay', '0'],
        ...['-f', 'mpegts', out],
      ]);
      if (r.status !== 0) throw new Error(r.stderr.toString());
      buffers.push(await readFile(out));
    }
    file = join(dir, 'all.ts');
    await writeFile(file, Buffer.concat(buffers));
  }, 60_000);
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('PCMの長さは、音声の長さ（20秒）と同じ', async () => {
    const ms = await extractPcm({
      ffmpeg: ffmpeg ?? '',
      file,
      out: join(dir, 'all.pcm'),
      priority: { ionice: null, nice: null },
    });
    // 作り直しのたびに時刻0から埋め直すと、5＋10＋15秒が足されて50秒になる
    expect(ms).toBeGreaterThan(19_500);
    expect(ms).toBeLessThan(20_500);
  }, 60_000);
});

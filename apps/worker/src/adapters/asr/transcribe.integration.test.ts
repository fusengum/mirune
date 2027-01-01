import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTool } from '../toolchain';
import { readHead } from '../captions/extract';
import { readFirstVideoPts } from '../playback/ts-time';
import { PCM_BYTES_PER_MS, probeAudioStartPts } from './audio';
import { type AsrClient } from './client';
import { transcribeFile } from './transcribe';

/*
 * 音声の文字起こしの道を、本物のffmpegと合成した短いMPEG-TS、偽のasrで通す（docs/design/transcript-search.md §7.3）。
 * 音声を映像より0.7秒遅らせて、時刻の直しを確かめる。ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');
const ffprobe = resolveTool('ffprobe');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun = ffmpeg !== null && ffprobe !== null && encoders.includes('mpeg2video');

/** 320秒。300秒の区切りが、5秒重なって2つできる */
const SECONDS = 320;

/** 偽のasr。区切りごとに、決まった位置の区間を返す。読みは文そのまま */
function fakeAsr(calls: { bytes: number }[]): AsrClient {
  return {
    health: () => Promise.reject(new Error('使わない')),
    transcribe: (pcm) => {
      const n = calls.push({ bytes: pcm.length });
      const segments =
        n === 1
          ? [
              { startMs: 1_000, endMs: 3_000, text: 'はじまりの言葉です' },
              // 区切りの境（297.5秒）より後に始まる。後ろの区切りが受け持つので捨てる
              { startMs: 298_000, endMs: 299_500, text: 'つぎの区切りの言葉' },
            ]
          : [
              { startMs: 3_000, endMs: 4_500, text: 'つぎの区切りの言葉' },
              { startMs: 20_000, endMs: 22_000, text: 'おわりの言葉です' },
              { startMs: 21_000, endMs: 21_500, text: 'ええ' },
            ];
      return Promise.resolve({ segments, elapsedMs: 5 });
    },
    yomi: (texts) => Promise.resolve([...texts]),
    ocr: () => Promise.reject(new Error('使わない')),
    judgeTelops: () => Promise.reject(new Error('使わない')),
    unload: () => Promise.resolve(),
    fetchModel: () => Promise.resolve(),
  };
}

describe.skipIf(!canRun)('transcribeFile（ffmpegと偽のasr）', () => {
  let dir: string;
  let withAudio: string;
  let videoOnly: string;
  let audioEarly: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'asr-transcribe-test-'));
    withAudio = join(dir, 'a.ts');
    videoOnly = join(dir, 'v.ts');
    audioEarly = join(dir, 'e.ts');
    const base = ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=2'];
    const run = (args: string[]) => {
      const r = spawnSync(ffmpeg ?? '', args);
      if (r.status !== 0) throw new Error(r.stderr.toString());
    };
    run([
      ...base,
      ...['-itsoffset', '0.7', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
      ...['-t', String(SECONDS), '-c:v', 'mpeg2video', '-c:a', 'aac', '-f', 'mpegts', withAudio],
    ]);
    run([...base, '-t', '5', '-c:v', 'mpeg2video', '-f', 'mpegts', videoOnly]);
    // 映像が0.7秒遅れて始まる（音声が映像より早い）
    run([
      ...[
        '-v',
        'error',
        '-y',
        '-itsoffset',
        '0.7',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=64x64:rate=2',
      ],
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
      ...['-t', '10', '-c:v', 'mpeg2video', '-c:a', 'aac', '-f', 'mpegts', audioEarly],
    ]);
  }, 60_000);
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('区切りのつなぎ、時刻の直し、重なりの決まりを通して、行にする', async () => {
    const calls: { bytes: number }[] = [];
    const chunks: number[] = [];
    // 字幕に「おわりの言葉です」が出ているので、その区間は捨てる。字幕の原点は録画の頭（映像）
    const originPts = readFirstVideoPts(await readHead(withAudio)) ?? 0;
    const audioStartPts = (await probeAudioStartPts(ffprobe ?? '', withAudio)) ?? 0;
    const diffMs = (audioStartPts - originPts) / 90;
    expect(diffMs).toBeGreaterThan(500); // 音声が映像より遅れて始まる
    const result = await transcribeFile({
      ffmpeg: ffmpeg ?? '',
      ffprobe: ffprobe ?? '',
      asr: fakeAsr(calls),
      file: withAudio,
      workDir: join(dir, 'work'),
      name: 'r1-0',
      captions: {
        originPts,
        lines: [[Math.round(295_000 + 20_000 + diffMs), 'おわりの言葉です']],
      },
      onChunk: ({ chunk }) => {
        chunks.push(chunk.index);
      },
    });

    expect(result.outcome).toBe('done');
    expect(result.originPts).toBe(originPts);
    expect(result.audioStartPts).toBe(audioStartPts);
    expect(chunks).toEqual([0, 1]);
    // 区切りは300秒と、残りの25秒（5秒重ね）
    expect(calls[0]?.bytes).toBe(300_000 * PCM_BYTES_PER_MS);
    expect(calls[1]?.bytes).toBeGreaterThan(24_000 * PCM_BYTES_PER_MS);
    expect(calls[1]?.bytes).toBeLessThanOrEqual(25_000 * PCM_BYTES_PER_MS);
    expect(result.lines).toEqual([
      [Math.round(1_000 + diffMs), 'はじまりの言葉です'],
      // 後ろの区切りが受け持つ。PCMの頭は295秒
      [Math.round(298_000 + diffMs), 'つぎの区切りの言葉'],
    ]);
    expect(result.metrics).toMatchObject({ chunks: 2, segments: 4, dropped: 1, tooShort: 1 });
    // PCMは終わったら消える
    expect(await readdir(join(dir, 'work'))).toEqual([]);
  }, 60_000);

  it('字幕がなければ、重なりを捨てずに入れる', async () => {
    const result = await transcribeFile({
      ffmpeg: ffmpeg ?? '',
      ffprobe: ffprobe ?? '',
      asr: fakeAsr([]),
      file: withAudio,
      workDir: join(dir, 'work'),
      name: 'r2-0',
      captions: null,
    });
    expect(result.lines.map(([, text]) => text)).toEqual([
      'はじまりの言葉です',
      'つぎの区切りの言葉',
      'おわりの言葉です',
    ]);
    expect(result.metrics.dropped).toBe(0);
  }, 60_000);

  it('beforeChunkが投げたら中断する（譲る）。PCMは消える', async () => {
    const calls: { bytes: number }[] = [];
    await expect(
      transcribeFile({
        ffmpeg: ffmpeg ?? '',
        ffprobe: ffprobe ?? '',
        asr: fakeAsr(calls),
        file: withAudio,
        workDir: join(dir, 'work'),
        name: 'r3-0',
        captions: null,
        beforeChunk: (chunk) => {
          if (chunk.index === 1) throw new Error('止める理由');
        },
      }),
    ).rejects.toThrow('止める理由');
    expect(calls).toHaveLength(1);
    expect(await readdir(join(dir, 'work'))).toEqual([]);
  }, 60_000);

  it('音声のESがなければnone', async () => {
    const result = await transcribeFile({
      ffmpeg: ffmpeg ?? '',
      ffprobe: ffprobe ?? '',
      asr: fakeAsr([]),
      file: videoOnly,
      workDir: join(dir, 'work'),
      name: 'r4-0',
      captions: null,
    });
    expect(result.outcome).toBe('none');
    expect(result.lines).toEqual([]);
    expect(result.audioStartPts).toBeNull();
  }, 60_000);

  it('録画の頭より前になる時刻は0にそろえ、行は捨てない', async () => {
    const asr: AsrClient = {
      ...fakeAsr([]),
      transcribe: () =>
        Promise.resolve({
          elapsedMs: 1,
          segments: [
            { startMs: 100, endMs: 1_500, text: 'いちばんはじめの言葉' },
            { startMs: 3_000, endMs: 4_000, text: 'そのつぎの言葉です' },
          ],
        }),
    };
    const result = await transcribeFile({
      ffmpeg: ffmpeg ?? '',
      ffprobe: ffprobe ?? '',
      asr,
      file: audioEarly,
      workDir: join(dir, 'work'),
      name: 'r5-0',
      captions: null,
    });
    expect(result.lines[0]).toEqual([0, 'いちばんはじめの言葉']);
    expect(result.lines[1]?.[0]).toBeGreaterThan(0);
    expect(result.lines[1]?.[0]).toBeLessThan(3_000);
  }, 60_000);

  it('続きから：済んだ区切りは起こさず、済んだ区間を引き継ぐ。残ったPCMを使い回す', async () => {
    const calls: { bytes: number }[] = [];
    const first = await transcribeFile({
      ffmpeg: ffmpeg ?? '',
      ffprobe: ffprobe ?? '',
      asr: fakeAsr([]),
      file: withAudio,
      workDir: join(dir, 'work'),
      name: 'r6-0',
      captions: null,
      keepPcm: true,
    });
    const resumed = await transcribeFile({
      ffmpeg: '/nonexistent/ffmpeg', // PCMが残っているので、ffmpegは呼ばない
      ffprobe: ffprobe ?? '',
      asr: {
        ...fakeAsr([]),
        transcribe: (pcm) => {
          calls.push({ bytes: pcm.length });
          return Promise.resolve({
            elapsedMs: 5,
            segments: [{ startMs: 20_000, endMs: 22_000, text: 'おわりの言葉です' }],
          });
        },
      },
      file: withAudio,
      workDir: join(dir, 'work'),
      name: 'r6-0',
      captions: null,
      reusePcm: true,
      resume: {
        nextChunk: 1,
        asrMs: 7,
        segments: [{ startMs: 1_000, endMs: 3_000, text: 'はじまりの言葉です' }],
      },
    });
    expect(calls).toHaveLength(1);
    expect(resumed.metrics.asrMs).toBe(7 + 5);
    expect(resumed.lines.map(([, t]) => t)).toEqual(['はじまりの言葉です', 'おわりの言葉です']);
    expect(first.lines).toHaveLength(3);
    expect(await readdir(join(dir, 'work'))).toEqual([]);
  }, 60_000);
});

import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTool } from '../toolchain';
import { type AsrClient, type TelopJudgeRequest } from './client';
import { A_BYTES, ROW_BYTES } from './frames';
import { readTelopWork, readTelops, type ReadTelopsInput } from './telop';

/*
 * テロップの読み取りの道を、本物のffmpegと合成した短いMPEG-TS、偽のasrで通す（docs/design/transcript-search.md §8.9）。
 * 映像は、輝度が時刻に比例して上がる1色の絵（Y = 16 + 7×秒）。偽のasrは、本体の決まった位置から輝度を読み、
 * 「そのコマの時刻」を行の文字にして返す。これでコマの組（A、B、C、前、次）が同じ時刻に並んでいるか、
 * 時刻が3n+1.5秒か、-ssで続けたときに同じ絵が出るかを確かめる。ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');
const ffprobe = resolveTool('ffprobe');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun = ffmpeg !== null && ffprobe !== null && encoders.includes('mpeg2video');

const SECONDS = 28;
/** bgr24へのフル範囲の変換後、1秒あたりの輝度の増え */
const PER_SEC = (7 * 255) / 219;
/** 輝度から時刻（秒）を戻す */
const secOf = (value: number) => value / PER_SEC;

const pixel = (body: Buffer, rowStart: number, x: number): number =>
  body[rowStart + (270 * 1920 + x) * 3] ?? -1;

interface Seen {
  prev: boolean;
  next: boolean;
  /** 秒に戻した値。無ければnull */
  a: number;
  b: number;
  c: number;
  p: number | null;
  n: number | null;
}

function fakeAsr(seen: Seen[], judged: TelopJudgeRequest[]): AsrClient {
  return {
    health: () => Promise.reject(new Error('使わない')),
    transcribe: () => Promise.reject(new Error('使わない')),
    yomi: () => Promise.reject(new Error('使わない')),
    unload: () => Promise.resolve(),
    fetchModel: () => Promise.resolve(),
    ocr: (body, { prev, next }) => {
      const buf = Buffer.from(body);
      const want = A_BYTES + ROW_BYTES * (1 + Number(prev) + Number(next));
      if (buf.length !== want) throw new Error(`本体の長さが違う ${buf.length}／${want}`);
      const at = (n: number) => A_BYTES + ROW_BYTES * n;
      const s: Seen = {
        prev,
        next,
        a: secOf(buf[(540 * 1920 + 960) * 3] ?? -1),
        b: secOf(pixel(buf, at(0), 480)),
        c: secOf(pixel(buf, at(0), 1440)),
        p: prev ? secOf(pixel(buf, at(1), 480)) : null,
        n: next ? secOf(pixel(buf, at(prev ? 2 : 1), 480)) : null,
      };
      seen.push(s);
      const q: [number, number][] = [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ];
      return Promise.resolve({
        lines: [
          {
            t: `c${seen.length - 1}`,
            s: 0.9,
            q,
            ap: {},
            mo: { m05: null, p05: null, m3: null, p3: null },
            gm: { m05: null, p05: null, m3: null, p3: null },
          },
        ],
        elapsedMs: 2,
      });
    },
    judgeTelops: (request) => {
      judged.push(request);
      return Promise.resolve({ lines: [[1500, 'テロップ']], metrics: { frames: request.frames } });
    },
  };
}

describe.skipIf(!canRun)('readTelops（ffmpegと偽のasr）', () => {
  let dir: string;
  let video: string;
  let noVideo: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'asr-telop-test-'));
    video = join(dir, 'v.ts');
    noVideo = join(dir, 'a.ts');
    const run = (args: string[]) => {
      const r = spawnSync(ffmpeg ?? '', ['-v', 'error', '-y', ...args]);
      if (r.status !== 0) throw new Error(r.stderr.toString());
    };
    // 映像を音声より0.7秒遅らせて始める（放送のTSは音声が先。-ssの原点の差を確かめる）
    run([
      ...['-itsoffset', '0.7', '-f', 'lavfi'],
      ...['-i', `color=c=black:s=320x180:r=10,format=yuv420p,geq=lum='16+7*T':cb=128:cr=128`],
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
      ...['-t', String(SECONDS), '-c:v', 'mpeg2video', '-q:v', '2', '-g', '10', '-c:a', 'aac'],
      ...['-f', 'mpegts', video],
    ]);
    run([
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
      ...['-t', '5', '-c:a', 'aac', '-f', 'mpegts', noVideo],
    ]);
  }, 120_000);
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const base = (asr: AsrClient, workFile: string): ReadTelopsInput => ({
    ffmpeg: ffmpeg ?? '',
    ffprobe: ffprobe ?? '',
    asr,
    file: video,
    workFile,
    chunkFrames: 3,
  });

  it('コマの組がそろい、時刻は3n+1.5秒で、頭と終わりは前後を省く', async () => {
    const seen: Seen[] = [];
    const judged: TelopJudgeRequest[] = [];
    const chunks: { chunk: number; count: number; nextFrame: number; lines: number }[] = [];
    const before: number[] = [];
    const result = await readTelops({
      ...base(fakeAsr(seen, judged), join(dir, 'w1', 'telop.jsonl')),
      beforeChunk: (info) => {
        before.push(info.nextFrame);
      },
      onChunk: (info) => {
        chunks.push({
          chunk: info.chunk,
          count: info.count,
          nextFrame: info.nextFrame,
          lines: info.lines,
        });
      },
    });

    expect(result.outcome).toBe('done');
    expect(result.originPts).not.toBeNull();
    expect(result.metrics.frames).toBe(seen.length);
    // 28秒：3n+1.5 ≤ 28 → 9コマ（0〜8）。終わりの端数で1コマ前後してもよい
    expect(seen.length).toBeGreaterThanOrEqual(9);
    expect(seen.length).toBeLessThanOrEqual(10);
    seen.forEach((s, i) => {
      expect(s.prev).toBe(i > 0);
      expect(s.next).toBe(i < seen.length - 1);
      // 10fpsの映像で、1.5秒の手前のコマ（1.4秒）が出る。圧縮の誤差を含めて半秒未満
      expect(Math.abs(s.a - (3 * i + 1.5))).toBeLessThan(0.5);
      // 前後0.5秒のコマ。Bが前、Cが後
      expect(Math.abs(s.a - s.b - 0.5)).toBeLessThan(0.2);
      expect(Math.abs(s.c - s.a - 0.5)).toBeLessThan(0.2);
      if (s.p !== null) expect(Math.abs(s.a - s.p - 3)).toBeLessThan(0.3);
      if (s.n !== null) expect(Math.abs(s.n - s.a - 3)).toBeLessThan(0.3);
    });
    // 区切りは3コマ。譲る前の合図は区切りの頭、書いたあとの合図は区切りの終わり
    expect(before).toEqual(Array.from({ length: Math.ceil(seen.length / 3) }, (_, k) => 3 * k));
    expect(chunks.at(-1)?.nextFrame).toBe(seen.length);
    expect(chunks.map((c) => c.lines)).toEqual(
      Array.from({ length: chunks.length }, (_, k) => Math.min(3, seen.length - 3 * k)),
    );
    expect(chunks[0]?.count).toBe(chunks.length);
    // 見分けには、全コマの行（コマの番号つき）を渡す。結果はそのまま返る
    expect(judged).toHaveLength(1);
    expect(judged[0]?.frames).toBe(seen.length);
    expect(judged[0]?.lines).toHaveLength(seen.length);
    expect(judged[0]?.cm).toBeUndefined();
    expect(result.lines).toEqual([[1500, 'テロップ']]);
  }, 120_000);

  it('譲って、続きから読むと、同じコマが出て、行が重ならない', async () => {
    const workFile = join(dir, 'w2', 'telop.jsonl');
    const first: Seen[] = [];
    await expect(
      readTelops({
        ...base(fakeAsr(first, []), workFile),
        beforeChunk: (info) => {
          if (info.nextFrame === 6) throw new Error('譲る');
        },
      }),
    ).rejects.toThrow('譲る');
    expect(first).toHaveLength(6);
    expect([...(await readTelopWork(workFile)).keys()]).toEqual([0, 1, 2, 3, 4, 5]);

    const second: Seen[] = [];
    const judged: TelopJudgeRequest[] = [];
    const result = await readTelops({
      ...base(fakeAsr(second, judged), workFile),
      resume: { nextFrame: 6 },
    });
    expect(result.metrics.resumedFrom).toBe(6);
    expect(result.metrics.restarted).toBe(false);
    // 6コマ目から。前のコマの絵は1つ手前から流して用意する
    expect(second[0]?.prev).toBe(true);
    expect(Math.abs((second[0]?.p ?? 0) - 16.5)).toBeLessThan(0.5);
    expect(Math.abs((second[0]?.a ?? 0) - 19.5)).toBeLessThan(0.5);
    expect(Math.abs((second[0]?.a ?? 0) - (first.at(-1)?.a ?? 0) - 3)).toBeLessThan(0.3);
    expect(result.metrics.frames).toBe(6 + second.length);
    // 見分けに渡す行は、コマの番号が重ならない（前の6コマ＋続きの分）
    const indexes = (judged[0]?.lines ?? []).map((l) => l.i);
    expect(indexes).toEqual(Array.from({ length: result.metrics.frames }, (_, i) => i));
  }, 120_000);

  it('作業領域のファイルが足りなければ、頭から読み直す', async () => {
    const seen: Seen[] = [];
    const result = await readTelops({
      ...base(fakeAsr(seen, []), join(dir, 'w3', 'telop.jsonl')),
      resume: { nextFrame: 6 },
    });
    expect(result.metrics.restarted).toBe(true);
    expect(result.metrics.resumedFrom).toBe(0);
    expect(seen[0]?.prev).toBe(false);
    expect(Math.abs((seen[0]?.a ?? 0) - 1.5)).toBeLessThan(0.5);
  }, 120_000);

  it('CMの区間は、行の時刻の原点にそろえて渡す', async () => {
    const judged: TelopJudgeRequest[] = [];
    const first = await readTelops(base(fakeAsr([], []), join(dir, 'w4', 'telop.jsonl')));
    const originPts = first.originPts ?? 0;
    await readTelops({
      ...base(fakeAsr([], judged), join(dir, 'w5', 'telop.jsonl')),
      // CM解析の原点が1秒後ろ：その0〜2秒は、行の原点では1〜3秒
      cm: { originPts: originPts + 90_000, ranges: [[0, 2000]] },
    });
    expect(judged[0]?.cm).toEqual([[1000, 3000]]);
  }, 120_000);

  it('映像がないファイルはnone', async () => {
    const seen: Seen[] = [];
    const result = await readTelops({
      ...base(fakeAsr(seen, []), join(dir, 'w6', 'telop.jsonl')),
      file: noVideo,
    });
    expect(result.outcome).toBe('none');
    expect(result.originPts).toBeNull();
    expect(seen).toHaveLength(0);
  }, 60_000);
});

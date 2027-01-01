import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveCmToolchain, resolveTool } from '../toolchain';
import { chapterExeArgs } from './chapter-exe';
import { buildIndexArgs } from './dtvindex';

/*
 * chapter_exeが、録画の頭などに混じるAACの壊れたパケットで録画全体を諦めないこと
 * 放送の録画では、録画の頭（番組の境目で切った位置）の最初のAACのフレームが壊れていて、Ubuntu 24.04のFFmpeg 6.1の
 * AACデコーダーが「Too large remapped id is not implemented」（AVERROR_PATCHWELCOME）を返すことがある。
 * 合成の録画（MPEG-2の映像と、先頭に壊れたフレームを置いたAAC）で、chapter_exeが終了コード0で無音の位置を書くことを確かめる。
 * workerのイメージの中で動かす（MIRUNE_CM_E2E=1のときだけ。道具のない環境では飛ばす）。
 */

const ffmpeg = resolveTool('ffmpeg');
const tools = resolveCmToolchain(process.env).toolchain;
const canRun = process.env.MIRUNE_CM_E2E === '1' && ffmpeg !== null && tools !== null;

/**
 * 壊れたフレームの中身（64バイト）。PCEの要素（番号5）で始まり、あとは決まった乱数。
 * FFmpeg 6.1のAACデコーダーがAVERROR_PATCHWELCOMEを返す形を、合成で探して決めた（放送の録画のバイトではない）
 */
const BROKEN_PCE_PAYLOAD =
  'b4d2ecca607cd435718201e27342c9656df0a6a395b00cb5c3c37286cee10fc2' +
  '63bd8a68b67377e7981243da4b2ac1085aacbe4d1bac8fc07b2e09e18344c339';

/** ADTSの見出し（MPEG-4 AAC LC、48 kHz、channel_configuration=0、CRCなし） */
function adtsHeader(payloadLength: number): Buffer {
  const n = payloadLength + 7;
  const sfIndex = 3; // 48 kHz
  return Buffer.from([
    0xff,
    0xf1,
    (1 << 6) | (sfIndex << 2),
    (n >> 11) & 0x03,
    (n >> 3) & 0xff,
    ((n & 0x07) << 5) | 0x1f,
    0xfc,
  ]);
}

function run(command: string, args: string[]) {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

let base: string;

beforeAll(async () => {
  if (!canRun) return;
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-chapter-exe-')));
  // 音：10秒の音、1秒の無音、9秒の音（無音の切れ目が1つ）。AACのADTSで書き、頭に壊れたフレームを足す
  const good = join(base, 'good.aac');
  const made = run(ffmpeg, [
    ...['-v', 'error', '-y', '-f', 'lavfi', '-i'],
    "sine=f=440:sample_rate=48000:d=20,volume='if(between(t\\,10\\,11)\\,0\\,0.5)':eval=frame",
    ...['-ac', '2', '-c:a', 'aac', '-b:a', '128k', '-f', 'adts', good],
  ]);
  if (made.status !== 0) throw new Error(`合成の音を作れなかった: ${made.stderr}`);
  const broken = Buffer.from(BROKEN_PCE_PAYLOAD, 'hex');
  const audio = join(base, 'audio.aac');
  await writeFile(audio, Buffer.concat([adtsHeader(broken.length), broken, await readFile(good)]));
  const muxed = run(ffmpeg, [
    ...['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=720x480:r=30000/1001:d=20'],
    ...['-i', audio, '-map', '0:v', '-map', '1:a'],
    ...['-c:v', 'mpeg2video', '-b:v', '3M', '-g', '15', '-c:a', 'copy', '-f', 'mpegts'],
    join(base, 'src.ts'),
  ]);
  if (muxed.status !== 0) throw new Error(`合成の録画を作れなかった: ${muxed.stderr}`);
}, 120_000);

afterAll(async () => {
  if (!canRun) return;
  await rm(base, { recursive: true, force: true });
});

describe.skipIf(!canRun)('chapter_exe（AACの壊れたパケット）', () => {
  it('合成の録画の頭のAACは、FFmpegが読めないフレームになっている（前提）', () => {
    const decoded = run(ffmpeg ?? 'ffmpeg', [
      ...['-v', 'error', '-i', join(base, 'src.ts'), '-map', '0:a', '-f', 'null', '-'],
    ]);
    expect(decoded.stderr).toMatch(/Error submitting packet to decoder/);
  });

  it('壊れたフレームを読み飛ばして、無音の位置を書く', async () => {
    if (tools === null) throw new Error('CMの道具がない');
    const media = join(base, 'src.ts');
    const index = run(tools.dtvindex, buildIndexArgs(media));
    expect(index.status, index.stderr).toBe(0);
    const output = join(base, 'chapter.txt');
    const chapter = run(tools.chapterExe, chapterExeArgs({ media, output }));
    expect(chapter.status, chapter.stderr.slice(-2000)).toBe(0);
    expect(chapter.stderr).not.toMatch(/audio packet submission failed/);
    const text = await readFile(output, 'utf8');
    // 10秒目の無音（1秒）が切れ目として書かれている（chapter_exeの出力は「CHAPTERnn=hh:mm:ss.sss」）
    const times = [...text.matchAll(/^CHAPTER\d+=(\d+):(\d+):([\d.]+)/gm)].map(
      ([, h, m, s]) => Number(h) * 3600 + Number(m) * 60 + Number(s),
    );
    expect(times.some((t) => t > 9 && t < 12)).toBe(true);
  }, 120_000);
});

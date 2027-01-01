import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTool } from '../../adapters/toolchain';
import { createCaptureService } from './capture';
import { StreamerFailure } from './sessions';

/*
 * 本物のffmpegで、キャプチャを通す（docs/design/capture.md §3）。映像は前半5秒が赤、後半5秒が青の
 * インターレースのMPEG-2（720×480、表示16:9）。変換済み（ファイルの-ss）と、残した番組のコピー（記録を読んで
 * 標準入力に流す）の両方で、撮る位置の色、表示の比率に直した大きさ、字幕の絵の重ね方を確かめる。
 */

const ffmpeg = resolveTool('ffmpeg');
const canRun = ffmpeg !== null;
const log = pino({ level: 'silent' });

let base = '';
let archive: string;
let ts: string;

function make(args: string[]): void {
  const made = spawnSync(ffmpeg ?? 'ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' });
  if (made.status !== 0) throw new Error(`テスト用のファイルを作れなかった：${made.stderr}`);
}

/** JPEGの(x, y)の画素の色（RGB） */
function pixel(file: string, x: number, y: number): [number, number, number] {
  const out = spawnSync(
    ffmpeg ?? 'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      file,
      '-vf',
      `crop=1:1:${x}:${y}`,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      'pipe:1',
    ],
    { maxBuffer: 1024 },
  );
  const [r = 0, g = 0, b = 0] = out.stdout;
  return [r, g, b];
}

beforeAll(async () => {
  if (!canRun) return;
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-capture-it-')));
  archive = join(base, 'archive');
  await mkdir(archive, { recursive: true });
  ts = join(archive, 'program.ts');
  make([
    ...['-f', 'lavfi', '-i', 'color=c=red:size=720x480:rate=30000/1001:duration=5'],
    ...['-f', 'lavfi', '-i', 'color=c=blue:size=720x480:rate=30000/1001:duration=5'],
    ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=10'],
    ...['-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0,setsar=32/27,setfield=tff[v]'],
    ...['-map', '[v]', '-map', '2:a'],
    ...['-c:v', 'mpeg2video', '-flags', '+ilme+ildct', '-b:v', '2M', '-g', '15'],
    ...['-c:a', 'aac', '-b:a', '64k', '-f', 'mpegts', ts],
  ]);
});

afterAll(async () => {
  if (base !== '') await rm(base, { recursive: true, force: true });
});

const service = () =>
  createCaptureService({
    ffmpeg: ffmpeg ?? 'ffmpeg',
    archiveRoot: archive,
    ringRoot: join(base, 'ring'),
    mirakc: null,
    log,
  });

describe.skipIf(!canRun)('キャプチャ（本物のffmpeg）', () => {
  it('変換済み：撮る位置の絵を、表示の比率の大きさのJPEGにする', async () => {
    const captures = service();
    const red = await captures.capture({ source: 'converted', path: ts, mediaId: 1, atSec: 2 });
    const blue = await captures.capture({ source: 'converted', path: ts, mediaId: 1, atSec: 7 });
    expect(red).toMatchObject({ width: 852, height: 480 });
    const dir = join(archive, 'captures');
    expect(pixel(join(dir, red.file), 400, 240)[0]).toBeGreaterThan(200);
    expect(pixel(join(dir, blue.file), 400, 240)[2]).toBeGreaterThan(200);
    expect((await stat(join(dir, red.file))).size).toBe(red.sizeBytes);
    // 一時ファイルは残さない
    expect((await readdir(dir)).filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('DR（残した番組のコピー）：記録を読んで撮る位置まで進める', async () => {
    const captures = service();
    const common = { source: 'broadcast_copy', path: ts, durationSec: 10, mediaId: 2 } as const;
    const red = await captures.capture({ ...common, atSec: 4 });
    const blue = await captures.capture({ ...common, atSec: 6 });
    const dir = join(archive, 'captures');
    expect(pixel(join(dir, red.file), 400, 240)[0]).toBeGreaterThan(200);
    expect(pixel(join(dir, blue.file), 400, 240)[2]).toBeGreaterThan(200);
    expect(blue).toMatchObject({ width: 852, height: 480 });
  });

  it('字幕の絵を、映像の大きさに伸ばして重ねる', async () => {
    const overlay = join(base, 'overlay.png');
    // 1920×1080の透明な絵の、左上の4分の1だけが白
    make([
      ...['-f', 'lavfi', '-i', 'color=c=white:size=1920x1080,format=rgba'],
      ...['-vf', 'geq=r=255:g=255:b=255:a=if(lt(X\\,960)*lt(Y\\,540)\\,255\\,0)'],
      ...['-frames:v', '1', overlay],
    ]);
    const png = (await readFile(overlay)).toString('base64');
    const captures = service();
    const shot = await captures.capture({
      source: 'converted',
      path: ts,
      mediaId: 1,
      atSec: 2,
      overlayPng: png,
    });
    const file = join(archive, 'captures', shot.file);
    expect(Math.min(...pixel(file, 100, 100))).toBeGreaterThan(220);
    const [r, g, b] = pixel(file, 700, 400);
    expect(r).toBeGreaterThan(200);
    expect(Math.max(g, b)).toBeLessThan(60);
  });

  it('PNGでない字幕の絵は断り、ファイルを残さない', async () => {
    const captures = service();
    await expect(
      captures.capture({
        source: 'converted',
        path: ts,
        mediaId: 1,
        atSec: 2,
        overlayPng: Buffer.from('not a png').toString('base64'),
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const names = await readdir(join(archive, 'captures'));
    expect(names.filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('置き場の外のファイルは撮らない。消すのは名前の形が合うもののみ', async () => {
    const captures = service();
    await expect(
      captures.capture({ source: 'converted', path: '/etc/hosts', mediaId: 1, atSec: 0 }),
    ).rejects.toBeInstanceOf(StreamerFailure);
    const shot = await captures.capture({ source: 'converted', path: ts, mediaId: 1, atSec: 1 });
    await expect(captures.remove('../program.ts')).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(await captures.remove(shot.file)).toBe('removed');
    expect(await captures.remove(shot.file)).toBe('missing');
  });
});

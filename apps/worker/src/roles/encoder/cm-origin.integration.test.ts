import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RegistryPayload } from '@mirune/shared/queue';
import { resolveTool } from '../../adapters/toolchain';
import { runCmOrigin, runConvertedThumbnail } from './cm-origin';

/*
 * 変換済みの再生の原点を読む仕事（cm-origin）を、本物のffprobeと、ffmpegで合成した短いMPEG-TSで通す
 * （docs/design/cm-detection.md §4.6）。ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');
const ffprobe = resolveTool('ffprobe');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun = ffmpeg !== null && ffprobe !== null && encoders.includes('mpeg2video');

let base: string;
let archive: string;
let media: string;
const registered: { name: string; data: RegistryPayload; jobId: string | undefined }[] = [];
const log = pino({ level: 'silent' });

const options = () => ({
  registry: {
    add: (name: string, data: RegistryPayload, opts: { jobId: string }) => {
      registered.push({ name, data, jobId: opts.jobId });
      return Promise.resolve();
    },
  },
  ffprobe: ffprobe ?? 'ffprobe',
  ffmpeg,
  archiveRoot: archive,
  log,
});

beforeAll(async () => {
  if (!canRun) return;
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-cm-origin-')));
  archive = join(base, 'archive');
  await mkdir(join(archive, 'server1'), { recursive: true });
  media = join(archive, 'server1', 'converted.ts');
  const made = spawnSync(
    ffmpeg,
    [
      ...['-hide_banner', '-loglevel', 'error', '-y'],
      ...['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30000/1001:duration=2'],
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2'],
      ...['-c:v', 'mpeg2video', '-c:a', 'mp2', '-shortest', '-f', 'mpegts', media],
    ],
    { encoding: 'utf8' },
  );
  if (made.status !== 0) throw new Error(`合成に失敗した: ${made.stderr}`);
});

afterAll(async () => {
  if (canRun) await rm(base, { recursive: true, force: true });
});

describe.skipIf(!canRun)('変換済みの再生の原点を読む仕事', () => {
  it('format.start_timeを90kHzのPTSにして、register-cm-originで返す', async () => {
    registered.length = 0;
    const result = await runCmOrigin(
      options(),
      { kind: 'converted-origin', mediaId: 7, path: media },
      () => 1_000,
    );
    expect(result).toEqual({ outcome: 'registered' });
    expect(registered).toHaveLength(1);
    const [call] = registered;
    expect(call?.name).toBe('register-cm-origin');
    expect(call?.jobId).toBe('registry-cm-origin-7-1000');
    expect(call?.data).toMatchObject({ kind: 'register-cm-origin', mediaId: 7 });
    const pts = (call?.data as { playOriginPts: number }).playOriginPts;
    expect(Number.isInteger(pts)).toBe(true);
    expect(pts).toBeGreaterThan(0);
  });

  it('ファイルがない・置き場の外・メディアでないときは、何も返さない', async () => {
    registered.length = 0;
    await expect(
      runCmOrigin(options(), {
        kind: 'converted-origin',
        mediaId: 7,
        path: join(archive, 'server1', 'gone.ts'),
      }),
    ).resolves.toEqual({ outcome: 'missing' });
    await expect(
      runCmOrigin(options(), {
        kind: 'converted-origin',
        mediaId: 7,
        path: join(base, 'outside.ts'),
      }),
    ).resolves.toEqual({ outcome: 'missing' });
    const garbage = join(archive, 'server1', 'garbage.ts');
    await writeFile(garbage, 'not a media file');
    await expect(
      runCmOrigin(options(), { kind: 'converted-origin', mediaId: 7, path: garbage }),
    ).resolves.toEqual({ outcome: 'unreadable' });
    expect(registered).toEqual([]);
  });
});

describe.skipIf(!canRun)('サムネイルの取り直し', () => {
  const payload = (over: Record<string, unknown> = {}) => ({
    kind: 'converted-thumbnail' as const,
    mediaId: 9,
    path: media,
    thumbnailPath: media.replace(/\.ts$/, '.jpg'),
    durationMs: 2_000,
    cm: null,
    ...over,
  });

  it('同じ場所へ画像を置き、register-thumbnailで返す（作業用のファイルは残さない）', async () => {
    registered.length = 0;
    const result = await runConvertedThumbnail(options(), payload(), () => 5);
    expect(result).toEqual({ outcome: 'registered' });
    expect((await stat(payload().thumbnailPath)).size).toBeGreaterThan(0);
    expect(await readdir(join(archive, 'server1'))).not.toContain('converted.redo.jpg');
    expect(registered).toHaveLength(1);
    expect(registered[0]?.name).toBe('register-thumbnail');
    expect(registered[0]?.jobId).toBe('registry-thumbnail-9-5');
  });

  it('CMの解析があっても取れる（全部CMなら、解析がないときと同じ位置）', async () => {
    registered.length = 0;
    const cm = { originPts: 0, segments: [{ startMs: 0, endMs: 2_000 }] };
    await expect(runConvertedThumbnail(options(), payload({ cm }))).resolves.toEqual({
      outcome: 'registered',
    });
  });

  it('置き先が変換済みの隣でない・ファイルがないときは、何もしない', async () => {
    registered.length = 0;
    await expect(
      runConvertedThumbnail(options(), payload({ thumbnailPath: join(base, 'x.jpg') })),
    ).resolves.toEqual({ outcome: 'missing' });
    await expect(
      runConvertedThumbnail(options(), payload({ path: join(archive, 'server1', 'gone.ts') })),
    ).resolves.toEqual({ outcome: 'missing' });
    expect(registered).toEqual([]);
  });
});

describe.skipIf(!canRun)('DR（放送画質）のまま残した番組のサムネイル', () => {
  it('DRのファイルの隣に、キーフレーム1コマから画像を置き、register-thumbnailで返す', async () => {
    registered.length = 0;
    const dr = join(archive, 'server1', '1-2-broadcast.ts');
    await copyFile(media, dr);
    const result = await runConvertedThumbnail(
      options(),
      {
        kind: 'broadcast-thumbnail',
        mediaId: 11,
        path: dr,
        thumbnailPath: dr.replace(/\.ts$/, '.jpg'),
        durationMs: 2_000,
        cm: null,
      },
      () => 7,
    );
    expect(result).toEqual({ outcome: 'registered' });
    expect((await stat(join(archive, 'server1', '1-2-broadcast.jpg'))).size).toBeGreaterThan(0);
    expect(registered.map((r) => [r.name, r.data])).toEqual([
      [
        'register-thumbnail',
        {
          kind: 'register-thumbnail',
          mediaId: 11,
          thumbnailPath: join(archive, 'server1', '1-2-broadcast.jpg'),
        },
      ],
    ]);
  });
});

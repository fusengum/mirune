import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  storyboardMetaPath,
  storyboardMetaSchema,
  storyboardSheetPath,
  storyboardTileAt,
} from '@mirune/shared/playback';
import { removeStoryboardFiles } from '../adapters/storyboard-files';
import { resolveTool } from '../adapters/toolchain';
import { runStoryboard } from './storyboard';

/*
 * ストーリーボードを、本物のffmpegと、明るさが時刻に比例する合成の映像で通す（docs/design/storyboard.md）。
 * 映像の明るさ = 時刻（秒）なので、絵の明るさから「その絵が何秒の絵か」を読み戻せる。ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');
const ffprobe = resolveTool('ffprobe');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun = ffmpeg !== null && ffprobe !== null && encoders.includes('mpeg2video');

const SECONDS = 125;
let root: string;
let workDir: string;
const media = () => join(root, 'x.ts');

/** 画像・動画の指定の位置の、絵の中ほどの明るさ。元の映像は明るさが時刻に比例する（黒に近い0〜10秒は潰れて0になる） */
function luma(input: string[], tileX: number, tileY: number, filter = ''): number {
  const out = spawnSync(
    ffmpeg ?? 'ffmpeg',
    [
      ...['-v', 'error', ...input, '-frames:v', '1'],
      ...[
        '-vf',
        `${filter}crop=8:8:${String(tileX + 76)}:${String(tileY + 40)},scale=1:1,format=gray`,
      ],
      ...['-f', 'rawvideo', '-'],
    ],
    { encoding: 'buffer' },
  );
  return out.stdout.readUInt8(0);
}

beforeAll(async () => {
  if (!canRun) return;
  root = await mkdtemp(join(tmpdir(), 'sb-int-'));
  workDir = join(root, 'work');
  await mkdir(workDir);
  // 映像は明るさが時刻に比例する。MPEG-TSにすると、音声が映像より少し先に始まる（DRと同じ形）
  const made = spawnSync(ffmpeg, [
    ...['-v', 'error', '-y'],
    ...[
      '-f',
      'lavfi',
      '-i',
      `color=c=black:s=144x108:r=10:d=${String(SECONDS)},geq=lum='T':cb=128:cr=128,setsar=4/3`,
    ],
    ...['-f', 'lavfi', '-i', `sine=frequency=440:duration=${String(SECONDS)}`],
    ...['-c:v', 'mpeg2video', '-g', '15', '-b:v', '3M', '-c:a', 'aac', '-f', 'mpegts', media()],
  ]);
  if (made.status !== 0) throw new Error(`合成の映像を作れなかった: ${made.stderr.toString()}`);
});

afterAll(async () => {
  if (canRun) await rm(root, { recursive: true, force: true });
});

describe.skipIf(!canRun)('runStoryboard（ffmpegの実物）', () => {
  it('間隔ごとの絵を並べた画像と索引を、実体の隣に置く', async () => {
    const result = await runStoryboard(
      {
        ffmpeg: ffmpeg ?? 'ffmpeg',
        ffprobe: ffprobe ?? 'ffprobe',
        archiveRoot: root,
        workDir,
        log: pino({ level: 'silent' }),
        priority: { ionice: null, nice: null },
      },
      { mediaId: 1, kind: 'broadcast', path: media() },
    );
    expect(result.outcome).toBe('done');

    const meta = storyboardMetaSchema.parse(
      JSON.parse(await readFile(storyboardMetaPath(media()), 'utf8')),
    );
    expect(meta.intervalSec).toBe(10);
    expect(meta.count).toBe(12);
    expect(meta.sheets).toBe(1);
    // 16:9（1440x1080のSAR 4:3）の表示の比率のまま、幅160に縮める
    expect([meta.tileWidth, meta.tileHeight]).toEqual([160, 90]);
    // DRは、音声が先に始まるぶん、再生の0秒がファイルの時刻より遅い
    expect(meta.shiftSec).toBeGreaterThan(0);
    expect(meta.shiftSec).toBeLessThan(1);

    // k番目の絵が、ファイルのk×10秒の絵（k×10秒をそのまま取り出した絵と同じ明るさ。遅れた絵ではない）
    const sheet = storyboardSheetPath(media(), 0);
    for (const k of [3, 5, 8, 11]) {
      const tile = luma(
        ['-i', sheet],
        (k % 10) * meta.tileWidth,
        Math.floor(k / 10) * meta.tileHeight,
      );
      const direct = luma(['-ss', String(k * 10), '-i', media()], 0, 0, 'scale=160:90,');
      expect(Math.abs(tile - direct)).toBeLessThanOrEqual(3);
    }

    // 再生の秒から絵を引く：再生の47秒 → 5番目（50秒ごろの絵）
    const tile = storyboardTileAt(meta, 47);
    expect(tile).toEqual({ sheet: 0, col: 5, row: 0 });
  });

  it('実体と一緒に消す：索引と画像だけを消し、実体と別の実体のものは残す', async () => {
    await expect(access(storyboardMetaPath(media()))).resolves.toBeUndefined();
    const removed = await removeStoryboardFiles([root], media());
    expect(removed).toBe(2);
    const left = await readdir(root);
    expect(left.some((name) => name.includes('.sb'))).toBe(false);
    expect(left).toContain('x.ts');
  });

  it('実体がなければ、作らずにmissingを返す', async () => {
    const result = await runStoryboard(
      {
        ffmpeg: ffmpeg ?? 'ffmpeg',
        ffprobe: ffprobe ?? 'ffprobe',
        archiveRoot: root,
        workDir,
        log: pino({ level: 'silent' }),
      },
      { mediaId: 2, kind: 'converted', path: join(root, 'none.ts') },
    );
    expect(result).toEqual({ outcome: 'missing' });
  });
});

import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resolveTool } from '../adapters/toolchain';
import { type World, startWorld } from '../testing/world';
import { parseAdminArgs } from './args';
import { runCommand } from './commands';

/*
 * transcripts run --dry-run の結合テスト：本物のPostgres、ffmpeg、偽のasr（HTTP）。
 * 録画のファイルは、ffmpegで作る短いMPEG-TS（映像と音声）。ffmpegがない環境では飛ばす。
 */

const ffmpeg = resolveTool('ffmpeg');
const ffprobe = resolveTool('ffprobe');
const encoders =
  ffmpeg === null ? '' : spawnSync(ffmpeg, ['-hide_banner', '-encoders']).stdout.toString();
const canRun = ffmpeg !== null && ffprobe !== null && encoders.includes('mpeg2video');

let world: World;
let output: string[];
let server: Server;
let asrUrl: string;
let transcribeCalls: number;
let health: unknown;
let scratch: string;

const readyHealth = {
  state: 'ready',
  device: 'cpu',
  model: 'tiny',
  computeType: 'int8',
  loaded: false,
  download: null,
};

function handle(req: IncomingMessage, res: ServerResponse): void {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/healthz') send(200, health);
    else if (req.url === '/v1/transcribe') {
      transcribeCalls++;
      send(200, {
        segments: [{ startMs: 2_000, endMs: 4_000, text: 'ためしに起こした言葉' }],
        elapsedMs: 3,
      });
    } else if (req.url === '/v1/yomi') {
      const { texts } = JSON.parse(Buffer.concat(chunks).toString()) as { texts: string[] };
      send(200, { yomi: texts });
    } else send(404, { code: 'not_found' });
  });
}

describe.skipIf(!canRun)('transcripts run --dry-run', () => {
  beforeAll(async () => {
    world = await startWorld();
    server = createServer(handle);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    asrUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    scratch = await mkdtemp(join(tmpdir(), 'transcripts-cmd-test-'));
  }, 240_000);

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(scratch, { recursive: true, force: true });
    await world.stop();
  }, 60_000);

  beforeEach(async () => {
    await world.reset();
    output = [];
    transcribeCalls = 0;
    health = readyHealth;
  });

  async function addRecording(): Promise<number> {
    const media = await world.addConverted();
    const made = spawnSync(ffmpeg ?? '', [
      ...['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=2'],
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'],
      ...['-t', '20', '-c:v', 'mpeg2video', '-c:a', 'aac', '-f', 'mpegts', media.path],
    ]);
    if (made.status !== 0) throw new Error(made.stderr.toString());
    return media.mediaId;
  }

  async function run(argv: string[]): Promise<void> {
    await runCommand(parseAdminArgs(argv), {
      db: world.db,
      print: (line) => {
        output.push(line);
      },
      mirakcADir: scratch,
      mirakcBDir: scratch,
      workDir: scratch,
    });
  }

  it('起こして、行と所要を出す。作業領域にPCMを残さない', async () => {
    const mediaId = await addRecording();
    await run(['transcripts', 'run', String(mediaId), '--dry-run', '--asr-url', asrUrl]);
    const text = output.join('\n');
    expect(transcribeCalls).toBe(1);
    expect(text).toContain('asr：cpu、tiny');
    expect(text).toContain('字幕の行 0');
    expect(text).toContain('区切り1/1');
    expect(text).toMatch(/結果：行数1 /);
    expect(text).toContain('ためしに起こした言葉');
    expect(await readdir(scratch)).toEqual([]);
  }, 60_000);

  it('作業領域がまだなければ作る（管理コマンドのコンテナには、初めはない）', async () => {
    const mediaId = await addRecording();
    const missing = join(scratch, 'not-yet', 'work');
    await runCommand(
      parseAdminArgs(['transcripts', 'run', String(mediaId), '--dry-run', '--asr-url', asrUrl]),
      {
        db: world.db,
        print: (line) => {
          output.push(line);
        },
        mirakcADir: scratch,
        mirakcBDir: scratch,
        workDir: missing,
      },
    );
    expect(output.join('\n')).toMatch(/結果：行数1 /);
    expect(await readdir(missing)).toEqual([]);
  }, 60_000);

  it('--no-captionsは字幕を取り出さない', async () => {
    const mediaId = await addRecording();
    await run([
      ...['transcripts', 'run', String(mediaId), '--dry-run', '--no-captions'],
      ...['--asr-url', asrUrl],
    ]);
    expect(output.join('\n')).not.toContain('字幕の行');
  }, 60_000);

  it('asrがモデルを取得中なら、割合を添えて失敗する。起こさない', async () => {
    health = {
      ...readyHealth,
      state: 'downloading',
      download: { doneBytes: 50, totalBytes: 200, bytesPerSec: 1 },
    };
    const mediaId = await addRecording();
    await expect(
      run(['transcripts', 'run', String(mediaId), '--dry-run', '--asr-url', asrUrl]),
    ).rejects.toThrow('取得中（25%）');
    expect(transcribeCalls).toBe(0);
  });

  it('asrにつながらなければ、URLを添えて失敗する', async () => {
    const mediaId = await addRecording();
    await expect(
      run(['transcripts', 'run', String(mediaId), '--dry-run', '--asr-url', 'http://127.0.0.1:1']),
    ).rejects.toThrow('http://127.0.0.1:1');
  });

  it('実体がなければ失敗する', async () => {
    await expect(
      run(['transcripts', 'run', '999999', '--dry-run', '--asr-url', asrUrl]),
    ).rejects.toThrow('実体999999がない');
  });
});

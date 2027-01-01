import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type StartSessionRequest, sectionsMetaPath } from '@mirune/shared/playback';
import { StreamerFailure } from './sessions';
import { buildTs } from '../../testing/ts-fixture';
import { createSessionStarter, isHeavyRequest, sectionAudio } from './starter';

let base: string;
let archive: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'mirune-starter-')));
  archive = join(base, 'archive');
  await mkdir(archive);
  await writeFile(join(base, 'secret.ts'), 'x');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const starter = () =>
  createSessionStarter({
    // ここでは起動まで進まない依頼だけを試す
    ffmpeg: '/nonexistent/ffmpeg',
    encoder: 'software',
    archiveRoot: archive,
    ringRoot: join(base, 'ring'),
    mirakc: null,
    log: pino({ level: 'silent' }),
  });

const converted = (path: string): StartSessionRequest => ({
  source: 'converted',
  mediaId: 1,
  path,
  resolution: '1080p',
  sourceHeight: 1080,
  startSec: 0,
  codecs: ['hevc', 'h264'],
});

const codeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof StreamerFailure ? error.code : 'other';
  }
};

describe('変換済みの番組のパス', () => {
  it('置き場の外のパスはinvalid_path（プロセスを起こさない）', async () => {
    const s = starter();
    expect(await codeOf(s({ request: converted(join(base, 'secret.ts')), outDir: base }))).toBe(
      'invalid_path',
    );
    expect(
      await codeOf(s({ request: converted(join(archive, '..', 'secret.ts')), outDir: base })),
    ).toBe('invalid_path');
  });

  it('置き場の下のシンボリックリンクが外を指してもinvalid_path', async () => {
    await symlink(join(base, 'secret.ts'), join(archive, 'link.ts'));
    expect(
      await codeOf(starter()({ request: converted(join(archive, 'link.ts')), outDir: base })),
    ).toBe('invalid_path');
  });

  it('ファイルがなければfile_not_found', async () => {
    expect(
      await codeOf(starter()({ request: converted(join(archive, 'none.ts')), outDir: base })),
    ).toBe('file_not_found');
  });
});

describe('isHeavyRequest', () => {
  it('変換済みで、元の解像度より低い解像度のときだけ重い', () => {
    const request = (resolution: '1080p' | '720p', sourceHeight: number) =>
      ({ ...converted('/a.ts'), resolution, sourceHeight }) satisfies StartSessionRequest;
    expect(isHeavyRequest(request('1080p', 1080))).toBe(false);
    expect(isHeavyRequest(request('720p', 1080))).toBe(true);
    // HEVCを再生できない端末は、元の解像度でもH.264に変換する（低い解像度と同じGPUの変換で、1本ずつ）
    expect(isHeavyRequest({ ...request('1080p', 1080), codecs: ['h264'] })).toBe(true);
    expect(isHeavyRequest({ ...request('1080p', 1080), codecs: ['hevc'] })).toBe(false);
    expect(
      isHeavyRequest({
        source: 'broadcast',
        mediaId: 1,
        recorder: 'ch_1',
        recordId: 1,
        resolution: '720p',
        sourceHeight: 1080,
        startSec: 0,
        codecs: ['hevc', 'h264'],
      }),
    ).toBe(false);
  });
});

describe('映像の形式が途中で変わる番組（区間ごとに作る）', () => {
  it('区間ごとの音声はPIDを外して順番で選ぶ（区間2の音声は別のPID）。二か国語の指定は残す', () => {
    expect(sectionAudio({ index: 0, pid: 0x141 })).toEqual({ index: 0 });
    expect(sectionAudio({ index: 1, pid: 0x142, dualMono: 'main' })).toEqual({
      index: 1,
      dualMono: 'main',
    });
  });

  /** PMTで映像と音声のPIDが差し替わる番組（音声はPMTごとに1本ずつ）と、区間の一覧 */
  const writeSwitched = async (): Promise<string> => {
    const data = buildTs({
      videoPackets: 800,
      audioPackets: 200,
      dataPackets: 100,
      psiEvery: 60,
      pidSwitch: { atMedia: 360, videoPid: 0x211, audioPid: 0x212 },
    });
    const path = join(archive, 'switched.ts');
    await writeFile(path, data);
    {
      const half = Math.floor(data.length / 2 / 188) * 188;
      const section = (startByte: number, endByte: number, startSec: number) => ({
        startByte,
        endByte,
        startSec,
        durationSec: 30,
        width: 1440,
        height: 1080,
        dar: '16:9',
      });
      await writeFile(
        sectionsMetaPath(path),
        JSON.stringify({ sections: [section(0, half, 0), section(half, data.length, 30)] }),
      );
    }
    return path;
  };

  it('音声の数は、始める位置のPMTの数（1本）で数える（まとめた一覧の0x112と0x212の2本にしない）', async () => {
    const withSections = await writeSwitched();
    const started = await starter()({ request: converted(withSections), outDir: base });
    expect(started.initial.audioCount).toBe(1);
    started.process.stop();
  });
});

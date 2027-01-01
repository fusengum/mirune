import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CmLogoPayload } from '@mirune/shared/queue';
import { type CmJobDeps, openSource } from './common';

/*
 * ロゴ作りの読み手。予約で録ったDR（file）は、保存先（MIRUNE_ARCHIVE_ROOT）の下の通常ファイルで、大きさが放送画質の
 * 行の値と同じものだけを、写さずに直接読む（docs/design/cm-detection.md §4.28）。
 */

let base: string;
let archive: string;
const data = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));

const deps = (): CmJobDeps =>
  ({
    config: {
      workDir: join(base, 'work'),
      logDir: join(base, 'logs'),
      archiveRoot: archive,
      ringRoot: join(base, 'ring'),
    },
    log: pino({ level: 'silent' }),
    signal: new AbortController().signal,
    createClient: () => {
      throw new Error('予約で録ったDRではmirakcを見ない');
    },
  }) as unknown as CmJobDeps;

const payload = { mirakcABaseUrl: 'http://127.0.0.1:1' } as CmLogoPayload;

const source = (path: string, size = data.length) => ({
  recordingId: 5,
  programId: null,
  expectedSizeBytes: size,
  durationMs: 1_800_000,
  file: { path },
});

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'mirune-cm-common-')));
  archive = join(base, 'archive');
  await mkdir(join(archive, 'reserved'), { recursive: true });
  await writeFile(join(archive, 'reserved', 'a.ts'), data);
  await writeFile(join(base, 'outside.ts'), data);
  await symlink(join(base, 'outside.ts'), join(archive, 'reserved', 'link.ts'));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('openSource（予約で録ったDR）', () => {
  it('保存先の下のファイルを、大きさと長さを持つ読み手として開き、範囲を読める', async () => {
    const reader = await openSource(deps(), payload, source(join(archive, 'reserved', 'a.ts')));
    expect(reader.kind).toBe('file');
    expect(reader.head).toMatchObject({
      sizeBytes: data.length,
      durationSec: 1800,
      recording: false,
    });
    const chunks: Buffer[] = [];
    for await (const chunk of await reader.open(100, 300, new AbortController().signal)) {
      chunks.push(chunk as Buffer);
    }
    expect(Buffer.concat(chunks).equals(data.subarray(100, 300))).toBe(true);
  });

  it('ない・大きさが違う・保存先の外（シンボリックリンクの先を含む）は読まず、record_goneにする', async () => {
    const paths = [
      join(archive, 'reserved', 'none.ts'),
      join(base, 'outside.ts'),
      join(archive, 'reserved', 'link.ts'),
    ];
    for (const path of paths) {
      await expect(openSource(deps(), payload, source(path))).rejects.toMatchObject({
        reason: 'record_gone',
      });
    }
    await expect(
      openSource(deps(), payload, source(join(archive, 'reserved', 'a.ts'), data.length + 1)),
    ).rejects.toMatchObject({ reason: 'record_gone' });
  });

  it('記録の番号もファイルもなければ、読まずに失敗にする', async () => {
    await expect(
      openSource(deps(), payload, {
        recordingId: 5,
        programId: null,
        expectedSizeBytes: 1,
        durationMs: 1,
      }),
    ).rejects.toMatchObject({ reason: 'tool_failed' });
  });
});

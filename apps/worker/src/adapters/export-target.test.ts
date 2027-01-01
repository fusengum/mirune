import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExportTargets } from './export-target';

/* 子プロセスを実際に起動して、一時ディレクトリの書き出し先へコピーする */

let base: string;
let root: string;
let source: string;
const marker = { installId: 'test-install', target: 'uuid-1' };
const data = Buffer.alloc(300_000, 0x47);

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'mirune-export-'));
  root = join(base, 'export');
  source = join(base, 'source.ts');
  await mkdir(join(root, 'nas1'), { recursive: true });
  await writeFile(source, data);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});

const targets = () => createExportTargets({ exportDir: root });
const copy = (over: { candidates?: string[]; marginBytes?: number; source?: string } = {}) =>
  targets().copy({
    dir: 'nas1',
    marker,
    source: over.source ?? source,
    candidates: over.candidates ?? ['番組/a.ts', '番組/a (2).ts'],
    fileId: 7,
    bytesPerSec: 0,
    marginBytes: over.marginBytes ?? 0,
  });

/** 子プロセスが使う`dd`を、シェルのスクリプトに差し替える */
async function fakeDd(script: string): Promise<void> {
  const bin = join(base, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'dd'), `#!/bin/sh\n${script}\n`);
  await chmod(join(bin, 'dd'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
}

describe('書き出し先のアダプタ', () => {
  it('一覧と確認。目印を書くと読める', async () => {
    expect(await targets().list()).toEqual(['nas1']);
    expect(await targets().check('none')).toEqual({ exists: false });
    expect(await targets().check('nas1')).toMatchObject({ marker: null, sameFs: true });
    await targets().mark('nas1', marker);
    expect(await targets().check('nas1')).toMatchObject({ marker });
  });

  it('置き場所の外を指すフォルダー名は断る', async () => {
    await expect(targets().check('..')).rejects.toMatchObject({ code: 'io' });
  });

  it('目印がなければ書かない', async () => {
    await expect(copy()).rejects.toMatchObject({ code: 'marker' });
    expect(await readdir(join(root, 'nas1'))).toEqual([]);
  });

  it('読み直してSHA-256を返し、同じ中身は書き出し済み、違う中身は次の名前', async () => {
    await targets().mark('nas1', marker);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const done = { relPath: '番組/a.ts', sizeBytes: data.length, sha256, verifyMode: 'direct' };
    expect(await copy()).toEqual(done);
    expect(await readFile(join(root, 'nas1', '番組/a.ts'))).toEqual(data);
    expect(await copy()).toEqual(done);
    // 大きさが同じで中身が違う
    await writeFile(join(root, 'nas1', '番組/a.ts'), Buffer.alloc(data.length, 0x48));
    expect((await copy()).relPath).toBe('番組/a (2).ts');
    await rm(join(root, 'nas1', '番組/a (2).ts'));
    await writeFile(join(root, 'nas1', '番組/a.ts'), 'other');
    expect((await copy()).relPath).toBe('番組/a (2).ts');
    expect(await readFile(join(root, 'nas1', '番組/a.ts'), 'utf8')).toBe('other');
    expect((await readdir(join(root, 'nas1'))).sort()).toEqual(['.mirune-export', '番組']);
  });

  it('読み直しが合わなければ、作業用のファイルを削除して失敗にする', async () => {
    await targets().mark('nas1', marker);
    await fakeDd('case "$*" in *of=/dev/null*) exit 0;; esac\necho broken');
    await expect(copy({ candidates: ['a.ts'] })).rejects.toMatchObject({ code: 'verify' });
    expect(await readdir(join(root, 'nas1'))).toEqual(['.mirune-export']);
  });

  it('O_DIRECTが使えなければ、キャッシュを捨ててから読み直す', async () => {
    await targets().mark('nas1', marker);
    await fakeDd('case "$*" in *iflag=direct*) exit 1;; *count=0*) exit 0;; esac\ncat "${1#if=}"');
    expect(await copy()).toMatchObject({ verifyMode: 'nocache' });
  });

  it('大きさを調べる。目印がなければ調べない', async () => {
    await expect(targets().sizes('nas1', marker, ['a.ts'])).rejects.toMatchObject({
      code: 'marker',
    });
    await targets().mark('nas1', marker);
    await copy({ candidates: ['番組/a.ts'] });
    expect(await targets().sizes('nas1', marker, ['番組/a.ts', 'none/b.ts'])).toEqual([
      data.length,
      null,
    ]);
  });

  it('元がない、空きが足りない', async () => {
    await targets().mark('nas1', marker);
    await expect(copy({ source: join(base, 'none') })).rejects.toMatchObject({
      code: 'source_gone',
    });
    await expect(copy({ marginBytes: Number.MAX_SAFE_INTEGER })).rejects.toMatchObject({
      code: 'full',
    });
  });

  it('取り消すと作業用のファイルを残さない', async () => {
    await targets().mark('nas1', marker);
    const stopper = new AbortController();
    const running = targets().copy({
      dir: 'nas1',
      marker,
      source,
      candidates: ['a.ts'],
      fileId: 7,
      bytesPerSec: 100_000,
      marginBytes: 0,
      signal: stopper.signal,
      onProgress: () => {
        stopper.abort();
      },
    });
    await expect(running).rejects.toMatchObject({ code: 'cancelled' });
    expect(await readdir(join(root, 'nas1'))).toEqual(['.mirune-export']);
  });

  it('全録が遅れている印がある間は、コピーの途中で子を止めて待ち、続けたあとに最後まで書き出す', async () => {
    await targets().mark('nas1', marker);
    const holds: boolean[] = [];
    // 子が書き始めてから（最初の進み具合を受けてから）2秒の間は印がある。子の起動中ではなく、コピーの途中で止める
    const first: { progressAt?: number } = {};
    const result = await createExportTargets({ exportDir: root, holdPollMs: 20 }).copy({
      dir: 'nas1',
      marker,
      source,
      candidates: ['a.ts'],
      fileId: 7,
      // 300kBを300kB/秒で書いて読み直す（約2秒）
      bytesPerSec: 300_000,
      marginBytes: 0,
      onProgress: () => {
        first.progressAt ??= Date.now();
      },
      isHeld: () =>
        Promise.resolve(first.progressAt !== undefined && Date.now() - first.progressAt < 2_000),
      onHold: (held) => holds.push(held),
    });
    expect(holds).toEqual([true, false]);
    expect(result.sha256).toBe(createHash('sha256').update(data).digest('hex'));
    expect(await readFile(join(root, 'nas1', 'a.ts'))).toEqual(data);
    // 止めた2秒のあとに、少なくとも読み直し（約1秒）の分がかかる。止めていなければ、書き始めから約2秒で終わる
    expect(Date.now() - (first.progressAt ?? 0)).toBeGreaterThanOrEqual(2_500);
  });

  it('止めている間は、進まないことを打ち切りに数えない', async () => {
    // 本物のコピーは、続けたあとにも進み具合を出さない間（fsync、ddの起動、1秒ごとの間引き）があり、
    // 打ち切りを短くすると、混んだ計算機ではそこで打ち切られる。ここでは50ミリ秒ごとに進み具合を出す子で、
    // 止めている間だけを確かめる。子は、進み具合を出す間隔の最大（止められていた長さ）を結果に返す
    const script = join(base, 'ticker.mjs');
    await writeFile(
      script,
      [
        'process.stdin.resume();',
        'let last = Date.now(); let maxGapMs = 0; let ticks = 0;',
        'const timer = setInterval(() => {',
        '  const now = Date.now(); maxGapMs = Math.max(maxGapMs, now - last); last = now; ticks += 1;',
        "  process.stdout.write(JSON.stringify({ type: 'progress', percent: ticks }) + '\\n');",
        '  if (ticks === 30) {',
        '    clearInterval(timer);',
        "    process.stdout.write(JSON.stringify({ type: 'result', result: { maxGapMs } }) + '\\n');",
        '    process.exit(0);',
        '  }',
        '}, 50);',
      ].join('\n'),
    );
    const idleTimeoutMs = 2_000;
    const holds: boolean[] = [];
    const first: { progressAt?: number } = {};
    const result = (await createExportTargets({
      exportDir: root,
      script,
      idleTimeoutMs,
      holdPollMs: 20,
    }).copy({
      dir: 'nas1',
      marker,
      source,
      candidates: ['a.ts'],
      fileId: 7,
      bytesPerSec: 0,
      marginBytes: 0,
      onProgress: () => {
        first.progressAt ??= Date.now();
      },
      // 打ち切りの2倍を超える間、止める
      isHeld: () =>
        Promise.resolve(
          first.progressAt !== undefined && Date.now() - first.progressAt < idleTimeoutMs * 2.25,
        ),
      onHold: (held) => holds.push(held),
    })) as unknown as { maxGapMs: number };
    expect(holds).toEqual([true, false]);
    // 子は実際に止まっていた
    expect(result.maxGapMs).toBeGreaterThanOrEqual(idleTimeoutMs * 2);
  });

  it('止めている間に取り消しても、子を終わらせる', async () => {
    await targets().mark('nas1', marker);
    const stopper = new AbortController();
    const running = createExportTargets({ exportDir: root, holdPollMs: 20 }).copy({
      dir: 'nas1',
      marker,
      source,
      candidates: ['a.ts'],
      fileId: 7,
      bytesPerSec: 100_000,
      marginBytes: 0,
      signal: stopper.signal,
      isHeld: () => Promise.resolve(true),
      onHold: () => {
        setTimeout(() => {
          stopper.abort();
        }, 100);
      },
    });
    await expect(running).rejects.toMatchObject({ code: 'cancelled' });
    expect(await readdir(join(root, 'nas1'))).toEqual(['.mirune-export']);
  });

  it('作業用のファイルは、残す番号以外を削除する', async () => {
    await targets().mark('nas1', marker);
    await writeFile(join(root, 'nas1', '.mirune-partial-1'), 'x');
    await writeFile(join(root, 'nas1', '.mirune-partial-2'), 'x');
    expect(await targets().clean('nas1', marker, [2])).toBe(1);
    expect((await readdir(join(root, 'nas1'))).sort()).toEqual([
      '.mirune-export',
      '.mirune-partial-2',
    ]);
  });

  it('応答しない子は打ち切る', async () => {
    const script = join(base, 'hang.mjs');
    await writeFile(script, "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);");
    const hanging = createExportTargets({
      exportDir: root,
      script,
      checkTimeoutMs: 200,
      killGraceMs: 100,
    });
    await expect(hanging.check('nas1')).rejects.toMatchObject({ code: 'timeout' });
  });
});

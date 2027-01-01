import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CommandError, run, runChecked, summarizeStderr } from './process/run';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mirune-run-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const node = process.execPath;

describe('run', () => {
  it('標準出力を受け取り、終了コードを返す', async () => {
    const r = await run({
      command: node,
      args: ['-e', 'console.log("hi"); process.exit(3)'],
      captureStdout: true,
    });
    expect(r).toMatchObject({ exitCode: 3, stdout: 'hi\n', timedOut: false });
  });

  it('引数はシェルを通さない', async () => {
    const r = await run({ command: node, args: ['-p', '"$HOME; echo x"'], captureStdout: true });
    expect(r.stdout.trim()).toBe('$HOME; echo x');
  });

  it('標準エラーを \\rでも区切って行ごとに渡し、ログに残す', async () => {
    const lines: string[] = [];
    const logFile = join(dir, 'logs', 'job.log');
    await run({
      command: node,
      args: ['-e', 'process.stderr.write("[10%]\\r[20%]\\rdone\\n")'],
      logFile,
      onStderrLine: (l) => lines.push(l),
    });
    expect(lines).toEqual(['[10%]', '[20%]', 'done']);
    const text = await readFile(logFile, 'utf8');
    expect(text).toContain('$ ');
    expect(text).toContain('[20%]');
    expect(text).toContain('# 終了code=0');
  });

  it('改行の来ない長い標準エラーは、行の末尾だけを貯める', async () => {
    const lines: string[] = [];
    await run({
      command: node,
      args: ['-e', 'process.stderr.write("a".repeat(200 * 1024) + "end")'],
      onStderrLine: (l) => lines.push(l),
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.length).toBe(64 * 1024);
    expect(lines[0]?.endsWith('end')).toBe(true);
  });

  it('ログに書けなくても、コマンドは最後まで動く', async () => {
    // ディレクトリはファイルとして開けない（満杯のディスクと同じく、書き込みがerrorになる）
    const r = await run({
      command: node,
      args: ['-e', 'console.log("a"); setTimeout(() => console.log("b"), 100)'],
      logFile: dir,
    });
    expect(r.exitCode).toBe(0);
  });

  it('idleTimeoutMsは、何も出ない時間だけを見る（出し続けていれば、長くかかっても止めない）', async () => {
    const script = (everyMs: number, times: number) =>
      `let n=0; const t=setInterval(()=>{console.error(n); if(++n>=${times}) clearInterval(t);},${everyMs})`;
    const alive = await run({ command: node, args: ['-e', script(100, 12)], idleTimeoutMs: 600 });
    expect(alive).toMatchObject({ exitCode: 0, timedOut: false });
    expect(alive.durationMs).toBeGreaterThan(1_000);
    const stuck = await run({
      command: node,
      args: ['-e', 'console.error("x"); setInterval(()=>{}, 1000)'],
      idleTimeoutMs: 600,
    });
    expect(stuck.timedOut).toBe(true);
  }, 20_000);

  it('標準出力をそのまま受け取り、受け取る側が終わるまで読むのを待つ（ログには入れない）', async () => {
    const log = join(dir, 'raw.log');
    const chunks: string[] = [];
    let busy = false;
    let overlapped = 0;
    const r = await run({
      command: node,
      args: ['-e', 'for (let i = 0; i < 50; i++) process.stdout.write("x".repeat(4096))'],
      logFile: log,
      onStdout: async (chunk) => {
        if (busy) overlapped += 1;
        busy = true;
        await new Promise((resolve) => setTimeout(resolve, 1));
        chunks.push(chunk.toString());
        busy = false;
      },
    });
    expect({ exitCode: r.exitCode, overlapped, bytes: chunks.join('').length }).toEqual({
      exitCode: 0,
      overlapped: 0,
      bytes: 50 * 4096,
    });
    expect(r.stdout).toBe('');
    expect(await readFile(log, 'utf8')).not.toContain('xxxx');
  }, 20_000);

  it('標準出力を受け取る側が失敗したら、コマンドを止めてその失敗を投げる', async () => {
    await expect(
      run({
        command: node,
        args: ['-e', 'setInterval(() => process.stdout.write("y"), 5)'],
        onStdout: () => Promise.reject(new Error('読めない')),
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow('読めない');
  });

  it('時間切れでプロセスを止める', async () => {
    const r = await run({
      command: node,
      args: ['-e', 'setTimeout(()=>{}, 60000)'],
      timeoutMs: 200,
    });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).not.toBe(0);
  });

  it('子プロセスごと止める（signal）', async () => {
    const controller = new AbortController();
    const started = run({
      command: node,
      args: [
        '-e',
        'require("child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], {stdio:"inherit"}); setTimeout(()=>{},60000)',
      ],
      signal: controller.signal,
    });
    setTimeout(() => {
      controller.abort();
    }, 200);
    const r = await started;
    expect(r.signal).toBe('SIGTERM');
  });

  it('標準出力を握ったままの子孫も、合図で待たずに止める', async () => {
    const controller = new AbortController();
    const startedAt = Date.now();
    const started = run({
      command: node,
      args: [
        '-e',
        'require("child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{},8000)"], {stdio:"inherit"}); setTimeout(()=>{},60000)',
      ],
      signal: controller.signal,
    });
    setTimeout(() => {
      controller.abort();
    }, 200);
    await started;
    expect(Date.now() - startedAt).toBeLessThan(4_000);
  });

  it('起動できないコマンドは例外にする', async () => {
    await expect(run({ command: join(dir, 'ない'), args: [] })).rejects.toThrow();
  });

  it('runCheckedは0以外をCommandErrorにし、標準エラーの末尾を添える', async () => {
    await expect(
      runChecked({ command: node, args: ['-e', 'console.error("boom"); process.exit(1)'] }),
    ).rejects.toThrow(/boom/);
    await expect(
      runChecked({ command: node, args: ['-e', 'process.exit(1)'] }),
    ).rejects.toBeInstanceOf(CommandError);
  });
});

describe('summarizeStderr', () => {
  const stats = Array.from({ length: 10 }, (_, i) => `[stats] ${i} frames`);

  it('止まった理由の行を、末尾の統計の行より前に出す', () => {
    const tail = [
      'avsw: corrupt packet in video: Invalid data found when processing input.',
      'avsw: failed to send packet to video decoder: Invalid data found when processing input.',
      'INPUT: Error in reader: undefined behavior..',
      'Break in task INPUT: undefined behavior..',
      ...stats,
    ].join('\n');
    const lines = summarizeStderr(tail).split('\n');
    expect(lines.slice(0, 4)).toEqual([
      'avsw: corrupt packet in video: Invalid data found when processing input.',
      'avsw: failed to send packet to video decoder: Invalid data found when processing input.',
      'INPUT: Error in reader: undefined behavior..',
      'Break in task INPUT: undefined behavior..',
    ]);
    // 続けて末尾の5行
    expect(lines.slice(4)).toEqual(stats.slice(-5));
  });

  it('理由の行がなければ末尾の5行、同じ行は重ねず、長い行は切る', () => {
    expect(summarizeStderr(stats.join('\n'))).toBe(stats.slice(-5).join('\n'));
    const tail = ['ERROR: boom', 'x', 'y', 'ERROR: boom'].join('\r\n');
    expect(summarizeStderr(tail)).toBe('ERROR: boom\nx\ny');
    const long = `ERROR: ${'a'.repeat(1000)}`;
    expect(summarizeStderr(long).length).toBeLessThan(310);
  });

  it('理由の行は最大5行（新しい方）', () => {
    const errors = Array.from({ length: 8 }, (_, i) => `ERROR: ${i}`).join('\n');
    const lines = summarizeStderr(errors).split('\n');
    expect(lines).toEqual(['ERROR: 3', 'ERROR: 4', 'ERROR: 5', 'ERROR: 6', 'ERROR: 7']);
  });
});

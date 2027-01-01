import { type ChildProcess, spawn } from 'node:child_process';
import { rmSync } from 'node:fs';

/*
 * entrypoint を動かす試験の起動と後片付け。entrypoint は子のプロセス（差し替えの mirakc、ログの読み手、チューナー別のmirakcの見張り）を
 * 持ち、それらが状態ディレクトリに書く。entrypoint だけを SIGKILL で止めると子が残って書き続け、片づけの rmdir が
 * ENOTEMPTY で落ちる（時々落ちる試験の原因）。止める合図で止まりきるのを待ち、残った子はプロセスのまとまりごと
 * 終わらせてから消す。
 */

/** entrypoint を、自分のプロセスのまとまり（process group）で起こす。片づけでまとまりごと終わらせるため */
export function startEntrypoint(entrypoint: string, env: NodeJS.ProcessEnv): ChildProcess {
  return spawn('sh', [entrypoint], { env, stdio: 'ignore', detached: true });
}

const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

/** 止める合図（SIGTERM）を送って終わるのを待ち、残ったプロセスのまとまりを終わらせる */
export async function stopEntrypoint(
  child: ChildProcess | undefined,
  timeoutMs = 10_000,
): Promise<void> {
  if (child === undefined) return;
  if (!exited(child)) {
    const done = new Promise<void>((resolve) => {
      child.once('exit', () => {
        resolve();
      });
    });
    child.kill('SIGTERM');
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
  }
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // まとまりの全員がもう終わっている
    }
  }
  // まとまりを終わらせた直後は、終わりかけのプロセスが書くことがある。少し待つ
  await new Promise((resolve) => setTimeout(resolve, 50));
}

/** 試験の作業場所を消す。消している間に残りが書いても、やり直す */
export function removeTree(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

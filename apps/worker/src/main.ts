/**
 * workerプロセスの入口。
 *
 * 環境変数`MIRUNE_ROLES`に挙げたロール（coordinator、encoder、streamer）を1つのプロセスで起動し、
 * GPU guardを作って各ロールに渡す。SIGINT・SIGTERMでロールを順に止めてから終える。
 * 処理されなかった失敗は、ログに残して終え、composeの`restart: unless-stopped`に起こし直させる。
 *
 * @see docs/design/skeleton.md §2.2.1
 * @module
 */
import { hostname } from 'node:os';
import { pino } from 'pino';
import { loadEnv } from '@mirune/shared/env';
import { createGpuGuard } from './gpu';
import { roleStarters, type RunningRole } from './roles';

const env = loadEnv('worker');
// ワーカーの名前はMIRUNE_WORKER_NAME（composeが固定の値を入れる）。未指定ならマシンのホスト名。
// コンテナの中ではhostname() がコンテナIDになり、作り直すたびに別のワーカーとして登録されてしまう
const workerName = env.MIRUNE_WORKER_NAME ?? hostname();
const log = pino({ level: env.LOG_LEVEL, base: { worker: workerName } });

/** 再起動のために止めはじめてから、役割が止まらなくても強制的に終えるまでの間 */
const FORCE_EXIT_MS = 90_000;

let stopping = false;
const running: RunningRole[] = [];

// GPUを見失ったときの立て直し：プロセスを終えて、composeのrestart: unless-stoppedにコンテナごと起こし直させる
// （起こし直すとGPUのデバイスの許可が付け直される）。終了コードは1（利用者が止めたのではない）
const gpuGuard = createGpuGuard({
  workerName,
  redisUrl: env.REDIS_URL,
  log,
  requestRestart: (reason) => {
    void shutdown(reason, 1);
  },
});

for (const role of env.MIRUNE_ROLES) {
  running.push(await roleStarters[role]({ env, workerName, log, gpuGuard }));
}
log.info({ roles: env.MIRUNE_ROLES, gpuGuard: gpuGuard !== undefined }, 'workerを起動した');
gpuGuard?.start();

// 役割がまだ何も待ち受けないので、プロセスを生かしておく
const keepAlive = setInterval(() => {
  log.debug('workerは動いている');
}, 60_000);

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, '停止する');
  clearInterval(keepAlive);
  gpuGuard?.stop();
  if (exitCode !== 0) {
    // 役割が止まらないまま居座らないよう、上限を置く
    setTimeout(() => {
      log.error('役割が時間内に止まらないので、強制的に終える');
      process.exit(exitCode);
    }, FORCE_EXIT_MS).unref();
  }
  await Promise.all(running.map((role) => role.stop()));
  await gpuGuard?.close();
  process.exit(exitCode);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void shutdown(signal));
}

// 取りこぼした失敗は、ログに残してから終え、composeのrestartに起こし直させる（役割が同じプロセスにいるので、壊れた状態で続けない）。
// 起動の途中は登録しない（Nodeの既定で終わる）。shutdownは起動が済んでいる前提のため
process.on('unhandledRejection', (reason) => {
  log.error({ err: reason }, '処理されなかった失敗があったので、止めて起こし直す');
  // 止める途中の失敗は、止める処理が終わらないまま居座らないよう、すぐに終える
  if (stopping) process.exit(1);
  void shutdown('unhandledRejection', 1);
});
// 例外のあとは状態が壊れているおそれがあるので、止める処理を通さずに終える（Nodeの既定と同じ）
process.on('uncaughtException', (error) => {
  log.fatal({ err: error }, '捕まえられなかった例外があったので、すぐに終える');
  process.exit(1);
});

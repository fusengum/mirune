/**
 * ロゴ作りの場面の取り出し（`logo-frames`）。範囲を選ぶ画面に出す場面を、録画の途中の1か所から1枚作る。
 *
 * - キュー：`cm-logo-frame`（`queueNames.cmLogoFrame`）。解析・確かめの`cm-logo`とは別で、ロックを取らずに並んで動く
 * - ペイロード：`@mirune/shared/queue`の`cmLogoFramePayloadSchema`（`CmLogoFramePayload`）
 * - ジョブを積む側：coordinator（webの依頼を受けて積む）
 * - 再試行・冪等性：ジョブ自体は再試行しない。結果はregistryキューの`register-cm-frames`に、
 *   ペイロードの`logoId`・`attempt`・`round`から決めたジョブIDで積むので、同じ場面を2回積んでも1件になる
 * - 最後まで失敗したとき：{@link CmJobFailed}を投げ、呼び出し側のロール（`roles/encoder/cm-logo.ts`）が
 *   `register-cm-failed`で画面に返す
 *
 * 録画の位置から録画の一部（{@link FRAME_READ_BYTES}）だけを読み、最初のIフレームを符号化の大きさのままJPEGにする
 * （画面は表示の比率に引き伸ばして描き、矩形は符号化の画素で返す）。録画全体は読まない・取り出さない。
 * 「別の場面にする」（round 1, 2, …）は位置を替える。その位置で取り出せなければ、少し先の位置で試し直す。
 *
 * 呼び出す外部コマンド：ffmpeg（`firstKeyframeJpegArgs`。標準入力から読む）。
 *
 * @see docs/design/cm-detection.md §4.10
 * @see docs/design/cm-detection.md §10
 * @module
 */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { CmLogoFramePayload } from '@mirune/shared/queue';
import { jobIds } from '@mirune/shared/queue';
import { CM_KILL_GRACE_MS } from '../../adapters/cm/priority';
import { firstKeyframeJpegArgs, jpegSize } from '../../adapters/ffmpeg/frames';
import { TS_PACKET } from '../../adapters/playback/ts-time';
import { run } from '../../adapters/process/run';
import { type CmJob, type CmJobDeps, CmJobFailed, imageDirOf, openSource } from './common';

/** 1枚を探すために読む長さ。Iフレームは約0.5秒ごとなので、放送の17 Mbpsで2秒分あれば足りる */
export const FRAME_READ_BYTES = 6 * 1024 * 1024;

/**
 * 場面の位置（録画の長さに対する割合）。番組の頭と終わりのCMを避けて40 %から始め、前半と後半を行き来する。
 * 決めた列を使い切ったら、黄金比で15〜85 %の間を埋める
 */
const FRAME_POSITIONS = [0.4, 0.25, 0.55, 0.7, 0.32, 0.62, 0.47, 0.18, 0.78];

/**
 * 場面の位置を決める。
 *
 * @param round 何回目の場面か（0が最初）
 * @returns 録画の長さに対する割合（0〜1）
 */
export function framePosition(round: number): number {
  const fixed = FRAME_POSITIONS[round];
  if (fixed !== undefined) return fixed;
  const fraction = (0.5 + round * 0.618034) % 1;
  return Math.round((0.15 + 0.7 * fraction) * 1000) / 1000;
}

/** その位置で取り出せなかったとき、先へずらして試す回数と幅 */
const RETRIES = 3;
const RETRY_STEP = 0.03;

/**
 * 場面の画像のファイル名を作る。
 *
 * @param round 何回目の場面か（0が最初）
 * @returns ファイル名
 * @example
 * frameFileName(1) // 'frame-r1-00.jpg'
 */
export const frameFileName = (round: number): string =>
  `frame-r${round}-${String(0).padStart(2, '0')}.jpg`;

/**
 * 場面を1枚取り出して画像の保存先に書き、`register-cm-frames`を積む。
 *
 * @param deps ジョブの依存（ログ、設定、ffmpegのパス、registryのキュー、中断のシグナル）
 * @param payload `logo-frames`のペイロード
 * @param job 進み具合を書くジョブ
 * @returns 取り出した場面の数（常に1）
 * @throws {@link CmJobFailed} 記録が短すぎるとき（`record_gone`）、すべての位置で取り出せなかったとき（`tool_failed`）
 */
export async function runLogoFrames(
  deps: CmJobDeps,
  payload: CmLogoFramePayload,
  job: CmJob,
): Promise<{ frames: number }> {
  const log = deps.log.child({ jobId: job.id, logoId: payload.logoId, kind: payload.kind });
  const dir = await imageDirOf(payload, deps.config.archiveRoot);
  const reader = await openSource(deps, payload, payload.source);
  const size = reader.head.sizeBytes;
  const durationSec = reader.head.durationSec;
  if (size <= FRAME_READ_BYTES) throw new CmJobFailed('record_gone', '記録が短すぎる');
  const logFile = join(deps.config.logDir, 'jobs', `${job.id}.log`);
  const file = frameFileName(payload.round);
  const output = join(dir, file);

  for (let attempt = 0; attempt < RETRIES; attempt += 1) {
    deps.signal.throwIfAborted();
    const position = Math.min(0.9, framePosition(payload.round) + attempt * RETRY_STEP);
    const start = Math.floor((size * position) / TS_PACKET) * TS_PACKET;
    const end = Math.min(size, start + FRAME_READ_BYTES);
    const stream = await reader.open(start, end, deps.signal);
    const result = await run({
      command: deps.ffmpeg,
      args: firstKeyframeJpegArgs(output),
      timeoutMs: 30_000,
      signal: deps.signal,
      killGraceMs: CM_KILL_GRACE_MS,
      logFile,
      onStdin: (stdin) => {
        // ffmpegが1枚で読み終えると、残りの書き込みは失敗する（EPIPE）。終わり方は終了コードで見る
        pipeline(stream, stdin).catch(() => undefined);
      },
    });
    stream.destroy();
    if (result.exitCode !== 0) {
      log.warn({ position }, '場面を取り出せなかったので、少し先で試す');
      await rm(output, { force: true });
      continue;
    }
    const frame = jpegSize(await readFile(output));
    if (frame === null) {
      log.warn({ position }, '場面のJPEGの大きさを読めなかったので、少し先で試す');
      await rm(output, { force: true });
      continue;
    }
    const sec = Math.round(durationSec * position * 10) / 10;
    await deps.registry.add(
      'register-cm-frames',
      {
        kind: 'register-cm-frames',
        logoId: payload.logoId,
        attempt: payload.attempt,
        round: payload.round,
        frame,
        frames: [{ index: 0, sec, file }],
      },
      {
        jobId: jobIds.registryCmLogo(
          payload.logoId,
          'frames',
          payload.attempt,
          String(payload.round),
        ),
      },
    );
    await job.updateProgress({ kind: payload.kind, percent: 100 });
    log.info({ position, sec, frame }, '場面を出した');
    return { frames: 1 };
  }
  throw new CmJobFailed('tool_failed', '場面を取り出せなかった');
}

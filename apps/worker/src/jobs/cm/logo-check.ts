/**
 * ロゴの確かめ（`logo-check`）。作ったロゴで、解析に使った録画と同じ局の別の録画に検出の手順を当て、
 * 一致率（ロゴが映っていた割合）と見つかったCMの区間、区間ごとのサムネイルを返す。
 *
 * - キュー：`cm-logo`（`queueNames.cmLogo`）。このMirune全体で1本ずつ動く
 * - ペイロード：`@mirune/shared/queue`の`cmLogoPayloadSchema`の`logo-check`（`CmLogoPayload`）
 * - ジョブを積む側：coordinator（解析が終わったあと、または画面の「ほかの録画で確認する」）
 * - 再試行・冪等性：ジョブ自体は再試行しない。録画ごとに`register-cm-check`を、`logoId`・`attempt`・録画の数字から
 *   決めたジョブIDで積むので、同じ録画の結果を2回積んでも1件になる
 * - 最後まで失敗したとき：録画1本の失敗は、その録画の項目の`error`に入れて続ける（ほかの録画は確かめる）。
 *   ロゴのデータが読めないときは{@link CmJobFailed}を投げ、ロール（`roles/encoder/cm-logo.ts`）が
 *   `register-cm-failed`で画面に返す
 *
 * 検出の手順（番組ごとの検出と同じ取り出し・ツール・時刻の決め方）を録画ごとに当て、`register-cm-check`を積む
 * （解析に使った録画を先に）。最後の1本でfinalにする。ロゴのデータはRedisから読み、sha256で照合する。
 *
 * 呼び出す外部コマンド：CMの検出のツール（`runCmPipeline`）、ffprobe、ffmpeg（サムネイル）。
 *
 * @see docs/design/cm-detection.md §4.4
 * @see docs/design/cm-detection.md §4.5
 * @module
 */
import { createHash } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CM_METHOD_VERSION, PTS_HZ, cmSegmentsFromProgram, ptsDiff } from '@mirune/shared/domain';
import {
  type CmCheck,
  type CmLogoPayload,
  type CmRecordRef,
  type CmRecordSource,
  jobIds,
  redisKeys,
} from '@mirune/shared/queue';
import { runCmPipeline, structureLabelOf } from '../../adapters/cm/pipeline';
import { CM_KILL_GRACE_MS } from '../../adapters/cm/priority';
import { thumbAtArgs } from '../../adapters/ffmpeg/frames';
import { run } from '../../adapters/process/run';
import { ensureDir } from '../../adapters/storage';
import {
  type CmJob,
  type CmJobDeps,
  CmJobFailed,
  imageDirOf,
  mirakcClientOf,
  workDirOf,
} from './common';
import {
  CmWorkSpaceShort,
  fetchRecord,
  fetchReservedFile,
  readRecordOrigins,
} from './fetch-record';

type CheckPayload = Extract<CmLogoPayload, { kind: 'logo-check' }>;

/**
 * 確かめの項目に書く録画の指し方を作る（録画の番号と、あれば記録の番号）。
 *
 * @param target 確かめる録画
 * @returns 項目に書く録画の参照
 */
const recordRefOf = (target: CmRecordSource): CmRecordRef => ({
  ...(target.recordingId === undefined ? {} : { recordingId: target.recordingId }),
  ...(target.recorder === undefined ? {} : { recorder: target.recorder }),
  ...(target.recordId === undefined ? {} : { recordId: target.recordId }),
});

/**
 * 画像の名前と登録のジョブの番号に使う、録画の数字を返す（記録の番号があればそれ、なければ録画の番号）。
 *
 * @param target 確かめる録画
 * @returns 数字（どちらもなければ0）
 */
const targetKey = (target: CmRecordSource): number => target.recordId ?? target.recordingId ?? 0;

/** サムネイルを付ける区間の数の上限 */
const THUMB_SEGMENTS_MAX = 10;

/**
 * 確かめの対象の録画を1本ずつ調べ、結果を`register-cm-check`で積む。
 *
 * @param deps ジョブの依存（ログ、設定、Redis、ffmpeg・ffprobe、CMのツール、registryのキュー、中断のシグナル）
 * @param payload `logo-check`のペイロード
 * @param job 進み具合を書くジョブ
 * @returns 確かめた録画の数
 * @throws {@link CmJobFailed} ロゴのデータがRedisにないか、sha256が合わないとき（`tool_failed`）
 */
export async function runLogoCheck(
  deps: CmJobDeps,
  payload: CheckPayload,
  job: CmJob,
): Promise<{ checks: number }> {
  const log = deps.log.child({ jobId: job.id, logoId: payload.logoId, kind: payload.kind });
  const imageDir = await imageDirOf(payload, deps.config.archiveRoot);
  const workDir = workDirOf(deps.config, payload);
  const logFile = join(deps.config.logDir, 'jobs', `${job.id}.log`);

  // ロゴのデータ（解析のときにencoderがRedisに置いたもの）。sha256で照合する
  const lgd = await deps.redis.getBuffer(redisKeys.cmLogoLgd(payload.logoId));
  if (lgd === null || createHash('sha256').update(lgd).digest('hex') !== payload.lgdSha256) {
    throw new CmJobFailed('tool_failed', 'ロゴのデータが見つからないか、中身が違う');
  }

  const client = mirakcClientOf(deps, payload);
  const targets = payload.targets;
  // 代わりの録画・入れ替えた録画は、前に確かめた録画に続けて数える（画面の「録画n本目／m本」。docs/design/cm-detection.md §4.19）
  const base = payload.progressBase ?? 0;
  for (const [index, target] of targets.entries()) {
    deps.signal.throwIfAborted();
    await job.updateProgress({
      kind: payload.kind,
      recording: base + index + 1,
      recordings: base + targets.length,
      stage: 'extract',
    });
    let check: CmCheck;
    try {
      check = await checkOne(target, index);
    } catch (error) {
      if (deps.signal.aborted) throw error;
      const reason =
        error instanceof CmJobFailed
          ? error.reason
          : error instanceof Error
            ? error.message
            : 'error';
      log.warn(
        { err: error, recordId: target.recordId, recordingId: target.recordingId },
        'ロゴの確かめで、録画1本を調べられなかった',
      );
      check = {
        ...recordRefOf(target),
        programId: target.programId,
        source: target.source,
        matchRate: 0,
        durationMs: target.durationMs,
        originPts: null,
        segments: [],
        error: reason.slice(0, 200),
        metrics: {},
      };
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
    await deps.registry.add(
      'register-cm-check',
      {
        kind: 'register-cm-check',
        logoId: payload.logoId,
        attempt: payload.attempt,
        check,
        final: index === targets.length - 1,
      },
      {
        jobId: jobIds.registryCmLogo(
          payload.logoId,
          'check',
          payload.attempt,
          String(targetKey(target)),
        ),
      },
    );
  }
  return { checks: targets.length };

  async function checkOne(target: CmRecordSource & { source: boolean }, index: number) {
    await rm(workDir, { recursive: true, force: true });
    await ensureDir(workDir);
    let src: string;
    try {
      if (target.file !== undefined) {
        // 予約で録ったDR：保存先のファイルを作業領域に写して読む（全録の記録ではないので、mirakcは見ない。docs/design/cm-detection.md §4.28）
        ({ src } = await fetchReservedFile({
          path: target.file.path,
          archiveRoot: deps.config.archiveRoot,
          workDir,
          signal: deps.signal,
          expectedSizeBytes: target.expectedSizeBytes,
        }));
      } else {
        if (target.recorder === undefined || target.recordId === undefined) {
          throw new CmJobFailed(
            'tool_failed',
            '読む録画の指定がない（記録の番号もファイルもない）',
          );
        }
        ({ src } = await fetchRecord({
          client,
          recorder: target.recorder,
          recordId: target.recordId,
          workDir,
          signal: deps.signal,
          // 全録から外した局の記録は、リングを直接読む（記録を読めなければ失敗。APIでは読めない）
          ...(target.detached === true && target.ring !== undefined
            ? {
                expectedSizeBytes: target.expectedSizeBytes,
                ring: { ...target.ring, ringRoot: deps.config.ringRoot },
              }
            : {}),
          // 「残す」でコピーした放送画質は、記録が読めないときにコピーのファイルを読む（docs/design/cm-detection.md §4.26）
          ...(target.archive === undefined
            ? {}
            : {
                expectedSizeBytes: target.expectedSizeBytes,
                archive: { path: target.archive.path, archiveRoot: deps.config.archiveRoot },
              }),
        }));
      }
    } catch (error) {
      if (error instanceof CmWorkSpaceShort) throw new CmJobFailed('tool_failed', error.message);
      throw error;
    }
    const origins = await readRecordOrigins(deps.ffprobe, src, logFile);

    const logo = join(workDir, 'logo.lgd');
    await writeFile(logo, lgd ?? Buffer.alloc(0));
    const result = await runCmPipeline({
      toolchain: deps.cm,
      priority: deps.priority,
      workDir,
      media: src,
      logo,
      logFile,
      signal: deps.signal,
      onStage: (stage) => {
        void job
          .updateProgress({
            kind: payload.kind,
            recording: base + index + 1,
            recordings: base + targets.length,
            stage,
          })
          .catch(() => undefined);
      },
    });
    if (result.info.width !== payload.frame.width || result.info.height !== payload.frame.height) {
      throw new CmJobFailed(
        'size_mismatch',
        `録画の大きさ（${result.info.width}×${result.info.height}）がロゴ（${payload.frame.width}×${payload.frame.height}）と違う`,
      );
    }
    const durationMs = result.durationMs;
    const ranges = cmSegmentsFromProgram(result.programMs, durationMs);
    // 区間のミリ秒は最初の映像から。ffmpegの`-ss`（format.start_timeから）で切り出すときは、音声の先行分を足す
    const seekOffsetSec = ptsDiff(origins.originPts, origins.startTimePts) / PTS_HZ;
    const segments: CmCheck['segments'] = [];
    for (const [n, range] of ranges.entries()) {
      const thumbs: string[] = [];
      if (n < THUMB_SEGMENTS_MAX) {
        const times: [string, number][] = [
          ['in', range.startMs + 1000],
          ['out', range.endMs + 1000],
        ];
        for (const [which, ms] of times) {
          if (ms >= durationMs) continue;
          const file = `check-a${payload.attempt}-${targetKey(target)}-${String(n).padStart(2, '0')}-${which}.jpg`;
          const thumb = await run({
            command: deps.ffmpeg,
            args: thumbAtArgs(src, ms / 1000 + seekOffsetSec, join(imageDir, file)),
            timeoutMs: 60_000,
            logFile,
            signal: deps.signal,
            killGraceMs: CM_KILL_GRACE_MS,
          });
          if (thumb.exitCode === 0) thumbs.push(file);
        }
      }
      const label = structureLabelOf(range, result.structure, result.info);
      segments.push({ ...range, ...(label === undefined ? {} : { label }), thumbs });
    }
    return {
      ...recordRefOf(target),
      programId: target.programId,
      source: target.source,
      matchRate: Math.min(1, Math.max(0, result.matchRate)),
      durationMs,
      methodVersion: CM_METHOD_VERSION,
      originPts: origins.originPts,
      playOriginPts: origins.playOriginPts,
      segments,
      metrics: { timings: result.timings, frames: result.info.frameCount },
    } satisfies CmCheck;
  }
}

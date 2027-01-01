/**
 * ロゴ解析（`logo-scan`）。選んだ録画の全体から、局ロゴの不透明度と色を推定して`.lgd`を作る。
 *
 * - キュー：`cm-logo`（`queueNames.cmLogo`）。このMirune全体で1本ずつ動く
 * - ペイロード：`@mirune/shared/queue`の`cmLogoPayloadSchema`の`logo-scan`（`CmLogoPayload`）
 * - ジョブを積む側：coordinator（利用者が画面で矩形を決定したとき）。続く確かめ（`logo-check`）もcoordinatorが積む
 * - 再試行・冪等性：ジョブ自体は再試行しない。結果の`register-cm-scan`は、`logoId`・`attempt`から決めたジョブIDで
 *   積むので、2回積んでも1件になる。作業領域は毎回作り直し、終わりに消す
 * - 最後まで失敗したとき：{@link CmJobFailed}を投げ、ロール（`roles/encoder/cm-logo.ts`）が
 *   `register-cm-failed`で画面に返す
 *
 * 録画を頭から流し、ffmpegでIフレームだけを復号して、矩形とその1画素外側の生の画素を受け取る。周りが単色に近い場面を
 * 作業領域の一時ファイルに控え、`logo-estimate.ts`の計算で`.lgd`を作る。Iフレームで読み取れなければ全フレームで
 * 読み直す。`.lgd`はRedisに置き（encoderはDBにつながない）、ロゴの絵を保存先に書いて、registryに`register-cm-scan`を積む。
 *
 * 呼び出す外部コマンド：ffmpeg（`rawCropArgs`で矩形を切り出し、`rawToPngArgs`でロゴの絵をPNGにする）。
 *
 * @see docs/design/cm-detection.md §4.3
 * @module
 */
import { createHash } from 'node:crypto';
import { type FileHandle, open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { checkLogoRect, displaySizeOf, lgdName, writeLgd } from '@mirune/shared/domain';
import {
  CM_LOGO_LGD_DRAFT_TTL_SECONDS,
  type CmLogoPayload,
  jobIds,
  redisKeys,
} from '@mirune/shared/queue';
import { rawCropArgs, rawToPngArgs } from '../../adapters/ffmpeg/frames';
import { runChecked } from '../../adapters/process/run';
import { ensureDir } from '../../adapters/storage';
import { CM_KILL_GRACE_MS, lowPriority } from '../../adapters/cm/priority';
import {
  type CmJob,
  type CmJobDeps,
  CM_PROGRESS_INTERVAL_MS,
  CmJobFailed,
  imageDirOf,
  openSource,
  workDirOf,
} from './common';
import {
  LOGO_SCAN_PARAMS,
  LogoScanner,
  type SceneStore,
  type ScanGeometry,
  type StoredScene,
  type Triple,
  rectBytes,
  renderLogoPreview,
  sceneBytes,
} from './logo-estimate';

type ScanPayload = Extract<CmLogoPayload, { kind: 'logo-scan' }>;

/** ロゴの絵の拡大の倍率 */
const PREVIEW_SCALE = 4;

/**
 * 場面の控えを、作業領域の一時ファイルに作る。1場面は、背景（float32 × 3）、枠の差（1バイト）、矩形の画素の順に並ぶ。
 *
 * @param path 一時ファイルのパス（最初の`append`で作る）
 * @param g ロゴの矩形の大きさ
 * @returns 場面の控え。使い終わったら`close`でファイルを閉じる
 */
function fileSceneStore(
  path: string,
  g: ScanGeometry,
): SceneStore & { close: () => Promise<void> } {
  const recordSize = 12 + 1 + rectBytes(g);
  let handle: FileHandle | null = null;
  let written = 0;
  const header = Buffer.alloc(13);
  return {
    append: async (scene) => {
      handle ??= await open(path, 'w+');
      header.writeFloatLE(scene.background[0], 0);
      header.writeFloatLE(scene.background[1], 4);
      header.writeFloatLE(scene.background[2], 8);
      header.writeUInt8(scene.spread, 12);
      await handle.write(Buffer.concat([header, scene.rect]), 0, recordSize, written * recordSize);
      written += 1;
    },
    replay: async function* () {
      if (handle === null) return;
      const batch = Math.max(1, Math.floor((4 * 1024 * 1024) / recordSize));
      const buffer = Buffer.alloc(batch * recordSize);
      for (let first = 0; first < written; first += batch) {
        const count = Math.min(batch, written - first);
        await handle.read(buffer, 0, count * recordSize, first * recordSize);
        for (let k = 0; k < count; k += 1) {
          const at = k * recordSize;
          const background: Triple = [
            buffer.readFloatLE(at),
            buffer.readFloatLE(at + 4),
            buffer.readFloatLE(at + 8),
          ];
          const scene: StoredScene = {
            background,
            spread: buffer.readUInt8(at + 12),
            rect: new Uint8Array(buffer.buffer, buffer.byteOffset + at + 13, rectBytes(g)),
          };
          yield scene;
        }
      }
    },
    close: async () => {
      await handle?.close();
      handle = null;
    },
  };
}

/**
 * ロゴを解析して`.lgd`とロゴの絵を作り、`register-cm-scan`を積む。
 *
 * @param deps ジョブの依存（ログ、設定、Redis、ffmpeg、registryのキュー、中断のシグナル）
 * @param payload `logo-scan`のペイロード
 * @param job 進み具合を書くジョブ
 * @returns 解析できたことを示す結果（`ok`は常にtrue）
 * @throws {@link CmJobFailed} 矩形が決まりに合わないとき、録画を最後まで読めなかったとき、ロゴを解析できなかったとき
 */
export async function runLogoScan(
  deps: CmJobDeps,
  payload: ScanPayload,
  job: CmJob,
): Promise<{ ok: boolean }> {
  const log = deps.log.child({ jobId: job.id, logoId: payload.logoId, kind: payload.kind });
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const cpuAt = process.cpuUsage();
  const { rect, frame } = payload;
  const problem = checkLogoRect(rect, frame);
  if (problem !== null)
    throw new CmJobFailed('tool_failed', `矩形が決まりに合わない（${problem}）`);
  const g: ScanGeometry = { w: rect.w, h: rect.h };
  const imageDir = await imageDirOf(payload, deps.config.archiveRoot);
  const workDir = workDirOf(deps.config, payload);
  const logFile = join(deps.config.logDir, 'jobs', `${job.id}.log`);
  const stores: (SceneStore & { close: () => Promise<void> })[] = [];

  /**
   * 録画を頭から1回読み、場面を解析する。
   *
   * @param allFrames trueなら全フレームで読む（falseはIフレームのみ）
   * @returns 解析の結果
   */
  const readPass = async (allFrames: boolean) => {
    const reader = await openSource(deps, payload, payload.source);
    const size = reader.head.sizeBytes;
    const store = fileSceneStore(join(workDir, allFrames ? 'scenes-all.bin' : 'scenes.bin'), g);
    stores.push(store);
    const scanner = new LogoScanner(g, store);
    const frameSize = sceneBytes(g);
    let pending: Buffer = Buffer.alloc(0);
    let readBytes = 0;
    let lastProgressAt = 0;
    const passStartedAt = now();
    const report = (force = false) => {
      const at = now();
      if (!force && at - lastProgressAt < CM_PROGRESS_INTERVAL_MS) return;
      lastProgressAt = at;
      const rate = readBytes / Math.max(1, at - passStartedAt);
      void job
        .updateProgress({
          kind: payload.kind,
          percent: size > 0 ? Math.min(99, Math.round((readBytes / size) * 1000) / 10) : 0,
          scenes: scanner.scenes,
          uniformScenes: scanner.uniformScenes(LOGO_SCAN_PARAMS.backgroundThreshold),
          // 全フレームで読み直している（進み具合は0 %からもう一度進む）
          ...(allFrames ? { stage: 'all-frames' } : {}),
          ...(rate > 0 && size > readBytes
            ? { etaSec: Math.round((size - readBytes) / rate / 1000) }
            : {}),
        })
        .catch(() => undefined);
    };
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        readBytes += chunk.length;
        report();
        callback(null, chunk);
      },
    });
    const source = await reader.open(0, size, deps.signal);
    const command = lowPriority(deps.priority, deps.ffmpeg, rawCropArgs(rect, { allFrames }));
    let feedError: unknown = null;
    await runChecked({
      command: command.command,
      args: command.args,
      signal: deps.signal,
      killGraceMs: CM_KILL_GRACE_MS,
      logFile,
      timeoutMs: 6 * 3_600_000,
      onStdin: (stdin) => {
        pipeline(source, counter, stdin).catch((error: unknown) => {
          // ffmpegが先に終わったときの書き込みの失敗は、終了コードで分かる
          feedError = error;
        });
      },
      onStdout: async (chunk) => {
        pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
        let offset = 0;
        while (pending.length - offset >= frameSize) {
          await scanner.addScene(pending.subarray(offset, offset + frameSize));
          offset += frameSize;
        }
        pending = pending.subarray(offset);
      },
    });
    deps.signal.throwIfAborted();
    if (readBytes < size) {
      throw new CmJobFailed(
        'record_gone',
        `録画を最後まで読めなかった（${readBytes} / ${size}）${feedError instanceof Error ? `：${feedError.message}` : ''}`,
      );
    }
    report(true);
    const outcome = await scanner.finish();
    // 全フレームの控えは大きい（30分で数百MB）ので、使い終わったら消す
    await store.close();
    return outcome;
  };

  try {
    await rm(workDir, { recursive: true, force: true });
    await ensureDir(workDir);
    // Iフレームだけで読み、読み取れなければ全フレームで読み直す（docs/design/cm-detection.md §4.3の1。Iフレームだけでは足りない番組がある）
    let frames: 'key' | 'all' = 'key';
    let outcome = await readPass(false);
    if (!outcome.ok) {
      log.info(
        { stats: outcome.stats, reason: outcome.reason },
        'Iフレームではロゴを読み取れなかったので、全フレームで読み直す',
      );
      await rm(join(workDir, 'scenes.bin'), { force: true });
      frames = 'all';
      outcome = await readPass(true);
    }
    if (!outcome.ok) {
      log.info({ stats: outcome.stats, reason: outcome.reason }, 'ロゴを解析できなかった');
      throw new CmJobFailed(
        outcome.reason,
        `${outcome.reason}（場面${outcome.stats.scenes}、単色${outcome.stats.uniformScenes}、重なり${outcome.stats.overlapScenes}、有効な画素${outcome.stats.validPixels}）`,
      );
    }

    // .lgd：Redisに置く（確かめと登録はここから読む）
    const lgd = Buffer.from(
      writeLgd({
        name: lgdName(payload.serviceId, payload.logoId),
        x: rect.x,
        y: rect.y,
        w: rect.w,
        h: rect.h,
        fadeIn: 0,
        fadeOut: 0,
        start: 0,
        end: 0,
        pixels: outcome.pixels,
      }),
    );
    const sha256 = createHash('sha256').update(lgd).digest('hex');
    await deps.redis.set(
      redisKeys.cmLogoLgd(payload.logoId),
      lgd,
      'EX',
      CM_LOGO_LGD_DRAFT_TTL_SECONDS,
    );

    // ロゴの絵：灰色・黒・白の背景に重ね、表示の比率で4倍に拡大したPNG
    const preview = renderLogoPreview(outcome.pixels, g);
    const raw = join(workDir, 'preview.yuv');
    await writeFile(raw, preview.data);
    const display = displaySizeOf(frame);
    const previewFile = `logo-a${payload.attempt}.png`;
    await runChecked({
      command: deps.ffmpeg,
      args: rawToPngArgs({
        raw,
        width: preview.width,
        height: preview.height,
        outWidth: Math.round(((preview.width * display.width) / frame.width) * PREVIEW_SCALE),
        outHeight: preview.height * PREVIEW_SCALE,
        output: join(imageDir, previewFile),
      }),
      timeoutMs: 60_000,
      logFile,
    });

    const cpu = process.cpuUsage(cpuAt);
    const stats = {
      ...outcome.stats,
      frames,
      meanOpacity: Math.min(1, Math.max(0, outcome.stats.meanOpacity)),
      // Miruneの計算に使ったCPU時間（ffmpegの復号は含まない）
      cpuSec: Math.round((cpu.user + cpu.system) / 100_000) / 10,
      elapsedSec: Math.round((now() - startedAt) / 100) / 10,
    };
    await deps.registry.add(
      'register-cm-scan',
      {
        kind: 'register-cm-scan',
        logoId: payload.logoId,
        attempt: payload.attempt,
        lgdSha256: sha256,
        preview: previewFile,
        stats,
      },
      { jobId: jobIds.registryCmLogo(payload.logoId, 'scan', payload.attempt) },
    );
    log.info({ stats }, 'ロゴを解析した');
    return { ok: true };
  } finally {
    for (const store of stores) await store.close();
    await rm(workDir, { recursive: true, force: true });
  }
}

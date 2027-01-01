/**
 * 変換ジョブ1本の処理（runConvert）。
 *
 * - キュー：`convert`・`convert-urgent`・`convert-ring`（ペイロードは`@mirune/shared/queue`の`ConvertPayload`）
 * - 積む側：coordinatorの`roles/coordinator/convert-jobs.ts`。処理するロールは`roles/encoder`
 * - 再試行：ジョブの`attempts`の範囲で再試行する。前の失敗の種類に応じて次の試行の形を決める（段階は`convert-stages.ts`）。
 *   {@link RetryLater}は試行を使わずに待ちに戻す
 * - 冪等性：作業領域と出来上がりは、同じ番組なら作り直して置き換える。登録の依頼は同じジョブIDで重ねない
 * - 最後まで失敗したとき：failedに残す。DR（放送画質）は、coordinatorの`keep-copy.ts`（`markFallbackCopies`）が保存先へ
 *   コピーして残す（`docs/design/convert-failed-dr.md`）
 *
 * DBは見ない（別のマシンでも動く）。結果はregistryキューへ登録を依頼し、同じ内容を戻り値にも返す。
 *
 * @see docs/design/skeleton.md §4
 * @module
 */
import type { Queue } from 'bullmq';
import type { Logger } from 'pino';
import type { StorageMarkerGuard } from '../adapters/storage-marker';
import {
  type ConvertPayload,
  type RegisterConvertedResult,
  type RegistryPayload,
  addReplacingFinished,
  jobIds,
} from '@mirune/shared/queue';
import type { MirakcClient } from '@mirune/shared/mirakc';
import type { Redecode } from '../adapters/redecode';
import type { ConvertMode } from '../adapters/tsreplace';
import type { NvencDecoder, VideoEncoder } from '../adapters/encoders/types';
import type { Toolchain } from '../adapters/toolchain';
import type { CmSourceStore } from './cm/shared-source';
import { keepsDataBroadcast } from './strip-data-broadcast';
import { DirectSourceError } from './convert-direct';
import {
  EXTRACTED_MARKER,
  RetryLater,
  replaceWithRedecoded,
  requireStorageMarker,
} from './convert-source';
import { errorsInProgram, gpuLostDetail } from './convert-diagnostics';
import {
  buildResult,
  cleanupWork,
  createConvertContext,
  encodeSource,
  extractSource,
  inspectDirectSource,
  keepSourceForCm,
  makeThumbnail,
  placeOutput,
  prepareClassicSource,
  prepareSource,
  stripOutputDataBroadcast,
  verifyOutput,
} from './convert-stages';

export {
  EXTRACTED_MARKER,
  RetryLater,
  errorsInProgram,
  gpuLostDetail,
  replaceWithRedecoded,
  requireStorageMarker,
};
export { PROGRESS_INTERVAL_MS, WORK_SPACE_FACTOR } from './convert-stages';

/** 変換の設定 */
export interface ConvertConfig {
  /** 作業領域の親ディレクトリ（MIRUNE_WORK_DIR） */
  workDir: string;
  /** 外部コマンドのログを置くディレクトリ */
  logDir: string;
  /** 変換版の保存先のルート。payloadの保存先はこの下でなければならない */
  archiveRoot: string;
  /** 全録のリングの保存先のルート。全録から外した局のリングを読む変換（source.kind = 'ring'）が、この下のファイルだけを読む */
  ringRoot: string;
  /** tsreplaceの変換の形。autoは、試行の回数と直前の失敗から一括か2段階かを決める */
  mode: 'auto' | ConvertMode;
  /**
   * 一括の変換で、元を作業領域へコピーせずtsreplaceへ直接流し込む（docs/design/convert-direct.md）。
   * 上書きまでの余裕がない番組、コピー済みの再利用、元の側の問題で失敗したあとの試行は、これがtrueでも、コピーしてから変換する。なければfalse
   */
  directRead?: boolean;
  /** 直接読みで先に読む、流れの頭の大きさ（試験で小さくする）。なければDIRECT_HEAD_BYTES */
  directHeadBytes?: number;
  /** NVENCのときの映像のデコーダー */
  decoder: NvencDecoder;
  /** 変換後に全編デコードして、映像のデコードエラーを数えるか */
  fullDecodeCheck: boolean;
}

/** 変換に使うもの（外部コマンド、エンコーダー、キュー、設定） */
export interface ConvertDeps {
  /** 外部コマンド（ffmpeg、ffprobe、tsreplaceなど）の場所 */
  toolchain: Toolchain;
  /** tsreadexの実行ファイル。設定「データ放送を残す」がオフのとき、出力からデータ放送を除くのに使う。なければ除かない */
  tsreadex?: string | null;
  /** 変換に使うエンコーダー */
  encoder: VideoEncoder;
  /**
   * ソフトウェアへの切り替え（workers.software_fallback）が入のときのソフトウェアのエンコーダー。
   * 再試行を使い切る最後の試行だけ、`encoder`の代わりに使う（番組ごと。docs/design/encoders.md §5.3）
   */
  fallbackEncoder?: VideoEncoder;
  /** 結果の登録を依頼するキュー */
  registry: Pick<Queue<RegistryPayload>, 'add' | 'getJob'>;
  /** 変換の設定 */
  config: ConvertConfig;
  /** ログ */
  log: Logger;
  /** 保存先のマーカーの確かめ。変換済みの保存先のマーカーがなければ、変換を始めずにあとでやり直す。なければ確かめない */
  storageGuard?: StorageMarkerGuard;
  /** テストで差し替える。既定はpayloadのURLへの本物のクライアント */
  createClient?: (baseUrl: string) => MirakcClient;
  /** 現在時刻（ミリ秒）。テストで差し替える。既定は`Date.now` */
  now?: () => number;
  /**
   * 止めるシグナル。外部コマンドを止め、コピーを打ち切り、段階の切れ目で中断する（workerの停止、利用者の変換の取り消し）。
   * 止めたときも作業領域は片づける（finally）
   */
  signal?: AbortSignal;
  /**
   * 中断されたとき、コピーが済んでいる作業領域を残すか（workerの停止のときtrue。次の試行がコピーを省いて続ける）。
   * 利用者の取り消しではfalse（片づける）。なければ常に片づける
   */
  keepWorkOnAbort?: () => boolean;
  /**
   * 変換の外部コマンドがGPUを見失って止まったとき（GPUのデバイスの許可が消えた。docs/design/skeleton.md §2.2.1）に呼ぶ。
   * workerの立て直し（再起動）を頼む。失敗と数えず、RetryLaterで待ちに戻すのはrunConvert。なければ待ちに戻すだけ
   */
  onGpuLost?: (detail: string) => void;
  /**
   * 変換でコピーした録画データを、同じ番組のCMの位置を調べるために残す保存先（docs/design/cm-detection.md §4.22）。このマシンで番組ごとの
   * 検出が動くときだけ渡す。ペイロードのkeepSourceForCmがあり、上限に収まれば、変換のあとsrc.tsを残す。
   * 作業領域の空きが足りないときは、残しているものを消して空ける
   */
  cmSources?: CmSourceStore;
  /**
   * 暗号のまま録られた録画を、全録のカードで解き直す口（`adapters/redecode.ts`）。全録の状態ディレクトリが見えるマシン
   * （録画サーバー）でのみ渡す。なければ解き直さず、「暗号を解けていない」で失敗にする
   */
  redecode?: Redecode;
}

/** 実行中のBullMQのジョブのうち、変換が使う部分 */
export interface ConvertJob {
  /** ジョブのID */
  id: string;
  /** 前に失敗した回数（最初は0） */
  attemptsMade: number;
  /** 試行の上限（BullMQのattempts）。分かれば、最後の試行でソフトウェアへ切り替えられる */
  maxAttempts?: number | undefined;
  /** 前の試行の失敗の文（BullMQのfailedReason）。NVDECでの元の映像の読み取りで止まっていたら、次はCPU（avsw）で読む */
  previousError?: string | null | undefined;
  /** 直接読みを、元の側の問題でやめたことを、ジョブのデータに書く（次の試行が、元をコピーしてから変換する） */
  disableDirect?: ((reason: string) => Promise<void>) | undefined;
  /** 進み具合を記録する。extractingとencodingの間は一定の間隔で呼ぶ（割合は0〜99、残りの目安は秒） */
  updateProgress: (progress: {
    stage: 'extracting' | 'encoding' | 'verifying';
    percent?: number;
    etaSec?: number;
    /** 暗号を解き直している間（stageはextractingのまま。画面は「録画の暗号の解き直し中」と出す） */
    redecoding?: boolean;
  }) => Promise<void>;
}

/**
 * 変換ジョブ1本を、準備・コピー・元の検査・変換・検証・サムネイル・配置・登録依頼の順に処理する。
 *
 * 置いたあとは止めない（登録まで進める）ので、取り消しと停止は配置の前で受ける。
 * 止めたときも、作業領域は片づける（`keepWorkOnAbort`がtrueなら残す）。
 *
 * @param deps 外部コマンド、エンコーダー、registryキュー、設定など
 * @param payload 変換のペイロード
 * @param job 実行中のジョブ（試行の回数と進み具合の記録）
 * @returns registryへ登録を依頼した結果と同じ内容
 * @throws {DirectSourceError} 元の側の問題で直接読みが失敗したとき（次の試行はコピーしてから変換する）
 */
export async function runConvert(
  deps: ConvertDeps,
  payload: ConvertPayload,
  job: ConvertJob,
): Promise<RegisterConvertedResult> {
  const ctx = await createConvertContext(deps, payload, job);
  const { log, state, stage, dest } = ctx;
  try {
    // 1準備
    const record = await prepareSource(ctx);

    // 2切り出し
    await job.updateProgress({ stage: 'extracting' });
    await extractSource(ctx, record);

    // 3元の検査（コピーする形。直接読みでは、変換のあとに検査する）
    const classicSource =
      state.directPlan === null ? await prepareClassicSource(ctx, record) : null;
    const directPlan = state.directPlan;

    // 4変換。変換に渡す映像の情報は、コピーした元の検査、または直接読みでは流れの頭の検査から得る
    const encodeProbe = classicSource?.probe ?? directPlan?.headProbe;
    if (encodeProbe === undefined) throw new Error('元の映像の情報がない');
    await job.updateProgress({ stage: 'encoding' });
    await encodeSource(ctx, record, classicSource, directPlan, encodeProbe);

    const source = classicSource ?? (await inspectDirectSource(ctx, record, directPlan));

    // 5検証
    deps.signal?.throwIfAborted();
    await job.updateProgress({ stage: 'verifying' });
    const verification = await verifyOutput(ctx, source, directPlan);

    // 検証のあと、設定「データ放送を残す」がオフなら、出力からデータ放送を除く（検証は元とPMTを比べるので、除くのはあと）
    if (!keepsDataBroadcast(payload)) {
      await stripOutputDataBroadcast(ctx, verification);
    }

    // 6サムネイル（失敗しても変換は合格）
    const hasThumbnail = await makeThumbnail(ctx, verification);

    // 7配置。置いたあとは止めない（登録まで進める）ので、取り消しや停止はこの前で受ける
    deps.signal?.throwIfAborted();
    const moved = await placeOutput(ctx, hasThumbnail);

    const result = buildResult(ctx, {
      record,
      source,
      verification,
      moved,
      hasThumbnail,
      directPlan,
    });

    // コピーした録画データを、同じ番組のCMの位置を調べるために残す（docs/design/cm-detection.md §4.22）。置いたあとなので止めない。
    // 残せなくても変換は成功（作業領域ごと消す）
    const cmSource = await keepSourceForCm(ctx, record, directPlan);
    if (cmSource !== undefined) result.cmSource = cmSource;

    // 8登録依頼
    await stage('register', async () => {
      await addReplacingFinished(
        deps.registry,
        'registry',
        { kind: 'register-converted', mediaId: payload.mediaId, result },
        { jobId: jobIds.registry(payload.mediaId) },
      );
    });
    log.info(
      { path: dest, outputBytes: moved.sizeBytes, totalSeconds: result.metrics.totalSeconds },
      '変換が終わった',
    );
    return result;
  } catch (error) {
    // 元の側の問題で直接読みが失敗したら、ジョブのデータに書く（次の試行は元をコピーしてから変換する）。
    // 停止・取り消しのときは書かない
    if (error instanceof DirectSourceError && deps.signal?.aborted !== true) {
      await job.disableDirect?.(error.message).catch((e: unknown) => {
        log.warn({ err: e }, '直接読みをやめたことをジョブのデータに書けなかった');
      });
    }
    throw error;
  } finally {
    await cleanupWork(ctx);
  }
}

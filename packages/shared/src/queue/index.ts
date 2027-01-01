/**
 * BullMQのキューの作成と、ジョブの再試行・保持の決まり。
 *
 * キューの名前は`./names`、ペイロードのスキーマは各`*-payloads`にある。ジョブを積むのはweb・coordinator、
 * 受けるのはcoordinator・encoder・streamer。Redisにつなぐ。Worker・QueueEventsは呼び出し側が同じprefixで作る。
 *
 * @see docs/design/skeleton.md §4
 * @module
 */
import { type ConnectionOptions, type JobsOptions, Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { BULL_PREFIX, queueNames } from './names';
import type { CaptionExtractPayload } from './caption-payloads';
import type { StoryboardPayload } from './storyboard-payloads';
import type { TranscribePayload } from './transcribe-payloads';
import type { TelopOcrPayload } from './telop-payloads';
import type {
  CmDetectPayload,
  CmLogoFramePayload,
  CmLogoPayload,
  CmOriginPayload,
} from './cm-payloads';
import type {
  BackupPayload,
  ReleasePayload,
  ChannelAccessPayload,
  ConvertPayload,
  EpgPayload,
  ExportPayload,
  HealthPayload,
  KeepCopyPayload,
  LogosPayload,
  MirakcConfigPayload,
  NotifyPayload,
  ReconcilePayload,
  RegistryPayload,
  ReservationPayload,
  RetentionPayload,
  SetupPayload,
} from './payloads';

export * from './names';
export * from './payloads';
export * from './caption-payloads';
export * from './transcribe-payloads';
export * from './telop-payloads';
export * from './storyboard-payloads';
export * from './transcript-status';
export * from './telop-status';
export * from './cm-payloads';

/**
 * BullMQ用のRedisの接続を作る。BullMQのWorkerはmaxRetriesPerRequestがnullでなければならない。
 *
 * @param url RedisのURL
 * @returns 新しい接続（閉じるのは呼び出し側）
 */
export function createRedisConnection(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}

/** convertの再試行の間隔の種類。3回、1分 → 5分 → 25分（docs/design/skeleton.md §4.4）。encoderのbackoffStrategyが使う */
export const CONVERT_BACKOFF_TYPE = 'mirune-5x';
/** convertの再試行の間隔の基準（ミリ秒）。1回目の失敗のあとこの長さ、以降は5倍ずつ */
export const CONVERT_BACKOFF_BASE_MS = 60_000;
/**
 * convertの再試行の待ち時間。
 *
 * @param attemptsMade ここまでに失敗した回数
 * @param baseMs 1回目の失敗のあとの待ち時間（ミリ秒）
 * @returns 次の試行までの待ち時間（ミリ秒）
 */
export function convertBackoffDelayMs(
  attemptsMade: number,
  baseMs: number = CONVERT_BACKOFF_BASE_MS,
): number {
  return baseMs * 5 ** Math.max(0, attemptsMade - 1);
}

/** 変換のジョブの再試行と保持の決まり */
export const convertJobOptions: JobsOptions = {
  attempts: 3,
  backoff: { type: CONVERT_BACKOFF_TYPE, delay: CONVERT_BACKOFF_BASE_MS },
  removeOnComplete: { age: 24 * 3600, count: 1000 },
  // 失敗は同じIDで再投入できるよう残さない。履歴はjobsテーブルにある
  removeOnFail: { age: 24 * 3600 },
};

/** 放送画質のコピー。変換と同じ再試行（1分 → 5分 → 25分）。完了・失敗の履歴はjobsテーブルにある */
export const keepCopyJobOptions: JobsOptions = {
  attempts: 3,
  backoff: { type: CONVERT_BACKOFF_TYPE, delay: CONVERT_BACKOFF_BASE_MS },
  removeOnComplete: { age: 3600, count: 100 },
  removeOnFail: { age: 24 * 3600, count: 100 },
};

/** 録画の書き出し。失敗は1分 → 5分 → 25分で再試行する */
export const exportJobOptions: JobsOptions = {
  attempts: 4,
  backoff: { type: CONVERT_BACKOFF_TYPE, delay: CONVERT_BACKOFF_BASE_MS },
  removeOnComplete: { age: 3600, count: 100 },
  removeOnFail: { age: 24 * 3600, count: 1000 },
};

/**
 * 登録の結果。同じIDの重複は完了後しばらく弾く。DBの停止で失敗しても結果を失わないよう、間隔を倍々に延ばして
 * 7回（5秒 → 10秒 → … → 160秒。合わせて約5分）まで試す
 */
const registryJobOptions: JobsOptions = {
  attempts: 7,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: { age: 3600, count: 100 },
  removeOnFail: { age: 24 * 3600, count: 100 },
};

/**
 * 同じIDのジョブが完了・失敗のまま残っていると、BullMQは新しい投入を黙って弾く。必ず届けたい投入（登録の依頼）は、
 * 終わったジョブを消してから入れる。待っている・動いているジョブはそのままにする（その投入は弾かれてよい）
 *
 * @param queue 登録のキュー
 * @param name ジョブの名前
 * @param data ジョブのペイロード
 * @param opts ジョブのオプション。`jobId`は必須
 */
export async function addReplacingFinished(
  queue: Pick<Queue<RegistryPayload>, 'add' | 'getJob'>,
  name: string,
  data: RegistryPayload,
  opts: JobsOptions & { jobId: string },
): Promise<void> {
  const existing = await queue.getJob(opts.jobId);
  if (existing !== undefined) {
    const state = await existing.getState();
    // 消す間に動き出したものは消せない。その場合は動いているものに任せる
    if (state === 'completed' || state === 'failed') await existing.remove().catch(() => undefined);
  }
  await queue.add(name, data, opts);
}

/**
 * 突き合わせとEPGの取り込み。シグナルのたびに同じIDで投入するので、終わったらすぐ消す
 * （残すと、同じIDの次のシグナルが弾かれる）
 */
const signalJobOptions: JobsOptions = {
  attempts: 1,
  removeOnComplete: true,
  removeOnFail: true,
};

/** 通知の送信の再試行の間隔の基準（ミリ秒）。Discordが落ちていても5回、30秒から倍々で試す。失敗しても他の処理は止めない */
export const NOTIFY_BACKOFF_BASE_MS = 30_000;
const notifyJobOptions: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: NOTIFY_BACKOFF_BASE_MS },
  removeOnComplete: { age: 3600, count: 500 },
  removeOnFail: { age: 24 * 3600, count: 500 },
};

/**
 * 設定の反映：やり直しは自分で判断する（リビジョンがsupersededなら何もしない）ので1回だけ。
 * 履歴はconfig_revisionsにあるので、終わったジョブはすぐ消す
 */
const mirakcConfigJobOptions: JobsOptions = {
  attempts: 1,
  removeOnComplete: true,
  removeOnFail: true,
};

/**
 * ロゴ作り：利用者が画面で待つジョブなので、失敗はすぐ画面に返す（encoderが失敗を登録する）。再試行はworkerの再起動
 * （止めたときの中断）だけ。完了の履歴はcm_logosにあるので、終わったジョブは短く残す
 */
const cmLogoJobOptions: JobsOptions = {
  attempts: 1,
  removeOnComplete: { age: 3600, count: 100 },
  removeOnFail: { age: 24 * 3600, count: 100 },
};

/**
 * 番組ごとの検出：ツールの失敗は2回まで再試行し（5分 → 25分）、それでも失敗したらencoderがfailedを登録する。
 * 結果はcm_analysesにあるので、終わったジョブは短く残す。
 * この定数は、最大の試行の回数
 */
export const CM_DETECT_ATTEMPTS = 3;
const cmDetectJobOptions: JobsOptions = {
  attempts: CM_DETECT_ATTEMPTS,
  backoff: { type: 'exponential', delay: 5 * 60_000 },
  removeOnComplete: { age: 3600, count: 200 },
  removeOnFail: { age: 7 * 24 * 3600, count: 200 },
};

/**
 * 変換済みの再生の原点を読むジョブ：ffprobe 1回なので、失敗は1回だけ試し直す。結果はprogram_media.play_origin_ptsにあり、
 * 読めなかった行はcoordinatorの片づけが積み直すので、終わったジョブは短く残す
 */
const cmOriginJobOptions: JobsOptions = {
  attempts: 2,
  backoff: { type: 'fixed', delay: 30_000 },
  removeOnComplete: { age: 600, count: 200 },
  removeOnFail: { age: 600, count: 200 },
};

/**
 * 字幕の抽出：失敗は2回まで再試行し（1分 → 5分）、それでも失敗したらencoderがfailedを登録する。
 * 結果はrecording_captionsにあるので、終わったジョブは短く残す（積み直しは、jobIdが同じでも弾かれないよう、attemptを進める）。
 * この定数は、最大の試行の回数
 */
export const CAPTION_EXTRACT_ATTEMPTS = 3;
const captionExtractJobOptions: JobsOptions = {
  attempts: CAPTION_EXTRACT_ATTEMPTS,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: { age: 3600, count: 200 },
  removeOnFail: { age: 24 * 3600, count: 200 },
};

/**
 * ストーリーボード：失敗は1回だけ再試行する（5分あと）。結果はファイルなので、終わったジョブは短く残す。
 * 作れなかった実体はストーリーボードなしのままで、管理コマンドで作り直せる。
 * この定数は、最大の試行の回数
 */
export const STORYBOARD_ATTEMPTS = 2;
const storyboardJobOptions: JobsOptions = {
  attempts: STORYBOARD_ATTEMPTS,
  backoff: { type: 'fixed', delay: 5 * 60_000 },
  removeOnComplete: { age: 600, count: 200 },
  removeOnFail: { age: 24 * 3600, count: 200 },
};

/**
 * 音声の文字起こし：HTTPの失敗は2回まで再試行し（1分 → 5分）、それでも失敗したらencoderがfailedを登録する。
 * 譲る・待つ戻しはmoveToDelayedで行い、試行の回数を使わない。結果はrecording_transcriptsにあるので、終わったジョブは短く残す。
 * この定数は、最大の試行の回数
 */
export const TRANSCRIBE_ATTEMPTS = 3;
const transcribeJobOptions: JobsOptions = {
  attempts: TRANSCRIBE_ATTEMPTS,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: { age: 3600, count: 200 },
  removeOnFail: { age: 24 * 3600, count: 200 },
};

/** テロップの読み取りの最大の試行の回数。文字起こしと同じ（HTTPの失敗は2回まで再試行、譲る・待つ戻しは試行を使わない） */
export const TELOP_OCR_ATTEMPTS = 3;
const telopOcrJobOptions: JobsOptions = {
  attempts: TELOP_OCR_ATTEMPTS,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: { age: 3600, count: 200 },
  removeOnFail: { age: 24 * 3600, count: 200 },
};

/** Miruneのキューの一覧。`close`ですべてのキューを閉じる */
export interface MiruneQueues {
  convert: Queue<ConvertPayload>;
  convertUrgent: Queue<ConvertPayload>;
  convertRing: Queue<ConvertPayload>;
  keepCopy: Queue<KeepCopyPayload>;
  export: Queue<ExportPayload>;
  registry: Queue<RegistryPayload>;
  reconcile: Queue<ReconcilePayload>;
  epg: Queue<EpgPayload>;
  retention: Queue<RetentionPayload>;
  health: Queue<HealthPayload>;
  logos: Queue<LogosPayload>;
  channelAccess: Queue<ChannelAccessPayload>;
  backup: Queue<BackupPayload>;
  release: Queue<ReleasePayload>;
  notify: Queue<NotifyPayload>;
  mirakcConfig: Queue<MirakcConfigPayload>;
  setup: Queue<SetupPayload>;
  reservation: Queue<ReservationPayload>;
  cmLogo: Queue<CmLogoPayload>;
  cmLogoFrame: Queue<CmLogoFramePayload>;
  cmDetect: Queue<CmDetectPayload>;
  cmOrigin: Queue<CmOriginPayload>;
  captionExtract: Queue<CaptionExtractPayload>;
  storyboard: Queue<StoryboardPayload>;
  transcribe: Queue<TranscribePayload>;
  telopOcr: Queue<TelopOcrPayload>;
  /** すべてのキューを閉じる */
  close: () => Promise<void>;
}

/**
 * 共通の接続でキューを作る。Worker・QueueEventsは呼び出し側が同じprefixで作る。
 *
 * @param connection Redisの接続、または接続のオプション
 * @returns キューの一覧
 */
export function createQueues(connection: ConnectionOptions | Redis): MiruneQueues {
  const options = (defaultJobOptions: JobsOptions) => ({
    connection,
    prefix: BULL_PREFIX,
    defaultJobOptions,
  });
  const queues = {
    convert: new Queue<ConvertPayload>(queueNames.convert, options(convertJobOptions)),
    convertUrgent: new Queue<ConvertPayload>(queueNames.convertUrgent, options(convertJobOptions)),
    convertRing: new Queue<ConvertPayload>(queueNames.convertRing, options(convertJobOptions)),
    keepCopy: new Queue<KeepCopyPayload>(queueNames.keepCopy, options(keepCopyJobOptions)),
    export: new Queue<ExportPayload>(queueNames.export, options(exportJobOptions)),
    registry: new Queue<RegistryPayload>(queueNames.registry, options(registryJobOptions)),
    reconcile: new Queue<ReconcilePayload>(queueNames.reconcile, options(signalJobOptions)),
    epg: new Queue<EpgPayload>(queueNames.epg, options(signalJobOptions)),
    retention: new Queue<RetentionPayload>(queueNames.retention, options(signalJobOptions)),
    health: new Queue<HealthPayload>(queueNames.health, options(signalJobOptions)),
    logos: new Queue<LogosPayload>(queueNames.logos, options(signalJobOptions)),
    channelAccess: new Queue<ChannelAccessPayload>(
      queueNames.channelAccess,
      options(signalJobOptions),
    ),
    backup: new Queue<BackupPayload>(queueNames.backup, options(signalJobOptions)),
    release: new Queue<ReleasePayload>(queueNames.release, options(signalJobOptions)),
    notify: new Queue<NotifyPayload>(queueNames.notify, options(notifyJobOptions)),
    mirakcConfig: new Queue<MirakcConfigPayload>(
      queueNames.mirakcConfig,
      options(mirakcConfigJobOptions),
    ),
    // 初期設定の作業。結果はsetup_tasksにあるので、終わったジョブはすぐ消す。やり直しは利用者が画面から行う
    setup: new Queue<SetupPayload>(queueNames.setup, options(mirakcConfigJobOptions)),
    // 予約の突き合わせのシグナル。同じIDで積み直すので、終わったらすぐ消す（reconcileと同じ）
    reservation: new Queue<ReservationPayload>(queueNames.reservation, options(signalJobOptions)),
    cmLogo: new Queue<CmLogoPayload>(queueNames.cmLogo, options(cmLogoJobOptions)),
    cmLogoFrame: new Queue<CmLogoFramePayload>(queueNames.cmLogoFrame, options(cmLogoJobOptions)),
    cmDetect: new Queue<CmDetectPayload>(queueNames.cmDetect, options(cmDetectJobOptions)),
    cmOrigin: new Queue<CmOriginPayload>(queueNames.cmOrigin, options(cmOriginJobOptions)),
    captionExtract: new Queue<CaptionExtractPayload>(
      queueNames.captionExtract,
      options(captionExtractJobOptions),
    ),
    storyboard: new Queue<StoryboardPayload>(queueNames.storyboard, options(storyboardJobOptions)),
    transcribe: new Queue<TranscribePayload>(queueNames.transcribe, options(transcribeJobOptions)),
    telopOcr: new Queue<TelopOcrPayload>(queueNames.telopOcr, options(telopOcrJobOptions)),
  };
  return {
    ...queues,
    close: async () => {
      await Promise.all(Object.values(queues).map((q) => q.close()));
    },
  };
}

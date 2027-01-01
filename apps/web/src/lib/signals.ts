/**
 * coordinatorへのシグナル。
 *
 * DBに書くのはwebとcoordinatorだけだが、coordinatorを動かすのはRedisのキューである。webは各キュー
 * （`@mirune/shared/queue`）にジョブを積み、Redisのキーを読み書きする。Redisが落ちていてもwebは落とさない。
 *
 * @module
 */
import { type WorkerSettings, serializeWorkerSettings } from '@mirune/shared/domain';
import {
  CM_LOGO_CANCEL_TTL_SECONDS,
  type CmLogoJobKind,
  type CmLogoProgress,
  type MiruneQueues,
  cmLogoProgressSchema,
  createQueues,
  createRedisConnection,
  jobIds,
  redisKeys,
} from '@mirune/shared/queue';
import type { CaptionQueueReader } from './caption-status';
import type { CmQueueSources } from './cm-queue';
import { getEnv } from './env';

const globalForQueues = globalThis as unknown as {
  miruneSignals?: { queues: MiruneQueues; redis: ReturnType<typeof createRedisConnection> };
};

/**
 * シグナルを積むキューとRedisの接続を取り出す（初回に作る）
 *
 * @returns キューの一式とRedisの接続
 */
function signals() {
  if (globalForQueues.miruneSignals === undefined) {
    const redis = createRedisConnection(getEnv().REDIS_URL);
    // Redisが落ちていてもwebを落とさない。シグナルが届かなくても、coordinatorは5分ごとに突き合わせる
    redis.on('error', () => undefined);
    globalForQueues.miruneSignals = { queues: createQueues(redis), redis };
  }
  return globalForQueues.miruneSignals;
}

/**
 * webが共有するRedisの接続（シグナルを積むのと同じ接続）。Redisが落ちていても例外は出ず、コマンドが失敗するだけ
 *
 * @returns Redisの接続
 */
export function webRedis(): ReturnType<typeof createRedisConnection> {
  return signals().redis;
}

/**
 * 新しいバージョンを今すぐ確認するシグナルを積む。60秒以内の連打は、1件にまとめる
 *
 * @throws {Error} Redisに積めないとき
 */
export async function signalReleaseCheck(): Promise<void> {
  const { queues } = signals();
  await queues.release.add(
    'release',
    {},
    { deduplication: { id: 'release-check-now', ttl: 60_000 } },
  );
}

/**
 * 突き合わせのシグナルを積む。待たずに返す。届かなくても保存そのものには影響しない（失敗はログに残すだけ）
 *
 * 保存した番組が未変換なら、変換の優先度を上げてもらう（突き合わせを早める）。
 */
export function signalReconcile(): void {
  const { queues } = signals();
  // 2秒の遅延と同じjobIdで、続けて保存してもまとめて1回の突き合わせになる
  void queues.reconcile
    .add('reconcile', { recorder: null }, { jobId: jobIds.reconcile(null), delay: 2_000 })
    .catch((error: unknown) => {
      console.error('突き合わせの合図を積めなかった', error);
    });
}

/**
 * 予約の突き合わせのシグナルを積む。予約を入れた・取り消したあと、coordinatorに録画の仕組みへの
 * 登録・削除を頼む。待たずに返す（届かなくても5分ごとの定期が同じことをする）
 *
 * @see docs/design/reservation.md §3.2
 */
export function signalReservationSync(): void {
  const { queues } = signals();
  void queues.reservation
    .add('reservation', { action: 'sync' }, { jobId: jobIds.reservationSync, delay: 2_000 })
    .catch((error: unknown) => {
      console.error('予約の突き合わせの合図を積めなかった', error);
    });
}

/**
 * 毎回予約の規則を保存したあと、展開（番組ごとの予約を作る）をcoordinatorに頼む。待たずに返す
 */
export function signalReservationExpand(): void {
  const { queues } = signals();
  void queues.reservation
    .add(
      'reservation',
      { action: 'expand-rules' },
      { jobId: jobIds.reservationExpand, delay: 2_000 },
    )
    .catch((error: unknown) => {
      console.error('毎回予約の展開の合図を積めなかった', error);
    });
}

/**
 * 全録から外した局のDR（放送画質）を今すぐ削除する依頼を、coordinatorのキューに積む
 *
 * @param serviceId 対象の局のサービスID。`null`なら全録から外した局すべて
 * @throws キューに積めなかったとき（削除は取り消せないので、届かなかったことを利用者に伝える）
 */
export async function signalPurgeDetached(serviceId: number | null): Promise<void> {
  const { queues } = signals();
  await queues.retention.add(
    'retention',
    { mode: 'purge-detached', serviceId },
    { jobId: jobIds.purgeDetached(serviceId) },
  );
}

/**
 * 予約で録った番組の手での削除の依頼を、coordinatorのキューに積む
 *
 * @param programId 削除する番組のid
 * @throws キューに積めなかったとき（削除は取り消せないので、届かなかったことを利用者に伝える）
 */
export async function signalDeleteReserved(programId: number): Promise<void> {
  const { queues } = signals();
  await queues.retention.add(
    'retention',
    { mode: 'delete-reserved', programId },
    { jobId: jobIds.deleteReserved(programId) },
  );
}

/**
 * 設定の反映の依頼を積む。リビジョン（`config_revisions`）のidを、反映する時刻まで遅延して積む
 *
 * @see docs/design/settings.md §4
 * @param revisionId 反映するリビジョンのid
 * @param scheduledAt 反映する時刻
 * @throws キューに積めなかったとき（保存はできているので、画面は「反映を頼めなかった」と伝える）
 */
export async function signalMirakcConfig(revisionId: number, scheduledAt: Date): Promise<void> {
  const { queues } = signals();
  await queues.mirakcConfig.add(
    'mirakc-config',
    { revisionId },
    {
      jobId: jobIds.mirakcConfig(revisionId),
      delay: Math.max(0, scheduledAt.getTime() - Date.now()),
    },
  );
}

/**
 * `superseded`にしたリビジョンの、まだ動いていない依頼を取り下げる。取り下げられなくても、coordinator側がリビジョンの状態を見て飛ばす
 *
 * @param revisionIds 取り下げるリビジョンのid
 */
export async function cancelMirakcConfig(revisionIds: readonly number[]): Promise<void> {
  const { queues } = signals();
  for (const id of revisionIds) {
    await queues.mirakcConfig.remove(jobIds.mirakcConfig(id)).catch(() => undefined);
  }
}

/**
 * 通知の送信を頼む（記録の行は呼び出し側が作る）。テスト通知で使う
 *
 * @param notificationId 送る通知のid
 */
export async function signalNotify(notificationId: number): Promise<void> {
  const { queues } = signals();
  await queues.notify.add('notify', { notificationId }, { jobId: jobIds.notify(notificationId) });
}

/**
 * 変換ワーカーの設定を、encoderが読むRedisのhashにコピーする（coordinatorの起動時と同じ形）
 *
 * @param name ワーカーの名前
 * @param settings ワーカーの設定
 */
export async function publishWorkerSettings(name: string, settings: WorkerSettings): Promise<void> {
  const { redis } = signals();
  await redis.hset(redisKeys.workerSettings(name), serializeWorkerSettings(settings));
}

/**
 * 初期設定の作業（`setup_tasks`の1行）をcoordinatorに頼む
 *
 * @param taskId 作業のid
 * @throws キューに積めなかったとき（画面は「頼めなかった」と伝える）
 */
export async function signalSetupTask(taskId: number): Promise<void> {
  const { queues } = signals();
  await queues.setup.add('setup', { taskId }, { jobId: jobIds.setup(taskId) });
}

/** 実行中の変換を止めるシグナルの期限（秒）。encoderは数秒おきに見るので、十分に長ければよい */
const CONVERT_CANCEL_TTL_SECONDS = 3600;

/**
 * 取り消した変換の片づけを頼む：実行中の変換を止めるシグナルを置き（encoderが数秒で気づく）、突き合わせのシグナルで
 * coordinatorに待ちのジョブを取り除いてもらう。行（DB）は呼び出し側が先に取り消しにしてある。
 * どちらも届かなくても取り消し自体は有効（coordinatorは5分ごとに突き合わせ、取り消した変換のジョブを片づける）
 *
 * @param mediaId 取り消した変換の実体のid
 */
export async function signalConvertCancel(mediaId: number): Promise<void> {
  const { redis } = signals();
  await redis
    .set(redisKeys.convertCancel(mediaId), '1', 'EX', CONVERT_CANCEL_TTL_SECONDS)
    .catch((error: unknown) => {
      console.error('変換を止める合図を置けなかった', error);
    });
  signalReconcile();
}

/**
 * 取り消した変換を待ちに戻したとき、前に置いた止めるシグナルを外す（積み直しはcoordinatorの突き合わせが行う）
 *
 * @param mediaId 待ちに戻した変換の実体のid
 */
export async function signalConvertRestart(mediaId: number): Promise<void> {
  const { redis } = signals();
  await redis.del(redisKeys.convertCancel(mediaId)).catch((error: unknown) => {
    console.error('変換を止める合図を外せなかった', error);
  });
  signalReconcile();
}

/**
 * CMスキップのロゴ作りをcoordinatorに頼む（候補の場面、解析、使用中のロゴのデータの置き直し）。coordinatorが
 * DBの行からencoderのジョブを組んで積む
 *
 * @param logoId ロゴのid
 * @param step 頼む段階
 * @param round 候補の場面を取り直す回（省略可）
 * @throws キューに積めなかったとき（画面は「頼めなかった」と伝える）
 */
export async function signalCmLogo(
  logoId: number,
  step: 'frames' | 'scan' | 'check' | 'publish' | 'recheck',
  round?: number,
): Promise<void> {
  const { queues } = signals();
  await queues.registry.add(
    'request-cm-logo',
    { kind: 'request-cm-logo', logoId, step, ...(round === undefined ? {} : { round }) },
    { jobId: `request-cm-${logoId}-${step}-${Date.now()}` },
  );
}

/**
 * ロゴ作りのジョブを止めるシグナルを置く・外す（encoderが2秒おきに見る）。新しく解析を始めるときは外す
 *
 * @param logoId ロゴのid
 * @param cancel `true`なら置く、`false`なら外す
 */
export async function signalCmLogoCancel(logoId: number, cancel: boolean): Promise<void> {
  const { redis } = signals();
  const key = redisKeys.cmLogoCancel(logoId);
  if (cancel) await redis.set(key, '1', 'EX', CM_LOGO_CANCEL_TTL_SECONDS);
  else await redis.del(key);
}

/**
 * 消したロゴの画像（場面、ロゴの絵、確かめのサムネイル）の片づけをcoordinatorに頼む。webは保存先を読み取り専用で
 * 持つので、ファイルを消すのはcoordinator。何を消すかはcoordinatorが保存先と`cm_logos`の行を見て決める（ここでは
 * パスもidも渡さない）。頼めなくても、coordinatorが突き合わせのたびに行のないディレクトリを片づける
 */
export async function signalCmLogoCleanup(): Promise<void> {
  const { queues } = signals();
  await queues.registry.add(
    'cleanup-cm-logos',
    { kind: 'cleanup-cm-logos' },
    { jobId: `cleanup-cm-logos-${Date.now()}` },
  );
}

/**
 * 消したロゴのデータをRedisから外す。外せなくても、encoderは使わない（sha256で照合する）
 *
 * @param logoId ロゴのid
 */
export async function forgetCmLogoData(logoId: number): Promise<void> {
  const { redis } = signals();
  await redis.del(redisKeys.cmLogoLgd(logoId)).catch(() => undefined);
}

/**
 * 解析・確かめが始まらずに待っている理由。
 * `logo`：ほかのロゴの解析・確かめが動いている（このMirune全体で1つずつ）、`urgent`：視聴のための変換が待っている、
 * `update`：更新のため止めている
 *
 * @see docs/design/cm-detection.md §4.7
 */
export type CmLogoBlocker =
  | { kind: 'logo'; logoId: number; step: 'logo-scan' | 'logo-check' }
  | { kind: 'urgent' }
  | { kind: 'update' };

/** ロゴ作りのジョブの状態 */
export interface CmLogoJobState {
  /** BullMQのジョブの状態 */
  state: string;
  /** 進み具合。まだなければnull */
  progress: CmLogoProgress | null;
  /** 始まらずに待っているときの理由。分からなければnull */
  blocker: CmLogoBlocker | null;
}

/** 始まらずに待っているジョブの状態 */
const CM_LOGO_WAITING_STATES = new Set(['waiting', 'delayed', 'prioritized', 'waiting-children']);

/**
 * ロゴ作りが始まらない理由を調べる
 *
 * @param logoId 待っているロゴのid
 * @returns 理由。分からなければnull
 */
async function cmLogoBlocker(logoId: number): Promise<CmLogoBlocker | null> {
  const { queues, redis } = signals();
  for (const job of await queues.cmLogo.getJobs(['active'])) {
    const { data } = job;
    if (data.logoId !== logoId && data.kind !== 'logo-frames') {
      return { kind: 'logo', logoId: data.logoId, step: data.kind };
    }
  }
  if ((await queues.convertUrgent.getJobCountByTypes('waiting', 'prioritized')) > 0) {
    return { kind: 'urgent' };
  }
  if ((await redis.exists(redisKeys.convertDrain)) > 0) return { kind: 'update' };
  return null;
}

/**
 * ロゴ作りのジョブの進み具合（BullMQの`job.progress`）と、待っている理由を読む
 *
 * @param logoId ロゴのid
 * @param kind ジョブの種類
 * @param attempt 何回目の試行か
 * @returns 状態。ジョブがなければnull
 */
export async function cmLogoProgress(
  logoId: number,
  kind: CmLogoJobKind,
  attempt: number,
): Promise<CmLogoJobState | null> {
  const { queues } = signals();
  // 場面の1枚は別のキュー（cm-logo-frame）。更新の前に積まれた分はcm-logoにある
  const id = jobIds.cmLogo(logoId, kind, attempt);
  const job =
    kind === 'logo-frames'
      ? ((await queues.cmLogoFrame.getJob(id)) ?? (await queues.cmLogo.getJob(id)))
      : await queues.cmLogo.getJob(id);
  if (job === undefined) return null;
  const progress = cmLogoProgressSchema.safeParse(job.progress);
  const state = await job.getState();
  const blocker =
    kind !== 'logo-frames' && CM_LOGO_WAITING_STATES.has(state)
      ? await cmLogoBlocker(logoId).catch(() => null)
      : null;
  return { state, progress: progress.success ? progress.data : null, blocker };
}

/**
 * 「処理の状況」のCMスキップの区画が読むキューとRedis（読むだけ。`cm-queue.ts`の`readCmQueueSnapshot`に渡す）
 *
 * @returns 読み取り用のキューとRedis
 */
export function cmQueueSources(): CmQueueSources {
  const { queues, redis } = signals();
  return {
    cmLogo: queues.cmLogo,
    cmDetect: queues.cmDetect,
    convertUrgent: queues.convertUrgent,
    convert: queues.convert,
    redis: {
      exists: (key) => redis.exists(key),
      get: (key) => redis.get(key),
    },
  };
}

/**
 * 「処理の状況」の字幕の取り出しの1行が読むキュー（読むだけ）
 *
 * @returns 字幕の取り出しのキュー
 */
export function captionQueueReader(): CaptionQueueReader {
  return signals().queues.captionExtract;
}

/** 番組の詳細の表示を待たせない、キューを見る時間の上限（ミリ秒。Redisが落ちていると、つながるまで返らないため） */
const CM_DETECT_STATE_TIMEOUT_MS = 500;

/**
 * 番組のCMの位置を調べるジョブが、いま動いているか（BullMQのジョブがactive）。番組の詳細の「CMの位置を調べています」に
 * 使う。キューを見られない・時間がかかるときはfalse（「順番を待っています」と出す）
 *
 * @param analysisId 解析のid
 * @param attempt 何回目の試行か
 * @returns 動いていれば`true`
 */
export async function cmDetectRunning(analysisId: number, attempt: number): Promise<boolean> {
  const { queues } = signals();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, CM_DETECT_STATE_TIMEOUT_MS);
  });
  const state = (async () => {
    const job = await queues.cmDetect.getJob(jobIds.cmDetect(analysisId, attempt));
    return job !== undefined && (await job.getState()) === 'active';
  })().catch(() => false);
  try {
    return await Promise.race([state, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `getProgramCmMark`（`cm-marks.ts`）に渡す形で、{@link cmDetectRunning}を呼ぶ
 *
 * @param pending 解析のidと試行の回数
 * @returns 動いていれば`true`
 */
export const cmDetectRunningOf = (pending: {
  analysisId: number;
  attempt: number;
}): Promise<boolean> => cmDetectRunning(pending.analysisId, pending.attempt);

/**
 * 有料の局を視聴できるかの確かめを頼む（設定の「契約を確認する」）
 *
 * @see docs/design/paid-channels-remote-card.md §2.3
 */
export async function signalChannelAccess(): Promise<void> {
  const { queues } = signals();
  await queues.channelAccess.add(
    'channel-access',
    { reason: 'manual' },
    { jobId: jobIds.channelAccess },
  );
}

/** 有料の局の最後の確かめの結果（coordinatorが書く。なければnull） */
export interface ChannelAccessSummary {
  /** 確かめを終えた時刻（UNIXミリ秒）。分からなければnull */
  at: number | null;
  /** 確かめが動いているか */
  running: boolean;
  /** 確かめた局の数 */
  checked: number;
  /** 視聴できない局の数 */
  none: number;
  /** 確かめられなかった局の数 */
  unavailable: number;
}

/**
 * 有料の局の最後の確かめの結果を読む
 *
 * @returns 結果。なければ、または読めなければnull
 */
export async function channelAccessSummary(): Promise<ChannelAccessSummary | null> {
  const raw = await webRedis()
    .get(redisKeys.channelAccessLast)
    .catch(() => null);
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value.running !== 'boolean') return null;
    const count = (v: unknown) => (typeof v === 'number' ? v : 0);
    return {
      at: typeof value.at === 'number' ? value.at : null,
      running: value.running,
      checked: count(value.checked),
      none: count(value.none),
      unavailable: count(value.unavailable),
    };
  } catch {
    return null;
  }
}

/**
 * 録画の書き出しのジョブを消す（失敗した番組の再実行で、同じIDで積み直すため）。消せなくても、coordinatorが
 * 突き合わせで失敗のジョブを片づけてから積み直す
 *
 * @param targetId 書き出し先の番号
 * @param mediaIds 実体の番号
 */
export async function removeExportJobs(
  targetId: number,
  mediaIds: readonly number[],
): Promise<void> {
  const { queues } = signals();
  for (const mediaId of mediaIds) {
    await queues.export.remove(jobIds.export(targetId, mediaId)).catch(() => undefined);
  }
}

/** 全録の書き込みの遅れの印を読む時間の上限（ミリ秒。Redisが落ちていても画面を待たせない） */
const HOLD_READ_TIMEOUT_MS = 1_000;

/**
 * 全録の書き込みが遅れていて、DR（放送画質）を残す処理と録画のバックアップを一時停止しているか
 * （coordinatorが`redisKeys.storeCopyHold`に印を置く）
 *
 * @returns 印があればtrue。読めなければfalse
 */
export async function storeCopyHeld(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, HOLD_READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      webRedis()
        .exists(redisKeys.storeCopyHold)
        .then((n) => n > 0)
        .catch(() => false),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

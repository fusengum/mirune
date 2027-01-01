/**
 * 通知の記録と送信（Discord Webhook）。
 *
 * 通知を出す側はすべて{@link raiseNotification}を通す：
 * dedupe_keyのクールダウン（Redis、30分）→ notificationsに記録 → notifyキューに積む。
 * 送るのはnotifyキューの処理（{@link sendNotification}）で、WebhookのURLは送るときに設定から読む。
 * 通知の失敗（Redis・Discordの不調）は呼び出し元に伝えない。通知が送れないことで他の処理を止めない。
 *
 * notifyキューのペイロードは`@mirune/shared/queue`の`notifyPayloadSchema`。ジョブを積むのは
 * {@link raiseNotification}（coordinator内の各処理から呼ぶ）。再試行はBullMQに任せ、再試行しても変わらない失敗
 * （Webhookの無効など）は{@link UnrecoverableError}にして止める。送信済み（sent_atあり、またはRedisの送った印あり）の通知は
 * 送り直さない。coordinatorの起動で、送っていない最近の通知を積み直す（{@link requeueUnsentNotifications}。
 * データベースの復元でキューを消したあとも、戻したデータベースの未送信の通知を送るため）。
 *
 * @see docs/design/skeleton.md §4.5
 * @module
 */
import { UnrecoverableError, Worker } from 'bullmq';
import { and, asc, eq, gte, isNull } from 'drizzle-orm';
import { notifications, readSetting } from '@mirune/shared/db';
import {
  NOTIFY_COOLDOWN_SECONDS,
  NOTIFY_REQUEUE_MAX_AGE_SECONDS,
  NOTIFY_SENT_MARK_TTL_SECONDS,
  type NotificationKind,
  notificationTitle,
} from '@mirune/shared/domain';
import {
  BULL_PREFIX,
  jobIds,
  notifyPayloadSchema,
  queueNames,
  redisKeys,
} from '@mirune/shared/queue';
import {
  DiscordError,
  type DiscordMessage,
  type DiscordSeverity,
  sendDiscordWebhook,
} from '../../adapters/discord';
import type { Deps } from './deps';

/** 通知の記録に使う依存 */
type NotifyDeps = Pick<Deps, 'db' | 'redis' | 'queues' | 'log'>;

/** 出す通知の内容 */
export interface NotificationInput {
  /** 通知の種類 */
  kind: NotificationKind;
  /** Discordに出す重大度 */
  severity: DiscordSeverity;
  /** 利用者に見せる本文 */
  message: string;
  /** 通知に付ける補足の値。省略すると空のオブジェクト */
  payload?: Record<string, unknown>;
  /** 同じキーの通知は30分に1回だけ出す */
  dedupeKey: string;
  /** trueなら、同じキーの通知が一度でも記録されていれば二度と出さない（番組ごとの警告など） */
  once?: boolean;
}

/** {@link raiseNotification}の結果。キューに積んだ、クールダウン中、記録済みで出さない、積めなかった */
export type RaiseResult = 'queued' | 'cooldown' | 'duplicate' | 'failed';

/**
 * 通知を記録し、notifyキューに積む。クールダウンまたは記録済みなら何もしない。失敗しても例外にしない。
 *
 * @param deps DB、Redis、キュー、ロガー
 * @param input 出す通知の内容
 * @returns 積んだら`queued`、クールダウン中なら`cooldown`、`once`で記録済みなら`duplicate`、失敗なら`failed`
 */
export async function raiseNotification(
  deps: NotifyDeps,
  input: NotificationInput,
): Promise<RaiseResult> {
  const { db, redis, queues, log } = deps;
  try {
    if (input.once === true) {
      const [seen] = await db
        .select({ id: notifications.id })
        .from(notifications)
        .where(eq(notifications.dedupeKey, input.dedupeKey))
        .limit(1);
      if (seen !== undefined) return 'duplicate';
    }

    const cooldownKey = redisKeys.notifyCooldown(input.dedupeKey);
    const claimed = await redis.set(cooldownKey, '1', 'EX', NOTIFY_COOLDOWN_SECONDS, 'NX');
    if (claimed !== 'OK') return 'cooldown';

    try {
      const [row] = await db
        .insert(notifications)
        .values({
          kind: input.kind,
          severity: input.severity,
          message: input.message,
          payload: input.payload ?? {},
          dedupeKey: input.dedupeKey,
        })
        .returning({ id: notifications.id });
      if (row === undefined) throw new Error('通知の行を作れなかった');
      await queues.notify.add(
        'notify',
        { notificationId: row.id },
        { jobId: jobIds.notify(row.id) },
      );
    } catch (error) {
      // 積めなかったときはクールダウンのキーを消し、次の機会に出し直せるようにする
      await redis.del(cooldownKey).catch(() => undefined);
      throw error;
    }
    return 'queued';
  } catch (error) {
    log.error({ err: error, kind: input.kind, dedupeKey: input.dedupeKey }, '通知を積めなかった');
    return 'failed';
  }
}

/** {@link sendNotification}の結果。送った、送信済み、Webhook未設定、行がない */
export type SendResult = 'sent' | 'already_sent' | 'no_webhook' | 'missing';
/** 通知をWebhookのURLに送る関数（試験で差し替える） */
export type Sender = (url: string, message: DiscordMessage) => Promise<void>;

/**
 * notificationsの1行をDiscordに送る。Webhookが未設定なら送らず、記録だけにする（sent_atはnullのまま）。
 * 送れなければ例外（BullMQが再試行する）。再試行しても変わらない失敗はUnrecoverableErrorにする。
 *
 * 送ったらRedisに送った印（dedupe_keyと記録の時刻で引く）を置き、印がある行は送らずに`sent_at`を補う。
 * データベースを復元すると`sent_at`が失われるため、復元のあとに積み直した通知を二重に送らないための照合である。
 *
 * @param deps DB、Redis、ロガー、現在時刻
 * @param notificationId 送る通知（notificationsの行）のID
 * @param send 送る関数。既定はDiscordのWebhook
 * @returns 結果。送ったら`sent`、すでに送っていたら`already_sent`、Webhookが未設定なら`no_webhook`、行がなければ`missing`
 * @throws {UnrecoverableError} 再試行しても変わらない送信の失敗のとき
 */
export async function sendNotification(
  deps: Pick<Deps, 'db' | 'redis' | 'log' | 'now'>,
  notificationId: number,
  send: Sender = sendDiscordWebhook,
): Promise<SendResult> {
  const { db, redis, log, now } = deps;
  const [row] = await db.select().from(notifications).where(eq(notifications.id, notificationId));
  if (row === undefined) return 'missing';
  if (row.sentAt !== null) return 'already_sent';

  const sentKey = redisKeys.notifySent(row.dedupeKey, row.createdAt.getTime());
  if ((await redis.exists(sentKey)) === 1) {
    await db
      .update(notifications)
      .set({ sentAt: now() })
      .where(eq(notifications.id, notificationId));
    log.info({ notificationId, kind: row.kind }, '送った印があるので、送り直さずに送信済みにした');
    return 'already_sent';
  }

  const url = await readSetting(db, 'notify.discord_webhook_url');
  if (url === null) {
    log.info({ notificationId, kind: row.kind }, 'Webhookが未設定なので、送らずに記録だけにした');
    return 'no_webhook';
  }

  try {
    await send(url, {
      title: notificationTitle(row.kind),
      description: row.message,
      severity: row.severity,
      at: row.createdAt,
    });
  } catch (error) {
    if (error instanceof DiscordError && error.options.permanent === true) {
      throw new UnrecoverableError(error.message);
    }
    throw error;
  }
  // 印は先に置く。印を置けずに例外になると再試行で二重に送るため、印の失敗はログのみにする
  await redis.set(sentKey, '1', 'EX', NOTIFY_SENT_MARK_TTL_SECONDS).catch((error: unknown) => {
    log.warn({ err: error, notificationId }, '送った印を置けなかった');
  });
  await db.update(notifications).set({ sentAt: now() }).where(eq(notifications.id, notificationId));
  log.info({ notificationId, kind: row.kind }, '通知を送った');
  return 'sent';
}

/** 起動のときに積み直す通知の上限（件）。異常が続いて未送信がたまっていても、起動を遅くしない */
const REQUEUE_LIMIT = 500;

/**
 * 送っていない最近の通知（`sent_at`がnullで、記録から{@link NOTIFY_REQUEUE_MAX_AGE_SECONDS}以内）を、notifyキューに積み直す。
 *
 * coordinatorの起動で呼ぶ。データベースの復元はnotifyキューを消すため、戻したデータベースにある未送信の通知は、
 * これで送られる。ジョブIDは行の番号から決まるので、キューに残っている（待ち・実行中・失敗の記録が残る）通知は
 * BullMQが重ねて積まない。送ったかどうかは送るときにRedisの印で照合する（{@link sendNotification}）。
 * Webhookが未設定の間の通知も対象になるが、送るときに未設定なら記録だけのままである。
 *
 * @param deps DB、キュー、ロガー、現在時刻
 * @returns 積み直しを依頼した件数（すでにキューにあって積まれなかった分も含む）
 */
export async function requeueUnsentNotifications(
  deps: Pick<Deps, 'db' | 'queues' | 'log' | 'now'>,
): Promise<number> {
  const { db, queues, log, now } = deps;
  const since = new Date(now().getTime() - NOTIFY_REQUEUE_MAX_AGE_SECONDS * 1000);
  const unsent = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(isNull(notifications.sentAt), gte(notifications.createdAt, since)))
    .orderBy(asc(notifications.id))
    .limit(REQUEUE_LIMIT);
  if (unsent.length === 0) return 0;
  await queues.notify.addBulk(
    unsent.map((row) => ({
      name: 'notify',
      data: { notificationId: row.id },
      opts: { jobId: jobIds.notify(row.id) },
    })),
  );
  log.info({ count: unsent.length }, '送っていない通知を積み直した');
  return unsent.length;
}

/**
 * notifyキューの処理を始める。同時に1件ずつ（Discordの送りすぎを避ける）。
 *
 * @param deps coordinatorの依存
 * @param send 送る関数。既定はDiscordのWebhook
 * @returns 起動したWorker
 */
export function startNotifyWorker(deps: Deps, send: Sender = sendDiscordWebhook): Worker {
  return new Worker(
    queueNames.notify,
    async (job) => {
      const { notificationId } = notifyPayloadSchema.parse(job.data);
      return sendNotification(deps, notificationId, send);
    },
    { connection: deps.redis, prefix: BULL_PREFIX, concurrency: 1 },
  );
}

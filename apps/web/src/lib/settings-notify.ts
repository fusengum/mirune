/**
 * 通知の設定（DiscordのWebhook）の読み書きと、テスト通知の作成。
 *
 * WebhookのURLは読み出しでも応答でも返さない（設定済みかどうかのみ）。`notifications`に記録の行を作るが、
 * 送るのはworker（notifyキュー）。
 *
 * @module
 */
import { desc } from 'drizzle-orm';
import { z } from 'zod';
import { type Database, notifications, readSetting, writeSetting } from '@mirune/shared/db';
import { isDiscordWebhookUrl, notificationTitle } from '@mirune/shared/domain';

/** 通知の設定 */
export interface NotifySettings {
  /** Webhookを設定済みか */
  configured: boolean;
  /** ドロップとエラーの通知の基準（1分あたりの件数） */
  signalErrorPerMinute: number;
  /** 直近の通知（新しい順に10件） */
  recent: { id: number; title: string; message: string; at: Date; sent: boolean }[];
}

/**
 * 通知の設定と、直近の通知を読む。
 *
 * @param db - DBの接続
 * @returns 通知の設定
 */
export async function loadNotifySettings(db: Database): Promise<NotifySettings> {
  const [url, perMinute, rows] = await Promise.all([
    readSetting(db, 'notify.discord_webhook_url'),
    readSetting(db, 'notify.signal_error_per_minute'),
    db.select().from(notifications).orderBy(desc(notifications.id)).limit(10),
  ]);
  return {
    configured: url !== null,
    signalErrorPerMinute: perMinute,
    recent: rows.map((r) => ({
      id: r.id,
      title: notificationTitle(r.kind),
      message: r.message,
      at: r.createdAt,
      sent: r.sentAt !== null,
    })),
  };
}

/** 通知の設定の保存の入力のスキーマ */
export const notifySaveSchema = z.object({
  /** nullなら外す */
  webhookUrl: z.string().trim().min(1).nullable(),
  signalErrorPerMinute: z.number().positive().optional(),
});
export type NotifySave = z.infer<typeof notifySaveSchema>;

/** 通知の設定の保存の結果 */
export type NotifySaveResult =
  { ok: true; configured: boolean } | { ok: false; error: 'invalid_url' };

/**
 * 通知の設定を保存する。
 *
 * @param db - DBの接続
 * @param input - 保存する設定
 * @returns 保存の結果。WebhookのURLがDiscordのものでなければ`invalid_url`
 */
export async function saveNotifySettings(
  db: Database,
  input: NotifySave,
): Promise<NotifySaveResult> {
  if (input.webhookUrl !== null && !isDiscordWebhookUrl(input.webhookUrl)) {
    return { ok: false, error: 'invalid_url' };
  }
  await writeSetting(db, 'notify.discord_webhook_url', input.webhookUrl);
  if (input.signalErrorPerMinute !== undefined) {
    await writeSetting(db, 'notify.signal_error_per_minute', input.signalErrorPerMinute);
  }
  return { ok: true, configured: input.webhookUrl !== null };
}

/** テスト通知の本文 */
export const TEST_NOTIFICATION_MESSAGE =
  'テスト通知です。この通知をDiscordで受信できていれば、通知の設定は正しく行われています。';

/**
 * テスト通知：記録の行を作り、送るのはworker（notifyキュー）。Webhookが未設定なら作らない。
 * 行のIDを返す（画面は送信済みになったかを一覧で確かめる）
 *
 * @param db - DBの接続
 * @param now - 現在の時刻。重複を避けるキーに使う
 * @returns 作った行のID。Webhookが未設定なら`no_webhook`
 * @throws 行を作れなかったとき
 */
export async function createTestNotification(
  db: Database,
  now: Date = new Date(),
): Promise<{ id: number } | { error: 'no_webhook' }> {
  const url = await readSetting(db, 'notify.discord_webhook_url');
  if (url === null) return { error: 'no_webhook' };
  const [row] = await db
    .insert(notifications)
    .values({
      kind: 'test',
      severity: 'info',
      message: TEST_NOTIFICATION_MESSAGE,
      dedupeKey: `test:${now.getTime()}`,
    })
    .returning({ id: notifications.id });
  if (row === undefined) throw new Error('通知の行を作れなかった');
  return { id: row.id };
}

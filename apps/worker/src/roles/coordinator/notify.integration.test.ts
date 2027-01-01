import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { keeps, notifications, programMedia, users, writeSetting } from '@mirune/shared/db';
import { NOTIFY_COOLDOWN_SECONDS, NOTIFY_REQUEUE_MAX_AGE_SECONDS } from '@mirune/shared/domain';
import { jobIds, redisKeys } from '@mirune/shared/queue';
import { MockMirakc } from '../../testing/mock-mirakc';
import { DAY, GB, type World, startWorld } from '../../testing/world';
import { type Coordinator, createCoordinator } from './coordinator';
import {
  raiseNotification,
  requeueUnsentNotifications,
  sendNotification,
  startNotifyWorker,
} from './notify';

/*
 * 通知の結合テスト：dedupe_keyとクールダウン、Webhookがないときの記録だけ、送れなかったときの再試行、
 * URLをログに出さないこと。DiscordはローカルのHTTPサーバーで受ける。
 */

const SECRET = 'very-secret-webhook-token';

let world: World;
let discord: Server | undefined;
let received: { url: string | undefined; body: Record<string, unknown> }[] = [];
let respondWith: number[] = [];

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  received = [];
  respondWith = [];
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (discord === undefined) resolve();
    else
      discord.close(() => {
        resolve();
      });
    discord?.closeAllConnections();
  });
  discord = undefined;
});

/** Discordの代わり。応答の状態はrespondWithの先頭から順に使い、なくなったら204 */
async function startDiscord(): Promise<string> {
  discord = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => {
      text += chunk.toString();
    });
    request.on('end', () => {
      received.push({
        url: request.url,
        body: JSON.parse(text || '{}') as Record<string, unknown>,
      });
      response.writeHead(respondWith.shift() ?? 204);
      response.end();
    });
  });
  await new Promise<void>((resolve) => discord?.listen(0, '127.0.0.1', resolve));
  const { port } = discord.address() as AddressInfo;
  return `http://127.0.0.1:${port}/api/webhooks/123/${SECRET}`;
}

const rows = () => world.db.select().from(notifications).orderBy(notifications.id);
const input = (dedupeKey: string, extra: Record<string, unknown> = {}) => ({
  kind: 'convert_failed' as const,
  severity: 'error' as const,
  message: '「テスト番組」の変換に失敗した',
  dedupeKey,
  ...extra,
});
const until = async <T>(check: () => Promise<T | undefined | false>, what: string): Promise<T> => {
  const limit = Date.now() + 15_000;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > limit) throw new Error(`待っても起きなかった：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

describe('raiseNotification：dedupe_keyと30分のクールダウン', () => {
  it('最初の通知は記録してnotifyキューに積む。同じdedupe_keyは30分は出さない', async () => {
    expect(await raiseNotification(world.deps(), input('a'))).toBe('queued');
    expect(await raiseNotification(world.deps(), input('a'))).toBe('cooldown');
    expect(await raiseNotification(world.deps(), input('a'))).toBe('cooldown');

    const recorded = await rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ kind: 'convert_failed', dedupeKey: 'a', sentAt: null });
    expect(await world.queues.notify.count()).toBe(1);
    // クールダウンは30分
    expect(await world.redis.ttl(redisKeys.notifyCooldown('a'))).toBeGreaterThan(
      NOTIFY_COOLDOWN_SECONDS - 5,
    );
  });

  it('別のdedupe_keyは別の通知。クールダウンが明ければ、同じ鍵も出す', async () => {
    expect(await raiseNotification(world.deps(), input('a'))).toBe('queued');
    expect(await raiseNotification(world.deps(), input('b'))).toBe('queued');
    await world.redis.del(redisKeys.notifyCooldown('a'));
    expect(await raiseNotification(world.deps(), input('a'))).toBe('queued');
    expect(await rows()).toHaveLength(3);
  });

  it('onceは、記録が一度でもあればクールダウンが明けても出さない', async () => {
    expect(await raiseNotification(world.deps(), input('x', { once: true }))).toBe('queued');
    await world.redis.flushdb();
    expect(await raiseNotification(world.deps(), input('x', { once: true }))).toBe('duplicate');
    expect(await rows()).toHaveLength(1);
  });

  it('RedisやDBの不調は呼び出し元に伝えない（failedを返し、例外にしない）', async () => {
    const broken = world.deps({
      db: new Proxy(world.db, {
        get: () => () => {
          throw new Error('DBが落ちている');
        },
      }),
    });
    expect(await raiseNotification(broken, input('c'))).toBe('failed');
    // 積めなかったので、鍵は手放されて次の機会に出し直せる
    expect(await world.redis.exists(redisKeys.notifyCooldown('c'))).toBe(0);
  });
});

describe('sendNotification', () => {
  it('Webhookが未設定なら、送らずに記録だけにする（sent_atはnullのまま）', async () => {
    await raiseNotification(world.deps(), input('a'));
    const [row] = await rows();
    expect(await sendNotification(world.deps(), row?.id ?? 0)).toBe('no_webhook');
    expect((await rows())[0]?.sentAt).toBeNull();
    expect(received).toHaveLength(0);
  });

  it('設定したWebhookに、見出しと本文を送り、sent_atを入れる。2回目は送らない', async () => {
    await writeSetting(world.db, 'notify.discord_webhook_url', await startDiscord());
    await raiseNotification(world.deps(), input('a'));
    const [row] = await rows();

    expect(await sendNotification(world.deps(), row?.id ?? 0)).toBe('sent');
    expect(await sendNotification(world.deps(), row?.id ?? 0)).toBe('already_sent');

    expect(received).toHaveLength(1);
    expect(received[0]?.url).toBe(`/api/webhooks/123/${SECRET}`);
    const embed = (received[0]?.body.embeds as { title: string; description: string }[])[0];
    expect(embed).toMatchObject({
      title: '変換に失敗しました',
      description: '「テスト番組」の変換に失敗した',
    });
    expect(received[0]?.body.allowed_mentions).toEqual({ parse: [] });
    expect((await rows())[0]?.sentAt).not.toBeNull();
  });

  it('送れなかったら例外（再試行される）で、sent_atは入らない。ログにURLを出さない', async () => {
    await writeSetting(world.db, 'notify.discord_webhook_url', await startDiscord());
    respondWith = [500];
    await raiseNotification(world.deps(), input('a'));
    const [row] = await rows();
    await expect(sendNotification(world.deps(), row?.id ?? 0)).rejects.toThrow(/500/);
    expect((await rows())[0]?.sentAt).toBeNull();
    // 次の試行では送れる
    expect(await sendNotification(world.deps(), row?.id ?? 0)).toBe('sent');
    expect(world.logs.join('\n')).not.toContain(SECRET);
  });

  it('Webhookが消されていた（404）ら、再試行しても変わらないので諦める', async () => {
    await writeSetting(world.db, 'notify.discord_webhook_url', await startDiscord());
    respondWith = [404];
    await raiseNotification(world.deps(), input('a'));
    const [row] = await rows();
    await expect(sendNotification(world.deps(), row?.id ?? 0)).rejects.toMatchObject({
      name: 'UnrecoverableError',
    });
  });
});

describe('送っていない通知の積み直し（データベースの復元のあと。docs/design/release-update.md §8.2）', () => {
  /** 復元と同じく、notifyキューの中身を消す（行とRedisのほかのキーは残す） */
  const wipeQueue = () => world.queues.notify.obliterate({ force: true });

  it('未送信で最近の通知のみを積み直す。送信済みと、範囲より古いものは積まない', async () => {
    const [recent, sent, old] = await world.db
      .insert(notifications)
      .values([
        { kind: 'convert_failed', severity: 'error', message: '最近', dedupeKey: 'recent' },
        {
          kind: 'convert_failed',
          severity: 'error',
          message: '送信済み',
          dedupeKey: 'sent',
          sentAt: new Date(),
        },
        {
          kind: 'convert_failed',
          severity: 'error',
          message: '古い',
          dedupeKey: 'old',
          createdAt: new Date(Date.now() - (NOTIFY_REQUEUE_MAX_AGE_SECONDS + 60) * 1000),
        },
      ])
      .returning({ id: notifications.id });
    expect(await requeueUnsentNotifications(world.deps())).toBe(1);
    const ids = (await world.queues.notify.getJobs(['waiting', 'delayed', 'prioritized'])).map(
      (job) => job.id,
    );
    expect(ids).toEqual([jobIds.notify(recent?.id ?? 0)]);
    expect(ids).not.toContain(jobIds.notify(sent?.id ?? 0));
    expect(ids).not.toContain(jobIds.notify(old?.id ?? 0));

    // もう一度呼んでも、同じジョブIDは重ねて積まれない
    await requeueUnsentNotifications(world.deps());
    expect(await world.queues.notify.count()).toBe(1);
  });

  it('復元で送った記録（sent_at）が失われても、送った印があれば送り直さない', async () => {
    await writeSetting(world.db, 'notify.discord_webhook_url', await startDiscord());
    await raiseNotification(world.deps(), input('a'));
    const [row] = await rows();
    expect(await sendNotification(world.deps(), row?.id ?? 0)).toBe('sent');
    expect(received).toHaveLength(1);

    // 復元：送る前のバックアップに戻ったので、sent_atはnull。キューは消えている
    await world.db.update(notifications).set({ sentAt: null });
    await wipeQueue();

    const worker = startNotifyWorker(world.deps());
    worker.on('error', () => undefined);
    try {
      expect(await requeueUnsentNotifications(world.deps())).toBe(1);
      await until(async () => (await rows())[0]?.sentAt ?? undefined, '送信済みの補完');
      expect(received).toHaveLength(1);
    } finally {
      await worker.close();
    }
  }, 60_000);

  it('送っていなかった通知は、積み直したあとに1回だけ送る', async () => {
    await writeSetting(world.db, 'notify.discord_webhook_url', await startDiscord());
    await raiseNotification(world.deps(), input('a'));
    await wipeQueue();

    const worker = startNotifyWorker(world.deps());
    worker.on('error', () => undefined);
    try {
      await requeueUnsentNotifications(world.deps());
      await requeueUnsentNotifications(world.deps());
      await until(async () => (await rows())[0]?.sentAt ?? undefined, '送信');
      expect(received).toHaveLength(1);
    } finally {
      await worker.close();
    }
  }, 60_000);
});

describe('notifyキューの処理', () => {
  it('失敗したら再試行し、送れたらsent_atを入れる。ほかの通知は止まらない', async () => {
    await writeSetting(world.db, 'notify.discord_webhook_url', await startDiscord());
    respondWith = [503];
    const worker = startNotifyWorker(world.deps());
    worker.on('error', () => undefined);
    try {
      await raiseNotification(world.deps(), input('a'));
      await raiseNotification(world.deps(), input('b'));
      // 1件目は503で失敗し、再試行を待つ（本番では30秒後）。2件目はその間に送れる
      await until(
        () => Promise.resolve(received.length >= 2 ? true : undefined),
        '2件の送信の試み',
      );
      await until(
        async () => (await rows()).find((r) => r.dedupeKey === 'b' && r.sentAt !== null),
        '2件目の送信',
      );
      expect((await rows()).find((r) => r.dedupeKey === 'a')?.sentAt).toBeNull();
    } finally {
      await worker.close();
    }
  }, 60_000);
});

describe('coordinatorを通した自動削除と通知', () => {
  const mock = new MockMirakc();
  let coordinator: Coordinator | undefined;

  afterEach(async () => {
    await coordinator?.stop();
    coordinator = undefined;
  });
  afterAll(async () => {
    await mock.stop();
  });

  it('retentionキューのジョブで期限切れを消し、空き容量の通知がDiscordに届く', async () => {
    const webhook = await startDiscord();
    await writeSetting(world.db, 'notify.discord_webhook_url', webhook);
    const old = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    const kept = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    await world.db.insert(users).values({ login: 'tomo@example.com', displayName: 'Tomo' });
    await world.db.insert(keeps).values({ programId: kept.programId });

    const mirakcUrl = await mock.start();
    coordinator = createCoordinator({
      databaseUrl: world.databaseUrl,
      redisUrl: world.redisUrl,
      mirakcABaseUrl: mirakcUrl,
      workerName: 'test',
      log: pino({ level: 'silent' }),
      archiveRoot: world.archiveRoot,
      timings: {
        reconcileIntervalMs: 3_600_000,
        epgIntervalMs: 3_600_000,
        retentionIntervalMs: 3_600_000,
        maintenanceTime: '04:00',
        lockTtlMs: 3_000,
      },
      // 空きは1GB / 100GB（しきい値の5% を下回る）
      retention: {
        measure: () =>
          Promise.resolve({
            capacity: { freeBytes: 1 * GB, totalBytes: 100 * GB },
            source: 'filesystem',
          }),
      },
    });
    await coordinator.whenActive();
    await world.queues.retention.add('retention', { mode: 'maintenance' });

    await until(async () => {
      const [media] = await world.db
        .select()
        .from(programMedia)
        .where(eq(programMedia.id, old.mediaId));
      return media?.status === 'expired' ? true : undefined;
    }, '期限切れの削除');
    const [keptRow] = await world.db
      .select()
      .from(programMedia)
      .where(eq(programMedia.id, kept.mediaId));
    expect(keptRow?.status).toBe('ready');

    // 空き容量の通知がnotifyキュー経由でDiscordに届き、sent_atが入る
    await until(() => Promise.resolve(received.length >= 1 ? true : undefined), 'Discordへの送信');
    const titles = received.flatMap((r) =>
      (r.body.embeds as { title: string }[]).map((e) => e.title),
    );
    expect(titles).toContain('空き容量が少なくなりました');
    await until(
      async () => (await rows()).find((r) => r.kind === 'low_space' && r.sentAt !== null),
      '送信済みの記録',
    );
  }, 60_000);
});

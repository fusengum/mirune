/**
 * 変換ワーカーの登録（`workers`テーブル）。
 *
 * coordinatorが起動のたびに自分のマシンの行をupsertし、healthの確認のたびに心拍を書く。
 * 設定画面はこのテーブルを編集し、encoderにはRedisのhashで渡す（worker-settings）。
 * 別のマシンのworker（配置パターン5）が自分で登録する仕組みはない。
 * 触れるのは、DBの`workers`・`jobs`と、Redisの`redisKeys.workerSettings`など、ワーカー名ごとのキー。
 *
 * @see docs/design/settings.md §5
 * @module
 */
import { and, eq, inArray, lt, ne, or, isNull } from 'drizzle-orm';
import { jobs, workers } from '@mirune/shared/db';
import { type WorkerSettings, serializeWorkerSettings } from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import type { Deps } from './deps';

/** 起動するワーカー自身の情報 */
export interface WorkerIdentity {
  /** ワーカーの名前（`workers.name`。MIRUNE_WORKER_NAME） */
  name: string;
  /** このマシンで動かす役割 */
  roles: readonly string[];
  /** このワーカーのMiruneのバージョン（イメージのMIRUNE_VERSION）。分からなければ省く */
  version?: string;
  /** 変換に使うツールのある種類。nvidia／intel／amd／cpu */
  flavor: 'nvidia' | 'intel' | 'amd' | 'cpu';
  /** 環境変数の同時実行数。行を初めて作るときの初期値にする（以後は設定画面の値が正） */
  concurrency: number;
  /**
   * このマシンでできるジョブ（workers.capabilities）。`cm`はCMの位置を調べるツールが揃っていること
   * （docs/design/cm-detection.md §4.5）、`encoders`は使えるエンコーダーの一覧（docs/design/encoders.md §5.1）。起動のたびに書き直す。未指定なら空
   */
  capabilities?: Record<string, unknown>;
}

/**
 * DockerのコンテナID（12桁の16進数）に見える名前かを判定する。作り直すたびに変わるので、同じマシンの古い行とみなす。
 *
 * @param name ワーカーの名前
 * @returns コンテナIDに見えれば`true`
 */
export const looksLikeContainerId = (name: string): boolean => /^[0-9a-f]{12}$/.test(name);

/** これより心拍が古い行は止まっているとみなす（設定画面の判定と同じ5分） */
const STALE_AFTER_MS = 5 * 60_000;

/**
 * 行を作ったばかりで、まだ古い行の設定を引き継いでいない名前と、行を作った時刻。作り直しの直後は古い行の心拍が
 * まだ新しく、起動時にはまとめられないので、心拍のたびにまとめ直し、そのときに引き継ぐ。
 * 古い行が止まっていると分かるだけの時間（しきい値の2倍）が過ぎたら、引き継ぐものはないとみなす。
 */
const pendingSettingsTake = new Map<string, Date>();

/**
 * 起動時：自分の行を作る（あればroles・flavor・version・capabilities・心拍だけ更新し、設定の列は触らない）。そのあと設定をRedisにコピーする。
 * 名前はMIRUNE_WORKER_NAME（作り直しても変わらない値）。コンテナのホスト名（コンテナID）が名前になっていると、
 * 作り直すたびに別のワーカーとして行が増えるので、そう見える止まっている行はこの行にまとめる（adoptStaleWorkers）。
 *
 * @param deps coordinatorの依存
 * @param identity 起動するワーカー自身の情報
 */
export async function registerWorker(deps: Deps, identity: WorkerIdentity): Promise<void> {
  const { db, now } = deps;
  const [existing] = await db
    .select({ id: workers.id })
    .from(workers)
    .where(eq(workers.name, identity.name));
  const inserted = await db
    .insert(workers)
    .values({
      name: identity.name,
      roles: [...identity.roles],
      flavor: identity.flavor,
      version: identity.version ?? null,
      encodeBackend: identity.flavor === 'nvidia' ? 'nvenc' : 'auto',
      streamBackend: 'auto',
      concurrency: identity.concurrency,
      capabilities: identity.capabilities ?? {},
      status: 'online',
      lastHeartbeatAt: now(),
    })
    .onConflictDoUpdate({
      target: workers.name,
      set: {
        roles: [...identity.roles],
        flavor: identity.flavor,
        version: identity.version ?? null,
        capabilities: identity.capabilities ?? {},
        status: 'online',
        lastHeartbeatAt: now(),
      },
    })
    .returning({ id: workers.id });
  const row = inserted[0];
  if (row !== undefined) {
    // 行を初めて作ったときだけ、古い行の設定を引き継ぐ（2回目以降は利用者の設定が正）
    if (existing === undefined) pendingSettingsTake.set(identity.name, now());
    else pendingSettingsTake.delete(identity.name);
    await adoptPendingWorkers(deps, row.id, identity.name);
  }
  await publishWorkerSettings(deps, identity.name);
}

/** 古い行をまとめた結果 */
export interface AdoptSummary {
  /** まとめて消した古い行のID */
  adoptedIds: number[];
  /** 古い行から設定（エンコーダー、同時実行数、時間帯、表示名）を引き継いだ */
  settingsTaken: boolean;
  /** 付け替えたジョブの履歴の数 */
  jobsMoved: number;
}

/**
 * コンテナIDに見える名前で、止まっている（心拍が古い、またはない）ほかの行を、この行にまとめる。
 * ジョブの履歴（jobs.worker_id）はこの行に付け替えてから古い行を消す。
 * この行を作ったばかり（takeSettings）なら、最後に動いていた古い行の設定を引き継ぐ（利用者の設定を失わない）。
 *
 * @param deps DB、現在時刻、ログ、Redis
 * @param self まとめ先の行（IDと名前）と、古い行の設定を引き継ぐか
 * @returns まとめた古い行のID、設定を引き継いだか、付け替えたジョブの履歴の数
 */
export async function adoptStaleWorkers(
  deps: Pick<Deps, 'db' | 'now' | 'log' | 'redis'>,
  self: { id: number; name: string; takeSettings: boolean },
): Promise<AdoptSummary> {
  const { db, now } = deps;
  const staleBefore = new Date(now().getTime() - STALE_AFTER_MS);
  const candidates = await db
    .select()
    .from(workers)
    .where(
      and(
        ne(workers.id, self.id),
        or(isNull(workers.lastHeartbeatAt), lt(workers.lastHeartbeatAt, staleBefore)),
      ),
    );
  const stale = candidates
    .filter((w) => looksLikeContainerId(w.name))
    .sort((a, b) => (b.lastHeartbeatAt?.getTime() ?? 0) - (a.lastHeartbeatAt?.getTime() ?? 0));
  if (stale.length === 0) return { adoptedIds: [], settingsTaken: false, jobsMoved: 0 };

  const latest = stale[0];
  let settingsTaken = false;
  const ids = stale.map((w) => w.id);
  const jobsMoved = await db.transaction(async (tx) => {
    if (self.takeSettings && latest !== undefined) {
      await tx
        .update(workers)
        .set({
          encodeBackend: latest.encodeBackend,
          streamBackend: latest.streamBackend,
          softwareFallback: latest.softwareFallback,
          concurrency: latest.concurrency,
          cmDetectConcurrency: latest.cmDetectConcurrency,
          encodeWindowStart: latest.encodeWindowStart,
          encodeWindowEnd: latest.encodeWindowEnd,
          displayName: latest.displayName,
          measuredFps: latest.measuredFps,
        })
        .where(eq(workers.id, self.id));
      settingsTaken = true;
    }
    const moved = await tx
      .update(jobs)
      .set({ workerId: self.id })
      .where(inArray(jobs.workerId, ids))
      .returning({ id: jobs.id });
    await tx.delete(workers).where(inArray(workers.id, ids));
    return moved.length;
  });
  deps.log.info(
    { adopted: stale.map((w) => w.name), settingsTaken, jobsMoved, name: self.name },
    '作り直しで増えた古いワーカーの行をまとめた',
  );
  // 古い名前のRedisのキー（設定のhash、視聴の本数、更新のシグナルへの対応のマーカー）も残さない。消せなくても、
  // どれも読む側がいない（期限つきのものは自然に消える）ので、まとめた結果は取り消さない
  try {
    const keys = stale.flatMap((w) => redisKeys.workerKeys(w.name));
    if (keys.length > 0) await deps.redis.del(...keys);
  } catch (error: unknown) {
    deps.log.warn({ err: error }, '古いワーカーの名前のRedisのキーを消せなかった');
  }
  return { adoptedIds: ids, settingsTaken, jobsMoved };
}

/**
 * DBの行をencoderが読むRedisのhashにコピーする（webが設定を変えたときも同じ関数でコピーする）。
 *
 * @param deps DBとRedis
 * @param name ワーカーの名前
 * @returns コピーした設定。行がなければ`null`
 */
export async function publishWorkerSettings(
  deps: Pick<Deps, 'db' | 'redis'>,
  name: string,
): Promise<WorkerSettings | null> {
  const [row] = await deps.db.select().from(workers).where(eq(workers.name, name));
  if (row === undefined) return null;
  const settings: WorkerSettings = {
    encodeBackend: row.encodeBackend,
    streamBackend: row.streamBackend,
    concurrency: row.concurrency,
    windowStart: row.encodeWindowStart,
    windowEnd: row.encodeWindowEnd,
    cmDetectConcurrency: row.cmDetectConcurrency,
    softwareFallback: row.softwareFallback,
  };
  await deps.redis.hset(redisKeys.workerSettings(name), serializeWorkerSettings(settings));
  return settings;
}

/**
 * 心拍を書く（healthの確認のたび）。行がなければ何もしない。
 * 作り直しで止まった古い行は、心拍が古くなってからでないとまとめられないので、ここでもまとめる。
 *
 * @param deps DB、現在時刻、ログ、Redis
 * @param name ワーカーの名前
 */
export async function heartbeat(
  deps: Pick<Deps, 'db' | 'now' | 'log' | 'redis'>,
  name: string,
): Promise<void> {
  const updated = await deps.db
    .update(workers)
    .set({ status: 'online', lastHeartbeatAt: deps.now() })
    .where(eq(workers.name, name))
    .returning({ id: workers.id });
  const row = updated[0];
  if (row !== undefined) await adoptPendingWorkers(deps, row.id, name);
}

/**
 * 古い行をまとめる。設定を引き継ぐのは、行を作ったあと最初にまとめたときのみ。失敗は警告のログに残すだけで、例外にしない。
 *
 * @param deps DB、現在時刻、ログ、Redis
 * @param id まとめ先の行のID
 * @param name まとめ先のワーカーの名前
 */
async function adoptPendingWorkers(
  deps: Pick<Deps, 'db' | 'now' | 'log' | 'redis'>,
  id: number,
  name: string,
): Promise<void> {
  const createdAt = pendingSettingsTake.get(name);
  if (createdAt !== undefined && deps.now().getTime() - createdAt.getTime() > 2 * STALE_AFTER_MS) {
    pendingSettingsTake.delete(name);
  }
  try {
    const summary = await adoptStaleWorkers(deps, {
      id,
      name,
      takeSettings: pendingSettingsTake.has(name),
    });
    if (summary.adoptedIds.length > 0) pendingSettingsTake.delete(name);
  } catch (error: unknown) {
    deps.log.warn({ err: error }, '古いワーカーの行をまとめられなかった');
  }
}

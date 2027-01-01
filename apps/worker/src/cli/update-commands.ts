/**
 * 管理コマンド`update info`。更新の見込み（`update.sh --plan`）が読む、いまの動作の状況を返す：
 * 変換中の番組の数と残りの目安、視聴中の再生の数、予約録画中か、適用済みのマイグレーションの数、バックアップの保存先が使えるか。
 * 読むだけで、何も変えない。`--json`は1行のJSON（更新コマンドが読む）、それ以外は人が読む行。である調。
 *
 * @example
 * ```sh
 * mirune admin update info
 * mirune admin update info --json
 * ```
 * @see docs/design/release-update.md §6.2
 * @see docs/design/release-update.md §7.2
 * @module
 */
import type { Redis } from 'ioredis';
import { redisKeys } from '@mirune/shared/queue';
import { type ConvertContext, etaText, readConvertSnapshot } from './convert-commands';

/** `update info`の結果。調べられなかった項目はnull */
export interface UpdateInfo {
  /** 変換中・変換待ちの数と、変換中の番組のうち最も長い残りの目安（秒。目安がまだなければnull） */
  convert: { active: number; queued: number; etaSec: number | null } | null;
  /** 視聴のために動いているトランスコードの数（マシンの合計） */
  playback: { active: number } | null;
  /** 予約録画中か（予約・視聴用のmirakcを置き換えると、録画中の予約録画が途切れる） */
  reserveRecording: boolean | null;
  /** 適用済みのマイグレーションの数（drizzleの記録の行数） */
  migrations: { applied: number | null };
  /** バックアップの保存先が使えるか（目印があり、ディレクトリがある） */
  backup: { available: boolean | null };
}

/** `update info`の実行に使うもの。つなげない項目は省く（その項目はnull） */
export interface UpdateInfoContext {
  /** 変換のキュー。なければ変換の状況はnull */
  convert?: ConvertContext;
  /** 視聴中のトランスコードの数を読むRedis接続 */
  redis?: Pick<Redis, 'scan' | 'get'>;
  /** 予約録画中か（findReserveBusy） */
  reserveBusy: () => Promise<boolean>;
  /** 適用済みのマイグレーションの数。表がなければnull */
  appliedMigrations: () => Promise<number | null>;
  /** バックアップの保存先が使えるか。調べられなければnull */
  backupAvailable?: () => Promise<boolean | null>;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
}

/**
 * 項目ごとの読み取りの失敗を、その項目のnullにする。
 *
 * @param read - 読み取り
 * @returns 読み取った値、失敗ならnull
 */
async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

/**
 * 視聴のために動いているトランスコードの数を、マシンごとのキー（{@link redisKeys.workerTranscodes}）から合計する。
 *
 * @param redis - Redis接続
 * @returns 合計の数
 */
async function countPlayback(redis: Pick<Redis, 'scan' | 'get'>): Promise<number> {
  const pattern = redisKeys.workerTranscodes('*');
  let cursor = '0';
  let total = 0;
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
    cursor = next;
    for (const key of keys) {
      const n = Number.parseInt((await redis.get(key)) ?? '', 10);
      if (Number.isFinite(n) && n > 0) total += n;
    }
  } while (cursor !== '0');
  return total;
}

/**
 * 更新の見込みに使う状況を集める。
 *
 * @param ctx - 実行に使うもの
 * @returns 項目ごとの状況（調べられなかった項目はnull）
 */
export async function readUpdateInfo(ctx: UpdateInfoContext): Promise<UpdateInfo> {
  const { convert: convertCtx, redis, backupAvailable } = ctx;
  const [convert, playback, reserveRecording, applied, backup] = await Promise.all([
    convertCtx === undefined
      ? Promise.resolve(null)
      : orNull(async () => {
          const snapshot = await readConvertSnapshot(convertCtx);
          const etas = snapshot.active.flatMap((a) => (a.etaSec === null ? [] : [a.etaSec]));
          return {
            active: snapshot.active.length,
            queued: snapshot.queued,
            etaSec: etas.length === 0 ? null : Math.max(...etas),
          };
        }),
    redis === undefined
      ? Promise.resolve(null)
      : orNull(async () => ({ active: await countPlayback(redis) })),
    orNull(ctx.reserveBusy),
    orNull(ctx.appliedMigrations),
    backupAvailable === undefined ? Promise.resolve(null) : orNull(backupAvailable),
  ]);
  return {
    convert,
    playback,
    reserveRecording,
    migrations: { applied },
    backup: { available: backup },
  };
}

/**
 * update info：状況を出力する。
 *
 * @param ctx - 実行に使うもの
 * @param options - `json`なら1行のJSONで出す
 */
export async function updateInfo(
  ctx: UpdateInfoContext,
  options: { json: boolean },
): Promise<void> {
  const info = await readUpdateInfo(ctx);
  if (options.json) {
    ctx.print(JSON.stringify(info));
    return;
  }
  const unknown = '調べられなかった';
  const c = info.convert;
  ctx.print(
    c === null
      ? `変換：${unknown}`
      : `変換中：${c.active}本${c.etaSec === null ? '' : `（残りの目安 ${etaText(c.etaSec)}）`}、変換待ち：${c.queued}本`,
  );
  ctx.print(
    info.playback === null ? `視聴中の再生：${unknown}` : `視聴中の再生：${info.playback.active}件`,
  );
  ctx.print(
    info.reserveRecording === null
      ? `予約録画中か：${unknown}`
      : `予約録画中か：${info.reserveRecording ? 'はい' : 'いいえ'}`,
  );
  ctx.print(`適用済みのマイグレーション：${info.migrations.applied ?? unknown}`);
  ctx.print(
    `バックアップの保存先：${
      info.backup.available === null ? unknown : info.backup.available ? '使える' : '使えない'
    }`,
  );
}

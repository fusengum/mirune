/**
 * 録画用のディスクが見つからないディレクトリの状態を読む。
 *
 * coordinatorが1分ごとにRedisの`redisKeys.storageMarkerMissing`に書く状態を読む（期限つきなので、coordinatorが止まれば消える）。
 * ホームの上部と全録の状態の画面に出す。
 *
 * @see docs/design/installer.md §17.3
 * @module
 */
import {
  type StorageMarkerMissing,
  storageMarkerKinds,
  storageMarkerMissingText,
} from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import { webRedis } from './signals';

/** Redisの応えを待つ上限。Redisが落ちていても画面を止めない */
const READ_TIMEOUT_MS = 1_000;

/**
 * Redisのhash（種類 → 見つからなくなった時刻のUNIXミリ秒）を読む。知らない種類と数でない値は読み飛ばす
 *
 * @param hash `HGETALL`の結果
 * @returns 見つからないディレクトリの一覧
 */
export function parseStorageMarkerMissing(hash: Record<string, string>): StorageMarkerMissing[] {
  return storageMarkerKinds.flatMap((kind) => {
    const since = Number(hash[kind]);
    return hash[kind] !== undefined && Number.isFinite(since) ? [{ kind, since }] : [];
  });
}

/**
 * 今、マーカーが見つからないディレクトリを読む。
 *
 * @returns 見つからないディレクトリ。読めないとき（Redisに届かない、環境変数がない）は空
 */
export async function loadStorageMarkerMissing(): Promise<StorageMarkerMissing[]> {
  try {
    const hash = await Promise.race([
      webRedis().hgetall(redisKeys.storageMarkerMissing),
      new Promise<never>((_, reject) => {
        setTimeout(() => {
          reject(new Error('timeout'));
        }, READ_TIMEOUT_MS).unref();
      }),
    ]);
    return parseStorageMarkerMissing(hash);
  } catch {
    return [];
  }
}

/**
 * 画面に出す文を作る
 *
 * @param missing {@link loadStorageMarkerMissing}の結果
 * @returns 画面に出す文。見つからないものがなければnull
 */
export function storageMarkerMissingNotice(missing: StorageMarkerMissing[]): string | null {
  return missing.length === 0 ? null : storageMarkerMissingText(missing.map((m) => m.kind));
}

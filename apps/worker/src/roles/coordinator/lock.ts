/**
 * Redisの排他ロック（`SET NX PX`）。取得、更新、解放を、持ち主のトークンを確かめてから行う。
 *
 * coordinatorを1つに絞る既定のロックと、自動削除など同時に走らせたくない処理のロックに使う。
 * トークンが違えば更新も解放もしない（期限が切れて別の持ち主に渡ったロックを壊さないため）。
 *
 * @see docs/design/skeleton.md §4.1
 * @module
 */
import type { Redis } from 'ioredis';
import { redisKeys } from '@mirune/shared/queue';

/** トークンが自分のものであるときだけ、期限を延ばすLuaスクリプト（延ばせたら1、そうでなければ0） */
const RENEW_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
end
return 0`;

/** トークンが自分のものであるときだけ、ロックを消すLuaスクリプト */
const RELEASE_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0`;

/** 取得したロックの操作 */
export interface Lock {
  /** 期限を延ばす。まだ持っているか（更新できなかったらfalse）を返す */
  renew: () => Promise<boolean>;
  /** ロックを解放する。持ち主が変わっていたら何もしない */
  release: () => Promise<void>;
}

/**
 * 排他のロックを取る。既定のキーはcoordinatorを1つに絞るもの（docs/design/skeleton.md §4.1）で、
 * 自動削除など、同時に走らせたくない処理は別のキーで取る。
 *
 * @param redis Redisの接続
 * @param owner 持ち主の名前（トークンに入れる）
 * @param ttlMs ロックの期限（ミリ秒）
 * @param key ロックのRedisのキー。既定はcoordinatorのロック
 * @returns 取れたらロックの操作、すでに誰かが持っていればnull
 */
export async function tryAcquireLock(
  redis: Redis,
  owner: string,
  ttlMs: number,
  key: string = redisKeys.coordinatorLock,
): Promise<Lock | null> {
  const token = `${owner}:${process.pid}:${Date.now()}`;
  const ok = await redis.set(key, token, 'PX', ttlMs, 'NX');
  if (ok !== 'OK') return null;
  return {
    renew: async () => (await redis.eval(RENEW_SCRIPT, 1, key, token, String(ttlMs))) === 1,
    release: async () => {
      await redis.eval(RELEASE_SCRIPT, 1, key, token);
    },
  };
}

/**
 * ロックの期限より長くかかりうる処理のあいだ、期限の1/3ごとにロックを延ばし続ける。
 *
 * @param lock 延ばし続けるロック
 * @param ttlMs ロックの期限（ミリ秒）。この1/3の間隔で延ばす
 * @returns 延ばすのを止める関数
 */
export function keepRenewing(lock: Lock, ttlMs: number): () => void {
  const timer = setInterval(() => {
    void lock.renew().catch(() => false);
  }, ttlMs / 3);
  return () => {
    clearInterval(timer);
  };
}

/**
 * ユーザーのPINで使用する部品。
 *
 * PINのハッシュと照合、間違いの回数の制限、CookieにSecureを付けるかの判定、画面の戻り先の確認を置く。
 * PINとその材料はログと画面に出さない。
 *
 * @see docs/design/users.md
 * @module
 */
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// ---- ハッシュ（scrypt） ----

/** scryptの重さ。N=2^15・r=8で、1回あたり32 MBと数十ミリ秒 */
const SCRYPT = { N: 32_768, r: 8, p: 1, keyLength: 32, saltLength: 16 } as const;
/** scryptが使えるメモリの上限（バイト）。{@link SCRYPT}の32 MBに余裕を持たせた値 */
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/**
 * パスワードからscryptでキーを導く
 *
 * @param password パスワード（NFCに正規化して使う）
 * @param salt salt
 * @param params scryptの重さと、導くキーの長さ（バイト）
 * @returns 導いたキー
 */
function scryptAsync(
  password: string,
  salt: Buffer,
  params: { N: number; r: number; p: number; keyLength: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize('NFC'),
      salt,
      params.keyLength,
      { N: params.N, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM },
      (error, key) => {
        if (error === null) resolve(key);
        else reject(error);
      },
    );
  });
}

/**
 * パスワードのハッシュを作る。salt付きのscryptで、形式は`scrypt$N$r$p$<saltのbase64>$<ハッシュのbase64>`
 *
 * @param password パスワード
 * @returns 保存するハッシュ
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT.saltLength);
  const key = await scryptAsync(password, salt, SCRYPT);
  return [
    'scrypt',
    SCRYPT.N,
    SCRYPT.r,
    SCRYPT.p,
    salt.toString('base64'),
    key.toString('base64'),
  ].join('$');
}

/**
 * パスワードが保存したハッシュと合うか確かめる。形が読めなければ合わないとする
 *
 * @param password 入力されたパスワード
 * @param stored {@link hashPassword}が作ったハッシュ
 * @returns 合えばtrue
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  if (N === undefined || r === undefined || p === undefined) return false;
  if (![N, r, p].every((n) => Number.isInteger(n) && n > 0) || N > 1_048_576) return false;
  const salt = Buffer.from(parts[4] ?? '', 'base64');
  const expected = Buffer.from(parts[5] ?? '', 'base64');
  if (salt.length === 0 || expected.length === 0) return false;
  try {
    const key = await scryptAsync(password, salt, { N, r, p, keyLength: expected.length });
    return timingSafeEqual(key, expected);
  } catch {
    return false;
  }
}

/**
 * HTTPSで開いているか判定する（前に置いたプロキシがHTTPSを受け持つときは`X-Forwarded-Proto`）
 *
 * @param headers 要求のヘッダー
 * @param url 要求のURL
 * @returns HTTPSならtrue
 */
export function isHttps(headers: { get(name: string): string | null }, url: string): boolean {
  const proto = headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (proto !== undefined && proto !== '') return proto === 'https';
  return url.startsWith('https:');
}

/**
 * ユーザーを選んだあとに戻る先を決める。同じサイトのパスだけ（`//`や`/\`で始まるものは外のサイトになるので断る）。
 * ブラウザはURLの中のタブ・改行を取り除き、`\`を`/`として読むので、同じ規則のURLの解釈を通して、
 * 同じサイトのままかを確かめ、解釈したあとのパスを返す
 *
 * @param next 戻り先として渡されたパス
 * @returns 安全な戻り先。使えなければ`/`
 */
export function safeNextPath(next: string | null | undefined): string {
  if (next === null || next === undefined) return '/';
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  const base = 'http://next.invalid';
  let url: URL;
  try {
    url = new URL(next, base);
  } catch {
    return '/';
  }
  if (url.origin !== base) return '/';
  const path = `${url.pathname}${url.search}${url.hash}`;
  if (path.startsWith('/api/')) return '/';
  return path.slice(0, 2000);
}

// ---- 間違いの回数の制限 ----

/** 間違いの回数の制限の判定。待たせるときは、待つ秒数 */
export type LimitVerdict = { ok: true } | { ok: false; retryAfterSec: number };

/** キーごとの間違いの記録 */
interface Entry {
  failures: number;
  lockedUntil: number;
  lastAt: number;
}

/**
 * 続けて間違えたときの待ち。キー（ユーザー）ごとに、5回続けて間違えると1分、そのあと間違えるたびに倍（最大15分）待たせる。
 * 合えば数え直す。1つのプロセスの中だけで数える（webは1つ）。
 *
 * @see docs/design/users.md
 */
export class LoginLimiter {
  /** 待たせずに間違えてよい回数 */
  static readonly FREE_FAILURES = 5;
  /** 最初に待たせる長さ（ミリ秒） */
  static readonly BASE_LOCK_MS = 60_000;
  /** 待たせる長さの上限（ミリ秒） */
  static readonly MAX_LOCK_MS = 15 * 60_000;

  private readonly entries = new Map<string, Entry>();

  /**
   * 待たせるべきか確かめる（数えない）
   *
   * @param key 数える単位
   * @param now 今の時刻（ミリ秒）
   * @returns 通してよければ`ok: true`、待たせるなら待つ秒数
   */
  check(key: string, now: number): LimitVerdict {
    const entry = this.entries.get(key);
    if (entry !== undefined && entry.lockedUntil > now) {
      return { ok: false, retryAfterSec: secondsUntil(entry.lockedUntil, now) };
    }
    return { ok: true };
  }

  /**
   * 1回の間違いを数える。上限を超えたら待たせる
   *
   * @param key 数える単位
   * @param now 今の時刻（ミリ秒）
   */
  fail(key: string, now: number): void {
    const entry = this.entries.get(key) ?? { failures: 0, lockedUntil: 0, lastAt: now };
    entry.failures += 1;
    entry.lastAt = now;
    const over = entry.failures - LoginLimiter.FREE_FAILURES;
    if (over >= 0) {
      entry.lockedUntil =
        now + Math.min(LoginLimiter.BASE_LOCK_MS * 2 ** over, LoginLimiter.MAX_LOCK_MS);
    }
    this.entries.set(key, entry);
    this.prune(now);
  }

  /**
   * 確かめる前に、1回の間違いとして先に数える（待っている間は数えずに断る）。合えば`succeed`で数え直す。
   * ハッシュの確かめを待つ間に同時に届いた要求も、ここで数が決まるので、上限を超えて確かめに進まない
   *
   * @param key 数える単位
   * @param now 今の時刻（ミリ秒）
   * @returns 確かめに進んでよければ`ok: true`、待たせるなら待つ秒数
   */
  reserve(key: string, now: number): LimitVerdict {
    const verdict = this.check(key, now);
    if (verdict.ok) this.fail(key, now);
    return verdict;
  }

  /**
   * パスワードが合ったので、間違いの数を数え直す
   *
   * @param key 数える単位
   */
  succeed(key: string): void {
    this.entries.delete(key);
  }

  /**
   * 古い記録を捨てる（1日触れていないもの、または数が多すぎるとき）
   *
   * @param now 今の時刻（ミリ秒）
   */
  private prune(now: number): void {
    if (this.entries.size < 1000) return;
    for (const [key, entry] of this.entries) {
      if (now - entry.lastAt > 24 * 60 * 60_000 || this.entries.size > 5000)
        this.entries.delete(key);
    }
  }
}

/**
 * 時刻までの秒数（1秒未満は1秒に切り上げ）
 *
 * @param at 目的の時刻（ミリ秒）
 * @param now 今の時刻（ミリ秒）
 * @returns 待つ秒数
 */
const secondsUntil = (at: number, now: number): number => Math.max(1, Math.ceil((at - now) / 1000));

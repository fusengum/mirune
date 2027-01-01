/**
 * ログインのない画面の守り。副作用のない判定だけを置き、proxy.tsが使う。
 * 1. 別のサイトから状態を変える要求（CSRF）を断る
 * 2. LANとTailscaleからのみ開けるよう、開いたときの名前を確かめる（DNSの付け替え（DNS rebinding）も、これで断る）
 *
 * @see docs/design/plain-server.md §8
 * @module
 */
import { BlockList, isIP } from 'node:net';

/** 状態を変えない方法。これ以外（POST、PUT、PATCH、DELETEなど）は、同じ出どころの要求だけ通す */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** ヘッダーの値を読む口（HeadersとNextRequestのheadersの両方に合う） */
interface HeaderSource {
  get(name: string): string | null;
}

/**
 * `Origin`や`Host`の「名前:ポート」を小文字で。読めなければnull
 *
 * @param origin `Origin`・`Referer`の値
 * @returns 「名前:ポート」。読めなければnull
 */
function originHost(origin: string): string | null {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * 別のサイトから状態を変える要求か。
 * `Sec-Fetch-Site`があれば、same-originかnone（アドレス欄から開いたなど）だけ通す。なければ`Origin`（なければ
 * `Referer`）のホストが`Host`か`X-Forwarded-Host`と同じときだけ通す。どれもなければ通す（curlや管理コマンド。
 * ブラウザは別のサイトからの要求に、少なくともどれかを付ける）
 *
 * @param method 要求のHTTPメソッド
 * @param headers 要求のヘッダー
 * @returns 別のサイトからの変更で、断るべきときはtrue
 */
export function isCrossSiteChange(method: string, headers: HeaderSource): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return false;
  const site = headers.get('sec-fetch-site');
  if (site !== null) return site !== 'same-origin' && site !== 'none';
  // Originがなければ（古いブラウザのフォームなど）Refererで比べる。どちらもなければ通す
  const origin = headers.get('origin') ?? headers.get('referer');
  if (origin === null) return false;
  const from = origin === 'null' ? null : originHost(origin);
  if (from === null) return true;
  const hosts = [headers.get('host'), firstValue(headers.get('x-forwarded-host'))]
    .filter((h): h is string => h !== null && h !== '')
    .map((h) => h.trim().toLowerCase());
  return !hosts.includes(from);
}

/**
 * `a, b`の形の先頭
 *
 * @param value ヘッダーの値
 * @returns 先頭の値。なければnull
 */
function firstValue(value: string | null): string | null {
  if (value === null) return null;
  const head = value.split(',')[0]?.trim() ?? '';
  return head === '' ? null : head;
}

/**
 * `Host`の値から名前だけを取り出す（小文字、ポートなし、IPv6は角かっこを外す）。読めなければnull
 *
 * @param host `Host`の値
 * @returns 名前。読めなければnull
 */
export function hostName(host: string): string | null {
  const value = host.trim().toLowerCase();
  if (value === '') return null;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return null;
    const rest = value.slice(end + 1);
    if (rest !== '' && !/^:\d{1,5}$/.test(rest)) return null;
    return value.slice(1, end);
  }
  const colon = value.lastIndexOf(':');
  const name = colon >= 0 ? value.slice(0, colon) : value;
  if (colon >= 0 && !/^\d{1,5}$/.test(value.slice(colon + 1))) return null;
  const trimmed = name.endsWith('.') ? name.slice(0, -1) : name;
  return /^[a-z0-9.-]+$/.test(trimmed) && trimmed !== '' ? trimmed : null;
}

/**
 * 外のだれかがDNSの行き先を決められない名前の末尾。`.ts.net`はtailscale serveで開くときの名前で、
 * 名前の行き先はTailscaleが決める（ほかのサイトが自分のLANのアドレスに付け替えられない）
 */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.lan', '.home.arpa', '.internal', '.ts.net'];

/** インターネットから直接は届かないアドレス。グローバルのアドレス（ルーターのポート転送）は含めない */
const PRIVATE_ADDRESSES = new BlockList();
for (const [net, prefix] of [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16],
  ['127.0.0.0', 8],
  // Tailscaleが端末に割り当てるアドレス（IPv6のfd7a:115c:a1e0::/48は、下のfc00::/7に含まれる）
  ['100.64.0.0', 10],
] as const) {
  PRIVATE_ADDRESSES.addSubnet(net, prefix, 'ipv4');
}
PRIVATE_ADDRESSES.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_ADDRESSES.addSubnet('fe80::', 10, 'ipv6');
PRIVATE_ADDRESSES.addAddress('::1', 'ipv6');

/**
 * 開いてよい名前か：プライベートのIPアドレス、localhost、点のない名前、LANの名前（.local、.lan、.home.arpa、
 * .internal）、tailscale serveの名前（.ts.net）
 *
 * @param name `hostName`で取り出した名前
 * @returns 開いてよいときはtrue
 */
export function isAllowedHost(name: string): boolean {
  const family = isIP(name);
  if (family !== 0) return PRIVATE_ADDRESSES.check(name, family === 4 ? 'ipv4' : 'ipv6');
  if (!name.includes('.')) return true;
  return LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/** 開いた名前の判定。断るときは、断った名前 */
export type HostVerdict = { ok: true } | { ok: false; name: string };

/**
 * LANかTailscaleから開いたか。見るのは次の名前で、
 * どれかが`isAllowedHost`でなければ断る。`Host`がないときは通す（ブラウザは必ず付ける）。読めない値は断る
 * - `Host`
 * - `X-Forwarded-Host`：リバースプロキシが`Host`を書き換えても、元の名前が残る
 * - 同じサイトからの要求の`Origin`（なければ`Referer`）：`X-Forwarded-Host`を付けないプロキシでも、ブラウザが開いている
 *   名前が残る
 * Tailscale Funnel（インターネットへの公開）は、ts.netの名前のままなので、Tailscaleが付けるヘッダーで断る
 *
 * @see docs/design/plain-server.md §8.2
 * @param headers 要求のヘッダー
 * @returns 通すときは`{ ok: true }`、断るときは断った名前
 */
export function checkAddress(headers: HeaderSource): HostVerdict {
  const host = headers.get('host') ?? '';
  if (headers.get('tailscale-funnel-request') !== null) {
    return { ok: false, name: hostName(host) ?? host.slice(0, 100) };
  }
  const hosts = [host, ...(headers.get('x-forwarded-host') ?? '').split(',')];
  if (headers.get('sec-fetch-site') === 'same-origin') {
    hosts.push(originHost(headers.get('origin') ?? headers.get('referer') ?? '') ?? '');
  }
  for (const value of hosts) {
    if (value.trim() === '') continue;
    const name = hostName(value);
    if (name === null || !isAllowedHost(name)) {
      return { ok: false, name: name ?? value.slice(0, 100) };
    }
  }
  return { ok: true };
}

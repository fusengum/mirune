/**
 * DiscordのWebhookのURLの検査。
 *
 * @module
 */
const DISCORD_HOST = /^(?:(?:ptb|canary)\.)?(?:discord|discordapp)\.com$/;
const WEBHOOK_PATH = /^\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+\/?$/;

/**
 * DiscordのWebhookのURLか。違う宛先に通知を送ってしまわないため、登録のときに厳しく見る：
 * httpsのみ、discord.com・discordapp.com（ptb.・canary.を含む）、既定のポート、利用者名なし、
 * パスは`/api/webhooks/<ID>/<トークン>`（末尾の`/`は可）、クエリとフラグメントなし。
 *
 * @param value 検査する文字列
 * @returns DiscordのWebhookのURLならtrue
 */
export function isDiscordWebhookUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    url.search === '' &&
    url.hash === '' &&
    !value.includes('?') &&
    !value.includes('#') &&
    DISCORD_HOST.test(url.hostname) &&
    WEBHOOK_PATH.test(url.pathname)
  );
}

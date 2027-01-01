/**
 * DiscordのWebhookへの送信。
 *
 * 外部コマンドは呼ばず、WebhookのURLへHTTPで送る。WebhookのURLは秘密（URLを知っていれば誰でも投稿できる）なので、
 * エラーのメッセージにもログにも入れない。呼び出し側はURLを扱うだけで、結果は{@link DiscordError}の状態だけで分かる。
 *
 * @module
 */

/** 通知の重大度。埋め込みの色が変わる */
export type DiscordSeverity = 'info' | 'warning' | 'error';

/** Discordへ送る通知 */
export interface DiscordMessage {
  /** 見出し。256文字を超える分は切る */
  title: string;
  /** 本文。4096文字を超える分は切る */
  description: string;
  severity: DiscordSeverity;
  /** 通知の時刻 */
  at: Date;
}

const COLORS: Record<DiscordSeverity, number> = {
  info: 0x2563eb,
  warning: 0xe0a800,
  error: 0xb42318,
};
const TITLE_LIMIT = 256;
const DESCRIPTION_LIMIT = 4096;

/**
 * 文字数の上限に収まるよう末尾を切る
 *
 * @param text 元の文字列
 * @param limit 上限の文字数
 * @returns 上限を超えたときは、末尾を`…`にして上限に収めた文字列
 */
const clip = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;

/**
 * 送る本文を組み立てる。番組名など外から来る文字列を含むので、`@everyone`などのメンションは無効にする
 * （allowed_mentionsで何も許さない）。
 *
 * @param message 通知
 * @returns WebhookへPOSTするJSONの本文
 */
export function buildDiscordPayload(message: DiscordMessage): Record<string, unknown> {
  return {
    username: 'Mirune',
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: clip(message.title, TITLE_LIMIT),
        description: clip(message.description, DESCRIPTION_LIMIT),
        color: COLORS[message.severity],
        timestamp: message.at.toISOString(),
      },
    ],
  };
}

/** Discordへの送信の失敗。メッセージにWebhookのURLは入らない */
export class DiscordError extends Error {
  /**
   * @param message エラーのメッセージ（URLを含めない）
   * @param options 失敗の詳細。`status`はHTTPのステータス、`permanent`が真なら再試行しても同じ結果、`retryAfterMs`は429のときにDiscordが指定した待ち（ミリ秒）
   */
  constructor(
    message: string,
    readonly options: {
      status?: number;
      /** 再試行しても同じ結果になる（URLが無効、など） */
      permanent?: boolean;
      /** 429のときに、Discordが指定した待ち */
      retryAfterMs?: number;
    } = {},
  ) {
    super(message);
    this.name = 'DiscordError';
  }
}

/** {@link sendDiscordWebhook}の設定 */
export interface SendOptions {
  /** 送信に使うfetch。省略時はグローバルのfetch（テストで差し替える） */
  fetch?: typeof fetch;
  /** 送信の時間切れ（ミリ秒）。省略時は10秒 */
  timeoutMs?: number;
}

/**
 * DiscordのWebhookへ通知を送る
 *
 * @param url WebhookのURL
 * @param message 通知
 * @param options 送信の設定
 * @throws 送れなかったとき、{@link DiscordError}（メッセージにURLは入らない）
 */
export async function sendDiscordWebhook(
  url: string,
  message: DiscordMessage,
  { fetch: fetchImpl = fetch, timeoutMs = 10_000 }: SendOptions = {},
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(buildDiscordPayload(message)),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.name : 'unknown';
    throw new DiscordError(`Discordに接続できなかった（${reason}）`);
  }
  if (response.ok) return;

  const status = response.status;
  if (status === 429) {
    const header = Number(response.headers.get('retry-after'));
    throw new DiscordError('Discordに送りすぎた（429）', {
      status,
      ...(Number.isFinite(header) && header > 0 ? { retryAfterMs: Math.ceil(header * 1000) } : {}),
    });
  }
  // 400・401・403・404：Webhookが消された、URLが違う、本文が受け付けられない。再試行しても変わらない
  const permanent = status >= 400 && status < 500;
  throw new DiscordError(`Discordが${status}を返した`, { status, permanent });
}

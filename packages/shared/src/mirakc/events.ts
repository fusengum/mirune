/**
 * mirakcの`/events`（Server-Sent Events）の購読と、イベントの解析。
 *
 * mirakc A（全録）とB（予約・視聴）のどちらにも使う。購読はHTTPで接続するだけで、DBは使わない。
 *
 * @see docs/design/reservation.md §1.1
 * @module
 */
import { createParser } from 'eventsource-parser';
import { z } from 'zod';

const recorder = z.string();

/**
 * mirakcの /events のうちMiruneが使うもの。timeshift.record-endedは番組が普通に終わっても
 * 出ないので、終了の検知には使わず、record-updatedは
 * recordIdが録画IDではないので、キーに使わない。
 */
export const mirakcEventSchemas = {
  'tuner.status-changed': z.object({ tunerIndex: z.number().int() }),
  'epg.programs-updated': z.object({ serviceId: z.number().int() }),
  'onair.program-changed': z.object({ serviceId: z.number().int() }),
  'timeshift.timeline': z.object({
    recorder,
    startTime: z.number().int().nullable(),
    endTime: z.number().int().nullable(),
    duration: z.number().int().nonnegative(),
  }),
  'timeshift.started': z.object({ recorder }),
  'timeshift.stopped': z.object({ recorder }),
  'timeshift.record-started': z.object({ recorder, recordId: z.number().int() }),
  'timeshift.record-updated': z.object({ recorder, recordId: z.number().int() }),
  'timeshift.record-ended': z.object({ recorder, recordId: z.number().int() }),
  // 予約録画（予約・視聴用のmirakc B。docs/design/reservation.md §1.1、§13.1の5・6）。
  // startedは購読を始めたときに録画中の予約ごとに再送される。stoppedは成功・失敗に関わらず出る（結果は予約の状態で読む）
  'recording.started': z.object({ programId: z.number().int() }),
  'recording.stopped': z.object({ programId: z.number().int() }),
  'recording.failed': z.object({
    programId: z.number().int(),
    reason: z.object({ type: z.string(), message: z.string().optional() }).optional(),
  }),
  'recording.rescheduled': z.object({ programId: z.number().int() }),
} as const;

/** mirakcのイベントの名前 */
export type MirakcEventName = keyof typeof mirakcEventSchemas;

/** 解析したmirakcのイベント。`name`で`data`の形が決まる */
export type MirakcEvent = {
  [N in MirakcEventName]: { name: N; data: z.infer<(typeof mirakcEventSchemas)[N]> };
}[MirakcEventName];

/** text/event-streamの1イベント */
export interface ServerSentEvent {
  /** イベントの名前。指定がなければ`message` */
  event: string;
  /** データ部分（複数行は改行でつないだもの） */
  data: string;
}

/**
 * text/event-streamの1イベントを、mirakcのイベントにする
 *
 * @param event 解析前のイベント
 * @returns mirakcのイベント。知らないイベントと壊れたJSON、形の違うデータはnull（購読を止めない）
 */
export function parseMirakcEvent(event: ServerSentEvent): MirakcEvent | null {
  if (!Object.hasOwn(mirakcEventSchemas, event.event)) return null;
  const name = event.event as MirakcEventName;
  let json: unknown;
  try {
    json = JSON.parse(event.data);
  } catch {
    return null;
  }
  const parsed = mirakcEventSchemas[name].safeParse(json);
  return parsed.success ? ({ name, data: parsed.data } as MirakcEvent) : null;
}

/**
 * text/event-streamを1イベントずつに分ける（解析はeventsource-parser。event名がなければ`message`）
 *
 * @param chunks 届いた本体（バイト列か文字列）の並び
 * @returns イベントを1つずつ返すジェネレーター
 */
export async function* parseServerSentEvents(
  chunks: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>,
): AsyncGenerator<ServerSentEvent> {
  const decoder = new TextDecoder();
  const pending: ServerSentEvent[] = [];
  const parser = createParser({
    onEvent: (e) => pending.push({ event: e.event ?? 'message', data: e.data }),
  });
  for await (const chunk of chunks) {
    parser.feed(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
    yield* pending.splice(0);
  }
}

/** {@link subscribeMirakcEvents}の引数 */
export interface SubscribeOptions {
  /** 購読をやめるシグナル */
  signal?: AbortSignal;
  /** 要求に使うfetch。省略すると標準のfetch（テストで差し替える） */
  fetch?: typeof fetch;
  /** 接続できたとき（最初のイベントを待たずに）呼ぶ */
  onOpen?: () => void;
  /** この時間、1バイトも届かなければ切って終わる（黙って切れた接続を見つける） */
  idleTimeoutMs?: number;
}

/**
 * 本体を読み進めるたびにタイマーを延ばし、止まったらabortする
 *
 * @param source 読む本体
 * @param idleTimeoutMs 1バイトも届かなくてよい時間（ミリ秒）。undefinedなら監視しない
 * @param abort 止まったときに呼ぶ関数
 * @returns sourceの値をそのまま返すジェネレーター
 */
async function* withIdleTimeout<T>(
  source: AsyncIterable<T>,
  idleTimeoutMs: number | undefined,
  abort: () => void,
): AsyncGenerator<T> {
  if (idleTimeoutMs === undefined) {
    yield* source;
    return;
  }
  let timer = setTimeout(abort, idleTimeoutMs);
  try {
    for await (const chunk of source) {
      clearTimeout(timer);
      timer = setTimeout(abort, idleTimeoutMs);
      yield chunk;
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * /events を購読する。接続が切れると（正常でも異常でも）終わるので、再接続は呼び出し側で行う。
 * 切れ方によって、正常終了、例外、idleTimeoutMsによるabortのどれかになる。
 *
 * @param baseUrl mirakcのURL
 * @param options シグナル、fetch、接続時のコールバック、無通信の許容時間
 * @returns 解析したイベントを返すジェネレーター（知らないイベントは出さない）
 * @throws 接続できない（HTTPのエラー、本体がない）とき
 */
export async function* subscribeMirakcEvents(
  baseUrl: string,
  options: SubscribeOptions = {},
): AsyncGenerator<MirakcEvent> {
  const doFetch = options.fetch ?? fetch;
  const controller = new AbortController();
  const onAbort = () => {
    controller.abort();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted === true) controller.abort();
  try {
    const response = await doFetch(new URL('/events', baseUrl), {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    });
    if (!response.ok || response.body === null) {
      throw new Error(`mirakc の /events に接続できない: HTTP ${response.status}`);
    }
    options.onOpen?.();
    const body = withIdleTimeout(response.body, options.idleTimeoutMs, onAbort);
    for await (const raw of parseServerSentEvents(body)) {
      const parsed = parseMirakcEvent(raw);
      if (parsed !== null) yield parsed;
    }
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    controller.abort();
  }
}

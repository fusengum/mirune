/**
 * mirune-asr（`deploy/asr/server.py`）のHTTPクライアント。
 *
 * asrの口はcomposeの内側だけ。応答はzodで検査し、失敗は種類つきの{@link AsrError}にする。
 *
 * @see docs/design/transcript-search.md §7.1
 * @module
 */
import { z } from 'zod';

/** {@link AsrError}の種類 */
export type AsrErrorKind =
  /** つながらない、時間切れ */
  | 'unreachable'
  /** 409。ほかの要求を処理中 */
  | 'busy'
  /** 503 not_ready。モデルを取得中、または取得に失敗している */
  | 'not_ready'
  /** 503 gpu_memory。GPUのメモリ不足 */
  | 'gpu_memory'
  /** 500 cuda_error。asrはプロセスを終えて起こし直される */
  | 'cuda_error'
  /** 応答の形が違う */
  | 'bad_response'
  /** それ以外の失敗 */
  | 'failed';

/** asrの呼び出しの失敗。種類は{@link AsrErrorKind} */
export class AsrError extends Error {
  /**
   * @param kind 失敗の種類
   * @param message メッセージ
   * @param status HTTPのステータス。応答がないときはnull
   */
  constructor(
    readonly kind: AsrErrorKind,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'AsrError';
  }
}

const healthSchema = z.object({
  state: z.enum(['ready', 'downloading', 'error']),
  device: z.string(),
  model: z.string(),
  computeType: z.string(),
  loaded: z.boolean(),
  download: z
    .object({
      doneBytes: z.number(),
      totalBytes: z.number(),
      bytesPerSec: z.number(),
    })
    .nullable(),
  /** state=errorのとき、種類（checksum、space、network、lock、unknown） */
  error: z.string().optional(),
  /** 生の文（取得の標準エラーの末尾） */
  detail: z.string().optional(),
  /** テロップのOCRの分（docs/design/transcript-search.md §8.1）。古いasrにはない */
  ocr: z
    .object({
      state: z.enum(['ready', 'downloading', 'error']),
      provider: z.string(),
      loaded: z.boolean(),
      error: z.string().optional(),
      detail: z.string().optional(),
    })
    .optional(),
  /** GPUのメモリの今の空きと、モデルを載せるのに要る見込み（MB）。GPUで動かしていない・分からないときはnull。古いasrにはない */
  gpu: z.object({ freeMb: z.number(), asrMb: z.number(), ocrMb: z.number() }).nullish(),
});
/** asrの`/healthz`の応答 */
export type AsrHealth = z.infer<typeof healthSchema>;

const segmentSchema = z.object({
  startMs: z.number(),
  endMs: z.number(),
  text: z.string(),
});
const transcribeSchema = z.object({
  segments: z.array(segmentSchema),
  elapsedMs: z.number(),
});
/** asrの文字起こしの応答。時刻はPCMの頭からのミリ秒 */
export type AsrTranscription = z.infer<typeof transcribeSchema>;

const sideSchema = z.object({ ncc: z.number(), fring: z.number().nullable() }).nullable();
const sides = <T extends z.ZodType>(value: T) =>
  z.object({ m05: value, p05: value, m3: value, p3: value });
/** OCRが返す1コマの1行。tは文字、sは確からしさ、qは4点の枠、apは見た目、moは枠の動き、gmは画面の動き */
export const ocrLineSchema = z.object({
  t: z.string(),
  s: z.number(),
  q: z.array(z.tuple([z.number(), z.number()])).length(4),
  ap: z.record(z.string(), z.number().nullable()),
  mo: sides(sideSchema),
  gm: sides(z.number().nullable()),
});
/** OCRが返す1コマの1行 */
export type OcrLine = z.infer<typeof ocrLineSchema>;
const ocrSchema = z.object({ lines: z.array(ocrLineSchema), elapsedMs: z.number() });
/** asrのOCRの応答 */
export type AsrOcr = z.infer<typeof ocrSchema>;

const judgeSchema = z.object({
  lines: z.array(z.tuple([z.number(), z.string()])),
  metrics: z.record(z.string(), z.unknown()),
});
/** asrの見分けの応答。`lines`は[原点からのミリ秒, 文] */
export type TelopJudgement = z.infer<typeof judgeSchema>;
/** asrの見分け（`/v1/telop/judge`）の要求 */
export interface TelopJudgeRequest {
  /** 読んだコマの数 */
  frames: number;
  /** コマの番号iを足した行 */
  lines: readonly (OcrLine & { i: number })[];
  /** CMの区間（コマの時刻と同じ原点のミリ秒） */
  cm?: readonly (readonly [number, number])[];
}

const yomiSchema = z.object({ yomi: z.array(z.string()) });
const errorBodySchema = z.object({ code: z.string().optional(), message: z.string().optional() });

/** 読みを頼む1回の文の数（asrの本体の上限16MBに収める） */
export const YOMI_BATCH = 1000;

const TIMEOUT_MS = {
  health: 10_000,
  unload: 30_000,
  fetch: 10_000,
  /** CPUでは5分の区間に約3分かかる見込み。余裕を持たせる */
  transcribe: 15 * 60_000,
  yomi: 150_000,
  /** CPUでも1コマ約1.4秒。モデルの読み込みを含めて余裕を持たせる */
  ocr: 120_000,
  judge: 5 * 60_000,
} as const;

/** {@link createAsrClient}の入力 */
export interface AsrClientOptions {
  /** 例：http://asr:9200 */
  baseUrl: string;
  /** HTTPの実装。省略するとfetch（試験で差し替える） */
  fetchImpl?: typeof fetch;
}

/** asrのHTTPクライアント。つながらない・失敗は{@link AsrError}を投げる */
export interface AsrClient {
  /** asrとモデルの状態を読む */
  health(signal?: AbortSignal): Promise<AsrHealth>;
  /** 16kHz・モノラル・s16leのPCM。起こした区間の時刻はPCMの頭からのミリ秒 */
  transcribe(pcm: Uint8Array, signal?: AbortSignal): Promise<AsrTranscription>;
  /** 文を同じ順のひらがなにする。多ければ分けて頼む */
  yomi(texts: readonly string[], signal?: AbortSignal): Promise<string[]>;
  /** 既定は文字起こしのモデル。targetでテロップのOCRを下ろせる */
  unload(signal?: AbortSignal, target?: 'asr' | 'ocr'): Promise<void>;
  /**
   * 1コマぶんの本体（A、B|Cの段、前のコマの段、次のコマの段。frames.tsのocrBody）を読ませる。
   * 前後の段を省いたときはprev・nextをfalseにする（番組の頭と終わり）
   */
  ocr(
    body: Uint8Array,
    options: { prev: boolean; next: boolean },
    signal?: AbortSignal,
  ): Promise<AsrOcr>;
  /** 番組1本ぶんの行から、索引に入れる行を決めさせる */
  judgeTelops(request: TelopJudgeRequest, signal?: AbortSignal): Promise<TelopJudgement>;
  /** モデルの取得の失敗の待ちを切り上げて、すぐやり直させる（取得中・取得済みなら何もしない） */
  fetchModel(signal?: AbortSignal): Promise<void>;
}

/**
 * asrのクライアントを作る。
 *
 * @param options 入力
 * @returns クライアント
 */
export function createAsrClient(options: AsrClientOptions): AsrClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = options.baseUrl.replace(/\/+$/, '');

  async function call<T>(
    path: string,
    init: { method: 'GET' | 'POST'; body?: Uint8Array | string; contentType?: string },
    schema: z.ZodType<T>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: init.method,
        ...(init.body === undefined ? {} : { body: init.body }),
        headers: init.contentType === undefined ? {} : { 'Content-Type': init.contentType },
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      });
    } catch (error) {
      // 呼び出し側の取り消しは、つながらないのとは別（そのまま投げる）
      if (signal?.aborted === true) throw error;
      throw new AsrError(
        'unreachable',
        `asrにつながらない（${path}）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const text = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (!response.ok) {
      const body = errorBodySchema.safeParse(json);
      const code = body.success ? body.data.code : undefined;
      const message = `asrが${response.status}を返した（${path}）：${code ?? text.slice(0, 200)}`;
      if (response.status === 409) throw new AsrError('busy', message, 409);
      if (response.status === 503 && code === 'gpu_memory') {
        throw new AsrError('gpu_memory', message, 503);
      }
      if (response.status === 503) throw new AsrError('not_ready', message, 503);
      if (response.status === 500 && code === 'cuda_error') {
        throw new AsrError('cuda_error', message, 500);
      }
      throw new AsrError('failed', message, response.status);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new AsrError(
        'bad_response',
        `asrの応答の形が違う（${path}）：${parsed.error.message.slice(0, 300)}`,
        response.status,
      );
    }
    return parsed.data;
  }

  return {
    health: (signal) =>
      call('/healthz', { method: 'GET' }, healthSchema, TIMEOUT_MS.health, signal),
    transcribe: (pcm, signal) =>
      call(
        '/v1/transcribe',
        { method: 'POST', body: pcm, contentType: 'application/octet-stream' },
        transcribeSchema,
        TIMEOUT_MS.transcribe,
        signal,
      ),
    async yomi(texts, signal) {
      const out: string[] = [];
      for (let at = 0; at < texts.length; at += YOMI_BATCH) {
        const batch = texts.slice(at, at + YOMI_BATCH);
        const { yomi } = await call(
          '/v1/yomi',
          {
            method: 'POST',
            body: JSON.stringify({ texts: batch }),
            contentType: 'application/json',
          },
          yomiSchema,
          TIMEOUT_MS.yomi,
          signal,
        );
        if (yomi.length !== batch.length) {
          throw new AsrError(
            'bad_response',
            `読みの数が合わない（${yomi.length}／${batch.length}）`,
          );
        }
        out.push(...yomi);
      }
      return out;
    },
    ocr: (body, { prev, next }, signal) =>
      call(
        `/v1/ocr${prev && next ? '' : `?${[prev ? '' : 'prev=0', next ? '' : 'next=0'].filter(Boolean).join('&')}`}`,
        { method: 'POST', body, contentType: 'application/octet-stream' },
        ocrSchema,
        TIMEOUT_MS.ocr,
        signal,
      ),
    judgeTelops: (request, signal) =>
      call(
        '/v1/telop/judge',
        { method: 'POST', body: JSON.stringify(request), contentType: 'application/json' },
        judgeSchema,
        TIMEOUT_MS.judge,
        signal,
      ),
    async unload(signal, target = 'asr') {
      await call(
        `/v1/unload?target=${target}`,
        { method: 'POST' },
        z.object({ unloaded: z.boolean() }),
        TIMEOUT_MS.unload,
        signal,
      );
    },
    async fetchModel(signal) {
      await call(
        '/v1/fetch',
        { method: 'POST' },
        z.object({ accepted: z.boolean() }),
        TIMEOUT_MS.fetch,
        signal,
      );
    },
  };
}

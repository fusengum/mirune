/**
 * mirakcのREST APIのクライアント。呼び出しはopenapi-fetch、応答の形はzodで検証する。
 *
 * mirakc A（全録）とmirakc B（予約・視聴）のどちらにも使う。取得するだけのURLは、URLの組み立てのみを行い、
 * 取得はworkerのアダプタが行う。
 *
 * @see docs/design/reservation.md §1.1
 * @module
 */
import createClient from 'openapi-fetch';
import { z } from 'zod';
import type { MirakcPaths } from './api-paths';
import {
  type MirakcRecordingScheduleInput,
  programSchema,
  recordingRecorderSchema,
  recordingScheduleSchema,
  serviceSchema,
  timeshiftRecordSchema,
  timeshiftRecorderSchema,
  tunerSchema,
  versionSchema,
} from './schema';

/** mirakcのAPIがHTTPのエラーを返したときの例外 */
export class MirakcApiError extends Error {
  /**
   * @param status HTTPのステータス
   * @param url 要求したURL
   * @param body 応答の本文（あれば。mirakcは400の理由を文で返す）
   */
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: string | null = null,
  ) {
    super(`mirakc の API が HTTP ${status} を返した: ${url}`);
    this.name = 'MirakcApiError';
  }
}

/** {@link createMirakcClient}の引数 */
export interface MirakcClientOptions {
  /** mirakcのURL（例：`http://127.0.0.1:40772`） */
  baseUrl: string;
  /** 要求に使うfetch。省略すると標準のfetch（テストで差し替える） */
  fetch?: typeof fetch;
  /** 1回の要求を待つ時間（ミリ秒）。省略すると30秒 */
  timeoutMs?: number;
}

/** {@link createMirakcClient}が返すクライアント */
export type MirakcClient = ReturnType<typeof createMirakcClient>;

/**
 * mirakcのREST API。呼び出しはopenapi-fetch（パスと入出力の型は、固定したmirakcのOpenAPIから）、
 * 応答の形はzodで検証し、違えば例外にする（外から来た値を信用しない）。HTTPのエラーは{@link MirakcApiError}にする
 *
 * @param options mirakcのURL、fetch、待つ時間
 * @returns mirakcのAPIを呼ぶ関数と、取得用のURLを作る関数の組
 */
export function createMirakcClient({
  baseUrl,
  fetch: doFetch = fetch,
  timeoutMs = 30_000,
}: MirakcClientOptions) {
  const url = (path: string) => new URL(path, baseUrl);
  const api = createClient<MirakcPaths>({
    baseUrl: url('/api').toString(),
    fetch: (request) => doFetch(request, { signal: AbortSignal.timeout(timeoutMs) }),
  });
  api.use({
    async onResponse({ response, request }) {
      if (response.ok) return undefined;
      const body = await response.text().catch(() => null);
      throw new MirakcApiError(response.status, request.url, body);
    },
  });

  const enc = encodeURIComponent;

  return {
    getVersion: async () => versionSchema.parse((await api.GET('/version')).data),
    getServices: async () => z.array(serviceSchema).parse((await api.GET('/services')).data),
    /** チューナーと、いま使っている利用者（mirakcのジョブは`job:<名前>`） */
    getTuners: async () => z.array(tunerSchema).parse((await api.GET('/tuners')).data),
    getTimeshiftRecorders: async () =>
      z.array(timeshiftRecorderSchema).parse((await api.GET('/timeshift')).data),
    getTimeshiftRecorder: async (recorder: string) =>
      timeshiftRecorderSchema.parse(
        (await api.GET('/timeshift/{recorder}', { params: { path: { recorder } } })).data,
      ),
    getRecords: async (recorder: string) =>
      z
        .array(timeshiftRecordSchema)
        .parse(
          (await api.GET('/timeshift/{recorder}/records', { params: { path: { recorder } } })).data,
        ),
    getRecord: async (recorder: string, recordId: number) =>
      timeshiftRecordSchema.parse(
        (
          await api.GET('/timeshift/{recorder}/records/{id}', {
            params: { path: { recorder, id: recordId } },
          })
        ).data,
      ),
    /** mirakcの拡張。局ごとの番組一覧 */
    getServicePrograms: async (mirakcServiceId: number) =>
      z.array(programSchema).parse(
        (
          await api.GET('/services/{id}/programs', {
            params: { path: { id: mirakcServiceId } },
          })
        ).data,
      ),
    /** 録画の切り出し元。書き込み済みの分だけを返して終わる。取得はworkerのアダプタが行う */
    recordStreamUrl: (recorder: string, recordId: number) =>
      url(`/api/timeshift/${enc(recorder)}/records/${recordId}/stream`),
    /**
     * 局の物理チャンネルの受信（チューナーを使う）。decode=0は復号しない（地デジのCDTは暗号化されていない）。
     * 取得はworkerのアダプタが行う
     */
    channelStreamUrl: (
      type: string,
      channel: string,
      options: { decode: boolean } = { decode: true },
    ) => url(`/api/channels/${enc(type)}/${enc(channel)}/stream?decode=${options.decode ? 1 : 0}`),

    /**
     * 局の受信（チューナーを使う。番組IDは要らない）。予約を自分で録るときに使う（docs/design/reservation.md §3.2の9）。
     * 取得はworkerのアダプタが行う
     */
    serviceStreamUrl: (mirakcServiceId: number) =>
      url(`/api/services/${mirakcServiceId}/stream?decode=1`),

    // --- 予約録画（recording API。予約・視聴用のmirakc Bで使う。docs/design/reservation.md §1.1） ---

    /** 予約の一覧（終わった予約も開始から15時間は残る） */
    getRecordingSchedules: async () =>
      z.array(recordingScheduleSchema).parse((await api.GET('/recording/schedules')).data),
    /** 1つの予約。BのEPGにない番組、予約のない番組は404 */
    getRecordingSchedule: async (programId: number) =>
      recordingScheduleSchema.parse(
        (await api.GET('/recording/schedules/{programId}', { params: { path: { programId } } }))
          .data,
      ),
    /**
     * 予約を登録する。201で登録した予約を返す。BのEPGにない番組は404、同じ番組の予約があれば400（AlreadyExists）、
     * contentPathが不正（絶対パス、basedirの外）なら400
     */
    addRecordingSchedule: async (input: MirakcRecordingScheduleInput) =>
      recordingScheduleSchema.parse((await api.POST('/recording/schedules', { body: input })).data),
    /** 予約を消す（録画中なら録画も止まる）。どの状態でも200で、イベントは出ない */
    deleteRecordingSchedule: async (programId: number): Promise<void> => {
      await api.DELETE('/recording/schedules/{programId}', { params: { path: { programId } } });
    },
    /** 録画中の予約の一覧 */
    getRecordingRecorders: async () =>
      z.array(recordingRecorderSchema).parse((await api.GET('/recording/recorders')).data),
    /** 予約を残したまま録画を止める（stoppedが出て、予約はfinishedになる） */
    deleteRecordingRecorder: async (programId: number): Promise<void> => {
      await api.DELETE('/recording/recorders/{programId}', { params: { path: { programId } } });
    },
    /** 今すぐ録る（放送中の番組を途中から）。入力は予約の登録と同じ */
    startRecording: async (input: MirakcRecordingScheduleInput): Promise<void> => {
      await api.POST('/recording/recorders', { body: input });
    },
  };
}

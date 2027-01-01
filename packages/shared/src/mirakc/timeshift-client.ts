/**
 * 全録（mirakc A）を読むクライアント。
 *
 * チューナー別のmirakcの形では、録画器ごとにチューナー別のmirakcのURLが違う。チューナー別のmirakcの一覧は、mirakc Aの状態ディレクトリの
 * layout.tsv（entrypointが置く、動いているチューナー別のmirakcの正）から読む。layout.tsvがなければ1プロセスの形として、
 * baseUrl（MIRAKC_A_URL）を使う。録画器がどのチューナー別のmirakcにあるかは、各チューナー別のmirakcの /api/timeshift に問い合わせて覚える。
 * MirakcClientと同じ形にして、読む側（突き合わせ、番組情報、health、再生、変換など）を変えずに使えるようにする。
 *
 * @see docs/design/timeshift-hot-change.md §4.8
 * @module
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type MirakcClient, type MirakcClientOptions, createMirakcClient } from './client';

/** {@link createMirakcAClient}の引数 */
export interface MirakcAClientOptions extends MirakcClientOptions {
  /** mirakc Aの状態ディレクトリ（MIRUNE_MIRAKC_A_DIR）。なければ1プロセスの形（baseUrlのみ） */
  stateDir?: string;
  /** ファイルを読む（試験用の差し替え）。なければnull */
  readText?: (path: string) => Promise<string | null>;
  /** チューナー別のmirakcの一覧を読み直す間隔（ミリ秒）。省略すると2秒 */
  layoutCacheMs?: number;
  /** 録画器・局のあるチューナー別のmirakcを問い合わせ直す間隔（ミリ秒）。省略すると30秒 */
  locationCacheMs?: number;
  /** 現在時刻（UNIXミリ秒）を返す（試験用の差し替え）。省略するとDate.now */
  now?: () => number;
}

/** 全録（mirakc A）を読むクライアント。{@link MirakcClient}と同じ形で、録画器のあるチューナー別のmirakcを選ぶ */
export interface MirakcAClient extends MirakcClient {
  /** 全録のmirakcのURL（チューナー別のmirakcの形ならチューナー別のmirakcごと。1プロセスの形ならbaseUrlのみ） */
  endpoints: () => Promise<string[]>;
  /** 録画器のあるチューナー別のmirakcのURL。1プロセスの形ならbaseUrl。見つからなければ例外 */
  baseUrlFor: (recorder: string) => Promise<string>;
}

/** 録画器・局のあるチューナー別のmirakcが分からない（チューナー別のmirakcが起動し直している途中など）。記録がないこと（404）とは分ける */
export class TimeshiftLocationError extends Error {
  /**
   * @param target 探した録画器の名前か、局のID
   */
  constructor(readonly target: string) {
    super(`全録のチューナー別のmirakcが見つからない: ${target}`);
    this.name = 'TimeshiftLocationError';
  }
}

/**
 * layout.tsv（1行に1つ：名前、ポート）からチューナー別のmirakcのURLを作る。ホストはbaseUrlのまま、ポートだけをチューナー別のmirakcのものにする。
 * layout.tsvがなければ（null）[baseUrl]
 *
 * @param baseUrl mirakc Aの基準のURL
 * @param layout layout.tsvの中身。なければnull
 * @returns チューナー別のmirakcのURL
 */
export function shardEndpoints(baseUrl: string, layout: string | null): string[] {
  if (layout === null) return [baseUrl];
  const urls: string[] = [];
  for (const line of layout.split('\n')) {
    const [name, port] = line.split('\t');
    if (name === undefined || name === '' || port === undefined || !/^\d+$/.test(port.trim())) {
      continue;
    }
    const url = new URL(baseUrl);
    url.port = port.trim();
    urls.push(url.toString().replace(/\/+$/, ''));
  }
  return urls;
}

const readTextFile = (path: string) => readFile(path, 'utf8').catch(() => null);

/**
 * 全録（mirakc A）を読むクライアントを作る。stateDirがなければ1プロセスの形として、baseUrlだけを使う
 *
 * @param options mirakc AのURL、状態ディレクトリ、試験用の差し替え
 * @returns クライアント
 */
export function createMirakcAClient(options: MirakcAClientOptions): MirakcAClient {
  const { baseUrl, stateDir } = options;
  const now = options.now ?? (() => Date.now());
  const readText = options.readText ?? readTextFile;
  const layoutCacheMs = options.layoutCacheMs ?? 2_000;
  const locationCacheMs = options.locationCacheMs ?? 30_000;

  const clients = new Map<string, MirakcClient>();
  const clientOf = (url: string): MirakcClient => {
    let client = clients.get(url);
    if (client === undefined) {
      client = createMirakcClient({
        baseUrl: url,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      });
      clients.set(url, client);
    }
    return client;
  };
  const primary = clientOf(baseUrl);

  let layoutAt = Number.NEGATIVE_INFINITY;
  let lastEndpoints: string[] = [baseUrl];
  const endpoints = async (): Promise<string[]> => {
    if (stateDir === undefined) return [baseUrl];
    if (now() - layoutAt < layoutCacheMs) return lastEndpoints;
    const text = await readText(join(stateDir, 'layout.tsv'));
    lastEndpoints = shardEndpoints(baseUrl, text);
    layoutAt = now();
    return lastEndpoints;
  };

  // 録画器 → チューナー別のmirakcのURL、局（mirakcのサービスID） → チューナー別のmirakcのURL
  const recorderAt = new Map<string, string>();
  const serviceAt = new Map<number, string>();
  let recordersAt = Number.NEGATIVE_INFINITY;
  let servicesAt = Number.NEGATIVE_INFINITY;

  /**
   * チューナー別のmirakcごとに問い合わせる。止まっているチューナー別のmirakcは飛ばす（そのチューナー別のmirakcの録画器は見つからない）
   *
   * @param urls チューナー別のmirakcのURL
   */
  const learnRecorders = async (urls: readonly string[]) => {
    const results = await Promise.allSettled(
      urls.map((url) => clientOf(url).getTimeshiftRecorders()),
    );
    recorderAt.clear();
    results.forEach((result, i) => {
      const url = urls[i];
      if (result.status !== 'fulfilled' || url === undefined) return;
      for (const recorder of result.value) recorderAt.set(recorder.name, url);
    });
    recordersAt = now();
  };
  const learnServices = async (urls: readonly string[]) => {
    const results = await Promise.allSettled(urls.map((url) => clientOf(url).getServices()));
    serviceAt.clear();
    results.forEach((result, i) => {
      const url = urls[i];
      if (result.status !== 'fulfilled' || url === undefined) return;
      for (const service of result.value) serviceAt.set(service.id, url);
    });
    servicesAt = now();
  };

  const baseUrlFor = async (recorder: string): Promise<string> => {
    const urls = await endpoints();
    if (urls.length === 1 && urls[0] !== undefined) return urls[0];
    const known = recorderAt.get(recorder);
    if (known !== undefined && urls.includes(known) && now() - recordersAt < locationCacheMs) {
      return known;
    }
    await learnRecorders(urls);
    const found = recorderAt.get(recorder);
    if (found === undefined) throw new TimeshiftLocationError(recorder);
    return found;
  };

  const serviceUrlFor = async (mirakcServiceId: number): Promise<string> => {
    const urls = await endpoints();
    if (urls.length === 1 && urls[0] !== undefined) return urls[0];
    const known = serviceAt.get(mirakcServiceId);
    if (known !== undefined && urls.includes(known) && now() - servicesAt < locationCacheMs) {
      return known;
    }
    await learnServices(urls);
    const found = serviceAt.get(mirakcServiceId);
    if (found === undefined) throw new TimeshiftLocationError(String(mirakcServiceId));
    return found;
  };

  /**
   * すべてのチューナー別のmirakcに問い合わせてまとめる。1つでも応えなければ例外（1プロセスの形でmirakcが応えないときと同じ）
   *
   * @param read 1つのチューナー別のmirakcから読む関数
   * @returns すべての結果をつないだ並び
   */
  const fromAll = async <T>(read: (client: MirakcClient) => Promise<T[]>): Promise<T[]> => {
    const urls = await endpoints();
    const lists = await Promise.all(urls.map((url) => read(clientOf(url))));
    return lists.flat();
  };

  return {
    ...primary,
    endpoints,
    baseUrlFor,
    getVersion: async () => {
      const urls = await endpoints();
      if (urls.length === 0) throw new TimeshiftLocationError('全録のチューナー別のmirakcがない');
      const [first, ...rest] = urls as [string, ...string[]];
      // どのチューナー別のmirakcも応えることを確かめ、版は最初のチューナー別のmirakcのものを返す（チューナー別のmirakcはすべて同じイメージ）
      const [version] = await Promise.all([
        clientOf(first).getVersion(),
        ...rest.map((url) => clientOf(url).getVersion()),
      ]);
      return version;
    },
    getTimeshiftRecorders: async () => {
      const urls = await endpoints();
      const lists = await Promise.all(urls.map((url) => clientOf(url).getTimeshiftRecorders()));
      if (urls.length > 1) {
        recorderAt.clear();
        lists.forEach((list, i) => {
          for (const recorder of list) recorderAt.set(recorder.name, urls[i] ?? baseUrl);
        });
        recordersAt = now();
      }
      return lists.flat();
    },
    getServices: async () => {
      const services = await fromAll((client) => client.getServices());
      // 同じ局は1つにする（チューナー別のmirakcは電波ごとなので重ならない見込み）
      const byId = new Map(services.map((service) => [service.id, service]));
      return [...byId.values()];
    },
    getServicePrograms: async (mirakcServiceId: number) =>
      clientOf(await serviceUrlFor(mirakcServiceId)).getServicePrograms(mirakcServiceId),
    getTimeshiftRecorder: async (recorder: string) =>
      clientOf(await baseUrlFor(recorder)).getTimeshiftRecorder(recorder),
    getRecords: async (recorder: string) =>
      clientOf(await baseUrlFor(recorder)).getRecords(recorder),
    getRecord: async (recorder: string, recordId: number) =>
      clientOf(await baseUrlFor(recorder)).getRecord(recorder, recordId),
    // URLだけを返すので、録画器のあるチューナー別のmirakcは覚えているもので決める。読む側は先にgetRecord（チューナー別のmirakcを問い合わせる）を呼ぶ
    recordStreamUrl: (recorder: string, recordId: number) => {
      const url =
        lastEndpoints.length === 1 && lastEndpoints[0] !== undefined
          ? lastEndpoints[0]
          : (recorderAt.get(recorder) ?? baseUrl);
      return clientOf(url).recordStreamUrl(recorder, recordId);
    },
  };
}

/**
 * 再生セッションのHLSのファイル（プレイリスト・初期化ファイル・セグメント・字幕・データ放送）を返す。
 *
 * 呼び出すのは、HLSのファイルを配信するAPI route。streamerがセッションのディレクトリに書いたファイルを読むのみで、
 * 書き込みはしない。URLから取り込むのは、UUIDの形のセッションIDと許可したファイル名だけにする。
 *
 * @see docs/design/playback.md §12.4
 * @module
 */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CAPTIONS_FILE,
  PLAYLIST_FILE,
  DATA_BROADCAST_FILE,
  isHlsFileName,
  sessionIdSchema,
} from '@mirune/shared/playback';
import { fileResponse, lengthHeaders } from './file-response';

/** 拡張子ごとのContent-Type。ここにない拡張子は`application/octet-stream`で返す */
const contentTypes: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4s': 'video/mp4',
  // 字幕だけのTS（captions.ts）
  '.ts': 'video/mp2t',
  // データ放送のメッセージ（data.jsonl）
  '.jsonl': 'application/x-ndjson',
};

/** 書き出しの間も伸び続けるファイル（ブラウザがRangeで読み足す）。なければすぐ404で返し、待たない */
const GROWING_FILES = new Set([CAPTIONS_FILE, DATA_BROADCAST_FILE]);

/**
 * 指定した時間だけ待つ
 *
 * @param ms 待つ長さ（ミリ秒）
 * @returns 待ち終わったら解決するPromise
 */
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * ファイルが存在するか
 *
 * @param path 調べるファイルのパス
 * @returns 通常のファイルとして存在すればtrue
 */
const exists = async (path: string): Promise<boolean> =>
  (await stat(path).catch(() => null))?.isFile() === true;

/** `serveHlsFile`の待ち時間の設定（主にテスト用） */
export interface ServeOptions {
  /**
   * 初期化ファイル・セグメントがまだなければ、セッションが生きている間（ディレクトリがある）に限って、この長さまで待つ
   * （ミリ秒）。プレイリストに載った直後のセグメントの要求が、書き終わりより早く着いたときに404で返すと、hls.jsが
   * 1秒以上待ってから取り直すので、その遅れをなくす。既定は1500
   */
  waitMs?: number;
  /** ファイルができたかを確かめる間隔（ミリ秒）。既定は25 */
  pollMs?: number;
  /**
   * 伸びている途中（eventで、まだENDLISTのない）のプレイリストのセグメントがこの数に満たなければ、増えるのをこの長さまで
   * 待ってから返す（ミリ秒）。セグメントが1つしかないプレイリストを読んだiPhoneのSafariが、最初のセグメントを受け取っては
   * 捨てて取り直し続けるため（docs/design/playback.md §12.4）。既定は2500。0で待たない
   */
  playlistWaitMs?: number;
  /** 待つ目安のセグメントの数。既定は`MIN_LIVE_SEGMENTS` */
  minLiveSegments?: number;
}

/**
 * 伸びている途中のプレイリストに、少なくともこの数のセグメントが載るまで返すのを待つ。Appleのプレーヤーはライブの
 * プレイリストを終わりから3つ分の目標の長さ（EXT-X-TARGETDURATION）手前から始めようとするので、その数に合わせる
 */
export const MIN_LIVE_SEGMENTS = 3;

/**
 * プレイリストの中身から、セグメントの数と、まだ伸びる途中か（eventでENDLISTがない）を読む。副作用なし
 *
 * @param text プレイリスト（m3u8）の中身
 * @returns セグメントの数と、伸びる途中か
 */
export function describePlaylist(text: string): { segments: number; growing: boolean } {
  const segments = (text.match(/^#EXTINF:/gm) ?? []).length;
  const growing =
    /^#EXT-X-PLAYLIST-TYPE:EVENT\s*$/m.test(text) && !/^#EXT-X-ENDLIST\s*$/m.test(text);
  return { segments, growing };
}

/**
 * プレイリストに「頭から始める」（`EXT-X-START:TIME-OFFSET=0`）を足す。副作用なし。
 *
 * セッションのプレイリストは、頼まれた位置から始まる。Appleのプレーヤーは、伸びている途中（eventでENDLISTがない）の
 * プレイリストを生放送とみなし、終わりから目標の長さ3つ分手前から始める。変換済みのリマックスは速く、最初に読んだ
 * ときにセグメントが多いので、そのままでは頭（頼まれた位置）ではなく先の方から始まってしまう。
 * hls.jsは始める位置を画面が渡すので影響を受けない
 *
 * @see docs/design/playback.md §12.5
 * @param text プレイリスト（m3u8）の中身
 * @returns `EXT-X-START`を足したプレイリスト。`#EXTM3U`で始まらない、または`EXT-X-START`がすでにあるときはそのまま
 */
export function startAtHead(text: string): string {
  if (!text.startsWith('#EXTM3U') || /^#EXT-X-START:/m.test(text)) return text;
  return text.replace(/^#EXTM3U[^\n]*\n/, (line) => `${line}#EXT-X-START:TIME-OFFSET=0\n`);
}

/**
 * 伸びる途中のプレイリストが短い間（セグメントが`min`に満たない間）、増えるのを待つ
 *
 * @param path プレイリストのパス
 * @param sessionDir セッションのディレクトリ。消えていれば（セッションが終わっていれば）待たない
 * @param min 待つ目安のセグメントの数
 * @param waitMs 待つ長さの上限（ミリ秒）
 * @param pollMs 確かめる間隔（ミリ秒）
 * @returns 待った長さ（ミリ秒）。プレイリストが読めないとき、セッションが終わったときは0
 */
async function waitForPlaylistToGrow(
  path: string,
  sessionDir: string,
  min: number,
  waitMs: number,
  pollMs: number,
): Promise<number> {
  const startedAt = Date.now();
  for (;;) {
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null) return 0;
    const { segments, growing } = describePlaylist(text);
    if (!growing || segments >= min) return Date.now() - startedAt;
    if (Date.now() - startedAt >= waitMs) return Date.now() - startedAt;
    // セッションが終わっていれば（ディレクトリが消えた）待たない
    if ((await stat(sessionDir).catch(() => null))?.isDirectory() !== true) return 0;
    await sleep(pollMs);
  }
}

/**
 * セッションのファイルを返す。URLから取り込むのは、UUIDの形のセッションIDと、
 * 許可した名前（index.m3u8、master.m3u8、init.mp4、seg_NNNNN.m4s、captions.ts、data.jsonl）だけ。これ以外は404。
 * 字幕とデータ放送のファイルは、字幕・データ放送のない番組では作られない（404のまま）。
 *
 * メディアのプレイリストは、セグメントが増えるのを待ってから、頭から始める指定（`startAtHead`）を足して返す。
 * マスターはそのまま返す。
 *
 * @param hlsDir セッションのディレクトリを置くディレクトリ
 * @param sessionId セッションのID（UUID）
 * @param file ファイル名
 * @param range Rangeヘッダーの値。なければnull
 * @param options 待ち時間の設定
 * @returns ファイルの応答。名前が許可されていない、ファイルがない場合は404
 */
export async function serveHlsFile(
  hlsDir: string,
  sessionId: string,
  file: string,
  range: string | null,
  options: ServeOptions = {},
): Promise<Response> {
  if (!sessionIdSchema.safeParse(sessionId).success || !isHlsFileName(file)) {
    return new Response(null, { status: 404 });
  }
  const extension = file.slice(file.lastIndexOf('.'));
  const path = join(hlsDir, sessionId, file);
  const growing = GROWING_FILES.has(file);
  // 断片の数待ちと「頭から始める」は、メディアのプレイリストのみ。マスターはそのまま返す
  const media = file === PLAYLIST_FILE;
  if (media) {
    const playlistWaitMs = options.playlistWaitMs ?? 2500;
    if (playlistWaitMs > 0) {
      const waited = await waitForPlaylistToGrow(
        path,
        join(hlsDir, sessionId),
        options.minLiveSegments ?? MIN_LIVE_SEGMENTS,
        playlistWaitMs,
        options.pollMs ?? 25,
      );
      if (waited >= 100) console.info(`再生のプレイリストの断片が増えるのを${waited}ミリ秒待った`);
    }
  }
  if (extension === '.m3u8') {
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text === null) return new Response(null, { status: 404 });
    const body = Buffer.from(media ? startAtHead(text) : text);
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'application/vnd.apple.mpegurl',
        'cache-control': 'no-store',
        ...lengthHeaders(body.byteLength),
      },
    });
  }
  if (!growing && !(await exists(path))) {
    const waitMs = options.waitMs ?? 1500;
    const pollMs = options.pollMs ?? 25;
    const sessionAlive = (await stat(join(hlsDir, sessionId)).catch(() => null))?.isDirectory();
    if (waitMs > 0 && sessionAlive === true) {
      const startedAt = Date.now();
      while (Date.now() - startedAt < waitMs && !(await exists(path))) await sleep(pollMs);
      console.warn(
        `再生の${file}がまだなかったので${Date.now() - startedAt}ミリ秒待った（${(await exists(path)) ? 'できた' : 'できなかった'}）`,
      );
    }
  }
  return fileResponse(path, {
    contentType: contentTypes[extension] ?? 'application/octet-stream',
    // 字幕・データ放送は伸びるので毎回取り直す。初期化ファイルと断片は、同じ名前なら中身が変わらない
    cacheControl: growing ? 'no-store' : 'private, max-age=600',
    range,
    // 断片は1〜3MBほど。一括で返す
    inMemoryLimit: 16 * 1024 * 1024,
  });
}

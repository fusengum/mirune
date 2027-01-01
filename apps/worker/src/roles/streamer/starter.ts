/**
 * 再生の依頼を、ffmpegのプロセス（と、記録を流すfeeder）にする。
 *
 * - convertedの1080p：元の解像度のままリマックスする（-c copy）。途中からは-ssで。
 * - convertedの720p・480p：HEVCを復号して縮小し、H.264にする。
 * - broadcast：全録の記録を読み（リングを直接、読めなければmirakcのAPI）、標準入力から流してH.264にする。
 *   途中からは、時刻から推定したバイト位置を読み、最初のPTSで補正して始める（locate.ts）。
 *
 * 呼び出す外部コマンドはffmpeg、tsreadex。{@link SessionManager}が依頼ごとに呼び出す。キューは使わない。
 *
 * @see docs/design/playback.md §9
 * @module
 */
import { createReadStream } from 'node:fs';
import { open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import type { Logger } from 'pino';
import type { MirakcClient } from '@mirune/shared/mirakc';
import {
  DATA_BROADCAST_FILE,
  MASTER_PLAYLIST_FILE,
  type MediaSection,
  type SessionInfo,
  type StartSessionRequest,
} from '@mirune/shared/playback';
import { chooseStreamCodec, isNativeResolution } from '@mirune/shared/domain';
import {
  type DataBroadcastWriter,
  basePtsForSeek,
  createDataBroadcastWriter,
} from '../../adapters/bml/decode';
import { hlsInvocation } from '../../adapters/ffmpeg/hls';
import { countSegments, mergePlaylists, readSections } from '../../adapters/ffmpeg/sections';
import {
  type AudioChoice,
  type StreamEncoder,
  cudaCacheEnv,
  hlsTranscodeInvocation,
} from '../../adapters/ffmpeg/transcode';
import { feed } from '../../adapters/playback/feeder';
import { createLeadTrimmer } from '../../adapters/playback/lead-trim';
import { trimLastSegmentAudio } from '../../adapters/playback/fmp4-tail';
import { locateByTime } from '../../adapters/playback/locate';
import {
  type ProgramMap,
  hasDataBroadcastPackets,
  mergeProgramMaps,
  readProgramMaps,
} from '../../adapters/playback/pmt';
import type { ReaderSnapshot, RecordReader } from '../../adapters/playback/record-reader';
import {
  TS_PACKET,
  ptsDiffSec,
  readFirstVideoPts,
  readStartLeadSec,
} from '../../adapters/playback/ts-time';
import { run } from '../../adapters/process/run';
import { pipeThroughTsreadex } from '../../adapters/tsreadex';
import { PathRejected, resolveExistingFileInside } from '../../adapters/storage';
import { forTsreadex, resolveAudio } from './audio-choice';
import {
  type BroadcastInput,
  type BroadcastInputDeps,
  createBroadcastInputs,
} from './broadcast-input';
import type { HlsProcess, SessionStarter, StartedSession } from './sessions';
import { StreamerFailure } from './sessions';

/**
 * 途中の位置を調べるときに読む長さ。映像のPESの先頭は1フレームごと（33ミリ秒、12Mbpsで約50KB）に
 * あるので、これで足りる。読めなければPEEK_RETRY_BYTESで読み直す
 */
const PEEK_BYTES = 256 * 1024;
/** 映像PTSが見つからないときに、読み直すバイト数 */
const PEEK_RETRY_BYTES = 2 * 1024 * 1024;
/** 録画中の番組で、読める範囲の先からこの秒数は手前を始点の上限にする（先頭まで読み切らないように） */
const LIVE_EDGE_MARGIN_SEC = 4;
/** 録画中の記録の読める範囲を見に行く間隔 */
const FOLLOW_POLL_MS = 2000;
/** 読める範囲の問い合わせを使い回す時間（feederと状態の問い合わせで重ならないように） */
const SNAPSHOT_TTL_MS = 1000;
/** 記録の先頭のPTSを覚えておく記録の数 */
const FIRST_PTS_CACHE = 64;
/**
 * PAT・PMTを読むために先頭から読む長さ。PMTは100ミリ秒ごとなので、放送画質（約2MB/秒）でも
 * 変換済み（約0.85MB/秒）でも1MBに数本入る
 */
const PMT_PEEK_BYTES = 1024 * 1024;
/** データ放送の取り出しで、変換済みのファイルを読む1回の長さ（バイト）。間隔と合わせて約25MB/秒で、ffmpegの読みを邪魔しない */
const BML_READ_CHUNK = 1024 * 1024;
/** データ放送の取り出しで、変換済みのファイルを読む間隔（ミリ秒） */
const BML_READ_INTERVAL_MS = 40;
/** 変換済みの途中から読むとき、推定した位置よりこの秒数だけ手前から読む（カルーセルの取りこぼしを減らす） */
const BML_SEEK_MARGIN_SEC = 15;
/**
 * 変換済みのデータ放送を、再生の進みよりこの秒数以上先まで書かない（開始からの経過時間で測る）。
 * 一気に書くとブラウザが開始直後に数MBを取りに行き、回線の細い経路で映像のセグメントと取り合うため。
 * ブラウザは再生位置までの行しか使わない。遠くへの移動はセッションの作り直しになるので、先はこれで足りる
 */
const BML_WRITE_AHEAD_SEC = 120;
/** 書く進みが先に行きすぎたときに、追いつくまで待つ間隔（ミリ秒） */
const BML_PACE_CHECK_MS = 500;

/** {@link createSessionStarter}の依存 */
export interface StarterDeps {
  /** ffmpegのパス */
  ffmpeg: string;
  /** 放送画質の記録をffmpegの前に通すtsreadex（adapters/tsreadex.ts）。なければ通さずに流す */
  tsreadex?: string | null;
  /** 映像の変換に使うエンコーダー。再生を始めるたびに読む */
  encoder: StreamEncoder;
  /** VA-API（IntelとAMDのGPU）のレンダーノード。encoderがvaapiのとき渡す */
  vaapiDevice?: string | null;
  /** 変換版のディレクトリ。convertedのpathはこの下であること */
  archiveRoot: string;
  /** リングのディレクトリ。broadcastのringのパスはこの下であること。直接読めなければAPIで読む */
  ringRoot: string;
  /** HEVCを再生できる端末にHEVCで送る（既定はtrue）。実機のエンコーダーでHEVCが動かないとき、falseにする */
  hevcEnabled?: boolean;
  /** NVENCのffmpegに渡すCUDAのJITキャッシュのディレクトリ（CUDA_CACHE_PATH）。なければ渡さない */
  cudaCacheDir?: string | undefined;
  /** mirakc A。なければ放送画質の再生はできない */
  mirakc: Pick<MirakcClient, 'getRecord' | 'recordStreamUrl'> | null;
  /** ログの出力先 */
  log: Logger;
  /** 現在時刻（UNIXミリ秒）を返す関数（試験用） */
  now?: () => number;
  /** 伸びているファイルの読み手の余白と終わりの判定（テスト用） */
  growing?: BroadcastInputDeps['growing'];
}

/**
 * 変換済みの番組を変換し直す再生か。重いので、CPUで変換するマシンでは1本ずつにする（index.ts）
 *
 * @param request 再生の依頼
 * @returns 変換し直す再生ならtrue
 */
export const isHeavyRequest = (request: StartSessionRequest): boolean =>
  request.source === 'converted' && !canCopyConverted(request);

/**
 * 変換済みの番組を、変換せずに（HEVCのまま`-c copy`で）流せるか。元の解像度で、かつ端末がHEVCを再生できるとき。
 * HEVCを再生できない端末では、元の解像度でもH.264に変換する（低い解像度と同じGPUの変換になる）
 *
 * @param request 変換済みの番組の再生の依頼
 * @returns 変換せずに流せるならtrue
 */
export const canCopyConverted = (
  request: Extract<StartSessionRequest, { source: 'converted' }>,
): boolean =>
  isNativeResolution(request.resolution, request.sourceHeight) && request.codecs.includes('hevc');

/**
 * ffmpegのプロセスを起こし、{@link HlsProcess}にする
 *
 * @param options ffmpegの起動の指定
 * @param controller 止めるためのコントローラー
 * @param timings 開始の内訳（ミリ秒）を書き込む先。ffmpegの標準エラーのマーカーの時刻を入れる
 * @param onFinished ffmpegが最後まで書き終えたとき（止められたときは呼ばない）に、doneを解決する前に行う後始末
 * @returns セグメントを作るプロセス
 */
function ffmpegProcess(
  options: Parameters<typeof run>[0],
  controller: AbortController,
  timings: Record<string, number> | undefined,
  onFinished: () => Promise<void>,
): HlsProcess {
  const spawnedAt = performance.now();
  const markers: [RegExp, string][] = [
    [/^Input #0/, 'ffmpegInput'],
    [/^Output #0/, 'ffmpegOutput'],
  ];
  const done = run({
    ...options,
    ...(timings === undefined
      ? {}
      : {
          onStderrLine: (line: string) => {
            // Input #0：入力の解析が終わった。Output #0：最初のフレームがフィルターを通り、エンコーダーが開いた
            for (const [pattern, name] of markers) {
              if (timings[name] === undefined && pattern.test(line)) {
                timings[name] = Math.round(performance.now() - spawnedAt);
              }
            }
          },
        }),
    signal: controller.signal,
    timeoutMs: 24 * 3_600_000,
  }).then(
    async (result) => {
      if (result.exitCode === 0 && !controller.signal.aborted) await onFinished();
      return {
        ok: result.exitCode === 0 || controller.signal.aborted,
        message: result.stderrTail,
      };
    },
    (error: unknown) => ({ ok: false, message: String(error) }),
  );
  void done.then(() => {
    controller.abort();
  });
  return {
    done,
    stop: () => {
      controller.abort();
    },
  };
}

/**
 * 読める範囲の問い合わせを、短い間は使い回す（feederと状態の問い合わせで重ならないように）
 *
 * @param read 読める範囲を調べる関数
 * @param now 現在時刻（UNIXミリ秒）を返す関数
 * @returns 使い回す関数
 */
function memoizeSnapshot(
  read: () => Promise<ReaderSnapshot>,
  now: () => number,
): () => Promise<ReaderSnapshot> {
  let cached: { at: number; value: Promise<ReaderSnapshot> } | null = null;
  return () => {
    const current = now();
    if (cached !== null && current - cached.at < SNAPSHOT_TTL_MS) return cached.value;
    const value = read();
    cached = { at: current, value };
    value.catch(() => {
      if (cached?.value === value) cached = null;
    });
    return value;
  };
}

/**
 * 指定の時間だけ待つ。中止されたら、すぐ戻る
 *
 * @param ms 待つ時間（ミリ秒）
 * @param signal 中止のシグナル
 * @returns 待ち終わったとき（中止も含む）に解決する
 */
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

/**
 * ファイルの一部を読む（先頭のPAT・PMTと映像のPTS、末尾のPTS）
 *
 * @param path ファイルのパス
 * @param position 読み始めるバイト位置
 * @param length 読むバイト数
 * @returns 読めたバイト列
 */
async function readFilePart(path: string, position: number, length: number): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, Math.max(0, position));
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * 区間ごとに作るときの音声の選び方にする。PIDを外し、順番（と二か国語の指定）だけにする
 *
 * @param choice 音声の選択
 * @returns PIDを外した音声の選択
 */
export const sectionAudio = (choice: AudioChoice): AudioChoice => ({
  index: choice.index,
  ...(choice.dualMono === undefined ? {} : { dualMono: choice.dualMono }),
});

/**
 * ESの構成から、セッションの状態に載せる項目を作る
 *
 * @param map ES構成。読めなければnull
 * @returns 字幕・データ放送の有無と、音声の本数
 */
const streamsInfo = (
  map: ProgramMap | null,
): { captions: boolean; dataBroadcast: boolean; audioCount: number } => ({
  captions: (map?.captions.length ?? 0) > 0,
  dataBroadcast: map?.dataBroadcast ?? false,
  audioCount: map?.audios.length ?? 0,
});

/** 記録のどこでPMTを読むか（全体に対する割合）。先頭は前の番組の余白なので、途中のバージョンも見る */
const PMT_SAMPLE_FRACTIONS = [0, 0.25, 0.5, 0.75, 1] as const;

/**
 * 記録のところどころ（先頭、1/4、1/2、3/4、末尾）と始める位置でPAT・PMTを読み、全体の構成（merged）と
 * 始める位置の構成（atStart）を返す。番組の途中から現れる副音声（解説放送）を数え、始める位置にあるかを見分ける。
 * 読めない位置は飛ばす（録画中で末尾がまだないなど）
 *
 * @param readAt 位置からPMTを読むバイト列を返す関数
 * @param sizeBytes 記録の大きさ（バイト）
 * @param startPosition 始める位置（バイト）
 * @returns 全体の構成と、始める位置の構成
 */
async function sampleProgramMaps(
  readAt: (position: number) => Promise<Uint8Array>,
  sizeBytes: number,
  startPosition: number,
): Promise<{ merged: ProgramMap | null; atStart: ProgramMap | null }> {
  const positions = new Set<number>([Math.max(0, startPosition)]);
  if (sizeBytes > PMT_PEEK_BYTES) {
    for (const fraction of PMT_SAMPLE_FRACTIONS) {
      const at = Math.min(Math.floor(sizeBytes * fraction), sizeBytes - PMT_PEEK_BYTES);
      positions.add(Math.max(0, at - (at % TS_PACKET)));
    }
  }
  const all: ProgramMap[] = [];
  let atStart: ProgramMap | null = null;
  let dataPackets = false;
  for (const position of positions) {
    let maps: ProgramMap[] = [];
    try {
      const buf = await readAt(position);
      maps = readProgramMaps(buf);
      const map = mergeProgramMaps(maps);
      if (map?.dataBroadcast === true && hasDataBroadcastPackets(buf, map)) dataPackets = true;
    } catch {
      continue;
    }
    all.push(...maps);
    if (position === Math.max(0, startPosition)) atStart = mergeProgramMaps(maps);
  }
  const merged = mergeProgramMaps(all);
  // PMTにデータ放送があっても、どの位置にもパケットがなければ（変換で除いた番組）、ないものとして扱う
  const noData = (map: ProgramMap | null): ProgramMap | null =>
    map !== null && map.dataBroadcast && !dataPackets ? { ...map, dataBroadcast: false } : map;
  return { merged: noData(merged), atStart: noData(atStart) };
}

/**
 * 変換済みのファイルを読んでデータ放送を取り出す。ffmpegと同じファイルを別に読むので、少しずつ（1MBごとに
 * 40ミリ秒休む）読んで、セグメントの書き出しを邪魔しない。書いた時刻が再生の進み（開始からの経過時間）より
 * BML_WRITE_AHEAD_SEC以上先になったら、追いつくまで待つ。止められたら（セッションの終了）読むのをやめる
 *
 * @param path 変換済みのファイルのパス
 * @param start 読み始めるバイト位置
 * @param writer データ放送の書き出し
 * @param signal 中止のシグナル
 * @param log ログの出力先
 */
async function pumpFileToWriter(
  path: string,
  start: number,
  writer: DataBroadcastWriter,
  signal: AbortSignal,
  log: Logger,
): Promise<void> {
  const stream = createReadStream(path, { start, highWaterMark: BML_READ_CHUNK });
  const onAbort = () => {
    stream.destroy();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const startedAt = Date.now();
  const elapsedSec = () => (Date.now() - startedAt) / 1000;
  // 関数にして呼ぶ（型の絞り込みで「常にfalse」と見なされないように）
  const isAborted = () => signal.aborted;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      if (isAborted()) break;
      writer.push(chunk);
      await sleep(BML_READ_INTERVAL_MS, signal);
      // 書いた時刻が再生の進みより先に行きすぎたら、追いつくまで待つ（止められたら抜ける）
      while (!isAborted() && writer.latestT > elapsedSec() + BML_WRITE_AHEAD_SEC) {
        await sleep(BML_PACE_CHECK_MS, signal);
      }
    }
  } catch (error) {
    if (!signal.aborted) log.warn({ err: error, path }, 'データ放送の取り出しの途中で失敗した');
  } finally {
    signal.removeEventListener('abort', onAbort);
    await writer.end();
  }
}

/**
 * 再生の依頼をプロセスにする関数を作る
 *
 * @param deps ffmpegのパス、エンコーダー、ディレクトリ、mirakcのクライアント
 * @returns セッションを始める関数
 */
export function createSessionStarter(deps: StarterDeps): SessionStarter {
  const { log } = deps;
  /** ffmpegの環境変数。NVENCのときはCUDAのコンパイル結果を使い回せる場所を渡す */
  const ffmpegEnv =
    deps.encoder === 'nvenc' && deps.cudaCacheDir !== undefined
      ? cudaCacheEnv(deps.cudaCacheDir)
      : undefined;
  const now = deps.now ?? Date.now;
  /** 記録の先頭の映像のPTS（90kHz）。途中の位置のPTSとの差が、記録の頭からの秒になる */
  const firstPts = new Map<string, number>();
  const inputs = createBroadcastInputs({
    archiveRoot: deps.archiveRoot,
    ringRoot: deps.ringRoot,
    mirakc: deps.mirakc,
    log,
    now,
    ...(deps.growing === undefined ? {} : { growing: deps.growing }),
  });

  /**
   * ffmpegが最後まで書き終えたあとの後始末：最後のセグメントの末尾の音声サンプル（入力の終わりで切れたAACフレーム）を
   * 落とす。失敗しても再生は続ける（最後の1フレームでブラウザの復号が止まるだけ）
   *
   * @param outDir セッションのディレクトリ
   * @param label ログに付ける項目
   */
  async function finishHls(outDir: string, label: Record<string, string | number>): Promise<void> {
    try {
      const trimmed = await trimLastSegmentAudio(outDir);
      if (trimmed !== null) {
        log.debug({ ...label, ...trimmed }, '最後の断片の末尾の音声サンプルを落とした');
      }
    } catch (error) {
      log.warn({ err: error, ...label }, '最後の断片を直せなかった');
    }
  }

  /**
   * マスターのRESOLUTIONを、区間のうち大きいほうにする（最初の区間の値のままだと、あとの区間のほうが大きいことがある）
   *
   * @param outDir セッションのディレクトリ
   * @param plan 作る区間
   */
  async function widenMasterResolution(outDir: string, plan: MediaSection[]): Promise<void> {
    const largest = plan.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
    const file = join(outDir, MASTER_PLAYLIST_FILE);
    try {
      const text = await readFile(file, 'utf8');
      const next = text.replace(
        /RESOLUTION=\d+x\d+/g,
        `RESOLUTION=${largest.width}x${largest.height}`,
      );
      if (next !== text) await writeFile(file, next);
    } catch (error) {
      log.warn({ err: error }, 'マスターのプレイリストを直せなかった');
    }
  }

  /**
   * 映像の形式が途中で変わる変換済みの番組（マルチ編成の切り替え）のリマックス。区間ごとにffmpegを順に動かし、
   * 区間が終わるたびに、つなぎ合わせたプレイリスト（EXT-X-DISCONTINUITYと区間ごとのEXT-X-MAP）を`index.m3u8`へ書く。
   * 最初の区間はffmpegが書く`index.m3u8`をそのまま使うので、すぐ再生を始められる。
   * 2つ目以降の区間の字幕は未対応（最初の区間のみ）
   *
   * @param sections 区間の一覧
   * @param startSec 始める位置（秒）
   * @param base ffmpegの引数のうち、区間によらない部分
   * @param onFinished 最後の区間まで書き終えたときの後始末
   * @returns セグメントを作るプロセス
   * @see docs/design/convert-direct.md §7.6
   */
  function sectionedProcess(
    sections: MediaSection[],
    startSec: number,
    base: Omit<Parameters<typeof hlsInvocation>[0], 'seekSec' | 'section'>,
    onFinished: () => Promise<void>,
  ): HlsProcess {
    const controller = new AbortController();
    // 始める位置より前の区間は作らない
    const plan = sections.filter((section) => section.startSec + section.durationSec > startSec);
    const done = (async (): Promise<{ ok: boolean; message: string }> => {
      let startNumber = 0;
      let firstPlaylist = '';
      const rest: { init: string; playlist: string }[] = [];
      for (const [index, section] of plan.entries()) {
        // 位置は区間の頭からの秒（入力が区間のバイト範囲なので、区間の頭から始まる）
        const seekSec = index === 0 ? Math.max(0, startSec - section.startSec) : 0;
        const last = index === plan.length - 1;
        const result = await run({
          ...hlsInvocation({
            ...base,
            seekSec,
            section: {
              index,
              startNumber,
              last,
              startByte: section.startByte,
              endByte: section.endByte,
            },
          }),
          ...(ffmpegEnv === undefined ? {} : { env: ffmpegEnv }),
          signal: controller.signal,
          timeoutMs: 24 * 3_600_000,
        }).catch((error: unknown) => ({ exitCode: -1, stderrTail: String(error) }));
        if (controller.signal.aborted) return { ok: true, message: '' };
        if (result.exitCode !== 0) return { ok: false, message: result.stderrTail };
        const own = await readFile(
          join(base.outDir, index === 0 ? 'index.m3u8' : `part_${index}.m3u8`),
          'utf8',
        );
        startNumber += countSegments(own);
        if (index === 0) {
          firstPlaylist = own;
          await widenMasterResolution(base.outDir, plan);
        } else rest.push({ init: `init_${index}.mp4`, playlist: own });
        if (rest.length > 0) {
          const merged = mergePlaylists(firstPlaylist, rest, last);
          const tmp = join(base.outDir, 'index.m3u8.tmp');
          await writeFile(tmp, merged);
          await rename(tmp, join(base.outDir, 'index.m3u8'));
        }
      }
      await onFinished();
      return { ok: true, message: '' };
    })().catch((error: unknown) => ({ ok: false, message: String(error) }));
    void done.then(() => {
      controller.abort();
    });
    return {
      done,
      stop: () => {
        controller.abort();
      },
    };
  }

  /**
   * 変換済みの番組の再生を始める
   *
   * @param request 変換済みの番組の再生の依頼
   * @param outDir セッションのディレクトリ
   * @returns 開始した再生
   * @throws ファイルがディレクトリの外にあるとき、見つからないとき（{@link StreamerFailure}）
   */
  async function startConverted(
    request: Extract<StartSessionRequest, { source: 'converted' }>,
    outDir: string,
  ): Promise<StartedSession> {
    const t0 = performance.now();
    let input: string;
    try {
      input = await resolveExistingFileInside(deps.archiveRoot, request.path);
    } catch (error) {
      if (error instanceof PathRejected) throw new StreamerFailure(error.code, error.message);
      throw error;
    }
    const copy = canCopyConverted(request);
    const codec = chooseStreamCodec(request.codecs, deps.hevcEnabled ?? true);
    // ところどころのPAT・PMTから、字幕・データ放送・音声のESの構成を知る（字幕の出力はESがあるときのみ付ける）。
    // 始める位置は、先頭と末尾の映像PTSから平均のビットレートで推定する
    const sizeBytes = (await stat(input)).size;
    const head = await readFilePart(input, 0, PMT_PEEK_BYTES);
    const headPts = readFirstVideoPts(head);
    const tail = await readFilePart(input, sizeBytes - PMT_PEEK_BYTES, PMT_PEEK_BYTES);
    const tailPts = readFirstVideoPts(tail);
    const durationSec = headPts === null || tailPts === null ? null : ptsDiffSec(tailPts, headPts);
    const bytesPerSec = durationSec !== null && durationSec > 0 ? sizeBytes / durationSec : null;
    const startPosition =
      request.startSec > 0 && bytesPerSec !== null
        ? Math.min(sizeBytes - PMT_PEEK_BYTES, Math.floor(request.startSec * bytesPerSec))
        : 0;
    const { merged, atStart } = await sampleProgramMaps(
      (position) =>
        position === 0
          ? Promise.resolve(head)
          : position >= sizeBytes - PMT_PEEK_BYTES
            ? Promise.resolve(tail)
            : readFilePart(input, position, PMT_PEEK_BYTES),
      sizeBytes,
      startPosition,
    );
    const map = merged;
    const audio = resolveAudio(request.audio, merged, atStart);
    // 主音声（ESの順の0）のときのみ、番組の主音声のチャンネル数（5.1chなら6）で送る。副音声はステレオ
    const audioChannels = audio.choice.index === 0 ? (request.audioChannels ?? 2) : 2;
    const timings: Record<string, number> = { pmt: Math.round(performance.now() - t0) };
    const controller = new AbortController();
    // 映像の形式が途中で変わる番組（マルチ編成の切り替え）は、区間ごとに作る。一覧がなければ1つのffmpegで作る
    const sections = copy ? await readSections(input) : null;
    const sectioned = sections !== null;
    // 区間に分ける録画は、PMTごとに音声のPIDが違う（0x141と0x241）ので、まとめた一覧で数えると偽の音声の切り替えが出る。
    // 始める位置のPMTの数で数える
    const streams = {
      ...streamsInfo(map),
      ...(sectioned ? { audioCount: (atStart ?? map)?.audios.length ?? 0 } : {}),
    };
    const invocation = copy
      ? hlsInvocation({
          ffmpeg: deps.ffmpeg,
          input,
          outDir,
          seekSec: request.startSec,
          audio: audio.choice,
          audioChannels,
          captions: streams.captions,
          keepAudioFilters: request.keepAudioFilters === true,
        })
      : hlsTranscodeInvocation({
          ffmpeg: deps.ffmpeg,
          outDir,
          encoder: deps.encoder,
          ...(deps.vaapiDevice == null ? {} : { vaapiDevice: deps.vaapiDevice }),
          codec,
          resolution: request.resolution,
          sourceHeight: request.sourceHeight,
          content: 'converted',
          input: { kind: 'file', path: input, seekSec: request.startSec },
          audio: audio.choice,
          audioChannels,
          captions: streams.captions,
          keepAudioFilters: request.keepAudioFilters === true,
        });
    const ffmpegRun = sectioned
      ? sectionedProcess(
          sections,
          request.startSec,
          {
            ffmpeg: deps.ffmpeg,
            input,
            outDir,
            // 区間ごとの音声のPIDは違う（区間2は0x241）ので、PIDを外して順番で選ぶ。PID指定のままだと、
            // `-map 0:i:0x141?`の`?`で区間2の音声が黙って外れ、区間2が音声なしで作られる
            audio: sectionAudio(audio.choice),
            audioChannels,
            captions: streams.captions,
            keepAudioFilters: request.keepAudioFilters === true,
          },
          () => finishHls(outDir, { path: input }),
        )
      : ffmpegProcess(
          { ...invocation, ...(ffmpegEnv === undefined ? {} : { env: ffmpegEnv }) },
          controller,
          timings,
          () => finishHls(outDir, { path: input }),
        );
    // データ放送の取り出しは、ffmpegが書き終えても（リマックスは再生より先に終わる）セッションが終わるまで続ける。
    // ffmpegのcontrollerは終了時にもabortされるので、セッションの終了だけを伝えるシグナルを別に持つ
    const sessionStop = new AbortController();
    const process: HlsProcess = {
      done: ffmpegRun.done,
      stop: () => {
        ffmpegRun.stop();
        sessionStop.abort();
      },
    };
    if (streams.dataBroadcast) {
      void startConvertedDataBroadcast(
        input,
        { headPts, bytesPerSec },
        request.startSec,
        outDir,
        sessionStop.signal,
      );
    }
    const info: SessionInfo = {
      originSec: request.startSec,
      readableSec: null,
      recording: false,
      delaySec: null,
      reader: 'file',
      // リマックスはHEVCのまま。変換するときは、端末が再生できるコーデック
      codec: copy ? 'hevc' : codec,
      ...streams,
      ...(audio.fallback ? { audioFallback: true } : {}),
    };
    return {
      process,
      initial: info,
      poll: () => Promise.resolve(info),
      timingsMs: Object.assign(timings, { path: Math.round(performance.now() - t0) }),
      transcoding: !copy,
    };
  }

  /**
   * 変換済みのファイルからデータ放送を取り出す。時間軸の基準は、ffmpegの`-ss`と同じく「先頭のPTS + 位置の秒」。
   * 途中から始めるときは、平均のビットレートで推定した位置の少し手前から読む（ずれてもtが負になるだけで、
   * ブラウザはすぐに流す）。失敗しても再生は続ける（データ放送が出ないだけ）
   *
   * @param input 変換済みのファイルのパス
   * @param file 先頭の映像PTSと、平均のビットレート（バイト/秒）
   * @param startSec 始める位置（秒）
   * @param outDir セッションのディレクトリ
   * @param signal セッションの終了のシグナル
   */
  async function startConvertedDataBroadcast(
    input: string,
    file: { headPts: number | null; bytesPerSec: number | null },
    startSec: number,
    outDir: string,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const { headPts, bytesPerSec } = file;
      let start = 0;
      if (startSec > 0 && bytesPerSec !== null) {
        start = Math.max(0, Math.floor((startSec - BML_SEEK_MARGIN_SEC) * bytesPerSec));
        start -= start % TS_PACKET;
      }
      const writer = createDataBroadcastWriter({
        outFile: join(outDir, DATA_BROADCAST_FILE),
        basePts: headPts === null ? null : basePtsForSeek(headPts, startSec),
        log,
      });
      await pumpFileToWriter(input, start, writer, signal, log);
      log.debug({ path: input, start, lines: writer.lines }, 'データ放送を取り出した');
    } catch (error) {
      if (!signal.aborted) log.warn({ err: error, path: input }, 'データ放送を取り出せなかった');
    }
  }

  /**
   * 記録の先頭のPTSを読む。最初の1回だけ読み、覚えておく
   *
   * @param key 記録を見分けるキー
   * @param reader 記録の読み手
   * @param signal 中止のシグナル
   * @returns 映像のPTS。見つからなければnull
   */
  async function firstPtsOf(
    key: string,
    reader: RecordReader,
    signal: AbortSignal,
  ): Promise<number | null> {
    const known = firstPts.get(key);
    if (known !== undefined) return known;
    const pts =
      readFirstVideoPts(await reader.peek(0, PEEK_BYTES, signal)) ??
      readFirstVideoPts(await reader.peek(0, PEEK_RETRY_BYTES, signal));
    if (pts === null) return null;
    if (firstPts.size >= FIRST_PTS_CACHE) firstPts.clear();
    firstPts.set(key, pts);
    return pts;
  }

  /**
   * 放送画質（DR）の再生を始める
   *
   * @param request 放送画質の再生の依頼
   * @param outDir セッションのディレクトリ
   * @returns 開始した再生
   * @throws 記録が読めないとき（{@link StreamerFailure}）
   */
  async function startBroadcast(
    request: Extract<
      StartSessionRequest,
      { source: 'broadcast' | 'broadcast_copy' | 'broadcast_detached' }
    >,
    outDir: string,
  ): Promise<StartedSession> {
    const controller = new AbortController();
    const timings: Record<string, number> = {};
    const t0 = performance.now();
    const lap = (name: string, since: number): number => {
      const at = performance.now();
      timings[name] = Math.round(at - since);
      return at;
    };
    const mark = { value: t0 };
    let input: BroadcastInput;
    if (request.source === 'broadcast') {
      input = await inputs.openTimeshift(request, {
        onRingResolved: () => {
          mark.value = lap('ring', mark.value);
        },
      });
    } else {
      input =
        request.source === 'broadcast_copy'
          ? await inputs.openCopy(request)
          : await inputs.openDetached(request);
      mark.value = lap('ring', mark.value);
    }
    let reader = input.reader;
    mark.value = lap('reader', mark.value);
    const rawReader = reader;
    const snapshot = memoizeSnapshot(() => rawReader.snapshot(), now);
    reader = { ...rawReader, snapshot };

    // 途中から始める：時刻 → バイト位置（線形の推定 → 最初のPTSで補正）
    let startRel = 0;
    let originSec = 0;
    if (request.startSec > 0) {
      const key = input.key;
      // 記録の先頭のPTS（最初の1回だけ読む）は、最初の推定位置の読み取りと同時に進める
      const firstP = firstPtsOf(key, reader, controller.signal).catch(() => null);
      const head = reader.head;
      const limit = head.recording ? head.durationSec : Number.POSITIVE_INFINITY;
      const targetSec = Math.min(request.startSec, Math.max(0, limit - LIVE_EDGE_MARGIN_SEC));
      if (head.sizeBytes > 0 && head.durationSec > 0 && targetSec > 0) {
        const probeMs: number[] = [];
        const located = await locateByTime({
          targetSec,
          sizeBytes: head.sizeBytes,
          durationSec: head.durationSec,
          probe: async (rel) => {
            const began = performance.now();
            const [bytes, first] = await Promise.all([
              reader.peek(rel, PEEK_BYTES, controller.signal),
              firstP,
            ]);
            const pts = readFirstVideoPts(bytes);
            probeMs.push(Math.round(performance.now() - began));
            return pts === null || first === null ? null : ptsDiffSec(pts, first);
          },
        });
        startRel = located.rel;
        originSec = Math.max(0, located.actualSec);
        lap('locate', mark.value);
        timings.probes = located.probes;
        timings.probeMaxMs = Math.max(0, ...probeMs);
        log.info(
          {
            ...input.label,
            requestedSec: request.startSec,
            originSec,
            startRel,
            probes: located.probes,
            probeMs,
            reader: reader.kind,
          },
          '途中の位置から始める',
        );
      }
    }

    // 始める位置とところどころのPAT・PMTから、字幕・データ放送・音声のESの構成を知る。始める位置の頭は、最初の映像PTS
    // を読むのにも使う（下の音声の先行分の除き方）
    const start: { bytes: Uint8Array | null } = { bytes: null };
    const { merged, atStart } = await sampleProgramMaps(
      async (position) => {
        const bytes = await reader.peek(position, PMT_PEEK_BYTES, controller.signal);
        if (position === startRel) start.bytes = bytes;
        return bytes;
      },
      (await snapshot()).readableBytes,
      startRel,
    );
    // セッションの出力の0秒を、始める位置の最初の映像（originSecの基準。DRの位置は映像の時間軸で数える）に合わせる：
    // それより前の時刻の音声・字幕のPESを流さない。ffmpegは最も早いストリームを0秒にするため、そのままだと音声の先行分
    // （0.3〜0.4秒）だけ位置の表示とCMの区間が手前にずれる
    const startVideoPts = start.bytes === null ? null : readFirstVideoPts(start.bytes);
    const leadSec = start.bytes === null ? null : readStartLeadSec(start.bytes);
    if (leadSec !== null) timings.leadMs = Math.round(leadSec * 1000);
    const map = merged;
    const trimmer = startVideoPts === null ? null : createLeadTrimmer(startVideoPts);
    const tsreadex = deps.tsreadex ?? null;
    const resolvedAudio = resolveAudio(request.audio, merged, atStart);
    const audio = tsreadex === null ? resolvedAudio : forTsreadex(resolvedAudio);
    const streams = streamsInfo(map);
    mark.value = lap('pmt', mark.value);
    const bml = streams.dataBroadcast
      ? createDataBroadcastWriter({
          outFile: join(outDir, DATA_BROADCAST_FILE),
          // ffmpegに流すのと同じバイト列を見るので、最初の映像のPTSがセグメントの0秒
          basePts: null,
          log,
        })
      : null;

    const codec = chooseStreamCodec(request.codecs, deps.hevcEnabled ?? true);
    const invocation = hlsTranscodeInvocation({
      ffmpeg: deps.ffmpeg,
      outDir,
      encoder: deps.encoder,
      ...(deps.vaapiDevice == null ? {} : { vaapiDevice: deps.vaapiDevice }),
      codec,
      resolution: request.resolution,
      sourceHeight: request.sourceHeight,
      content: 'broadcast',
      input: { kind: 'pipe' },
      audio: audio.choice,
      // 主音声（ESの順の0）のときのみ、番組の主音声のチャンネル数（5.1chなら6）で送る。副音声はステレオ
      audioChannels: audio.choice.index === 0 ? (request.audioChannels ?? 2) : 2,
      captions: streams.captions,
      keepAudioFilters: request.keepAudioFilters === true,
    });
    const spawnedAt = performance.now();
    const process = ffmpegProcess(
      {
        ...invocation,
        ...(ffmpegEnv === undefined ? {} : { env: ffmpegEnv }),
        onStdin: (ffmpegStdin) => {
          const feedInto = (stdin: Writable) =>
            feed({
              onFirstChunk: () => {
                // プロセスを起こしてから、最初のデータがffmpegに流れ始めるまで
                timings.feedFirstChunk = Math.round(performance.now() - spawnedAt);
              },
              reader,
              startRel,
              stdin,
              signal: controller.signal,
              pollMs: FOLLOW_POLL_MS,
              onError: (error) => {
                log.warn({ err: error, ...input.label }, '記録を流している途中で失敗した');
              },
              ...(trimmer === null ? {} : { transform: (chunk: Buffer) => trimmer.push(chunk) }),
              ...(bml === null
                ? {}
                : {
                    onData: (chunk: Buffer) => {
                      bml.push(chunk);
                    },
                  }),
            }).then(() => bml?.end());
          if (tsreadex === null) {
            void feedInto(ffmpegStdin);
            return;
          }
          // 記録 → tsreadex → ffmpeg。データ放送はtsreadexが除くので、tsreadexに流す前のバイト列から取り出す（onData）
          void pipeThroughTsreadex({
            tsreadex,
            out: ffmpegStdin,
            signal: controller.signal,
            onStdin: (stdin) => {
              void feedInto(stdin);
            },
          }).then(
            (result) => {
              if (result.exitCode !== 0 && !controller.signal.aborted) {
                log.warn(
                  { ...input.label, exitCode: result.exitCode, stderr: result.stderrTail },
                  'tsreadexが途中で終わった',
                );
              }
            },
            (error: unknown) => {
              if (!controller.signal.aborted) {
                log.warn({ err: error, ...input.label }, 'tsreadexが止まった');
              }
            },
          );
        },
      },
      controller,
      timings,
      () => finishHls(outDir, input.label),
    );

    const toInfo = (shot: ReaderSnapshot): SessionInfo => ({
      originSec,
      readableSec: shot.recording ? shot.readableSec : null,
      recording: shot.recording,
      delaySec: shot.recording ? (shot.delaySec ?? 0) : null,
      reader: reader.kind,
      codec,
      ...streams,
      ...(audio.fallback ? { audioFallback: true } : {}),
    });
    const initial = toInfo(await snapshot());
    timings.snapshot = Math.round(performance.now() - spawnedAt);
    return {
      process,
      initial,
      poll: async () => toInfo(await snapshot()),
      timingsMs: timings,
      transcoding: true,
    };
  }

  return ({ request, outDir }) =>
    request.source === 'converted'
      ? startConverted(request, outDir)
      : startBroadcast(request, outDir);
}

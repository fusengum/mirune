/**
 * 視聴のセッションの管理。
 *
 * 1セッション = 1本のffmpegと1つのディレクトリ。webから依頼を受け、ffmpegでfMP4のHLSを作り、
 * セグメントはwebと共有するMIRUNE_HLS_DIRに置く。同時数の上限、放置の掃除、終了時の後片づけを持つ。
 * DBは見ない。キュー（BullMQ）は使わず、依頼はstreamerのHTTP（server.ts）で受ける。
 *
 * @see docs/design/playback.md §2
 * @module
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from 'pino';
import {
  INIT_FILE,
  MASTER_PLAYLIST_FILE,
  PLAYLIST_FILE,
  type SessionInfo,
  type StartSessionRequest,
  type StartSessionResponse,
  type StreamerErrorCode,
  sessionIdSchema,
} from '@mirune/shared/playback';
import { isAudioFormatFailure } from '../../adapters/ffmpeg/transcode';
import { readVideoLeadSec } from '../../adapters/playback/fmp4-start';

/** ffmpegなど、セグメントを作るプロセス */
export interface HlsProcess {
  /** 終わると解決する（止めたときもok）。messageは失敗のとき標準エラーの末尾 */
  done: Promise<{ ok: boolean; message: string }>;
  /** プロセスを止める */
  stop: () => void;
}

/** 開始した再生 */
export interface StartedSession {
  /** セグメントを作るプロセス */
  process: HlsProcess;
  /** 開始時の状態 */
  initial: SessionInfo;
  /** いまの状態を調べる（録画中は伸びる） */
  poll: () => Promise<SessionInfo>;
  /**
   * 開始までの段階ごとの所要時間（ミリ秒。ログ用）。starterが埋める。段階が終わるまでは入っていない
   * （feederの最初の読み取りなど、あとから入るものもある）
   */
  timingsMs?: Record<string, number>;
  /**
   * 映像を変換している（GPUやCPUを使う）セッションか。リマックスだけ（-c copy）ならfalse。
   * trueの間は、変換ワーカーの同時数を減らす
   */
  transcoding?: boolean;
}

/** 依頼を実際のプロセスにする関数（変換版のリマックス、放送画質の変換など。starter.tsが作る） */
export type SessionStarter = (input: {
  request: StartSessionRequest;
  outDir: string;
}) => Promise<StartedSession>;

/** streamerの処理の失敗。`code`をHTTPのステータスに直して、webへ返す */
export class StreamerFailure extends Error {
  /**
   * @param code 失敗の種類
   * @param message ログと応答に出す文
   */
  constructor(
    readonly code: StreamerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'StreamerFailure';
  }
}

/** {@link SessionManager}の引数 */
export interface SessionManagerOptions {
  /** セッションのディレクトリを作るディレクトリ。webと共有する */
  hlsDir: string;
  /** 同時に再生できるセッションの数 */
  maxSessions: number;
  /** 変換済みの番組を低い解像度で変換する再生の同時数（GPUの復号が重いので既定は1） */
  maxHeavySessions?: number;
  /** その依頼が「重い」変換か（starter.tsのisHeavyRequest）。渡さなければ数えない */
  isHeavy?: (request: StartSessionRequest) => boolean;
  /** この長さ何も届かないセッションは放置とみなして片づける */
  idleMs: number;
  /** 依頼をプロセスにする関数 */
  start: SessionStarter;
  /** ログの出力先 */
  log: Logger;
  /**
   * 映像を変換しているセッションの数が変わったときに呼ぶ（開始、終了、プロセスの終了）。
   * streamerがRedisに書いて、変換ワーカーが同時数を減らすのに使う
   */
  onTranscodingChange?: (count: number) => void;
  /**
   * セグメントを作るプロセス（ffmpeg）が失敗して終わったときに、標準エラーの末尾を渡す（開始前と開始後の両方）。
   * GPUを見失ったことを見分けて、workerの立て直しを頼むのに使う（roles/streamer/index.ts）
   */
  onProcessFailed?: (message: string) => void;
  /** 現在時刻（UNIXミリ秒）を返す関数（試験用） */
  now?: () => number;
  /** 最初のセグメントができるまで待つ上限（ミリ秒） */
  readyTimeoutMs?: number;
  /** できたかを見に行く間隔（ミリ秒） */
  pollMs?: number;
  /** セッションIDを作る関数（試験用） */
  newId?: () => string;
}

/** 管理しているセッション1つの状態 */
interface Session {
  id: string;
  mediaId: number;
  dir: string;
  /** 最後に触れた時刻（UNIXミリ秒）。放置の判定に使う */
  lastTouchedAt: number;
  process: HlsProcess | null;
  started: StartedSession | null;
  /** 低い解像度への変換（同時数を別に数える） */
  heavy: boolean;
  /** 最初のセグメントができて、webに引き渡したあと */
  ready: boolean;
  /** 映像を変換するプロセスが動いている間true（プロセスが終わる、セッションを終えるとfalse） */
  transcoding: boolean;
  /** 最初のセグメントのあとで、プロセスが音声の形式の変化を扱えずに止まった（SessionInfoのaudioFormatFailed） */
  audioFormatFailed: boolean;
}

/** ffmpegが変種の行を書かなかったときのマスター（CODECSなし） */
export const FALLBACK_MASTER = `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=8000000\n${PLAYLIST_FILE}\n`;

/**
 * プレイリストに最初のセグメントが載り、初期化ファイルとマスターのプレイリストが読めれば、再生を始められる
 *
 * @param dir セッションのディレクトリ
 * @returns 再生を始められればtrue
 */
async function isPlayable(dir: string): Promise<boolean> {
  try {
    const playlist = await readFile(join(dir, PLAYLIST_FILE), 'utf8');
    if (!playlist.includes('#EXTINF')) return false;
    if (!(await stat(join(dir, INIT_FILE))).isFile()) return false;
    // マスターはffmpegが最初のセグメントと一緒に書く。Safariは最初にこれを読むので、書き終わってから引き渡す
    const master = await readFile(join(dir, MASTER_PLAYLIST_FILE), 'utf8');
    // ffmpegは、ビットレートの情報がないと変種の行を書かない（見出しのみのマスターになる）。そのままでは
    // Safariが何も再生できないので、CODECSのない最小のマスターに書き直す（iOS 27のほかは再生できる）
    if (!master.split('\n').includes(PLAYLIST_FILE)) {
      await writeFile(join(dir, MASTER_PLAYLIST_FILE), FALLBACK_MASTER);
    }
    // プレイリストに載っている最初のセグメントが、ファイルとしてできていること（載ったのに読めない時間をなくす）
    const first = /^(seg_\d{5}\.m4s)$/m.exec(playlist)?.[1];
    return (
      first === undefined ||
      (await stat(join(dir, first)).then(
        (s) => s.size > 0,
        () => false,
      ))
    );
  } catch {
    return false;
  }
}

/**
 * 指定の時間だけ待つ
 *
 * @param ms 待つ時間（ミリ秒）
 * @returns 待ち終わったときに解決する
 */
const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** 再生のセッションの管理。1セッション = 1本のffmpegと1つのディレクトリ。同時数の上限、放置の掃除、終了時の後片づけを持つ */
export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly now: () => number;
  private reportedTranscoding = 0;

  /**
   * @param options ディレクトリ、同時数の上限、セッションを始める関数
   */
  constructor(private readonly options: SessionManagerOptions) {
    this.now = options.now ?? Date.now;
  }

  /**
   * 管理しているセッションの数
   *
   * @returns セッションの数
   */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * 映像を変換するプロセスが動いているセッションの数
   *
   * @returns セッションの数
   */
  get transcodingCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) if (session.transcoding) count += 1;
    return count;
  }

  /** 数が変わっていれば知らせる（同じ数を続けて知らせない） */
  private reportTranscoding(): void {
    const count = this.transcodingCount;
    if (count === this.reportedTranscoding) return;
    this.reportedTranscoding = count;
    this.options.onTranscodingChange?.(count);
  }

  /**
   * セッションがあるか
   *
   * @param id セッションID
   * @returns あればtrue
   */
  has(id: string): boolean {
    return this.sessions.has(id);
  }

  /**
   * 前の起動で残ったセッションのディレクトリを消す（streamerの起動時に呼ぶ）
   *
   * @returns 消したディレクトリの数
   */
  async removeStale(): Promise<number> {
    let removed = 0;
    for (const name of await readdir(this.options.hlsDir)) {
      if (!sessionIdSchema.safeParse(name).success) continue;
      await rm(join(this.options.hlsDir, name), { recursive: true, force: true });
      removed += 1;
    }
    return removed;
  }

  /**
   * 再生を始める。最初のセグメントができて再生を始められるまで待つ
   *
   * @param request 再生の依頼。`replaces`があれば、そのセッションを先に終える
   * @returns セッションIDと開始時の状態
   * @throws 同時数の上限、映像の変換の占有、プロセスの失敗のとき（{@link StreamerFailure}）
   */
  async start(request: StartSessionRequest): Promise<StartSessionResponse> {
    const { log } = this.options;
    const startedAt = performance.now();
    // 切り替えは、今のセッションを先に終えてから始める（同時数の上限を超えないように）
    if (request.replaces !== undefined) await this.end(request.replaces);
    const replacedMs = performance.now() - startedAt;
    // 空きの確認と枠の確保はawaitをはさまずに行う（同時に来た2本が上限を超えないように）
    if (this.sessions.size >= this.options.maxSessions) {
      throw new StreamerFailure('too_many_sessions', '同時に再生できる数に達している');
    }
    const heavy = this.options.isHeavy?.(request) ?? false;
    if (heavy && this.heavyCount >= (this.options.maxHeavySessions ?? 1)) {
      throw new StreamerFailure('transcode_busy', 'ほかの再生が映像の変換を使っている');
    }
    const id = (this.options.newId ?? randomUUID)();
    const dir = join(this.options.hlsDir, id);
    const session: Session = {
      id,
      mediaId: request.mediaId,
      dir,
      lastTouchedAt: this.now(),
      process: null,
      started: null,
      heavy,
      ready: false,
      transcoding: false,
      audioFormatFailed: false,
    };
    this.sessions.set(id, session);

    try {
      await mkdir(dir, { recursive: true, mode: 0o755 });
      const preparedAt = performance.now();
      const started = await this.options.start({ request, outDir: dir });
      const spawnedAt = performance.now();
      session.started = started;
      session.process = started.process;
      if (started.transcoding === true) {
        // 変換のプロセスが動いている間だけ数える。VODは書き終えるとプロセスが終わり、セッションが残っても数えない
        session.transcoding = true;
        this.reportTranscoding();
        void started.process.done.then(() => {
          if (!session.transcoding) return;
          session.transcoding = false;
          this.reportTranscoding();
        });
      }
      await this.waitUntilPlayable(session, started.process);
      const videoLeadSec = await readVideoLeadSec(dir);
      const playableAt = performance.now();
      session.lastTouchedAt = this.now();
      session.ready = true;
      // 最初のセグメントのあとでffmpegが失敗したら、残りのセグメントは来ない。原因を残しておく
      void started.process.done.then((result) => {
        if (!result.ok && this.sessions.has(id)) {
          log.error(
            { sessionId: id, mediaId: request.mediaId, stderr: result.message.slice(-2000) },
            '断片を作るプロセスが途中で失敗した',
          );
          this.options.onProcessFailed?.(result.message);
          if (isAudioFormatFailure(result.message)) session.audioFormatFailed = true;
        }
      });
      log.info(
        {
          sessionId: id,
          mediaId: request.mediaId,
          source: request.source,
          resolution: request.resolution,
          startSec: request.startSec,
          audio: request.audio ?? null,
          originSec: started.initial.originSec,
          captions: started.initial.captions ?? false,
          dataBroadcast: started.initial.dataBroadcast ?? false,
          audioCount: started.initial.audioCount ?? 0,
          audioFallback: started.initial.audioFallback ?? false,
          reader: started.initial.reader,
          codec: started.initial.codec,
          videoLeadSec,
          // 開始の内訳（ミリ秒）。replaced：前のセッションを終えるまで、prepare：starterが位置を決めて
          // プロセスを起こすまで、firstSegment：プロセスを起こしてから最初のセグメントができるまで
          timingsMs: {
            replaced: Math.round(replacedMs),
            prepare: Math.round(spawnedAt - preparedAt),
            firstSegment: Math.round(playableAt - spawnedAt),
            total: Math.round(playableAt - startedAt),
            ...started.timingsMs,
          },
        },
        '再生を始めた',
      );
      return {
        sessionId: id,
        ...started.initial,
        ...(videoLeadSec !== null && videoLeadSec > 0
          ? { videoLeadSec: Math.round(videoLeadSec * 1e6) / 1e6 }
          : {}),
      };
    } catch (error) {
      await this.end(id);
      if (error instanceof StreamerFailure) {
        log.warn(
          { sessionId: id, mediaId: request.mediaId, code: error.code },
          `再生を始められなかった：${error.message}`,
        );
        throw error;
      }
      log.error({ err: error, sessionId: id, mediaId: request.mediaId }, '再生を始められなかった');
      throw new StreamerFailure('start_failed', '再生の準備ができなかった');
    }
  }

  /**
   * 低い解像度への変換をしているセッションの数
   *
   * @returns セッションの数
   */
  private get heavyCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) if (session.heavy) count += 1;
    return count;
  }

  /**
   * いまの状態を調べる（録画中は読める範囲が伸びる）
   *
   * @param id セッションID
   * @returns 状態。知らないセッションならnull
   */
  async info(id: string): Promise<SessionInfo | null> {
    const session = this.sessions.get(id);
    if (session?.started == null) return null;
    session.lastTouchedAt = this.now();
    const info = await session.started.poll();
    return session.audioFormatFailed ? { ...info, audioFormatFailed: true } : info;
  }

  /**
   * 再生を始められるまで待つ
   *
   * @param session セッション
   * @param process セグメントを作るプロセス
   * @throws プロセスが先に終わったとき、時間内にできなかったとき（{@link StreamerFailure}）
   */
  private async waitUntilPlayable(session: Session, process: HlsProcess): Promise<void> {
    const timeoutMs = this.options.readyTimeoutMs ?? 20_000;
    const pollMs = this.options.pollMs ?? 25;
    const state: { exited: { ok: boolean; message: string } | null } = { exited: null };
    void process.done.then((result) => {
      state.exited = result;
    });
    const deadline = this.now() + timeoutMs;
    for (;;) {
      if (await isPlayable(session.dir)) return;
      const result = state.exited;
      if (result !== null) {
        // 終わってから最後にもう一度見る（短い番組なら、見に行く前に書き終えている）
        if (await isPlayable(session.dir)) return;
        this.options.log.error(
          { sessionId: session.id, stderr: result.message.slice(-2000) },
          '断片を作るプロセスが先に終わった',
        );
        if (!result.ok) this.options.onProcessFailed?.(result.message);
        throw new StreamerFailure('start_failed', '断片を作れなかった');
      }
      if (this.now() >= deadline) {
        throw new StreamerFailure('start_failed', '最初の断片が時間内にできなかった');
      }
      await sleep(pollMs);
    }
  }

  /**
   * まだ見ていると知らせるtouchを受けて、放置の時計を戻す
   *
   * @param id セッションID
   * @returns 戻せたらtrue。知らないセッションならfalse
   */
  touch(id: string): boolean {
    const session = this.sessions.get(id);
    if (session === undefined) return false;
    session.lastTouchedAt = this.now();
    return true;
  }

  /**
   * セッションを止めてディレクトリを消す。何度呼んでもよい
   *
   * @param id セッションID
   */
  async end(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session === undefined) return;
    this.sessions.delete(id);
    this.reportTranscoding();
    session.process?.stop();
    if (session.process !== null) {
      await Promise.race([session.process.done, sleep(5_000)]);
    }
    await rm(session.dir, { recursive: true, force: true });
    this.options.log.info({ sessionId: id, mediaId: session.mediaId }, '再生を終えた');
  }

  /**
   * 放置されたセッションを終える
   *
   * @returns 終えた数
   */
  async sweep(): Promise<number> {
    const limit = this.now() - this.options.idleMs;
    // 準備中のセッションはstartが面倒を見る
    const idle = [...this.sessions.values()].filter(
      (session) => session.ready && session.lastTouchedAt < limit,
    );
    for (const session of idle) {
      this.options.log.info({ sessionId: session.id }, '放置された再生を片づける');
      await this.end(session.id);
    }
    return idle.length;
  }

  /** すべてのセッションを終える */
  async stopAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.end(id)));
  }
}

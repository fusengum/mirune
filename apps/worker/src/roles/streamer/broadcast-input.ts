/**
 * DR（放送画質）の記録の読み手を作る。再生（starter.ts）とダウンロード（download.ts）で共通。
 *
 * 記録の種類（全録中、残した番組のコピー、全録から外した局）によって、読む場所と読み方が違う。
 *
 * - timeshift：リングを直接、読めなければmirakcのAPI
 * - copy：archiveにコピーしたファイル（ファイル全体が1つの記録）
 * - detached：外した局のリング（orphan/ に移したファイル。mirakcはもう知らない記録）
 *
 * 場所はDBの値（webが依頼に載せる）で、ディレクトリの外（シンボリックリンクを含む）は拒む。
 * 外部のコマンドは呼び出さない。キューは使わない。
 *
 * @see docs/design/playback.md §9.12
 * @module
 */
import { stat } from 'node:fs/promises';
import type { Logger } from 'pino';
import type { MirakcClient } from '@mirune/shared/mirakc';
import {
  RecordGone,
  type RecordReader,
  createGrowingFileReader,
  createRecordReader,
  createStoredRecordReader,
} from '../../adapters/playback/record-reader';
import { type RingLocation, locateRecord } from '../../adapters/playback/ring';
import { PathRejected, resolveExistingFileInside } from '../../adapters/storage';
import { StreamerFailure } from './sessions';

/** {@link createBroadcastInputs}の依存 */
export interface BroadcastInputDeps {
  /** 変換版のディレクトリ。copyのパスはこの下であること */
  archiveRoot: string;
  /** リングのディレクトリ。ringのパスはこの下であること */
  ringRoot: string;
  /** mirakc A。なければ全録中の記録は読めない */
  mirakc: Pick<MirakcClient, 'getRecord' | 'recordStreamUrl'> | null;
  /** ログの出力先 */
  log: Logger;
  /** 現在時刻（UNIXミリ秒）を返す関数（試験用） */
  now?: () => number;
  /** 伸びているファイルの読み手の余白と終わりの判定（テスト用。既定は読み手の既定） */
  growing?: { marginBytes?: number; idleMs?: number };
}

/** 開いた記録の読み手 */
export interface BroadcastInput {
  /** 記録の読み手 */
  reader: RecordReader;
  /** 記録の先頭のPTSを覚えておくキー */
  key: string;
  /** ログ用 */
  label: Record<string, string | number>;
}

/** 全録のリングのファイルの場所 */
export interface RingFiles {
  /** ts-fileのパス */
  tsFile: string;
  /** data-fileのパス */
  dataFile: string;
}

/**
 * 記録の種類ごとに、読み手を開く関数を作る
 *
 * @param deps ディレクトリ、mirakcのクライアント、ログ
 * @returns timeshift・copy・detachedの記録を開く関数
 */
export function createBroadcastInputs(deps: BroadcastInputDeps) {
  const { log } = deps;
  const now = deps.now ?? Date.now;

  /**
   * 全録中の局のリングのファイルの場所を調べる
   *
   * @param ring リングのファイルのパス。なければundefined
   * @param recordId mirakcの記録のID
   * @returns リングの場所。このマシンになければ（分けた構成）null（APIで読む）
   */
  async function ringFor(
    ring: RingFiles | undefined,
    recordId: number,
  ): Promise<RingLocation | null> {
    if (ring === undefined) return null;
    try {
      const [tsFile, dataFile] = await Promise.all([
        resolveExistingFileInside(deps.ringRoot, ring.tsFile),
        resolveExistingFileInside(deps.ringRoot, ring.dataFile),
      ]);
      return await locateRecord({ tsFile, dataFile, recordId });
    } catch (error) {
      if (!(error instanceof PathRejected)) {
        log.warn({ err: error, recordId }, 'リングを直接読めないのでAPIで読む');
      }
      return null;
    }
  }

  /**
   * 全録中の局の記録を開く。リングを直接、読めなければmirakcのAPIで読む
   *
   * @param request 録画器の名前、記録のID、リングのファイル
   * @param options リングの場所が決まったときの通知
   * @returns 開いた記録
   * @throws 読めないとき（{@link StreamerFailure}）
   */
  async function openTimeshift(
    request: { recorder: string; recordId: number; ring?: RingFiles | undefined },
    options: { onRingResolved?: () => void } = {},
  ): Promise<BroadcastInput> {
    const { mirakc } = deps;
    if (mirakc === null) {
      throw new StreamerFailure('source_unavailable', '全録のmirakcにつながる設定がない');
    }
    const ring = await ringFor(request.ring, request.recordId);
    options.onRingResolved?.();
    try {
      const reader = await createRecordReader({
        client: mirakc,
        recorder: request.recorder,
        recordId: request.recordId,
        ring,
        now,
      });
      return {
        reader,
        key: `${request.recorder}/${request.recordId}`,
        label: { recorder: request.recorder, recordId: request.recordId },
      };
    } catch (error) {
      if (error instanceof RecordGone)
        throw new StreamerFailure('source_unavailable', error.message);
      log.warn({ err: error, recorder: request.recorder }, '記録を読み始められなかった');
      throw new StreamerFailure('source_unavailable', '記録を読めなかった');
    }
  }

  /**
   * archiveにコピーしたDR（放送画質）を開く。ファイル全体が1つの記録
   *
   * @param request ファイルのパス、長さ（秒）、録画中のファイルか
   * @returns 開いた記録
   * @throws ファイルが読めないとき（{@link StreamerFailure}）
   */
  async function openCopy(request: {
    path: string;
    durationSec: number;
    growing?: boolean | undefined;
  }): Promise<BroadcastInput> {
    let file: string;
    try {
      file = await resolveExistingFileInside(deps.archiveRoot, request.path);
    } catch (error) {
      if (error instanceof PathRejected) {
        throw new StreamerFailure(
          error.code === 'file_not_found' ? 'source_unavailable' : error.code,
          error.message,
        );
      }
      throw error;
    }
    if (request.growing === true) {
      try {
        return {
          reader: await createGrowingFileReader({ path: file, now, ...deps.growing }),
          key: `growing:${file}`,
          label: { path: file },
        };
      } catch (error) {
        if (error instanceof RecordGone) {
          throw new StreamerFailure('source_unavailable', error.message);
        }
        throw error;
      }
    }
    const size = (await stat(file)).size;
    if (size <= 0) throw new StreamerFailure('source_unavailable', 'コピーのファイルが空');
    return {
      reader: createStoredRecordReader({
        location: { tsFile: file, startPos: 0, fileSize: size },
        sizeBytes: size,
        durationSec: request.durationSec,
        kind: 'file',
      }),
      key: `copy:${file}`,
      label: { path: file },
    };
  }

  /**
   * 全録から外した局の記録を開く。リングのファイル（orphan/ に移したもの）を直接読む。mirakcはもう知らない記録
   *
   * @param request 記録のID、リングのファイル、大きさ、長さ
   * @returns 開いた記録
   * @throws リングが読めないとき（{@link StreamerFailure}）
   */
  async function openDetached(request: {
    recordId: number;
    ring: RingFiles;
    sizeBytes: number;
    durationSec: number;
  }): Promise<BroadcastInput> {
    let location: RingLocation | null;
    try {
      const [tsFile, dataFile] = await Promise.all([
        resolveExistingFileInside(deps.ringRoot, request.ring.tsFile),
        resolveExistingFileInside(deps.ringRoot, request.ring.dataFile),
      ]);
      location = await locateRecord({ tsFile, dataFile, recordId: request.recordId });
    } catch (error) {
      // このマシンにリングがない構成（録画サーバーを分けた構成）、またはすでに削除された
      if (error instanceof PathRejected) {
        throw new StreamerFailure(
          error.code === 'file_not_found' ? 'ring_unreadable' : error.code,
          error.message,
        );
      }
      throw error;
    }
    if (location === null) {
      throw new StreamerFailure('source_unavailable', '記録がリングの記録の中にない');
    }
    return {
      reader: createStoredRecordReader({
        location,
        sizeBytes: request.sizeBytes,
        durationSec: request.durationSec,
        kind: 'ring',
      }),
      key: `detached:${location.tsFile}/${request.recordId}`,
      label: { recordId: request.recordId },
    };
  }

  return { openTimeshift, openCopy, openDetached };
}

/** {@link createBroadcastInputs}の戻り値 */
export type BroadcastInputs = ReturnType<typeof createBroadcastInputs>;

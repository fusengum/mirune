/**
 * 保存先のマーカーのファイル（.mirune-storage）を確かめる部品。
 *
 * 録画用のディスクが外れているとき、保存先はルートのディスクの上の空のディレクトリに見える。そこへ書かない・
 * ファイルが見えないことを「消えた」と見なさないために、書く・消す前に確かめる。外部コマンドは呼ばない（ファイルの読み取りのみ）。
 * - 確かめる種類は MIRUNE_STORAGE_MARKERS。空か、ないときは、どこも確かめない
 * - 有効なマーカー：ファイルがあり、mirune_storage=1の行があり、MIRUNE_INSTALL_IDが空でなければinstall_idも一致する
 *
 * 保存先のルート（ring、archive、backup）の下に足したディスク（登録した保存先）にも、保存先ごとにマーカーを置く
 * （coordinatorが、別のディスクとしてつながっているのを見つけたときに置き、置いた保存先のパスを一覧に残す。
 * 一覧はmirakc Aの状態ディレクトリの SUB_STORAGE_LIST_FILE。全録のmirakcと変換が、同じ一覧を読む）。
 * 一覧にある保存先は、マーカーがなければ書かない（外れたディスクの代わりに、親のディスクの空のディレクトリへ書かない）
 *
 * @see docs/design/installer.md §17.2、§17.3
 * @module
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  STORAGE_MARKER_FILE,
  STORAGE_MARKER_LABELS,
  type StorageMarkerKind,
  isStorageMarkerValid,
  parseStorageMarkerKinds,
} from '@mirune/shared/domain';

/** mirakc Aの状態ディレクトリに置く、マーカーを確かめる保存先（コンテナの中のパス）の一覧のファイル名。1行1パス */
export const SUB_STORAGE_LIST_FILE = 'sub-storage-markers';

/** マーカーがないあいだ、ジョブを「あとでやり直す」までの間（ミリ秒） */
export const STORAGE_MARKER_RETRY_MS = 60_000;

/** マーカーが見つかったことを覚えておく間（ミリ秒）。外れたあとも、この間は書いてよいと答えうるので短くしてある */
const OK_CACHE_MS = 5_000;

/** 種類ごとの保存先のルートのディレクトリ */
export interface StorageMarkerRoots {
  ring: string;
  archive: string;
  backup: string;
}

/** マーカーがなくて書けない（ジョブは失敗にせず、あとでやり直す） */
export class StorageMarkerMissingError extends Error {
  /** やり直すまでの待ち（ミリ秒） */
  readonly delayMs = STORAGE_MARKER_RETRY_MS;
  /**
   * @param kind マーカーがなかった保存先の種類
   */
  constructor(readonly kind: StorageMarkerKind) {
    super(`録画用のディスクが見つからない（${STORAGE_MARKER_LABELS[kind]}の目印がない）`);
    this.name = 'StorageMarkerMissingError';
  }
}

/** 保存先のマーカーを確かめる部品 */
export interface StorageMarkerGuard {
  /** マーカーを確かめる種類。空ならどこも確かめない */
  readonly kinds: readonly StorageMarkerKind[];
  /** その種類のマーカーを確かめるか */
  isEnabled: (kind: StorageMarkerKind) => boolean;
  /** その種類の保存先に書いてよいか。確かめない種類はいつもtrue */
  check: (kind: StorageMarkerKind) => Promise<boolean>;
  /** 書いてよいことを確かめる。マーカーがなければ{@link StorageMarkerMissingError}を投げる */
  assert: (kind: StorageMarkerKind) => Promise<void>;
  /** マーカーのファイルのパス */
  markerPath: (kind: StorageMarkerKind) => string;
  /** インストールのID（マーカーに書く。空なら書かない） */
  readonly installId: string | undefined;
  /**
   * 保存先のルートの下の保存先（登録した、別のディスク）に書いてよいか。一覧にない保存先と、一覧のファイルが
   * 読めないときはtrue（ルートのマーカーが守る）。一覧にあれば、保存先のマーカーが有効なときだけtrue
   */
  checkSubStorage: (storagePath: string) => Promise<boolean>;
  /** 一覧にある保存先のパス（読めなければ空） */
  listSubStorages: () => Promise<string[]>;
}

/** {@link createStorageMarkerGuard}の設定 */
export interface StorageMarkerGuardOptions {
  /** マーカーを確かめる種類 */
  kinds: readonly StorageMarkerKind[];
  /** インストールのID。空・未指定ならIDは照合しない */
  installId?: string | undefined;
  roots: StorageMarkerRoots;
  /** テストで差し替える。既定は本物のreadFile */
  read?: (path: string) => Promise<string>;
  /** 現在時刻（ミリ秒）。テストで差し替える。既定は`Date.now` */
  now?: () => number;
  /** マーカーが見つかった答えを覚えておく間（ミリ秒）。0で覚えない */
  cacheMs?: number;
  /** 保存先の一覧のファイル（mirakc Aの状態ディレクトリの下）。なければ保存先のマーカーは確かめない */
  subStorageListFile?: string | undefined;
}

/**
 * 保存先のマーカーを確かめる部品を作る
 *
 * @param options 確かめる種類とルートなどの設定
 * @returns マーカーを確かめる部品
 */
export function createStorageMarkerGuard(options: StorageMarkerGuardOptions): StorageMarkerGuard {
  const read = options.read ?? ((path: string) => readFile(path, 'utf8'));
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? OK_CACHE_MS;
  const kinds = [...new Set(options.kinds)];
  const verifiedAt = new Map<StorageMarkerKind, number>();
  const markerPath = (kind: StorageMarkerKind) => join(options.roots[kind], STORAGE_MARKER_FILE);

  const check = async (kind: StorageMarkerKind): Promise<boolean> => {
    if (!kinds.includes(kind)) return true;
    const at = verifiedAt.get(kind);
    if (at !== undefined && now() - at < cacheMs) return true;
    try {
      const valid = isStorageMarkerValid(await read(markerPath(kind)), options.installId);
      if (valid) verifiedAt.set(kind, now());
      else verifiedAt.delete(kind);
      return valid;
    } catch {
      verifiedAt.delete(kind);
      return false;
    }
  };

  const listSubStorages = async (): Promise<string[]> => {
    if (options.subStorageListFile === undefined) return [];
    try {
      return (await read(options.subStorageListFile))
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('/'));
    } catch {
      return [];
    }
  };

  const subVerifiedAt = new Map<string, number>();
  const checkSubStorage = async (storagePath: string): Promise<boolean> => {
    const target = resolve(storagePath);
    if (!(await listSubStorages()).includes(target)) return true;
    const at = subVerifiedAt.get(target);
    if (at !== undefined && now() - at < cacheMs) return true;
    try {
      const valid = isStorageMarkerValid(
        await read(join(target, STORAGE_MARKER_FILE)),
        options.installId,
      );
      if (valid) subVerifiedAt.set(target, now());
      else subVerifiedAt.delete(target);
      return valid;
    } catch {
      subVerifiedAt.delete(target);
      return false;
    }
  };

  return {
    kinds,
    isEnabled: (kind) => kinds.includes(kind),
    check,
    assert: async (kind) => {
      if (!(await check(kind))) throw new StorageMarkerMissingError(kind);
    },
    markerPath,
    installId: options.installId,
    checkSubStorage,
    listSubStorages,
  };
}

/**
 * workerの環境変数からマーカーを確かめる部品を作る
 *
 * @param env 環境変数のうち、マーカーに関わるもの
 * @returns マーカーを確かめる部品
 */
export function storageMarkerGuardFromEnv(env: {
  MIRUNE_STORAGE_MARKERS?: string | undefined;
  MIRUNE_INSTALL_ID?: string | undefined;
  MIRUNE_MIRAKC_A_DIR?: string | undefined;
  MIRUNE_RING_ROOT: string;
  MIRUNE_ARCHIVE_ROOT: string;
  MIRUNE_BACKUP_DIR: string;
}): StorageMarkerGuard {
  return createStorageMarkerGuard({
    kinds: parseStorageMarkerKinds(env.MIRUNE_STORAGE_MARKERS),
    installId: env.MIRUNE_INSTALL_ID,
    roots: {
      ring: env.MIRUNE_RING_ROOT,
      archive: env.MIRUNE_ARCHIVE_ROOT,
      backup: env.MIRUNE_BACKUP_DIR,
    },
    subStorageListFile:
      env.MIRUNE_MIRAKC_A_DIR === undefined
        ? undefined
        : join(env.MIRUNE_MIRAKC_A_DIR, SUB_STORAGE_LIST_FILE),
  });
}

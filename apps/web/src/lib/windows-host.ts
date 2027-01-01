/**
 * Windows版の、Windows側のファイルの更新の要否を読む（`/settings/update`）。
 *
 * Windows版のインストーラーが`deploy/windows-state/host-hash`に書いた指紋と、webのイメージにbuildのときに
 * 書き込んだ指紋を比べる。どちらかがなければ（Linuxのマシン、この仕組みより前のインストール）、何も表示しない。
 *
 * @see docs/design/release-update.md §11
 * @module
 */
import { readFile } from 'node:fs/promises';
import { componentNeedsUpdate } from '@mirune/shared/release';
import { APP_VERSION } from './app-version';

/** 読むファイルの場所 */
export interface WindowsHostFiles {
  /** Windows版のインストーラーが書いたファイル */
  installed: string;
  /** webのイメージに書き込んだ指紋 */
  current: string;
}

const DEFAULT_FILES: WindowsHostFiles = {
  installed: '/mirune-windows/host-hash',
  current: '/usr/local/share/mirune/windows-host-hash',
};

/**
 * ファイルを読む。
 *
 * @param path - ファイル
 * @returns 内容。読めなければ空
 */
const read = (path: string): Promise<string> =>
  readFile(path, 'utf8').then(
    (text) => text,
    () => '',
  );

/**
 * Windows側のファイルの更新が必要かを判定する。
 *
 * @param files - 読むファイル（テストで差し替える）
 * @param currentVersion - 使用しているバージョン
 * @returns 更新が必要ならtrue。分からなければfalse
 */
export async function windowsHostNeedsUpdate(
  files: WindowsHostFiles = DEFAULT_FILES,
  currentVersion: string = APP_VERSION,
): Promise<boolean> {
  const [installed, current] = await Promise.all([read(files.installed), read(files.current)]);
  // 1行に1つの「鍵=値」（hash、version）
  const value = (key: string) => new RegExp(`^${key}=(\\S*)`, 'm').exec(installed)?.[1] ?? '';
  return componentNeedsUpdate(
    { hash: value('hash'), version: value('version') },
    { hash: current.trim(), version: currentVersion },
  );
}

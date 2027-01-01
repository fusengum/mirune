/**
 * 第三者のライセンスの文書（THIRD_PARTY_LICENSES.txt。scripts/third-party-licenses.mjs が作る）を読んで、画面の一覧にする。
 *
 * 文書は、イメージでは MIRUNE_LICENSES_DIR（/usr/local/share/mirune/third-party）に、開発ではリポジトリのrootにある。
 * ファイルシステムを読む。
 *
 * @module
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** ライセンスの一覧の1項目（パッケージ1つ） */
export interface LicenseEntry {
  /** パッケージ名 */
  name: string;
  version: string;
  /** ライセンスの名前（SPDX形式など）。文書に書かれていなければ空文字 */
  license: string;
  /** ライセンスの本文 */
  text: string;
}

const BLOCK_SEPARATOR = /^={80}$/m;
const BODY_SEPARATOR = /^-{80}$/m;
const LICENSE_PREFIX = 'ライセンス: ';

/**
 * 文書を、パッケージごとの項目に分ける。先頭の説明（最初の区切りの前）は含めない
 *
 * @param raw 文書の全文
 * @returns パッケージごとの項目
 */
export function parseThirdPartyLicenses(raw: string): LicenseEntry[] {
  const entries: LicenseEntry[] = [];
  for (const block of raw.split(BLOCK_SEPARATOR).slice(1)) {
    const [head = '', ...rest] = block.split(BODY_SEPARATOR);
    const lines = head.split('\n').filter((l) => l !== '');
    const title = lines[0];
    if (title === undefined) continue;
    const space = title.lastIndexOf(' ');
    entries.push({
      name: title.slice(0, space),
      version: title.slice(space + 1),
      license: (lines.find((l) => l.startsWith(LICENSE_PREFIX)) ?? '').slice(LICENSE_PREFIX.length),
      text: rest.join('').trim(),
    });
  }
  return entries;
}

/**
 * ライセンスの文書を置いたディレクトリ
 *
 * @returns `MIRUNE_LICENSES_DIR`、なければリポジトリのroot（apps/webで起動する開発のとき）
 */
export function licensesDir(): string {
  // 開発（apps/webで起動）は、リポジトリのroot
  return process.env.MIRUNE_LICENSES_DIR ?? join(process.cwd(), '..', '..');
}

/**
 * ライセンスの文書を読む
 *
 * @param name 文書のファイル名
 * @returns 本文。読めなければ`null`（イメージに入っていない、など）
 */
export async function readLicenseFile(name: string): Promise<string | null> {
  try {
    return await readFile(join(licensesDir(), name), 'utf8');
  } catch {
    return null;
  }
}

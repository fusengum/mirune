/**
 * インストール済みのバージョンの変更の内容（CHANGELOG.mdの節）を読む。サーバーのみで使う。
 *
 * webのイメージは、ビルドしたときのCHANGELOG.mdを`/usr/local/share/mirune/CHANGELOG.md`に置く
 * （`deploy/web/Dockerfile`）。開発のときはリポジトリのCHANGELOG.mdを読む。節の切り出しは
 * `scripts/release-notes.mjs`の`releaseNotes()`と同じ決まり（`## v<バージョン>`の見出しから次の`## `の前まで）。
 *
 * @see docs/design/release-update.md §7.6
 * @module
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** イメージの中のCHANGELOG.mdの場所 */
const IMAGE_CHANGELOG = '/usr/local/share/mirune/CHANGELOG.md';

/**
 * CHANGELOG.mdから、1つのバージョンの節の本文を切り出す
 *
 * @param changelog CHANGELOG.mdの内容
 * @param version バージョン（先頭の`v`は不要）
 * @returns 節の本文。見出しがないか、本文が空ならnull
 */
export function changelogSection(changelog: string, version: string): string | null {
  const heading = `## v${version}`;
  const lines = changelog.split(/\r?\n/);
  // `## v0.1.1`が`## v0.1.10`に一致しないよう、直後の文字を確かめる
  const start = lines.findIndex(
    (line) => line.startsWith(heading) && !/^[0-9A-Za-z.+-]/.test(line.slice(heading.length)),
  );
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  const body = rest
    .slice(0, end < 0 ? rest.length : end)
    .join('\n')
    .trim();
  return body === '' ? null : body;
}

/**
 * インストール済みのバージョンの変更の内容を読む
 *
 * @param version インストール済みのバージョン（先頭の`v`は不要）。分からなければnull
 * @param paths 読む場所（試験のために差し替える）。先に見つかったものを使う
 * @returns 節の本文。バージョンが分からない、ファイルがない、節がないときはnull
 */
export async function loadInstalledNotes(
  version: string | null,
  paths: readonly string[] = [
    process.env.MIRUNE_CHANGELOG_PATH ?? IMAGE_CHANGELOG,
    join(process.cwd(), '..', '..', 'CHANGELOG.md'),
  ],
): Promise<string | null> {
  if (version === null) return null;
  for (const path of paths) {
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text !== null) return changelogSection(text, version);
  }
  return null;
}

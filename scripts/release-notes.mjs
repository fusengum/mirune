#!/usr/bin/env node
/**
 * CHANGELOG.mdから、1つのバージョンの節を切り出す。
 *
 * `scripts/release-assets.sh`（release.jsonの`beforeUpdate`）と、CIのリリースの説明の作成が呼び出す。
 *
 * @example
 * node scripts/release-notes.mjs 0.12.0
 * node scripts/release-notes.mjs --before-update --changelog path/to/CHANGELOG.md v0.12.0
 * @see docs/design/release-update.md §4.2
 * @module
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** release.jsonの`beforeUpdate`にする小見出し。先にあるものを使う */
const BEFORE_UPDATE_HEADINGS = ['更新の前に', '更新時の注意事項'];

/**
 * 見出しの行から、次の同じ深さの見出しの手前までを取り出す。
 *
 * @param text Markdownの本文
 * @param isStart 始まりの見出しの行かを判定する関数
 * @param marker 節の区切りになる見出しの記号と空白（`## `など）
 * @returns 見出しを除いた本文。前後の空行は除く。見出しがなければ`null`
 */
function section(text, isStart, marker) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => isStart(line));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith(marker));
  return rest
    .slice(0, end < 0 ? rest.length : end)
    .join('\n')
    .trim();
}

/**
 * 指定したバージョンの節（`## v<バージョン>`の見出しの下）を切り出す。
 *
 * @param changelog CHANGELOG.mdの内容
 * @param version バージョン（先頭の`v`は不要）
 * @returns 節の本文
 * @throws {Error} 見出しがないか、本文が空のとき
 */
export function releaseNotes(changelog, version) {
  const heading = `## v${version}`;
  const notes = section(
    changelog,
    // `## v0.1.1`が`## v0.1.10`に一致しないよう、直後の文字を確かめる
    (line) => line.startsWith(heading) && !/^[0-9A-Za-z.+-]/.test(line.slice(heading.length)),
    '## ',
  );
  if (notes === null || notes === '') {
    throw new Error(`CHANGELOG.mdに「${heading}」の節がありません`);
  }
  return notes;
}

/**
 * バージョンの節の中の、更新の前に読む事項を取り出す。
 *
 * @param notes {@link releaseNotes}の戻り値
 * @returns 小見出し「更新の前に」（なければ「更新時の注意事項」）の本文。どちらもなければ空
 */
export function beforeUpdate(notes) {
  for (const name of BEFORE_UPDATE_HEADINGS) {
    const found = section(notes, (line) => line.trimEnd() === `### ${name}`, '### ');
    if (found !== null) return found;
  }
  return '';
}

/**
 * コマンドとして実行する。
 *
 * @param args コマンドの引数
 * @throws {Error} 引数が誤っているか、節がないとき
 */
function main(args) {
  let changelogPath = 'CHANGELOG.md';
  let onlyBeforeUpdate = false;
  let version;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--changelog') changelogPath = args[(i += 1)];
    else if (args[i] === '--before-update') onlyBeforeUpdate = true;
    else version = args[i].replace(/^v/, '');
  }
  if (version === undefined || changelogPath === undefined) {
    throw new Error(
      '使い方：release-notes.mjs [--before-update] [--changelog <path>] <バージョン>',
    );
  }
  const notes = releaseNotes(readFileSync(changelogPath, 'utf8'), version);
  process.stdout.write(`${onlyBeforeUpdate ? beforeUpdate(notes) : notes}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

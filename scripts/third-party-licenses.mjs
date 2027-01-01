#!/usr/bin/env node
// web・workerが配る第三者のnpmパッケージ（本番の依存）のライセンス文を集めて、THIRD_PARTY_LICENSES.txt に書く。
//   pnpm licenses:generate   … 書き直す
//   pnpm licenses:check      … 書き直して、手元のファイルと同じか確かめる（CIが使う。依存を足してファイルを直し忘れると落ちる）
// 置き場の入口は pnpm licenses（インストール済みのパッケージ）。外のネットワークは使わない。
// 出力は環境（OS、置き場のパス）に依らない：プラットフォームごとに別のパッケージになるもの（sharp、libvips）は1つにまとめ、
// next/swc（ビルドの道具）は含めない。
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const OUTPUT = join(root, 'THIRD_PARTY_LICENSES.txt');
const LINE = '='.repeat(80);
const SUB_LINE = '-'.repeat(80);

/** ライセンス文のファイルを持たないパッケージに、全文を足す。キーは正規化した名前 */
const EXTRA_TEXT = {
  '@img/sharp-libvips-*': join(root, 'deploy/licenses/LGPL-3.0.txt'),
};
/** ライセンス文のファイルを持たないパッケージに、ライセンスの名前から全文を足す（Apache-2.0は全文の添付が条件） */
const LICENSE_TEXT = {
  'Apache-2.0': join(root, 'deploy/licenses/Apache-2.0.txt'),
};

function pnpmLicenses() {
  const args = [
    '--filter',
    '@mirune/web',
    '--filter',
    '@mirune/worker',
    'licenses',
    'list',
    '--prod',
    '--json',
  ];
  const exec = process.env.npm_execpath;
  const out =
    exec !== undefined && /\.[cm]?js$/.test(exec)
      ? execFileSync(process.execPath, [exec, ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
      : execFileSync(exec ?? 'pnpm', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out.toString('utf8'));
}

/** プラットフォームごとに別名のパッケージを、1つの名前にまとめる。含めないものはnull */
function canonicalName(name) {
  if (name.startsWith('@next/swc-')) return null;
  if (name.startsWith('@msgpackr-extract/msgpackr-extract-'))
    return '@msgpackr-extract/msgpackr-extract-*';
  if (name.startsWith('@img/sharp-libvips-')) return '@img/sharp-libvips-*';
  if (/^@img\/sharp-(darwin|linux|linuxmusl|win32|wasm32)/.test(name)) return '@img/sharp-*';
  return name;
}

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalize(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/^\uFEFF/, '')
    .trimEnd();
}

function licenseFiles(dir) {
  return readdirSync(dir)
    .filter((f) => /^(licen[sc]e|copying|notice)/i.test(f) && statSync(join(dir, f)).isFile())
    .sort(cmp)
    .map((f) => ({ file: f, text: normalize(readFileSync(join(dir, f), 'utf8')) }));
}

/** READMEの「Licensing」の節（ライセンスの全文を持たないパッケージの、使っている部品の表） */
function readmeLicensing(dir) {
  const readme = readdirSync(dir).find((f) => /^readme(\.md)?$/i.test(f));
  if (readme === undefined) return null;
  const text = normalize(readFileSync(join(dir, readme), 'utf8'));
  const m = /^#+ Licen[sc]ing\n([\s\S]*?)(?=\n#+ |(?![\s\S]))/im.exec(text);
  return m?.[1] === undefined ? null : normalize(m[1]);
}

const collected = new Map();
for (const group of Object.values(pnpmLicenses())) {
  for (const entry of group) {
    for (const path of entry.paths) {
      const pkg = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
      const name = canonicalName(pkg.name);
      if (name === null) continue;
      const key = `${name}@${pkg.version}`;
      if (collected.has(key)) continue;
      const files = licenseFiles(path);
      const fallback = files.length === 0 ? readmeLicensing(path) : null;
      collected.set(key, {
        name,
        version: pkg.version,
        license: entry.license,
        homepage: entry.homepage ?? '',
        author: entry.author ?? '',
        files,
        fallback,
      });
    }
  }
}

const blocks = [...collected.values()]
  .sort((a, b) => cmp(a.name, b.name) || cmp(a.version, b.version))
  .map((p) => {
    const lines = [LINE, `${p.name} ${p.version}`, `ライセンス: ${p.license}`];
    if (p.homepage !== '') lines.push(`配布元: ${p.homepage}`);
    lines.push(SUB_LINE);
    if (p.files.length > 0) {
      for (const f of p.files) lines.push(p.files.length > 1 ? `[${f.file}]` : '', f.text, '');
    } else {
      lines.push(
        'このパッケージにはライセンスの全文のファイルがありません。' +
          (p.author === '' ? '' : `著作権は作者（${p.author}）にあります。`),
        '',
      );
      if (p.fallback !== null) lines.push(p.fallback, '');
    }
    const extra =
      EXTRA_TEXT[p.name] ?? (p.files.length === 0 ? LICENSE_TEXT[p.license] : undefined);
    if (extra !== undefined) lines.push(normalize(readFileSync(extra, 'utf8')), '');
    return lines.filter((l, i, a) => !(l === '' && (i === 0 || a[i - 1] === ''))).join('\n');
  });

const header = [
  'Miruneが配る第三者のソフトウェア（npmのパッケージ）のライセンス',
  '',
  'webの画面（ブラウザに配るJavaScriptと、サーバーで動く部分）とworkerのバンドルに含まれる、本番の依存の一覧です。',
  '各パッケージの著作権の表示とライセンスの全文を、配布されたまま収めています（Apache-2.0のものはNOTICEも）。',
  'このファイルは scripts/third-party-licenses.mjs が作ります。手で直さないでください（pnpm licenses:generate）。',
  'イメージに入れる実行ファイル（mirakc、FFmpegなど）のライセンスと入手先は THIRD_PARTY.md にあります。',
  '',
].join('\n');

const result = `${header}\n${blocks.join('\n')}\n`;

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(OUTPUT, 'utf8');
  } catch {
    // ファイルがなければ、違うものとして扱う
  }
  if (current !== result) {
    console.error(
      'THIRD_PARTY_LICENSES.txt が今の依存と合っていません。pnpm licenses:generate で作り直してコミットしてください。',
    );
    process.exit(1);
  }
  console.log(`THIRD_PARTY_LICENSES.txt は最新です（${String(collected.size)}件）。`);
} else {
  writeFileSync(OUTPUT, result);
  console.log(`THIRD_PARTY_LICENSES.txt を書きました（${String(collected.size)}件）。`);
}

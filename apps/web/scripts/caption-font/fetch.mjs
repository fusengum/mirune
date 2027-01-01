#!/usr/bin/env node
/*
 * 字幕の字体（src/fonts/rounded-mplus-1m-arib.woff2）を用意する。リポジトリには置かず、版とハッシュを固定して取得する。
 * 再配布されているTTFをcommit固定のURLから取得し、SHA-256を照合して、fontToolsでwoff2に包み直す。
 * 生成物があれば何もしない（作り直すときは生成物を削除する）。Dockerのイメージはdeploy/web/Dockerfileが同じ手順で作る。
 * 設計はdocs/design/playback.md §11.4、出所とライセンスはTHIRD_PARTY.md。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 再配布している2つのリポジトリの、同じバイト列（SHA-256が同じ）を指す。どちらかが消えたら、もう片方に差し替える */
const TTF_URL =
  'https://raw.githubusercontent.com/AISMIRIN/captu/048c4eb4cd2b4cd85cdc17bd53a3d31725bd1468/docker/assets/fonts/rounded-mplus-1m-arib.ttf';
const TTF_SHA256 = '417d40cea344a42a422af35af9460891456fb794d9f7bbafe632549c4457ebda';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', '..', 'src', 'fonts', 'rounded-mplus-1m-arib.woff2');
const work = join(here, '..', '..', '.cache', 'caption-font');

function fail(message) {
  console.error(`字幕の字体を用意できなかった：${message}`);
  console.error('ネットワークとpython3（venvを使える形）が要る。手順はdocs/development.mdを参照');
  process.exit(1);
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.status !== 0) fail(`${command} ${args.slice(0, 3).join(' ')} が失敗した`);
}

async function main() {
  if (existsSync(out)) return;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });

  const response = await fetch(TTF_URL).catch((error) => fail(String(error)));
  if (!response.ok) fail(`${TTF_URL} が${response.status}を返した`);
  const ttf = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(ttf).digest('hex');
  if (actual !== TTF_SHA256) fail(`SHA-256が合わない（${actual}）`);
  const ttfPath = join(work, 'font.ttf');
  writeFileSync(ttfPath, ttf);

  const venv = join(work, 'venv');
  run('python3', ['-m', 'venv', venv]);
  const python = join(venv, process.platform === 'win32' ? 'Scripts' : 'bin', 'python');
  run(python, [
    '-m',
    'pip',
    'install',
    '--quiet',
    '--require-hashes',
    '-r',
    join(here, 'requirements.txt'),
  ]);
  run(python, [join(here, 'convert.py'), ttfPath, out]);
  rmSync(work, { recursive: true, force: true });
}

await main();

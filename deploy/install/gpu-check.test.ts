import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linkRealTools, repoRoot, testShell } from './harness';

/*
 * IntelとAMDの実機で確かめるための道具（deploy/gpu-check。deploy/gpu-check/README.md）。
 * - 入れる道具のバージョンとSHA-256が、workerのイメージ（deploy/worker/Dockerfile）と食い違わない
 * - run.shとinside.shの構文、ヘルプ、引数の確認
 * - inside.shが、作り物の道具でも最後まで通り、結果の表が崩れない（実機のない環境での確認）
 */

const dir = join(repoRoot, 'deploy', 'gpu-check');
const workerDockerfile = readFileSync(join(repoRoot, 'deploy', 'worker', 'Dockerfile'), 'utf8');
const checkDockerfile = readFileSync(join(dir, 'Dockerfile'), 'utf8');

/** 「ADD --checksum=sha256:<値> ...<道具>_...deb」の組と、ARGのバージョンを取り出す */
function pins(text: string, stage: string): string[] {
  const start = text.indexOf(`AS ${stage}\n`);
  const next = text.indexOf('\nFROM ', start + 1);
  const body = text.slice(start, next === -1 ? undefined : next);
  return [
    ...body.matchAll(/ARG (?!MIRUNE_)(\w+_VERSION)=(\S+)/g),
    ...body.matchAll(/--checksum=sha256:([0-9a-f]{64})/g),
  ].map((m) => m.slice(1).join('='));
}

describe('道具のバージョンと検証値', () => {
  it.each(['intel', 'amd'])(
    '%sの変種は、workerのイメージと同じバージョン・SHA-256のdebを使う',
    (stage) => {
      const worker = pins(workerDockerfile, stage);
      const check = pins(checkDockerfile, stage);
      expect(worker.length).toBeGreaterThanOrEqual(4);
      expect(check.sort()).toEqual(worker.sort());
    },
  );

  it('QSVEncCとVCEEncCのdebは、バージョンとSHA-256で固定している', () => {
    expect(workerDockerfile).toMatch(/ARG QSVENCC_VERSION=\d+\.\d+/);
    expect(workerDockerfile).toMatch(/ARG VCEENCC_VERSION=\d+\.\d+/);
    expect(workerDockerfile).toMatch(
      /--checksum=sha256:[0-9a-f]{64}\s+\\\n\s+https:\/\/github\.com\/rigaya\/QSVEnc\//,
    );
    expect(workerDockerfile).toMatch(
      /--checksum=sha256:[0-9a-f]{64}\s+\\\n\s+https:\/\/github\.com\/rigaya\/VCEEnc\//,
    );
  });
});

describe('run.sh', () => {
  const run = (args: string[]) =>
    spawnSync(testShell(), [join(dir, 'run.sh'), ...args], { encoding: 'utf8' });

  it('構文が正しい', () => {
    for (const f of ['run.sh', 'inside.sh']) {
      const r = spawnSync('sh', ['-n', join(dir, f)], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
    }
  });

  it('--helpで使い方を出す', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('--vendor');
  });

  it('知らないオプションと、intel・amd以外のメーカーは、実行する前に断る', () => {
    expect(run(['--bogus']).status).toBe(2);
    const r = run(['--vendor', 'nvidia']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--vendorはintelまたはamd');
  });
});

describe('inside.sh（作り物の道具）', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mirune-gpucheck-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** 作り物の道具を置く。ffmpegは出力のファイル（src.ts）を作り、ffprobeは固定の1行を出す。timeoutは時間を測らずに実行する */
  function fakeBin(): string {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    linkRealTools(bin);
    const put = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    put('timeout', 'shift; exec "$@"');
    put(
      'ffmpeg',
      'case "$*" in *-encoders*) echo " V h264_vaapi";; esac; for last; do :; done; case "$last" in *.ts) echo x > "$last";; esac; exit 0',
    );
    put('ffprobe', 'echo "hevc,1440,1080,60000/1001,60000/1001,0.000000,360"');
    put('tsreplace', 'while [ $# -gt 0 ]; do [ "$1" = -o ] && echo x > "$2"; shift; done; exit 0');
    // 04_versionsが使う道具（linkRealToolsの一覧にない）。本物を指す
    for (const name of ['sh', 'grep', 'head']) {
      if (existsSync(join(bin, name))) continue;
      const found = spawnSync('sh', ['-c', `command -v ${name}`], {
        encoding: 'utf8',
      }).stdout.trim();
      symlinkSync(found, join(bin, name));
    }
    for (const tool of ['qsvencc', 'vceencc', 'vainfo', 'clinfo'])
      put(tool, 'echo "$0 $*"; exit 0');
    return bin;
  }

  it.each(['intel', 'amd'])('%sの確認が最後まで通り、結果の表（4列）が崩れない', (vendor) => {
    const bin = fakeBin();
    const out = join(root, 'out');
    const r = spawnSync(testShell(), [join(dir, 'inside.sh')], {
      encoding: 'utf8',
      env: {
        PATH: bin,
        CHECK_VENDOR: vendor,
        CHECK_NODE: '/dev/dri/renderD128',
        OUT: out,
        WORK: join(root, 'work'),
      },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
    const rows = readFileSync(join(out, 'results.tsv'), 'utf8').trim().split('\n');
    expect(rows.length).toBeGreaterThan(30);
    for (const row of rows) expect(row.split('\t')).toHaveLength(4);
    const summary = readFileSync(join(out, 'summary.txt'), 'utf8');
    expect(summary).toContain('成功');
    // 失敗するのは、このマシンの/dev/driを見る項目だけ（作り物の道具はどれも成功する）
    const failed = rows.filter((row) => row.split('\t')[1] !== '0' && !row.startsWith('name'));
    expect(failed.map((row) => row.split('\t')[0]).filter((name) => name !== '01_dri')).toEqual([]);
    // 変換の試しの行には、出力の映像の形式が付く
    expect(
      rows.some((row) => row.includes('20_batch_bwdif') && row.includes('hevc,1440,1080')),
    ).toBe(true);
    // 道具に渡した引数がログに残る
    const log = readFileSync(join(out, 'logs', '20_batch_bwdif.log'), 'utf8');
    expect(log).toContain(vendor === 'intel' ? '-e qsvencc' : '-e vceencc');
    if (vendor === 'amd') expect(log).toContain('--backend vaapi');
  });
});

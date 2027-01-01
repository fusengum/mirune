import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTree } from './test-helpers';

/*
 * 局の確かめのジョブのcommand（scan-services.sh）の試験。mirakc-aribとtimeoutは偽物に差し替え、
 * 局が1つもない結果を出さない（mirakcに前回の局を使い直させる）ことを見る。
 */

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'scan-services.sh');

let root: string;
let env: NodeJS.ProcessEnv;

/** 偽のmirakc-aribが出す内容と終了コードを決める */
const fakeArib = (output: string, code = 0) => {
  const arib = join(root, 'bin', 'mirakc-arib');
  writeFileSync(
    arib,
    `#!/bin/sh\necho "ARGS $*" >&2\ncat >/dev/null\nprintf '%s' '${output}'\nexit ${code}\n`,
  );
  chmodSync(arib, 0o755);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-scan-services-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  // timeout 30 <コマンド>… のコマンドをそのまま動かす（macOSにはtimeoutがない）
  writeFileSync(join(bin, 'timeout'), `#!/bin/sh\nshift\nexec "$@"\n`);
  chmodSync(join(bin, 'timeout'), 0o755);
  env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };
});

afterEach(() => {
  removeTree(root);
});

const run = (args: string[] = []) =>
  spawnSync('sh', [script, ...args], { env, input: 'TS', encoding: 'utf8', timeout: 10_000 });

describe('scan-services.sh', () => {
  it('局があれば、そのまま出す。引数はmirakc-aribに渡す', () => {
    const json = '[{"nid":4,"tsid":16528,"sid":211,"type":1,"name":"BS11"}]';
    fakeArib(json);
    const r = run(['--sids=211']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${json}\n`);
    expect(r.stderr).toContain('ARGS scan-services --sids=211');
  });

  it.each(['[]', '[ ]\n', ''])('局が1つもない結果（%j）は出さない', (output) => {
    fakeArib(output);
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('mirakc-aribが失敗したら、何も出さずに同じ終了コードで終わる', () => {
    fakeArib('[{"nid":4', 3);
    const r = run();
    expect(r.status).toBe(3);
    expect(r.stdout).toBe('');
  });
});

/**
 * チューナーPCの設定の生成（deploy/tuner-pc/config.sh）を、本物のjqで流す。
 * 局の表記とチューナーの一覧の読み取りが、packages/sharedの実装と同じ結果になることを確かめる。
 *
 * @see docs/design/tuner-pc-setup.md §5.2
 * @module
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseTunerList, servicesFromIsdbScan } from '../../packages/shared/src/domain/isdb-scan';
import { DECODE_COMMAND } from '../../packages/shared/src/mirakc/config';
import { repoRoot, testShell } from './harness';

const DATA = join(repoRoot, 'deploy', 'install', 'testdata', 'tuner-pc');
const CONFIG_SH = join(repoRoot, 'deploy', 'tuner-pc', 'config.sh');
const data = (name: string) => readFileSync(join(DATA, name), 'utf8');

let state: string;
beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), 'mirune-tuner-config-'));
  mkdirSync(join(state, 'isdb-scan.d'));
});
afterEach(() => {
  rmSync(state, { recursive: true, force: true });
});

function generate(tuners: string, channels = data('Channels.json'), lnb = '0', decode = '0') {
  writeFileSync(join(state, 'isdb-scan.d', 'tuners.txt'), tuners);
  writeFileSync(join(state, 'isdb-scan.d', 'Channels.json'), channels);
  return spawnSync(testShell(), [CONFIG_SH], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, STATE_DIR: state, TUNER_PC_LNB: lnb, TUNER_PC_DECODE: decode },
  });
}
const next = () => readFileSync(join(state, 'next', 'config.yml'), 'utf8');
/** 生成した形（1行に1つの鍵）から、鍵の値を順に取り出す */
const values = (yaml: string, key: string) =>
  [...yaml.matchAll(new RegExp(`^ +${key}: (.*)$`, 'gm'))].map((m) =>
    m[1]!.startsWith('"') ? (JSON.parse(m[1]!) as string) : m[1]!,
  );

describe('config.sh', () => {
  for (const kind of ['gr', 'multi', 'pt3']) {
    it(`${kind}：黄金ファイルと一致し、TypeScriptの実装と同じ局の表記とデバイスになる`, () => {
      const tuners = data(`tuners-${kind}.txt`);
      expect(generate(tuners).status).toBe(0);
      expect(next()).toBe(data(`config-${kind}.yml`));
      expect(existsSync(join(state, 'reload'))).toBe(true);

      const services = servicesFromIsdbScan(JSON.parse(data('Channels.json')));
      const channels = values(next(), 'type').map((t, i) => `${t} ${values(next(), 'channel')[i]}`);
      expect(channels).toEqual([
        ...new Set(services.map((s) => `${s.channel!.type} ${s.channel!.channel}`)),
      ]);
      const types = { gr: '[GR]', bs_cs: '[BS, CS]', any: '[GR, BS, CS]' };
      const parsed = parseTunerList(tuners)!;
      expect(values(next(), 'command').map((c) => c.split(' ')[1])).toEqual(
        parsed.map((t) => t.device),
      );
      expect(values(next(), 'types')).toEqual(parsed.map((t) => types[t.band]));
    });
  }

  it('バージョンのファイルがあれば、/mirune で配る定義を書く（なければ書かない）', () => {
    expect(generate(data('tuners-multi.txt')).status).toBe(0);
    expect(next()).not.toContain('mounts:');
    mkdirSync(join(state, 'mirune'));
    writeFileSync(join(state, 'mirune', 'version.json'), '{}\n');
    expect(generate(data('tuners-multi.txt')).status).toBe(0);
    expect(next()).toContain(
      `    - http: 0.0.0.0:40772\n  mounts:\n    /mirune:\n      path: ${join(state, 'mirune')}\nepg:\n`,
    );
  });

  it('給電するときは--lnbを付ける', () => {
    generate(data('tuners-multi.txt'), undefined, '1');
    expect(values(next(), 'command')[0]).toContain('mirune-tune --lnb /dev/pxmlt8video0 ');
  });

  it('復号するときは、Miruneの本体と同じdecode-filterを書き、チューナーにdecodedを付けない', () => {
    expect(generate(data('tuners-multi.txt'), undefined, '0', '1').status).toBe(0);
    const yaml = next();
    expect(yaml.startsWith(data('config-multi.yml'))).toBe(true);
    expect(yaml.slice(data('config-multi.yml').length)).toBe(
      `filters:\n  decode-filter:\n    command: ${DECODE_COMMAND}\n`,
    );
    expect(yaml).not.toContain('decoded');
  });

  it('現在の設定と同じなら、next/とreloadを作らない', () => {
    generate(data('tuners-gr.txt'));
    renameSync(join(state, 'next'), join(state, 'current'));
    rmSync(join(state, 'reload'));
    expect(generate(data('tuners-gr.txt')).status).toBe(0);
    expect(existsSync(join(state, 'next'))).toBe(false);
    expect(existsSync(join(state, 'reload'))).toBe(false);
  });

  it('生成したnext/を、mirakcのentrypointがそのまま使用できる', () => {
    generate(data('tuners-gr.txt'));
    copyFileSync(join(repoRoot, 'deploy', 'mirakc', 'lib.sh'), join(state, 'lib.sh'));
    execFileSync(testShell(), ['-c', '. "$STATE_DIR/lib.sh"; promote_next'], {
      env: { PATH: process.env.PATH, STATE_DIR: state },
    });
    expect(existsSync(join(state, 'current', 'config.yml'))).toBe(true);
  });

  it('チューナーが0本か、局が0件なら、何も書かずに失敗する', () => {
    for (const [tuners, channels] of [
      ['', data('Channels.json')],
      [data('tuners-gr.txt'), '{"Terrestrial":[],"BS":[],"CS":[]}'],
    ] as const) {
      expect(generate(tuners, channels).status).not.toBe(0);
      expect(existsSync(join(state, 'next'))).toBe(false);
      expect(existsSync(join(state, 'reload'))).toBe(false);
    }
  });
});

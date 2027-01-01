import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { envValue, makeMachine, standard, standardSets, type Machine } from './harness';

/*
 * インストーラーが検出したカードリーダーの有無を、.envに書く（docs/design/installer.md §18）。
 * composeがwebに渡し、準備の確認に使う。チューナーは初期設定がISDBScannerで確認する（docs/design/isdb-scanner.md）。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

/** チューナーもカードリーダーもない機械（作り物のlsusbは入れない） */
function bare(): Machine {
  return makeMachine({ nvidia: false, tailscale: false, git: true });
}

const card = (mm: Machine) => envValue(mm, 'MIRUNE_DETECTED_CARD_READER');

describe('カードリーダーの検出（チューナーの機種の見当は、ISDBScannerに替わって書かない）', () => {
  it('カードリーダーがあればyes、なければno。MIRUNE_DETECTED_TUNERは書かない', () => {
    m = standard();
    m.run(['--yes', ...standardSets(m)]);
    expect(card(m)).toBe('yes');
    expect(envValue(m, 'MIRUNE_DETECTED_TUNER')).toBeUndefined();
    m.cleanup();

    m = bare();
    m.run(['--yes', ...standardSets(m)]);
    expect(card(m)).toBe('no');
    expect(envValue(m, 'MIRUNE_DETECTED_TUNER')).toBeUndefined();
  });

  it('前のバージョンが書いたMIRUNE_DETECTED_TUNERは、実行し直したときに外す', () => {
    m = standard();
    m.run(['--yes', ...standardSets(m)]);
    const envFile = join(m.deploy, '.env');
    writeFileSync(envFile, `${readFileSync(envFile, 'utf8')}MIRUNE_DETECTED_TUNER=pt3\n`);
    expect(envValue(m, 'MIRUNE_DETECTED_TUNER')).toBe('pt3');
    m.run(['--yes', ...standardSets(m), '--reconfigure']);
    expect(envValue(m, 'MIRUNE_DETECTED_TUNER')).toBeUndefined();
  });
});

describe('受信コマンドの手入力の許可（docs/design/tuner-command.md）', () => {
  it('指定しなければ .envに書かない。--set CUSTOM_TUNER_COMMAND=yes で許し、noで取り削除する', () => {
    m = standard();
    const first = m.run(['--yes', ...standardSets(m)]);
    expect(first.status).toBe(0);
    expect(envValue(m, 'MIRUNE_ALLOW_CUSTOM_TUNER_COMMAND')).toBeUndefined();

    const allow = m.run([
      '--yes',
      ...standardSets(m),
      '--reconfigure',
      '--set',
      'CUSTOM_TUNER_COMMAND=yes',
    ]);
    expect(allow.status).toBe(0);
    expect(envValue(m, 'MIRUNE_ALLOW_CUSTOM_TUNER_COMMAND')).toBe('yes');

    // 指定しなければ、今の設定のまま
    const keep = m.run(['--yes', ...standardSets(m), '--reconfigure']);
    expect(keep.status).toBe(0);
    expect(envValue(m, 'MIRUNE_ALLOW_CUSTOM_TUNER_COMMAND')).toBe('yes');

    const deny = m.run([
      '--yes',
      ...standardSets(m),
      '--reconfigure',
      '--set',
      'CUSTOM_TUNER_COMMAND=no',
    ]);
    expect(deny.status).toBe(0);
    expect(envValue(m, 'MIRUNE_ALLOW_CUSTOM_TUNER_COMMAND')).toBeUndefined();
  });

  it('yes / no 以外の指定は停止する', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m), '--set', 'CUSTOM_TUNER_COMMAND=maybe']);
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toContain('CUSTOM_TUNER_COMMAND');
  });
});

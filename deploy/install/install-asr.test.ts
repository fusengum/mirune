import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { envOf, envValue, makeMachine, standard, standardSets, type Machine } from './harness';

/** .envの値を除いた部分（キーとコメント）。作成したIDやパスワードの乱数が、たまたまasrを含むことがある */
const envKeysAndComments = (m: Machine): string => envOf(m).replace(/=.*$/gm, '');

/*
 * 音声の文字起こし（asr）の質問、.env、モデルの置き場、--reconfigureでの追加と取り外し。
 * 設計は docs/design/transcript-search.md §6の13・14・18、§7.1。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

/** 既定の動きを見るときの環境（ハーネスがASR=noを足さない） */
const ask = { MIRUNE_TEST_ASR_ASK: '1' };

/** asrも動いている、と作り物のdockerに答えさせる */
const asrPs = (mm: Machine) => {
  mm.put(
    'ps.out',
    [
      'postgres running healthy',
      'redis running healthy',
      'web running healthy',
      'worker running ',
      'asr running starting',
      'mirakc-b running unhealthy',
      'mirakc-a running unhealthy',
      '',
    ].join('\n'),
  );
};

describe('新しいインストール', () => {
  it('NVIDIAのGPUがあれば、既定は「はい」。.envに書き、モデルの置き場を動作ユーザーの所有者で作成して、起動する', () => {
    m = standard();
    asrPs(m);
    const r = m.run(['--yes', ...standardSets(m)], '', ask);
    expect(r.status).toBe(0);
    expect(envValue(m, 'COMPOSE_PROFILES')).toBe('managed-b,asr');
    expect(envValue(m, 'MIRUNE_ASR_FLAVOR')).toBe('cuda');
    expect(envValue(m, 'MIRUNE_ASR_URL')).toBe('http://asr:9200');
    const dir = join(m.data, 'asr-models');
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(m.called(new RegExp(`install -d -o \\d+ -g \\d+ -m 0755 ${dir}`))).toBe(true);
    expect(m.called(/docker compose up -d --no-deps asr/)).toBe(true);
    // GPUのデバイスの明記を、workerと同じにasrにも渡す
    expect(readFileSync(join(m.deploy, 'compose.local.yml'), 'utf8')).toMatch(
      / {2}asr:\n {4}devices:/,
    );
  });

  it('モデルの置き場は、データベースの置き場の側（SSD）に作成する', () => {
    m = standard();
    asrPs(m);
    const db = join(m.root, 'ssd-db');
    const r = m.run(['--yes', ...standardSets(m), '--set', `DB_DIR=${db}`], '', ask);
    expect(r.status).toBe(0);
    expect(existsSync(join(db, 'asr-models'))).toBe(true);
    expect(existsSync(join(m.data, 'asr-models'))).toBe(false);
  });

  it('対話では、決められた文で聞く（NVIDIAのGPUがあるときは、遅い旨を添えない）', () => {
    m = standard();
    asrPs(m);
    const r = m.run(standardSets(m), '\n'.repeat(40), ask);
    expect(r.out).toContain(
      '音声の文字起こしを追加しますか？番組の音声を文字にして、検索できるようにします。約5GBを取得します。 [Y/n]',
    );
    expect(r.out).not.toContain('すべての番組には追いつきません');
  });

  it('GPUがない環境では、選択できるが既定は「いいえ」。質問に、遅い旨が続く。何も足さない', () => {
    m = makeMachine({ lsusb: true, git: true });
    const r = m.run(standardSets(m), '\n'.repeat(40), ask);
    expect(r.out).toContain(
      '約5GBを取得します。このPCでは処理に時間がかかり、すべての番組には追いつきません。 [y/N]',
    );
    expect(envKeysAndComments(m)).not.toMatch(/asr/i);
    expect(existsSync(join(m.data, 'asr-models'))).toBe(false);
    expect(m.called(/up -d --no-deps asr/)).toBe(false);
  });

  it('GPUがなくても「はい」と答えれば、cpuの種類で入る（GPUのデバイスの明記は付けない）', () => {
    m = makeMachine({ lsusb: true, git: true });
    asrPs(m);
    const r = m.run(['--yes', ...standardSets(m, { ASR: 'yes' })]);
    // 終了コード2：GPUがないので、変換は使えない警告が出る
    expect(r.status).toBe(2);
    expect(envValue(m, 'MIRUNE_ASR_FLAVOR')).toBe('cpu');
    expect(envValue(m, 'COMPOSE_PROFILES')).toContain('asr');
    expect(readFileSync(join(m.deploy, 'compose.local.yml'), 'utf8')).not.toContain('asr:');
  });

  it('「いいえ」なら何も足さない（置き場も、asrの起動も、.envの鍵もない）', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(envKeysAndComments(m)).not.toMatch(/asr/i);
    expect(envValue(m, 'COMPOSE_PROFILES')).toBe('managed-b');
    expect(existsSync(join(m.data, 'asr-models'))).toBe(false);
    expect(m.called(/up -d --no-deps asr/)).toBe(false);
  });

  it('--dry-runは、置き場と起動を表示するだけで、何も作らない', () => {
    m = standard();
    const r = m.run(['--yes', '--dry-run', ...standardSets(m)], '', ask);
    expect(r.status).toBe(0);
    expect(r.out).toContain(join(m.data, 'asr-models'));
    expect(r.out).toContain('docker compose up -d --no-deps asr');
    expect(existsSync(join(m.deploy, '.env'))).toBe(false);
  });
});

describe('--reconfigureでの追加と取り外し', () => {
  const installed = () => {
    m = standard();
    expect(m.run(['--yes', ...standardSets(m)]).status).toBe(0);
    m.put('calls.log', '');
  };

  const withAsr = () => {
    m = standard();
    asrPs(m);
    expect(m.run(['--yes', ...standardSets(m, { ASR: 'yes' })]).status).toBe(0);
    appendFileSync(join(m.deploy, '.env'), 'MIRUNE_ASR_MEMORY=1g\nMIRUNE_ASR_CPUS=2\n');
    writeFileSync(join(m.data, 'asr-models', 'model.bin'), 'x');
    m.put('calls.log', '');
  };

  it('質問をやり直しても、Enterのみならいまの状態のまま（NVIDIAのGPUがあっても足さない）', () => {
    installed();
    const before = envOf(m);
    const r = m.run(['--reconfigure', ...standardSets(m)], '\n'.repeat(40), ask);
    expect(r.status).toBe(0);
    expect(envOf(m)).toBe(before);
  });

  it('追加：.envを書き、置き場を作り、イメージの作成と起動は更新コマンドに回す（コンテナには触れない）', () => {
    installed();
    const r = m.run(['--reconfigure', '--yes', ...standardSets(m, { ASR: 'yes' })]);
    expect(r.status).toBe(0);
    expect(envValue(m, 'COMPOSE_PROFILES')).toBe('managed-b,asr');
    expect(envValue(m, 'MIRUNE_ASR_FLAVOR')).toBe('cuda');
    expect(envValue(m, 'MIRUNE_ASR_URL')).toBe('http://asr:9200');
    expect(statSync(join(m.data, 'asr-models')).isDirectory()).toBe(true);
    expect(r.out).toContain('./update/update.sh がイメージを作成して起動します');
    expect(m.called(/docker compose (build|up|run|rm)/)).toBe(false);
    expect(readFileSync(join(m.deploy, 'compose.local.yml'), 'utf8')).toMatch(
      / {2}asr:\n {4}devices:/,
    );
    expect(readFileSync(join(m.deploy, '.install-state', 'answers.env'), 'utf8')).toContain(
      'ASR=yes',
    );
  });

  it('--dry-runでは、何も書かず、何も作らない', () => {
    installed();
    const before = envOf(m);
    const r = m.run(['--reconfigure', '--yes', '--dry-run', ...standardSets(m, { ASR: 'yes' })]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('モデルの置き場所');
    expect(envOf(m)).toBe(before);
    expect(existsSync(join(m.data, 'asr-models'))).toBe(false);
  });

  it('取り外し：asrのコンテナを停止して外し、.envから削除する。モデルの置き場は、既定では残す', () => {
    withAsr();
    const r = m.run(['--reconfigure', '--yes', ...standardSets(m, { ASR: 'no' })]);
    expect(r.status).toBe(0);
    expect(envKeysAndComments(m)).not.toMatch(/asr/i);
    expect(envValue(m, 'COMPOSE_PROFILES')).toBe('managed-b');
    expect(m.called(/docker compose --profile \* rm -sf asr/)).toBe(true);
    // 変換と全録は止めない
    expect(m.called(/docker compose .* (stop|down|rm) .*(worker|mirakc-a)/)).toBe(false);
    expect(existsSync(join(m.data, 'asr-models', 'model.bin'))).toBe(true);
    expect(r.out).toContain('は残しました');
  });

  it('取り外し：モデルの置き場を削除する答えなら、削除する', () => {
    withAsr();
    const r = m.run([
      '--reconfigure',
      '--yes',
      ...standardSets(m, { ASR: 'no', ASR_REMOVE_MODELS: 'yes' }),
    ]);
    expect(r.status).toBe(0);
    expect(existsSync(join(m.data, 'asr-models'))).toBe(false);
  });

  it('取り外しの質問は、導入していた環境でだけ出る', () => {
    withAsr();
    let r = m.run(['--reconfigure', '--yes', ...standardSets(m, { ASR: 'no' })]);
    expect(r.out).toContain('は残しました');
    m.cleanup();
    installed();
    r = m.run(['--reconfigure', '--yes', ...standardSets(m)]);
    expect(r.out).not.toContain('は残しました');
    expect(m.called(/rm -sf asr/)).toBe(false);
  });
});

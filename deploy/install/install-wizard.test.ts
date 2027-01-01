import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { addStandardHardware, envValue, makeMachine, standardSets, type Machine } from './harness';

/*
 * 画面のウィザード（whiptail。docs/design/installer.md §21）。作り物のwhiptailは、whiptail-answersの行を先頭から
 * 答えにし、尽きたらEnter（既定のまま）と同じに答える。試験は端末で動かないので、INSTALL_TUI=1で画面を使わせる。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

const TUI = { INSTALL_TUI: '1' };

function machine(): Machine {
  const mm = makeMachine({ nvidia: true, tailscale: true, lsusb: true, git: true, whiptail: true });
  addStandardHardware(mm);
  return mm;
}

const dialogs = (mm: Machine) => mm.calls().filter((l) => l.startsWith('whiptail '));

describe('画面のウィザード', () => {
  it('ようこその画面から始め、選択肢は一覧、はい・いいえは確認の画面で聞き、既定のまま最後まで進む', () => {
    m = machine();
    const r = m.run(standardSets(m), '', TUI);
    expect([0, 2]).toContain(r.status);
    const d = dialogs(m);
    expect(d[0]).toContain('--title ようこそ');
    expect(d[0]).toContain('--msgbox');
    // 確認の結果（前提の確認で出した文）は、最初の質問の前にまとめて見せる
    expect(d.some((l) => l.includes('--msgbox') && l.includes('Docker Engine'))).toBe(true);
    // GPUは一覧で、見つけたNVIDIAが既定。書き添えの「（nvidia / …）」は外す
    const gpu = d.find((l) => l.includes('--menu 変換に使用するGPU'));
    expect(gpu).toBeDefined();
    expect(gpu).toContain('--default-item nvidia');
    expect(gpu).toContain('nvidia NVIDIAのGPU（NVENC）');
    expect(gpu).toContain('amd AMDのGPU（VA-API）');
    expect(gpu).not.toContain('（nvidia / intel / amd / none）');
    expect(d.some((l) => l.includes('--yesno このマシンのチューナーを使用しますか？'))).toBe(true);
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('nvidia');
    // 文字の質問（[Y/n]）は出さない
    expect(r.stdout).not.toContain('[Y/n]');
  });

  it('一覧とはい・いいえで選択した答えを使用する', () => {
    m = machine();
    m.put('whiptail-pick', '変換に使用するGPU|0 none\nこのマシンのチューナーを使用しますか|1\n');
    const r = m.run(standardSets(m), '', TUI);
    expect([0, 2]).toContain(r.status);
    expect(envValue(m, 'MIRUNE_WORKER_FLAVOR')).toBe('cpu');
    expect(r.out).toContain('GPUを使用しない設定です');
  });

  it('チューナーが見つかれば、局の検出は確認の画面（既定は「はい」）で聞き、「いいえ」なら一覧のみ流す', () => {
    m = machine();
    const ask = { ...TUI, MIRUNE_TEST_SCAN_ASK: '1' };
    const r = m.run(standardSets(m), '', ask);
    expect([0, 2]).toContain(r.status);
    const q = dialogs(m).find((l) => l.includes('--yesno 受信できる局をいま検出しますか'));
    expect(q).toBeDefined();
    expect(q).not.toContain('--defaultno');
    expect(m.calls().filter((l) => l.startsWith('scan.sh '))).toEqual([
      'scan.sh list',
      'scan.sh scan',
    ]);
    m.cleanup();

    m = machine();
    m.put('whiptail-pick', '受信できる局をいま検出しますか|1\n');
    m.run(standardSets(m), '', ask);
    expect(m.calls().filter((l) => l.startsWith('scan.sh '))).toEqual(['scan.sh list']);
  });

  it('Escで中止すると、途中で停止し、続きから始められると案内する', () => {
    m = machine();
    m.put('whiptail-answers', '255\n');
    const r = m.run(standardSets(m), '', TUI);
    expect(r.status).toBe(1);
    expect(r.out).toContain('キャンセルしたため、インストールを中止しました');
    expect(m.called(/^docker compose .* up /)).toBe(false);
  });

  it('--textでは画面を使用せず、文字で聞く', () => {
    m = machine();
    const r = m.run(['--text', ...standardSets(m)], '\n'.repeat(40), TUI);
    expect(dialogs(m)).toEqual([]);
    expect(r.stdout).toContain('[Y/n]');
  });

  it('--yesでは画面を出さない', () => {
    m = machine();
    m.run(['--yes', ...standardSets(m)], '', TUI);
    expect(dialogs(m)).toEqual([]);
  });

  it('whiptailがなければ、文字で聞く', () => {
    m = makeMachine({ nvidia: true, tailscale: true, lsusb: true, git: true });
    addStandardHardware(m);
    mkdirSync(join(m.dev, 'dev', 'bus', 'usb'), { recursive: true });
    const r = m.run(standardSets(m), '\n'.repeat(40), TUI);
    expect(r.stdout).toContain('[Y/n]');
  });
});

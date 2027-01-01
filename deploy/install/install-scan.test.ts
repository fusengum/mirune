import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ISDB_TUNERS_NONE, makeMachine, standard, standardSets, type Machine } from './harness';

/*
 * インストーラー（install.sh）の流れ：このマシンのチューナーの確認と局の検出（ISDBScanner。docs/design/isdb-scanner.md §3）。
 * ビルドのあと、起動の前に、mirakcのイメージのscan.shを docker compose run で流す。dockerは作り物だが、scan.shは本物で、
 * 作り物のisdb-scanner（harness.ts）を呼ぶ。結果は状態ディレクトリ（<データの置き場>/mirakc-a/isdb-scan.d/）に残り、Miruneには登録しない。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

const stateFile = (mm: Machine, name: string) => join(mm.data, 'mirakc-a', 'isdb-scan.d', name);
const read = (path: string) => readFileSync(path, 'utf8');
const sets = (mm: Machine, extra: Record<string, string> = {}) => [
  '--yes',
  ...standardSets(mm, extra),
];
/** 質問と既定（局の検出は「はい」）を試すため、ハーネスの既定（SCAN_CHANNELS=no）を外す */
const ASK = { MIRUNE_TEST_SCAN_ASK: '1' };
const scanCalls = (mm: Machine) => mm.calls().filter((l) => l.startsWith('scan.sh '));
const bare = () => makeMachine({ nvidia: false, tailscale: false, git: true });

describe('チューナーの確認と局の検出', () => {
  it('チューナーがあれば、ビルドのあと・起動の前に、一覧と局の検出（既定は「はい」）を流し、結果を状態ディレクトリに残す', () => {
    m = standard();
    const r = m.run(sets(m), '', ASK);
    expect([0, 2]).toContain(r.status);
    expect(scanCalls(m)).toEqual(['scan.sh list', 'scan.sh scan']);
    const calls = m.calls();
    const at = (re: RegExp) => calls.findIndex((l) => re.test(l));
    expect(at(/scan\.sh list/)).toBeGreaterThan(at(/^docker compose .*build/));
    expect(at(/scan\.sh scan/)).toBeLessThan(at(/^docker compose .*\bup\b.*postgres/));
    expect(
      calls.some((l) =>
        /^docker compose .*run .*--entrypoint sh mirakc-a \/usr\/local\/lib\/mirune\/scan\.sh list$/.test(
          l,
        ),
      ),
    ).toBe(true);
    // 一覧と結果
    expect(read(stateFile(m, 'tuners.txt'))).toContain('Earthsoft PT3 (Terrestrial) #1');
    expect(read(stateFile(m, 'result'))).toMatch(
      /mode=scan\nstatus=done\nby=installer\ngr=2\nbs=1\ncs=0\n/,
    );
    expect(read(stateFile(m, 'Channels.json'))).toContain('テスト総合１');
    // 案内：見つかったチューナーと局の数
    expect(r.out).toContain('チューナーが見つかりました');
    expect(r.out).toContain('[V4L-DVB] Earthsoft PT3 (Satellite) #2 (/dev/dvb/adapter2/frontend0)');
    expect(r.out).toContain('受信できる局を検出しました（地デジ2局、BS1局、CS0局）');
    // Miruneには自動で登録しない（SCAN_CHANNELSは答えの控えに残さない）
    expect(read(join(m.deploy, '.install-state', 'answers.env'))).not.toContain('SCAN_CHANNELS');
  });

  it('局の検出を「いいえ」にすると、一覧だけ流す', () => {
    m = standard();
    const r = m.run(sets(m, { SCAN_CHANNELS: 'no' }));
    expect([0, 2]).toContain(r.status);
    expect(scanCalls(m)).toEqual(['scan.sh list']);
    expect(existsSync(stateFile(m, 'Channels.json'))).toBe(false);
    expect(r.out).toContain('チューナーが見つかりました');
  });

  it('チューナーのハードウェアが見つからなければ、確認も検出もしない（聞かない）', () => {
    m = bare();
    const r = m.run(sets(m), '', ASK);
    expect([0, 2]).toContain(r.status);
    expect(scanCalls(m)).toEqual([]);
    expect(r.out).not.toContain('受信できる局をいま検出しますか');
  });

  it('このマシンのチューナーを使用しないと答えたら、確認も検出もしない', () => {
    m = standard();
    const r = m.run(sets(m, { LOCAL_TUNERS: 'no' }));
    expect([0, 2]).toContain(r.status);
    expect(scanCalls(m)).toEqual([]);
  });

  it('導入したあとにもう一度実行したときは、一覧だけ（局の検出はしない）', () => {
    m = standard();
    m.run(sets(m), '', ASK);
    expect(scanCalls(m)).toEqual(['scan.sh list', 'scan.sh scan']);
    const again = m.run(['--yes', ...standardSets(m), '--reconfigure']);
    expect([0, 2]).toContain(again.status);
    expect(scanCalls(m)).toEqual(['scan.sh list', 'scan.sh scan', 'scan.sh list']);
  });

  it('一覧にチューナーが1本もなければ、案内を出して進む（局の検出はしない）', () => {
    m = standard();
    m.put('isdb-tuners.txt', ISDB_TUNERS_NONE);
    const r = m.run(sets(m), '', ASK);
    expect(r.status).toBe(2);
    expect(scanCalls(m)).toEqual(['scan.sh list']);
    expect(r.out).toContain('チューナーが見つかりませんでした');
    expect(r.out).toContain('--regenerate-compose');
    // 止めずに最後まで進む（起動する）
    expect(m.called(/^docker compose .*up .*mirakc-a/)).toBe(true);
  });

  it('局が0なら、停止せずに案内して進む', () => {
    m = standard();
    m.put('isdb-scan-mode', 'empty');
    const r = m.run(sets(m), '', ASK);
    expect(r.status).toBe(2);
    expect(r.out).toContain('局が見つかりませんでした。アンテナ線の接続を確認');
    expect(m.called(/^docker compose .*up .*mirakc-a/)).toBe(true);
  });

  it('検出に失敗したときも、停止せずに案内して進む', () => {
    m = standard();
    m.put('isdb-scan-mode', 'fail');
    const r = m.run(sets(m), '', ASK);
    expect(r.status).toBe(2);
    expect(r.out).toContain('局を検出できませんでした');
    expect(read(stateFile(m, 'result'))).toContain('status=failed');
    expect(m.called(/^docker compose .*up .*mirakc-a/)).toBe(true);
  });

  it('時間切れ（上限を過ぎた）ときも、停止せずに案内して進む', () => {
    m = standard();
    m.put('isdb-scan-mode', 'slow');
    m.put('isdb-scan-timeout', '1');
    const r = m.run(sets(m), '', ASK);
    expect(r.status).toBe(2);
    expect(r.out).toContain('検出に時間がかかりすぎたため、中止しました');
    expect(read(stateFile(m, 'result'))).toContain('status=timeout');
    expect(m.called(/^docker compose .*up .*mirakc-a/)).toBe(true);
  }, 60_000);

  it('一覧を取れなかったとき（コンテナの実行に失敗）も、案内して進む', () => {
    m = standard();
    m.put('fail-scan-run', '');
    const r = m.run(sets(m), '', ASK);
    expect(r.status).toBe(2);
    expect(r.out).toContain('チューナーを確認できませんでした');
    expect(scanCalls(m)).toEqual(['scan.sh list']);
  });

  it('--dry-runは何も流さず、流すコマンドを表示する', () => {
    m = standard();
    const r = m.run([...sets(m), '--dry-run'], '', ASK);
    expect(r.status).toBe(0);
    expect(scanCalls(m)).toEqual([]);
    expect(r.out).toContain('/usr/local/lib/mirune/scan.sh list（チューナーの一覧。選局しません）');
    expect(r.out).toContain('/usr/local/lib/mirune/scan.sh scan（受信できる局の検出。約6分');
  });

  it('--dry-runで局の検出を「いいえ」にしたら、scanは表示しない', () => {
    m = standard();
    const r = m.run([...sets(m, { SCAN_CHANNELS: 'no' }), '--dry-run']);
    expect(r.out).toContain('scan.sh list');
    expect(r.out).not.toContain('scan.sh scan');
  });

  it('SCAN_CHANNELSの答えは yes / no のみ', () => {
    m = standard();
    const r = m.run(sets(m, { SCAN_CHANNELS: 'maybe' }));
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toContain('SCAN_CHANNELS');
  });
});

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTree, startEntrypoint, stopEntrypoint } from './test-helpers';

const here = dirname(fileURLToPath(import.meta.url));
const libSh = join(here, 'lib.sh');
const entrypoint = join(here, 'entrypoint.sh');

let root: string;
let state: string;
let ring: string;
let running: ChildProcess | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-entrypoint-'));
  state = join(root, 'state');
  ring = join(root, 'ring');
  mkdirSync(state, { recursive: true });
});

afterEach(async () => {
  // 止まりきるのを待ってから消す。子（差し替えの mirakc、ログの読み手、チューナー別のmirakcの見張り）が書き続けると消せない
  await stopEntrypoint(running);
  running = undefined;
  removeTree(root);
});

const tsv = (entries: { name: string; size: number }[]) =>
  entries.map((e) => `${ring}/${e.name}.ts\t${ring}/${e.name}.json\t${e.size}\n`).join('');

/** lib.sh の関数を 1 つ呼ぶ。終了コードと標準エラーを返す */
function callLib(script: string): { status: number; stderr: string } {
  try {
    execFileSync('sh', ['-c', `. "${libSh}"; STATE_DIR="${state}"; ${script}`], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    return { status: 0, stderr: '' };
  } catch (error) {
    const e = error as { status: number; stderr: Buffer };
    return { status: e.status, stderr: e.stderr.toString() };
  }
}

function writePlan(dir: string, text: string, config = 'name: config\n') {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ring-plan.tsv'), text);
  writeFileSync(join(dir, 'config.yml'), config);
}

describe('write_image_features（このイメージで使える受信の道具の印）', () => {
  it('mirune-tuneとrecisdbの両方があれば mirune-tune の行を書く。なければ空（古いイメージと同じ）', () => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const tool = (name: string) => {
      writeFileSync(join(bin, name), '#!/bin/sh\n');
      chmodSync(join(bin, name), 0o755);
    };
    const call = () =>
      callLib(
        `MIRUNE_TUNE_BIN="${bin}/mirune-tune" RECISDB="${bin}/recisdb"; write_image_features`,
      );
    const read = () => readFileSync(join(state, 'image-features'), 'utf8');
    expect(call().status).toBe(0);
    expect(read()).toBe('');
    tool('mirune-tune');
    call();
    expect(read()).toBe('');
    tool('recisdb');
    call();
    expect(read()).toBe('mirune-tune\n');
    rmSync(join(bin, 'recisdb'));
    call();
    expect(read()).toBe('');
  });
});

describe('prepare_ring', () => {
  it('ts-file を大きさぴったりのスパースファイルで、data-file を空の .json で作る', () => {
    const plan = join(root, 'plan.tsv');
    writeFileSync(plan, tsv([{ name: '3273801040', size: 4_096_000 }]));
    expect(callLib(`prepare_ring "${plan}"`).status).toBe(0);
    expect(statSync(`${ring}/3273801040.ts`).size).toBe(4_096_000);
    expect(statSync(`${ring}/3273801040.ts`).isFile()).toBe(true);
    expect(readFileSync(`${ring}/3273801040.json`, 'utf8')).toBe('');
  });

  it('全録の録画先の目印がなければ（ディスクが外れた）、リングを作らずに失敗する', () => {
    const plan = join(root, 'plan.tsv');
    writeFileSync(plan, tsv([{ name: 'a', size: 4_096_000 }]));
    mkdirSync(ring, { recursive: true });
    const env = `STORAGE_ROOT="${root}" MIRUNE_STORAGE_MARKERS=ring`;
    const result = callLib(`${env} prepare_ring "${plan}"`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('全録の録画先の目印がない（ring）');
    expect(existsSync(`${ring}/a.ts`)).toBe(false);
    writeFileSync(join(ring, '.mirune-storage'), 'mirune_storage=1\nkind=ring\n');
    expect(callLib(`${env} prepare_ring "${plan}"`).status).toBe(0);
    expect(statSync(`${ring}/a.ts`).size).toBe(4_096_000);
  });

  it('大きさが同じなら ts-file も data-file も触らない', () => {
    const plan = join(root, 'plan.tsv');
    writeFileSync(plan, tsv([{ name: 'a', size: 1_000_000 }]));
    callLib(`prepare_ring "${plan}"`);
    writeFileSync(`${ring}/a.json`, '{"records":[1]}');
    expect(callLib(`prepare_ring "${plan}"`).status).toBe(0);
    expect(readFileSync(`${ring}/a.json`, 'utf8')).toBe('{"records":[1]}');
  });

  it('大きさが変わると data-file を消して作り直す（未変換の番組が消える）', () => {
    const before = join(root, 'before.tsv');
    const after = join(root, 'after.tsv');
    writeFileSync(before, tsv([{ name: 'a', size: 1_000_000 }]));
    writeFileSync(after, tsv([{ name: 'a', size: 2_000_000 }]));
    callLib(`prepare_ring "${before}"`);
    writeFileSync(`${ring}/a.json`, '{"records":[1]}');
    expect(callLib(`prepare_ring "${after}" "${before}"`).status).toBe(0);
    expect(statSync(`${ring}/a.ts`).size).toBe(2_000_000);
    expect(readFileSync(`${ring}/a.json`, 'utf8')).toBe('');
  });

  it('ts-file がないのに data-file だけある場合も data-file を作り直す', () => {
    const plan = join(root, 'plan.tsv');
    mkdirSync(ring, { recursive: true });
    writeFileSync(`${ring}/a.json`, 'stale');
    writeFileSync(plan, tsv([{ name: 'a', size: 1_000_000 }]));
    callLib(`prepare_ring "${plan}"`);
    expect(readFileSync(`${ring}/a.json`, 'utf8')).toBe('');
  });

  it('計画から外れた局のファイルは消さず orphan に移す', () => {
    const before = join(root, 'before.tsv');
    const after = join(root, 'after.tsv');
    writeFileSync(
      before,
      tsv([
        { name: 'a', size: 1_000_000 },
        { name: 'b', size: 1_000_000 },
      ]),
    );
    writeFileSync(after, tsv([{ name: 'a', size: 1_000_000 }]));
    callLib(`prepare_ring "${before}"`);
    expect(callLib(`prepare_ring "${after}" "${before}"`).status).toBe(0);
    expect(existsSync(`${ring}/b.ts`)).toBe(false);
    const orphans = readdirSync(`${ring}/orphan`);
    expect(orphans.some((f) => f.startsWith('b.ts.'))).toBe(true);
    expect(orphans.some((f) => f.startsWith('b.json.'))).toBe(true);
    expect(existsSync(`${ring}/a.ts`)).toBe(true);
  });

  it('orphan のディレクトリは、root ではない worker が中のファイルを消せる権限にする（作るときと、起動のたび）', () => {
    const before = join(root, 'before.tsv');
    const after = join(root, 'after.tsv');
    writeFileSync(
      before,
      tsv([
        { name: 'a', size: 1_000_000 },
        { name: 'b', size: 1_000_000 },
      ]),
    );
    writeFileSync(after, tsv([{ name: 'a', size: 1_000_000 }]));
    callLib(`prepare_ring "${before}"`);
    callLib(`prepare_ring "${after}" "${before}"`);
    expect(statSync(`${ring}/orphan`).mode & 0o777).toBe(0o777);

    // 権限が足りない orphan/ も、次の起動で直る
    chmodSync(`${ring}/orphan`, 0o755);
    callLib(`prepare_ring "${after}"`);
    expect(statSync(`${ring}/orphan`).mode & 0o777).toBe(0o777);
  });

  it.each([
    ['相対パス', 'rel/a.ts\t/x/a.json\t1000\n'],
    ['data-file が .json でない', '/x/a.ts\t/x/a.data\t1000\n'],
    ['大きさが数字でない', '/x/a.ts\t/x/a.json\tabc\n'],
    ['大きさが 0', '/x/a.ts\t/x/a.json\t0\n'],
    ['列が多い', '/x/a.ts\t/x/a.json\t1000\tz\n'],
  ])('使えない計画は何も作らずに失敗する：%s', (_name, text) => {
    const plan = join(root, 'plan.tsv');
    writeFileSync(plan, text);
    expect(callLib(`prepare_ring "${plan}"`).status).not.toBe(0);
    expect(existsSync('/x')).toBe(false);
  });
});

describe('promote_next と rollback_to_previous', () => {
  it('next を current にし、前の current を previous に残す', () => {
    writePlan(join(state, 'current'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: old\n');
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: new\n');
    expect(callLib('promote_next').status).toBe(0);
    expect(readFileSync(join(state, 'current/config.yml'), 'utf8')).toBe('name: new\n');
    expect(readFileSync(join(state, 'previous/config.yml'), 'utf8')).toBe('name: old\n');
    expect(existsSync(join(state, 'next'))).toBe(false);
  });

  it('計画が使えなければ current を変えず、next を rejected に退ける', () => {
    writePlan(join(state, 'current'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: old\n');
    writePlan(join(state, 'next'), 'rel/a.ts\t/x/a.json\t1000\n', 'name: new\n');
    expect(callLib('promote_next').status).not.toBe(0);
    expect(readFileSync(join(state, 'current/config.yml'), 'utf8')).toBe('name: old\n');
    expect(readFileSync(join(state, 'rejected/config.yml'), 'utf8')).toBe('name: new\n');
    expect(readFileSync(join(state, 'apply-result'), 'utf8')).toContain('status=failed');
  });
});

describe('write_restart_result', () => {
  const planWithRing = () => {
    writePlan(join(state, 'current'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: cfg\n');
  };
  const restartFiles = () =>
    readdirSync(state)
      .filter((f) => /^restart-.+\.result$/.test(f))
      .sort();
  const fields = (file: string) =>
    Object.fromEntries(
      readFileSync(join(state, file), 'utf8')
        .trim()
        .split('\n')
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );

  it('理由、終了コード、動いた秒数、時刻、メッセージを key=value で残す', () => {
    planWithRing();
    expect(callLib('write_restart_result reload 143 3600 "設定の反映"').status).toBe(0);
    const files = restartFiles();
    expect(files).toHaveLength(1);
    const f = fields(files[0] ?? '');
    expect(f).toMatchObject({
      reason: 'reload',
      exit: '143',
      uptime: '3600',
      inconsistent: '0',
      message: '設定の反映',
    });
    expect(Number(f.at)).toBeGreaterThan(1_700_000_000);
    // 一時ファイルは残らない
    expect(readdirSync(state).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('同じ秒に続けて置いても、上書きしない', () => {
    planWithRing();
    callLib(
      'write_restart_result reload 0 1 a; write_restart_result crash 1 2 b; write_restart_result start "" "" c',
    );
    expect(restartFiles()).toHaveLength(3);
  });

  it('crash は .data-errors の INCONSISTENT の行を本文にし、印を付ける', () => {
    planWithRing();
    writeFileSync(
      join(state, '.data-errors'),
      'WARN Failed to load records\nERROR INCONSISTENT: data-file may be broken recorder.name="ch_1"\n',
    );
    callLib('write_restart_result crash 1 12 ""');
    const f = fields(restartFiles()[0] ?? '');
    expect(f).toMatchObject({ reason: 'crash', exit: '1', uptime: '12', inconsistent: '1' });
    expect(f.message).toContain('INCONSISTENT: data-file may be broken');
    expect(f.message).not.toContain('Failed to load');
  });

  it('crash で INCONSISTENT がなければ、先頭の行を本文にし、印は付けない。ログがなければ空', () => {
    planWithRing();
    writeFileSync(join(state, '.data-errors'), 'ERROR Failed to load records\nsecond\n');
    callLib('write_restart_result crash 101 5 ""');
    expect(fields(restartFiles()[0] ?? '')).toMatchObject({
      inconsistent: '0',
      message: 'ERROR Failed to load records',
    });
    rmSync(join(state, '.data-errors'));
    for (const f of restartFiles()) rmSync(join(state, f));
    callLib('write_restart_result crash 101 5 ""');
    expect(fields(restartFiles()[0] ?? '')).toMatchObject({ inconsistent: '0', message: '' });
  });

  it('リングを持たない mirakc（B。ring-plan が空）と、設定がないときは書かない', () => {
    callLib('write_restart_result start "" "" x');
    expect(restartFiles()).toEqual([]);
    writePlan(join(state, 'current'), '', 'name: b\n');
    callLib('write_restart_result start "" "" x');
    expect(restartFiles()).toEqual([]);
  });

  it('100 個を超えたら古いものから消す', () => {
    planWithRing();
    for (let i = 0; i < 105; i += 1) {
      const name = `restart-${1_700_000_000 + i}.result`;
      writeFileSync(join(state, name), `reason=start\nat=${1_700_000_000 + i}\n`);
      utimesSync(join(state, name), 1_700_000_000 + i, 1_700_000_000 + i);
    }
    callLib('write_restart_result reload 0 1 x');
    const files = restartFiles();
    expect(files).toHaveLength(100);
    expect(files).not.toContain('restart-1700000000.result');
    expect(files).toContain('restart-1700000104.result');
  });

  it('メッセージの改行は空白にする', () => {
    planWithRing();
    callLib('write_restart_result reload 0 1 "$(printf "a\\nb")"');
    expect(fields(restartFiles()[0] ?? '').message).toBe('a b');
  });
});

describe('リングを持たない mirakc（予約・視聴の B）', () => {
  it('空の ring-plan でも設定を入れ替えられる（B は全録しない）', () => {
    writePlan(join(state, 'next'), '', 'name: b\n');
    expect(callLib('promote_next').status).toBe(0);
    expect(readFileSync(join(state, 'current/config.yml'), 'utf8')).toBe('name: b\n');
    expect(existsSync(join(state, 'rejected'))).toBe(false);
  });

  it('ring-plan がなければ入れ替えない（B の設定の生成は空の ring-plan を置く）', () => {
    mkdirSync(join(state, 'next'), { recursive: true });
    writeFileSync(join(state, 'next/config.yml'), 'name: b\n');
    expect(callLib('promote_next').status).not.toBe(0);
  });
});

describe('entrypoint.sh（mirakc を差し替えて確かめる）', () => {
  const stub = () => {
    const path = join(root, 'mirakc-stub.sh');
    writeFileSync(
      path,
      [
        '#!/bin/sh',
        'echo "start $(head -1 "$MIRAKC_CONFIG")" >>"$STUB_LOG"',
        'if grep -q FAIL "$MIRAKC_CONFIG"; then exit 1; fi',
        // 止める合図に応じない mirakc
        'if grep -q STUBBORN "$MIRAKC_CONFIG"; then trap "" TERM; while :; do sleep 0.2; done; fi',
        'exec sleep 300',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    return path;
  };

  const starts = () =>
    existsSync(join(root, 'stub.log'))
      ? readFileSync(join(root, 'stub.log'), 'utf8').trim().split('\n').filter(Boolean)
      : [];

  // 反映の結果（まだなければ空）
  const applyResult = () =>
    existsSync(join(state, 'apply-result'))
      ? readFileSync(join(state, 'apply-result'), 'utf8')
      : '';

  const waitFor = async (predicate: () => boolean, message: string) => {
    const limit = Date.now() + 15_000;
    while (Date.now() < limit) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`待っても起きなかった：${message}\n起動の記録：${starts().join(' | ')}`);
  };

  const run = (extra: Record<string, string> = {}) => {
    running = spawn('sh', [entrypoint], {
      // 片づけでプロセスのまとまりごと終わらせる（test-helpers.ts）
      detached: true,
      env: {
        ...process.env,
        STATE_DIR: state,
        LIB_SH: libSh,
        MIRAKC_BIN: stub(),
        STUB_LOG: join(root, 'stub.log'),
        PCSCD: '0',
        POLL_INTERVAL: '0.05',
        RESTART_DELAY: '0.1',
        ROLLBACK_WINDOW: '30',
        ...extra,
      },
      stdio: 'ignore',
    });
    return running;
  };

  describe('録画用のディスクの目印（docs/design/installer.md §17.3）', () => {
    const storage = () => join(root, 'storage');
    const putMarker = (id: string) => {
      writeFileSync(
        join(storage(), 'ring', '.mirune-storage'),
        `mirune_storage=1\nkind=ring\ninstall_id=${id}\n`,
      );
    };
    const markerEnv = () => ({
      STORAGE_ROOT: storage(),
      MIRUNE_STORAGE_MARKERS: 'ring,archive,backup',
      MIRUNE_INSTALL_ID: 'id1',
    });

    beforeEach(() => {
      // 全録のコンテナには、ring だけがつながっている（archive、backup はない）
      mkdirSync(join(storage(), 'ring'), { recursive: true });
      writePlan(join(state, 'current'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: first\n');
    });

    it('目印がなければ mirakc を起動せずに待ち、現れたら起動する。つながっていない置き場所は見ない', async () => {
      run(markerEnv());
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(starts()).toEqual([]);
      // 別のインストールの目印では始めない
      putMarker('other');
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(starts()).toEqual([]);
      putMarker('id1');
      await waitFor(() => starts().length === 1, '目印が現れたあとの起動');
      expect(starts()).toEqual(['start name: first']);
    });

    it('全録の録画先の下に足した保存先（一覧にあるもの）も、目印がなければ待つ。外れたディスクの代わりの空のディレクトリに録画しない', async () => {
      putMarker('id1');
      const disk2 = join(storage(), 'ring', 'disk2');
      mkdirSync(disk2, { recursive: true });
      mkdirSync(state, { recursive: true });
      // 変換済みの下の保存先は、全録は見ない
      writeFileSync(
        join(state, 'sub-storage-markers'),
        `${disk2}\n${join(storage(), 'archive', 'disk3')}\n`,
      );
      run(markerEnv());
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(starts()).toEqual([]);
      writeFileSync(
        join(disk2, '.mirune-storage'),
        'mirune_storage=1\nkind=ring\ninstall_id=other\n',
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(starts()).toEqual([]);
      writeFileSync(
        join(disk2, '.mirune-storage'),
        'mirune_storage=1\nkind=ring\ninstall_id=id1\n',
      );
      await waitFor(() => starts().length === 1, '足した保存先の目印が現れたあとの起動');
    });

    it('待っている間に止める合図を受けたら、mirakc を起動せずに終わる', async () => {
      const child = run(markerEnv());
      await new Promise((resolve) => setTimeout(resolve, 300));
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      expect(await exited).toBe(0);
      expect(starts()).toEqual([]);
    });

    it('起動したあとに目印がなくなると（ディスクが外れた）、mirakc が落ちても空のディレクトリにリングを作らずに待ち、戻ったら作って起動する', async () => {
      const disk = join(storage(), 'ring');
      writePlan(join(state, 'current'), `${disk}/a.ts\t${disk}/a.json\t1000000\n`, 'name: first\n');
      putMarker('id1');
      run(markerEnv());
      await waitFor(() => starts().length === 1, '最初の起動');
      expect(statSync(join(disk, 'a.ts')).size).toBe(1_000_000);
      // ディスクが外れると、マウント先は空のディレクトリになり、書けなくなった mirakc が終わる
      for (const f of ['.mirune-storage', 'a.ts', 'a.json']) rmSync(join(disk, f));
      process.kill(Number(readFileSync(join(state, '.mirakc.pid'), 'utf8')), 'SIGKILL');
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(starts()).toHaveLength(1);
      expect(existsSync(join(disk, 'a.ts'))).toBe(false);
      expect(existsSync(join(disk, 'a.json'))).toBe(false);
      putMarker('id1');
      await waitFor(() => starts().length === 2, '目印が戻ったあとの起動');
      expect(statSync(join(disk, 'a.ts')).size).toBe(1_000_000);
    });

    it('鍵がなければ（目印を置く前の環境）待たない', async () => {
      run({ STORAGE_ROOT: storage() });
      await waitFor(() => starts().length === 1, '目印を確かめずに起動');
    });
  });

  it('設定を待ち、reload で起動し、次の reload で入れ替え、停止の合図で止まる', async () => {
    const child = run();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(starts()).toEqual([]);

    // 最初の設定：next に置いて reload
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: first\n');
    writeFileSync(join(state, 'reload'), '');
    await waitFor(() => starts().length === 1, '最初の起動');
    expect(starts()).toEqual(['start name: first']);
    expect(statSync(`${ring}/a.ts`).size).toBe(1_000_000);
    expect(existsSync(join(state, 'reload'))).toBe(false);
    // 反映の結果は、mirakc の起動のあとに書かれる。起動の記録（stub.log）が見えた時点では、まだないことがある
    await waitFor(() => applyResult().includes('status=started'), '反映の結果（started）');

    // 大きさを変えた設定に入れ替える
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 2_000_000 }]), 'name: second\n');
    writeFileSync(join(state, 'reload'), '');
    await waitFor(() => starts().length === 2, '入れ替え後の起動');
    expect(starts()[1]).toBe('start name: second');
    expect(statSync(`${ring}/a.ts`).size).toBe(2_000_000);

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('初期化で設定と番組情報のキャッシュ（current/、previous/、epg/、反映の結果）が消えたあと、コンテナを起こすと設定を待ち、next と reload で起動する', async () => {
    // 初期化（deploy/reset/reset.sh）が消したあとの状態：状態ディレクトリだけが残り、中身は空
    mkdirSync(state, { recursive: true });
    const child = run();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(starts()).toEqual([]);
    expect(existsSync(join(state, 'current/config.yml'))).toBe(false);
    // 設定がなくても、mirakc が要る epg の置き場は用意される（反映のあとの起動に備える）
    expect(statSync(join(state, 'epg')).isDirectory()).toBe(true);
    // 起動のログ（待っている）で止まっている。コンテナは落ちない
    expect(child.exitCode).toBeNull();

    // ウィザードの「全録を始める」が置く設定
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: after-reset\n');
    writeFileSync(join(state, 'reload'), '');
    await waitFor(() => starts().length === 1, '初期化のあとの最初の起動');
    expect(starts()).toEqual(['start name: after-reset']);
    expect(statSync(`${ring}/a.ts`).size).toBe(1_000_000);
    await waitFor(() => applyResult().includes('status=started'), '反映の結果（started）');
    expect(existsSync(join(state, 'reload'))).toBe(false);

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('入れ替えた設定で mirakc がすぐ落ちたら、1 つ前の設定に戻る', async () => {
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: good\n');
    const child = run();
    await waitFor(() => starts().length === 1, '最初の起動');

    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: bad FAIL\n');
    writeFileSync(join(state, 'reload'), '');
    await waitFor(() => starts().length === 3, '失敗のあとの再起動');
    expect(starts()).toEqual(['start name: good', 'start name: bad FAIL', 'start name: good']);
    await waitFor(() => applyResult().includes('status=failed'), '反映の結果（failed）');
    expect(readFileSync(join(state, 'rejected/config.yml'), 'utf8')).toContain('FAIL');

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('空の ring-plan（B）でも、設定を待ち、reload で起動し、入れ替えられる', async () => {
    const child = run();
    writePlan(join(state, 'next'), '', 'name: b-first\n');
    writeFileSync(join(state, 'reload'), '');
    await waitFor(() => starts().length === 1, 'B の最初の起動');
    writePlan(join(state, 'next'), '', 'name: b-second\n');
    writeFileSync(join(state, 'reload'), '');
    await waitFor(() => starts().length === 2, 'B の入れ替え');
    expect(starts()).toEqual(['start name: b-first', 'start name: b-second']);
    expect(existsSync(ring)).toBe(false);
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('止める合図に応じない mirakc は、強制的に終わらせて入れ替える', async () => {
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: STUBBORN\n');
    run({ MIRAKC_STOP_TIMEOUT: '1' });
    await waitFor(() => starts().length === 1, '最初の起動');
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: second\n');
    writeFileSync(join(state, 'reload'), '');
    await waitFor(() => starts().includes('start name: second'), '入れ替え');
  });

  it('起動時に next だけがあれば、それで始める', async () => {
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: boot\n');
    run();
    await waitFor(() => starts().length === 1, '起動');
    expect(starts()).toEqual(['start name: boot']);
    // mirakc は epg.cache-dir が存在しないと起動しない
    expect(statSync(join(state, 'epg')).isDirectory()).toBe(true);
  });
  const restartReasons = () =>
    readdirSync(state)
      .filter((f) => /^restart-.+\.result$/.test(f))
      .map((f) => readFileSync(join(state, f), 'utf8'))
      .map((text) => /^reason=(.*)$/m.exec(text)?.[1] ?? '')
      .sort();

  it('起動・設定の反映・落ちたことを、restart-*.result に残す', async () => {
    const mark = join(root, 'crashed-once');
    const crashStub = join(root, 'crash-stub.sh');
    writeFileSync(
      crashStub,
      [
        '#!/bin/sh',
        'echo "start $(head -1 "$MIRAKC_CONFIG")" >>"$STUB_LOG"',
        'if grep -q CRASH "$MIRAKC_CONFIG" && [ ! -e "$STUB_MARK" ]; then',
        '  touch "$STUB_MARK"',
        '  echo "ERROR INCONSISTENT: data-file may be broken" >&2',
        '  exit 1',
        'fi',
        'exec sleep 300',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: first\n');
    const child = spawn('sh', [entrypoint], {
      // 片づけでプロセスのまとまりごと終わらせる（test-helpers.ts）
      detached: true,
      env: {
        ...process.env,
        STATE_DIR: state,
        LIB_SH: libSh,
        MIRAKC_BIN: crashStub,
        STUB_LOG: join(root, 'stub.log'),
        STUB_MARK: mark,
        PCSCD: '0',
        POLL_INTERVAL: '0.05',
        RESTART_DELAY: '0.1',
        ROLLBACK_WINDOW: '0',
      },
      stdio: 'ignore',
    });
    running = child;
    await waitFor(() => starts().length === 1, '最初の起動');
    await waitFor(() => restartReasons().length === 1, '起動の記録');
    expect(restartReasons()).toEqual(['start']);

    // 設定の反映（reload）：止めたことが残る。反映した設定でそのまま落ちる（落ちたことも残る）
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: second CRASH\n');
    writeFileSync(join(state, 'reload'), '');
    await waitFor(() => restartReasons().length === 3, '反映と落ちた記録');
    expect(restartReasons()).toEqual(['crash', 'reload', 'start']);

    const crash = readdirSync(state)
      .filter((f) => f.startsWith('restart-'))
      .map((f) => readFileSync(join(state, f), 'utf8'))
      .find((text) => text.includes('reason=crash'));
    expect(crash).toContain('exit=1');
    expect(crash).toContain('inconsistent=1');
    expect(crash).toContain('INCONSISTENT: data-file may be broken');
    // 落ちたあと、起こし直した mirakc は「起動」としては残さない（コンテナの起動のときだけ）
    await waitFor(() => starts().length === 3, '再起動');
    expect(restartReasons()).toEqual(['crash', 'reload', 'start']);

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
    // 止める合図では、記録は増えない
    expect(restartReasons()).toEqual(['crash', 'reload', 'start']);
  });

  it('予約・視聴の B（空の ring-plan）では、restart-*.result を残さない', async () => {
    const child = run();
    writePlan(join(state, 'next'), '', 'name: b-first\n');
    writeFileSync(join(state, 'reload'), '');
    await waitFor(() => starts().length === 1, 'B の最初の起動');
    writePlan(join(state, 'next'), '', 'name: b-second\n');
    writeFileSync(join(state, 'reload'), '');
    await waitFor(() => starts().length === 2, 'B の入れ替え');
    expect(restartReasons()).toEqual([]);
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  describe('固まった mirakc の見張り（docs/design/recording-stability.md §2）', () => {
    const curlStub = (exitCode: number) => {
      const path = join(root, `curl-${exitCode}.sh`);
      writeFileSync(
        path,
        `#!/bin/sh\necho "$*" >>"${join(root, 'curl.log')}"\nexit ${exitCode}\n`,
        {
          mode: 0o755,
        },
      );
      return path;
    };
    const hangEnv = (exitCode: number) => ({
      CURL: curlStub(exitCode),
      HANG_INTERVAL: '1',
      HANG_LIMIT: '2',
      HANG_GRACE: '0',
    });
    const config = 'name: first\nserver:\n  addrs:\n    - http: 0.0.0.0:40999\n';

    it('API が続けて応えなければ終わらせて起こし直し、理由を crash として残す', async () => {
      writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), config);
      run(hangEnv(7));
      await waitFor(() => starts().length === 2, '固まった mirakc の起こし直し');
      expect(readFileSync(join(root, 'curl.log'), 'utf8')).toContain('127.0.0.1:40999/api/version');
      await waitFor(() => restartReasons().includes('crash'), '落ちた記録');
      const crash = readdirSync(state)
        .filter((f) => f.startsWith('restart-'))
        .map((f) => readFileSync(join(state, f), 'utf8'))
        .find((text) => text.includes('reason=crash'));
      expect(crash).toContain('応えず');
      expect(crash).toContain('inconsistent=0');
    });

    it('応えているあいだは起こし直さない', async () => {
      writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), config);
      run(hangEnv(0));
      await waitFor(() => starts().length === 1, '最初の起動');
      await waitFor(() => existsSync(join(root, 'curl.log')), '問い合わせ');
      await new Promise((resolve) => setTimeout(resolve, 3500));
      expect(starts().length).toBe(1);
      expect(restartReasons()).toEqual(['start']);
    });

    it('起動してから HANG_GRACE のあいだと、ポートが分からない設定では問い合わせない', async () => {
      writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: first\n');
      run({ ...hangEnv(7), HANG_GRACE: '0' });
      await waitFor(() => starts().length === 1, '最初の起動');
      await new Promise((resolve) => setTimeout(resolve, 2500));
      expect(existsSync(join(root, 'curl.log'))).toBe(false);
      expect(starts().length).toBe(1);
    });
  });
});

describe('entrypoint.sh の pcscd の起動し直し（後から挿したカードリーダーを拾わせる）', () => {
  let run = '';
  let pcscdLog: string;

  /** 作り物の pcscd。本物と同じく、起動すると自分で別のプロセスに分かれ、pid ファイルとソケットを作る */
  const setupFakePcscd = (): string => {
    run = join(root, 'run');
    mkdirSync(run, { recursive: true });
    pcscdLog = join(root, 'pcscd.log');
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    const daemon = join(root, 'fake-pcscd.mjs');
    writeFileSync(
      daemon,
      [
        "import { createServer } from 'node:net';",
        "import { rmSync, writeFileSync } from 'node:fs';",
        'const dir = process.argv[2];',
        'writeFileSync(`${dir}/pcscd.pid`, String(process.pid));',
        'const server = createServer();',
        'server.listen(`${dir}/pcscd.comm`);',
        'process.on("SIGTERM", () => {',
        '  server.close();',
        '  rmSync(`${dir}/pcscd.comm`, { force: true });',
        '  process.exit(0);',
        '});',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(bin, 'pcscd'),
      [
        '#!/bin/sh',
        'echo "start $*" >>"$PCSCD_LOG"',
        `node "${daemon}" "$PCSCD_RUN_DIR" >/dev/null 2>&1 &`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    return bin;
  };

  const pcscdStarts = () =>
    existsSync(pcscdLog) ? readFileSync(pcscdLog, 'utf8').trim().split('\n').filter(Boolean) : [];
  const pcscdPid = () => {
    try {
      return Number(readFileSync(join(run, 'pcscd.pid'), 'utf8'));
    } catch {
      return 0;
    }
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const waitFor = async (predicate: () => boolean, message: string) => {
    const limit = Date.now() + 15_000;
    while (Date.now() < limit) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`待っても起きなかった：${message}`);
  };

  const spawnEntrypoint = (extra: Record<string, string> = {}) => {
    const bin = setupFakePcscd();
    const mirakc = join(root, 'mirakc-stub.sh');
    writeFileSync(mirakc, '#!/bin/sh\nexec sleep 300\n', { mode: 0o755 });
    const emptyProc = join(root, 'proc');
    mkdirSync(emptyProc, { recursive: true });
    running = spawn('sh', [entrypoint], {
      // 片づけでプロセスのまとまりごと終わらせる（test-helpers.ts）
      detached: true,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        STATE_DIR: state,
        LIB_SH: libSh,
        MIRAKC_BIN: mirakc,
        PCSCD: '1',
        PCSCD_RUN_DIR: run,
        PCSCD_LOG: pcscdLog,
        // 本物の /proc の pcscd（この機械にあるかもしれない）を探さない
        PCSCD_PROC_DIR: emptyProc,
        POLL_INTERVAL: '0.05',
        RESTART_DELAY: '0.1',
        ...extra,
      },
      stdio: 'ignore',
    });
    return running;
  };

  afterEach(() => {
    // 作り物の pcscd は entrypoint の子ではないので、pid ファイルから止める
    const pid = run === '' ? 0 : pcscdPid();
    if (pid > 0 && alive(pid)) process.kill(pid, 'SIGKILL');
  });

  it('設定を待っている間に restart-pcscd を置くと、pcscd を止めて起動し直し、要求のファイルを消す', async () => {
    const child = spawnEntrypoint();
    await waitFor(() => pcscdStarts().length === 1 && pcscdPid() > 0, '最初の pcscd');
    const first = pcscdPid();

    writeFileSync(join(state, 'restart-pcscd'), '');
    await waitFor(() => pcscdStarts().length === 2, '起動し直し');
    expect(existsSync(join(state, 'restart-pcscd'))).toBe(false);
    // 作り物の pcscd は pid を書いてからソケットを作るので、ソケットができるまで待つ（CI のような遅いマシンでは間に合わないことがある）
    await waitFor(
      () => pcscdPid() > 0 && pcscdPid() !== first && existsSync(join(run, 'pcscd.comm')),
      '新しい pcscd の pid とソケット',
    );
    expect(alive(first)).toBe(false);
    expect(alive(pcscdPid())).toBe(true);
    expect(statSync(join(run, 'pcscd.comm')).isSocket()).toBe(true);

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('mirakc が動いている間も受け、mirakc は止めない', async () => {
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: running\n');
    const child = spawnEntrypoint();
    await waitFor(() => existsSync(join(state, 'current/config.yml')), 'mirakc の起動');
    await waitFor(() => pcscdStarts().length === 1 && pcscdPid() > 0, '最初の pcscd');
    const first = pcscdPid();

    writeFileSync(join(state, 'restart-pcscd'), '');
    await waitFor(() => pcscdStarts().length === 2, '起動し直し');
    await waitFor(() => pcscdPid() > 0 && pcscdPid() !== first, '新しい pcscd の pid');
    expect(existsSync(join(state, 'restart-pcscd'))).toBe(false);
    // 起動の記録は mirakc の起動のあとに書かれる
    await waitFor(
      () => readdirSync(state).some((f) => /^restart-.+\.result$/.test(f)),
      '起動の記録',
    );
    // mirakc を起こし直していない（restart-*.result は起動の 1 件のみ）
    const reasons = readdirSync(state)
      .filter((f) => /^restart-.+\.result$/.test(f))
      .map((f) => /^reason=(.*)$/m.exec(readFileSync(join(state, f), 'utf8'))?.[1]);
    expect(reasons).toEqual(['start']);

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('起動し直したら、動いている復号器を止める（前の pcscd をつかんだまま暗号を流し続けるため）。ほかは止めない', async () => {
    const child = spawnEntrypoint();
    await waitFor(() => pcscdStarts().length === 1 && pcscdPid() > 0, '最初の pcscd');
    // 作り物の /proc に、復号器（comm は15文字で切れる）とほかの処理を置く
    const decoder = spawn('sleep', ['300'], { stdio: 'ignore' });
    const other = spawn('sleep', ['300'], { stdio: 'ignore' });
    const proc = join(root, 'proc');
    for (const [p, comm] of [
      [decoder, 'arib-b25-stream'],
      [other, 'mirakc-arib'],
    ] as const) {
      mkdirSync(join(proc, String(p.pid)), { recursive: true });
      writeFileSync(join(proc, String(p.pid), 'comm'), `${comm}\n`);
    }
    const decoderExit = new Promise((resolve) => decoder.once('exit', resolve));

    writeFileSync(join(state, 'restart-pcscd'), '');
    await waitFor(() => pcscdStarts().length === 2, '起動し直し');
    await decoderExit;
    expect(alive(other.pid ?? 0)).toBe(true);
    other.kill('SIGKILL');

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('ボリュームに残ったカードリーダーの選択（mirune-reader）を、pcscd を起こすときに消す', async () => {
    const stale = join(root, 'run', 'mirune-reader');
    mkdirSync(join(root, 'run'), { recursive: true });
    writeFileSync(stale, 'remote:Generic USB2.0-CRW\n');
    const child = spawnEntrypoint();
    await waitFor(() => pcscdStarts().length === 1 && pcscdPid() > 0, '最初の pcscd');
    expect(existsSync(stale)).toBe(false);

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('pid ファイルが残っていなくても（pcscd が先に終わっていた）、起動し直せる', async () => {
    const child = spawnEntrypoint();
    await waitFor(() => pcscdStarts().length === 1 && pcscdPid() > 0, '最初の pcscd');
    process.kill(pcscdPid(), 'SIGKILL');
    rmSync(join(run, 'pcscd.pid'), { force: true });

    writeFileSync(join(state, 'restart-pcscd'), '');
    await waitFor(() => pcscdStarts().length === 2, '起動し直し');
    await waitFor(() => pcscdPid() > 0 && alive(pcscdPid()), '新しい pcscd');

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('pcscd を借りる側（PCSCD=0）は、A の pcscd が起動し直したら（pid が変わったら）、自分の復号器を止める', async () => {
    // A の pcscd が書いた pid（作り物の pcscd は PCSCD=0 では起動しない。片づけが本物の処理を止めないよう、ありえない番号にする）
    const shared = join(root, 'run');
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'pcscd.pid'), '999999998');
    const child = spawnEntrypoint({ PCSCD: '0' });
    const decoder = spawn('sleep', ['300'], { stdio: 'ignore' });
    const proc = join(root, 'proc');
    mkdirSync(join(proc, String(decoder.pid)), { recursive: true });
    writeFileSync(join(proc, String(decoder.pid), 'comm'), 'arib-b25-stream\n');
    let exited = false;
    decoder.once('exit', () => (exited = true));
    // 同じ pid のあいだは止めない
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(exited).toBe(false);
    writeFileSync(join(shared, 'pcscd.pid'), '999999999');
    await waitFor(() => exited, '復号器が止まる');

    const done = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await done).toBe(0);
  });

  describe('新しい復号器がカードを使えるかの見張り', () => {
    /** 作り物の復号器（確かめに使う）。fail なら本物と同じ初期化の失敗の行を出す */
    const fakeB25 = (fail: boolean | 'hang') => {
      const path = join(root, 'fake-b25');
      const body =
        fail === 'hang'
          ? 'exec sleep 60'
          : `${fail ? "echo 'error - failed on B_CAS_CARD::init() : code=-5' >&2\n" : ''}exit 0`;
      writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return path;
    };
    /** 全録の復号器（作り物の /proc に comm を置く） */
    const spawnDecoder = () => {
      const decoder = spawn('sleep', ['300'], { stdio: 'ignore' });
      const dir = join(root, 'proc', String(decoder.pid));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'comm'), 'arib-b25-stream\n');
      return decoder;
    };
    const probeEnv = (fail: boolean | 'hang') => ({
      B25_STREAM_TEST: fakeB25(fail),
      CARD_PROBE_INTERVAL: '1',
      CARD_PROBE_TIMEOUT: '1',
      CARD_PROBE_COOLDOWN: '3600',
    });

    it('2回続けて初期化に失敗したら、pcscd を起動し直して復号器を止める。続けて失敗しても、間隔をあけるまで起こし直さない', async () => {
      const child = spawnEntrypoint(probeEnv(true));
      await waitFor(() => pcscdStarts().length === 1 && pcscdPid() > 0, '最初の pcscd');
      const decoder = spawnDecoder();
      const decoderExit = new Promise((resolve) => decoder.once('exit', resolve));
      await waitFor(() => pcscdStarts().length === 2, '起動し直し');
      await decoderExit;
      // 次の復号器が来ても、間隔（CARD_PROBE_COOLDOWN）の間は起こし直さない
      const next = spawnDecoder();
      await new Promise((resolve) => setTimeout(resolve, 3500));
      expect(pcscdStarts()).toHaveLength(2);
      expect(alive(next.pid ?? 0)).toBe(true);
      next.kill('SIGKILL');

      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      expect(await exited).toBe(0);
    });

    it('確かめが時間内に終わらない（pcscd が固まっている）ときも、起動し直す', async () => {
      spawnEntrypoint(probeEnv('hang'));
      await waitFor(() => pcscdStarts().length === 1 && pcscdPid() > 0, '最初の pcscd');
      const decoder = spawnDecoder();
      await waitFor(() => pcscdStarts().length === 2, '起動し直し');
      decoder.kill('SIGKILL');
    });

    it('初期化できるときは起こし直さない', async () => {
      const child = spawnEntrypoint(probeEnv(false));
      await waitFor(() => pcscdStarts().length === 1 && pcscdPid() > 0, '最初の pcscd');
      const decoder = spawnDecoder();
      await new Promise((resolve) => setTimeout(resolve, 3500));
      expect(pcscdStarts()).toHaveLength(1);
      decoder.kill('SIGKILL');
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      expect(await exited).toBe(0);
    });

    it('カードを使っていなければ（復号器もLAN越しの選択もない）、確かめない', async () => {
      const child = spawnEntrypoint(probeEnv(true));
      await waitFor(() => pcscdStarts().length === 1 && pcscdPid() > 0, '最初の pcscd');
      await new Promise((resolve) => setTimeout(resolve, 3500));
      expect(pcscdStarts()).toHaveLength(1);
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      expect(await exited).toBe(0);
    });
  });

  it('pcscd を起こさない構成（PCSCD=0、予約・視聴の B）では、要求を受けても何も起動せず、ファイルは消す', async () => {
    const child = spawnEntrypoint({ PCSCD: '0' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeFileSync(join(state, 'restart-pcscd'), '');
    await waitFor(() => !existsSync(join(state, 'restart-pcscd')), '要求の片づけ');
    expect(pcscdStarts()).toEqual([]);

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('redecode を置くと受けて消す（暗号のまま録られた録画の解き直し）。起動のとき、前のコンテナの印を消す', async () => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, '.redecode.running'), `${Math.floor(Date.now() / 1000)}\n`);
    const child = spawnEntrypoint();
    await waitFor(() => pcscdStarts().length === 1 && pcscdPid() > 0, '最初の pcscd');
    expect(existsSync(join(state, '.redecode.running'))).toBe(false);

    // パイプのない要求。受けて消し、何もしない
    writeFileSync(join(state, 'redecode'), 'id=req-1\n');
    await waitFor(() => !existsSync(join(state, 'redecode')), '要求を受ける');
    await waitFor(() => !existsSync(join(state, '.redecode.running')), '解き直しの終わり');

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('check-card-reader を置くと、確かめて card-reader.result を置き、要求を消す', async () => {
    const usb = join(root, 'usb');
    mkdirSync(usb, { recursive: true });
    const scan = join(root, 'pcsc_scan');
    writeFileSync(
      scan,
      "#!/bin/sh\necho '0: Fake Reader 00 00'\necho '  Card state: Card removed, '\n",
      { mode: 0o755 },
    );
    const child = spawnEntrypoint({ CARD_USB_DIR: usb, PCSC_SCAN: scan, PCSC_SCAN_SECONDS: '1' });
    await waitFor(() => pcscdStarts().length === 1 && pcscdPid() > 0, '最初の pcscd');

    writeFileSync(join(state, 'check-card-reader'), 'id=req-1\n');
    await waitFor(() => existsSync(join(state, 'card-reader.result')), '確認の結果');
    const text = readFileSync(join(state, 'card-reader.result'), 'utf8');
    expect(text).toContain('id=req-1');
    expect(text).toContain('readers=1');
    expect(text).toContain('card=absent');
    expect(existsSync(join(state, 'check-card-reader'))).toBe(false);

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });
});

describe('lib.sh のチューナー別のmirakcの形の関数', () => {
  const shardDir = (base: string, name: string) => join(base, 'shards', name);
  const writeShard = (base: string, name: string, plan: string) => {
    const dir = shardDir(base, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.yml'), `name: ${name}\n`);
    writeFileSync(join(dir, 'ring-plan.tsv'), plan);
  };

  it('validate_layout：使える一覧を通し、設定がない・名前が使えない・同じリングを2つのチューナー別のmirakcが使う一覧を退ける', () => {
    const next = join(state, 'next');
    writeShard(next, 't1', tsv([{ name: 'a', size: 1_000_000 }]));
    writeShard(next, 't2', tsv([{ name: 'b', size: 1_000_000 }]));
    writeFileSync(join(next, 'layout.tsv'), 't1\t40780\nt2\t40781\n');
    expect(callLib(`validate_layout "${next}"`).status).toBe(0);

    writeFileSync(join(next, 'layout.tsv'), 't1\t40780\nt9\t40781\n');
    expect(callLib(`validate_layout "${next}"`).status).toBe(1);

    writeFileSync(join(next, 'layout.tsv'), 't1\t40780\n../x\t40781\n');
    expect(callLib(`validate_layout "${next}"`).status).toBe(1);

    writeShard(next, 't2', tsv([{ name: 'a', size: 1_000_000 }]));
    writeFileSync(join(next, 'layout.tsv'), 't1\t40780\nt2\t40781\n');
    const dup = callLib(`validate_layout "${next}"`);
    expect(dup.status).toBe(1);
    expect(dup.stderr).toContain('同じリングを 2 つのチューナー別のmirakcが使う');
  });

  it('チューナー別のmirakcの見張りが書く結果には、チューナー別のmirakcの名前（shard=）を付けて根に置く', () => {
    const dir = join(state, 'shards', 't3');
    writePlan(join(dir, 'current'), tsv([{ name: 'a', size: 1_000_000 }]));
    expect(
      callLib(
        `RESULT_DIR="${state}"; SHARD_NAME=t3; STATE_DIR="${dir}"; write_restart_result crash 1 5 ""`,
      ).status,
    ).toBe(0);
    const files = readdirSync(state).filter((f) => f.startsWith('restart-'));
    expect(files).toHaveLength(1);
    expect(readFileSync(join(state, files[0] ?? ''), 'utf8')).toContain('shard=t3');
    expect(readdirSync(dir).some((f) => f.startsWith('restart-'))).toBe(false);
  });
});

describe('entrypoint.sh のチューナー別のmirakcの形（docs/design/timeshift-hot-change.md §4.5）', () => {
  /** 差し替えの mirakc。設定の1行目と自分のpidを残す。FAILを含む設定ではすぐ落ちる */
  const stub = () => {
    const path = join(root, 'shard-stub.sh');
    writeFileSync(
      path,
      [
        '#!/bin/sh',
        'echo "$(head -1 "$MIRAKC_CONFIG" | sed "s/^name: //") $$" >>"$STUB_LOG"',
        'if grep -q FAIL "$MIRAKC_CONFIG"; then exit 1; fi',
        'exec sleep 300',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    return path;
  };

  /** 起動の記録（設定の名前と pid） */
  const starts = () =>
    existsSync(join(root, 'stub.log'))
      ? readFileSync(join(root, 'stub.log'), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const [name = '', pid = '0'] = line.split(' ');
            return { name, pid: Number(pid) };
          })
      : [];
  const names = () => starts().map((s) => s.name);
  const pidOf = (name: string) => starts().find((s) => s.name === name)?.pid ?? 0;
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const applyResult = () =>
    existsSync(join(state, 'apply-result'))
      ? readFileSync(join(state, 'apply-result'), 'utf8')
      : '';
  const restartResults = () =>
    readdirSync(state)
      .filter((f) => /^restart-.+\.result$/.test(f))
      .map((f) => readFileSync(join(state, f), 'utf8'));

  const waitFor = async (predicate: () => boolean, message: string) => {
    const limit = Date.now() + 15_000;
    while (Date.now() < limit) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`待っても起きなかった：${message}\n起動の記録：${names().join(' | ')}`);
  };

  /** next/ にチューナー別のmirakcの一覧を置く。shards：チューナー別のmirakcの名前 → 設定の名前とリング */
  const writeLayout = (shards: Record<string, { config: string; rings: string[] }>) => {
    const next = join(state, 'next');
    mkdirSync(next, { recursive: true });
    const lines = Object.keys(shards).map((name, i) => `${name}\t${40780 + i}\n`);
    writeFileSync(join(next, 'layout.tsv'), lines.join(''));
    for (const [name, shard] of Object.entries(shards)) {
      writePlan(
        join(next, 'shards', name),
        tsv(shard.rings.map((ring) => ({ name: ring, size: 1_000_000 }))),
        `name: ${shard.config}\n`,
      );
    }
  };
  const reload = () => {
    writeFileSync(join(state, 'reload'), '');
  };

  const run = (env: Record<string, string> = {}) => {
    running = startEntrypoint(entrypoint, {
      ...process.env,
      STATE_DIR: state,
      LIB_SH: libSh,
      MIRAKC_BIN: stub(),
      STUB_LOG: join(root, 'stub.log'),
      PCSCD: '0',
      POLL_INTERVAL: '0.05',
      RESTART_DELAY: '0.1',
      ROLLBACK_WINDOW: '30',
      SHARD_STOP_TIMEOUT: '5',
      ...env,
    });
    return running;
  };

  const stop = async () => {
    const child = running;
    if (child === undefined) return;
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  };

  it('起動時に next/ のチューナー別のmirakcの一覧だけがあれば、チューナー別のmirakcごとに mirakc を起こす', async () => {
    writeLayout({ t1: { config: 't1-v1', rings: ['a'] }, t2: { config: 't2-v1', rings: ['b'] } });
    run();
    await waitFor(() => starts().length === 2, '2つのチューナー別のmirakcの起動');
    expect([...names()].sort()).toEqual(['t1-v1', 't2-v1']);
    await waitFor(() => applyResult().includes('status=started'), '反映の結果（started）');
    expect(readFileSync(join(state, 'layout.tsv'), 'utf8')).toBe('t1\t40780\nt2\t40781\n');
    expect(readFileSync(join(state, 'shards/t1/current/config.yml'), 'utf8')).toBe('name: t1-v1\n');
    expect(statSync(join(state, 'shards/t1/epg')).isDirectory()).toBe(true);
    expect(statSync(`${ring}/a.ts`).size).toBe(1_000_000);
    expect(existsSync(join(state, 'next'))).toBe(false);
    const pids = starts().map((s) => s.pid);
    await stop();
    // 止める合図で、すべてのチューナー別のmirakc が止まる
    for (const pid of pids) expect(alive(pid)).toBe(false);
  });

  it('反映では、中身が変わったチューナー別のmirakcだけを起こし直す（ほかのチューナー別のmirakc は動き続ける）', async () => {
    writeLayout({ t1: { config: 't1-v1', rings: ['a'] }, t2: { config: 't2-v1', rings: ['b'] } });
    run();
    await waitFor(() => starts().length === 2, '最初の起動');
    const t1 = pidOf('t1-v1');

    writeLayout({ t1: { config: 't1-v1', rings: ['a'] }, t2: { config: 't2-v2', rings: ['b'] } });
    reload();
    await waitFor(() => names().includes('t2-v2'), 't2 の起こし直し');
    expect(names().filter((n) => n.startsWith('t1'))).toEqual(['t1-v1']);
    expect(alive(t1)).toBe(true);
    expect(alive(pidOf('t2-v1'))).toBe(false);
    expect(readFileSync(join(state, 'shards/t2/previous/config.yml'), 'utf8')).toBe(
      'name: t2-v1\n',
    );
    // 起動の記録はチューナー別のmirakcごと、止めた記録は変えたチューナー別のmirakcだけ。どれも根に置き、チューナー別のmirakcの名前を付ける
    await waitFor(
      () => restartResults().filter((r) => r.includes('reason=reload')).length === 1,
      '反映の記録',
    );
    const reloads = restartResults().filter((r) => r.includes('reason=reload'));
    expect(reloads[0]).toContain('shard=t2');
    const startsRecorded = restartResults().filter((r) => r.includes('reason=start'));
    expect(startsRecorded.map((r) => /shard=(\S+)/.exec(r)?.[1]).sort()).toEqual(['t1', 't2']);
    await stop();
  });

  it('チューナー別のmirakcをなくす・足す。チューナー別のmirakcの間を移る局のリングは残し、全録から外れた局のリングは orphan に移す', async () => {
    writeLayout({ t1: { config: 't1-v1', rings: ['a'] }, t2: { config: 't2-v1', rings: ['b'] } });
    run();
    await waitFor(() => starts().length === 2, '最初の起動');
    // リングの中身に印を付ける（チューナー別のmirakcの間を移っても、作り直されないことを確かめる）
    writeFileSync(`${ring}/a.ts`, 'MARK');
    truncateSync(`${ring}/a.ts`, 1_000_000);
    const t2 = pidOf('t2-v1');

    // t1 のチューナーを外し、局 a を t3 へ移す
    writeLayout({ t2: { config: 't2-v1', rings: ['b'] }, t3: { config: 't3-v1', rings: ['a'] } });
    reload();
    await waitFor(() => names().includes('t3-v1'), 't3 の起動');
    expect(alive(pidOf('t1-v1'))).toBe(false);
    expect(alive(t2)).toBe(true);
    expect(readFileSync(`${ring}/a.ts`).subarray(0, 4).toString()).toBe('MARK');
    expect(existsSync(`${ring}/orphan`)).toBe(false);

    // t2 をなくす（局 b は全録から外れる）
    writeLayout({ t3: { config: 't3-v1', rings: ['a'] } });
    reload();
    await waitFor(() => !alive(t2), 't2 の停止');
    await waitFor(
      () =>
        existsSync(`${ring}/orphan`) &&
        readdirSync(`${ring}/orphan`).some((f) => f.startsWith('b.ts.')),
      'orphan への移動',
    );
    expect(existsSync(`${ring}/a.ts`)).toBe(true);
    // チューナー別のmirakcの一覧は、リングを移して設定を入れ替えたあとで置き換わる
    await waitFor(
      () => readFileSync(join(state, 'layout.tsv'), 'utf8') === 't3\t40780\n',
      'チューナー別のmirakcの一覧の置き換え',
    );
    await stop();
  });

  it('入れ替えたチューナー別のmirakc がすぐ落ちたら、その反映で入れ替えたチューナー別のmirakcをまとめて1つ前に戻す', async () => {
    writeLayout({ t1: { config: 't1-v1', rings: ['a'] }, t2: { config: 't2-v1', rings: ['b'] } });
    run();
    await waitFor(() => starts().length === 2, '最初の起動');
    const t1 = pidOf('t1-v1');

    writeLayout({
      t1: { config: 't1-v1', rings: ['a'] },
      t2: { config: 't2-v2 FAIL', rings: ['b'] },
      t3: { config: 't3-v1', rings: ['c'] },
    });
    reload();
    await waitFor(() => applyResult().includes('status=failed'), '戻した結果（failed）');
    await waitFor(
      () => names().filter((n) => n === 't2-v1').length === 2,
      't2 を前の設定で起こし直す',
    );
    expect(alive(t1)).toBe(true);
    // 同じ反映で足した t3 も戻す（チューナー別のmirakcをなくす）
    await waitFor(() => !alive(pidOf('t3-v1')), 't3 の停止');
    expect(readFileSync(join(state, 'layout.tsv'), 'utf8')).toBe('t1\t40780\nt2\t40781\n');
    expect(readFileSync(join(state, 'shards/t2/rejected/config.yml'), 'utf8')).toContain('FAIL');
    expect(readFileSync(join(state, 'shards/t2/current/config.yml'), 'utf8')).toBe('name: t2-v1\n');
    // 戻した反映で足した局のリングは orphan に移す
    await waitFor(
      () =>
        existsSync(`${ring}/orphan`) &&
        readdirSync(`${ring}/orphan`).some((f) => f.startsWith('c.ts.')),
      'orphan への移動',
    );
    await stop();
  });

  it('チューナー別のmirakc が落ちても、そのチューナー別のmirakcだけを起こし直す（ほかのチューナー別のmirakcは止まらない）', async () => {
    writeLayout({ t1: { config: 't1-v1', rings: ['a'] }, t2: { config: 't2-v1', rings: ['b'] } });
    run();
    await waitFor(() => starts().length === 2, '最初の起動');
    const t2 = pidOf('t2-v1');
    process.kill(pidOf('t1-v1'), 'SIGKILL');
    await waitFor(() => names().filter((n) => n === 't1-v1').length === 2, 't1 の起こし直し');
    expect(alive(t2)).toBe(true);
    await waitFor(
      () => restartResults().some((r) => r.includes('reason=crash') && r.includes('shard=t1')),
      '落ちた記録',
    );
    await stop();
  });

  it('チューナー別のmirakc が落ちたときに全録の録画先の目印がなければ（ディスクが外れた）、リングを作らずに待ち、戻ったら起こし直す', async () => {
    const marker = join(ring, '.mirune-storage');
    mkdirSync(ring, { recursive: true });
    writeFileSync(marker, 'mirune_storage=1\nkind=ring\n');
    writeLayout({ t1: { config: 't1-v1', rings: ['a'] }, t2: { config: 't2-v1', rings: ['b'] } });
    run({ STORAGE_ROOT: root, MIRUNE_STORAGE_MARKERS: 'ring' });
    await waitFor(() => starts().length === 2, '最初の起動');
    const t2 = pidOf('t2-v1');
    for (const f of [marker, `${ring}/a.ts`, `${ring}/a.json`]) rmSync(f);
    process.kill(pidOf('t1-v1'), 'SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(names().filter((n) => n === 't1-v1')).toHaveLength(1);
    expect(existsSync(`${ring}/a.ts`)).toBe(false);
    expect(existsSync(`${ring}/a.json`)).toBe(false);
    writeFileSync(marker, 'mirune_storage=1\nkind=ring\n');
    await waitFor(() => names().filter((n) => n === 't1-v1').length === 2, 't1 の起こし直し');
    expect(statSync(`${ring}/a.ts`).size).toBe(1_000_000);
    expect(alive(t2)).toBe(true);
    await stop();
  });

  it('見張りが強制終了で消えても、残った mirakc を終わらせてから起こし直す（同じリングに2つで書かない）', async () => {
    writeLayout({ t1: { config: 't1-v1', rings: ['a'] }, t2: { config: 't2-v1', rings: ['b'] } });
    run();
    await waitFor(() => starts().length === 2, '最初の起動');
    const old = pidOf('t1-v1');
    const t2 = pidOf('t2-v1');
    process.kill(Number(readFileSync(join(state, '.run', 't1.pid'), 'utf8')), 'SIGKILL');
    await waitFor(() => names().filter((n) => n === 't1-v1').length === 2, 't1 の起こし直し');
    expect(alive(old)).toBe(false);
    expect(alive(t2)).toBe(true);
    await stop();
  });

  it('固まったチューナー別のmirakcだけを終わらせて起こし直す（ほかは止まらない）', async () => {
    const curl = join(root, 'curl-shard.sh');
    // t1（ポート 40780）だけ応えない
    writeFileSync(curl, '#!/bin/sh\ncase "$*" in *:40780/*) exit 7 ;; esac\nexit 0\n', {
      mode: 0o755,
    });
    writeLayout({ t1: { config: 't1-v1', rings: ['a'] }, t2: { config: 't2-v1', rings: ['b'] } });
    for (const [name, port] of [
      ['t1', 40780],
      ['t2', 40781],
    ] as const) {
      const cfg = join(state, 'next', 'shards', name, 'config.yml');
      writeFileSync(cfg, `${readFileSync(cfg, 'utf8')}http: 0.0.0.0:${port}\n`);
    }
    run({ CURL: curl, HANG_INTERVAL: '1', HANG_LIMIT: '2', HANG_GRACE: '0' });
    await waitFor(() => starts().length === 2, '最初の起動');
    const t2 = pidOf('t2-v1');
    await waitFor(() => names().filter((n) => n === 't1-v1').length === 2, 't1 の起こし直し');
    expect(alive(t2)).toBe(true);
    expect(names().filter((n) => n === 't2-v1').length).toBe(1);
    await waitFor(
      () => restartResults().some((r) => r.includes('shard=t1') && r.includes('応えず')),
      '落ちた記録',
    );
    await stop();
  });

  it('1プロセスの形でチューナー別のmirakcの一覧の反映を受けると、チューナー別のmirakcの形に移る。リングと記録はそのまま', async () => {
    writePlan(
      join(state, 'next'),
      tsv([
        { name: 'a', size: 1_000_000 },
        { name: 'b', size: 1_000_000 },
      ]),
      'name: single\n',
    );
    run();
    await waitFor(() => names().includes('single'), '1プロセスの形の起動');
    const single = pidOf('single');
    writeFileSync(`${ring}/a.ts`, 'MARK');
    truncateSync(`${ring}/a.ts`, 1_000_000);

    writeLayout({ t1: { config: 't1-v1', rings: ['a'] }, t2: { config: 't2-v1', rings: ['b'] } });
    reload();
    await waitFor(
      () => names().includes('t1-v1') && names().includes('t2-v1'),
      'チューナー別のmirakcの起動',
    );
    expect(alive(single)).toBe(false);
    expect(readFileSync(`${ring}/a.ts`).subarray(0, 4).toString()).toBe('MARK');
    expect(existsSync(`${ring}/orphan`)).toBe(false);
    // 1プロセスの設定は戻し先として previous/ に残る
    expect(readFileSync(join(state, 'previous/config.yml'), 'utf8')).toBe('name: single\n');
    expect(existsSync(join(state, 'current'))).toBe(false);
    await waitFor(() => applyResult().includes('status=started'), '反映の結果（started）');
    await stop();
  });

  it('移行の直後にチューナー別のmirakc がすぐ落ちたら、1プロセスの形に戻る', async () => {
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: single\n');
    run();
    await waitFor(() => names().includes('single'), '1プロセスの形の起動');

    writeLayout({ t1: { config: 't1-v1 FAIL', rings: ['a'] } });
    reload();
    await waitFor(() => names().filter((n) => n === 'single').length === 2, '1プロセスの形に戻る');
    await waitFor(() => applyResult().includes('status=failed'), '戻した結果（failed）');
    expect(existsSync(join(state, 'layout.tsv'))).toBe(false);
    expect(readFileSync(join(state, 'current/config.yml'), 'utf8')).toBe('name: single\n');
    await stop();
  });

  it('チューナー別のmirakcの形で1プロセスの設定の反映を受けると、チューナー別のmirakcをすべて止めて1プロセスの形に戻る', async () => {
    writeLayout({ t1: { config: 't1-v1', rings: ['a'] }, t2: { config: 't2-v1', rings: ['b'] } });
    run();
    await waitFor(() => starts().length === 2, 'チューナー別のmirakcの起動');
    writePlan(join(state, 'next'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: single\n');
    reload();
    await waitFor(() => names().includes('single'), '1プロセスの形の起動');
    expect(alive(pidOf('t1-v1'))).toBe(false);
    expect(alive(pidOf('t2-v1'))).toBe(false);
    expect(existsSync(join(state, 'layout.tsv'))).toBe(false);
    // 1プロセスの設定から外れた局 b のリングは orphan に移す
    expect(readdirSync(`${ring}/orphan`).some((f) => f.startsWith('b.ts.'))).toBe(true);
    await stop();
  });

  it('起動のときに移行の印（更新のコマンドが置く）があれば、1プロセスの形を起こさずにチューナー別のmirakcの形で始める', async () => {
    // 動いていた1プロセスの形の設定と、更新のコマンドが作り直す前に置いたチューナー別のmirakcの形の設定・印
    writePlan(
      join(state, 'current'),
      tsv([
        { name: 'a', size: 1_000_000 },
        { name: 'b', size: 1_000_000 },
      ]),
      'name: single\n',
    );
    mkdirSync(ring, { recursive: true });
    writeFileSync(`${ring}/a.ts`, 'MARK');
    truncateSync(`${ring}/a.ts`, 1_000_000);
    writeLayout({ t1: { config: 't1-v1', rings: ['a'] }, t2: { config: 't2-v1', rings: ['b'] } });
    writeFileSync(join(state, 'migrate-to-shards'), '');
    run();
    await waitFor(() => starts().length === 2, 'チューナー別のmirakcの起動');
    expect([...names()].sort()).toEqual(['t1-v1', 't2-v1']);
    expect(existsSync(join(state, 'migrate-to-shards'))).toBe(false);
    expect(readFileSync(join(state, 'previous/config.yml'), 'utf8')).toBe('name: single\n');
    expect(readFileSync(`${ring}/a.ts`).subarray(0, 4).toString()).toBe('MARK');
    await stop();
    expect(names()).not.toContain('single');
  });

  it('移行の印があっても、チューナー別のmirakcの形の設定がなければ移さない（1プロセスの形で始め、印は消す）', async () => {
    writePlan(join(state, 'current'), tsv([{ name: 'a', size: 1_000_000 }]), 'name: single\n');
    writeFileSync(join(state, 'migrate-to-shards'), '');
    run();
    await waitFor(() => names().includes('single'), '1プロセスの形の起動');
    expect(existsSync(join(state, 'migrate-to-shards'))).toBe(false);
    expect(existsSync(join(state, 'layout.tsv'))).toBe(false);
    await stop();
  });

  it('使えないチューナー別のmirakcの一覧は退け、動いているチューナー別のmirakcには触らない', async () => {
    writeLayout({ t1: { config: 't1-v1', rings: ['a'] } });
    run();
    await waitFor(() => starts().length === 1, '最初の起動');
    const t1 = pidOf('t1-v1');
    // 同じリングを2つのチューナー別のmirakcが使う
    writeLayout({ t1: { config: 't1-v2', rings: ['a'] }, t2: { config: 't2-v1', rings: ['a'] } });
    reload();
    await waitFor(() => applyResult().includes('status=failed'), '退けた結果（failed）');
    expect(alive(t1)).toBe(true);
    expect(names()).toEqual(['t1-v1']);
    expect(existsSync(join(state, 'rejected/layout.tsv'))).toBe(true);
    await stop();
  });
});

describe('healthcheck.sh', () => {
  const healthcheck = join(here, 'healthcheck.sh');
  /** 差し替えのcurl。up のファイルにあるポートだけが応える */
  const check = (port?: string) => {
    const curl = join(root, 'curl-stub.sh');
    writeFileSync(
      curl,
      '#!/bin/sh\nfor a; do url=$a; done\nport=${url##*:}; port=${port%%/*}\ngrep -qx "$port" "$UP" 2>/dev/null\n',
      { mode: 0o755 },
    );
    try {
      execFileSync('sh', [healthcheck, ...(port === undefined ? [] : [port])], {
        env: { ...process.env, STATE_DIR: state, CURL: curl, UP: join(root, 'up') },
        stdio: 'ignore',
      });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
  };

  it('1プロセスの形（layout.tsv がない）では、渡したポートを確かめる', () => {
    writeFileSync(join(root, 'up'), '40772\n');
    expect(check('40772')).toBe(0);
    expect(check('40773')).toBe(1);
  });

  it('チューナー別のmirakcの形では、チューナー別のmirakcごとのポートがすべて応えれば健康。1つでも応えなければ不健康。チューナー別のmirakcが0なら健康', () => {
    writeFileSync(join(state, 'layout.tsv'), 't1\t40780\nt3\t40781\n');
    writeFileSync(join(root, 'up'), '40780\n40781\n');
    expect(check('40772')).toBe(0);
    writeFileSync(join(root, 'up'), '40780\n');
    expect(check('40772')).toBe(1);
    writeFileSync(join(state, 'layout.tsv'), '');
    expect(check('40772')).toBe(0);
  });
});

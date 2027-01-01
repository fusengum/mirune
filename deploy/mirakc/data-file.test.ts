import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTree, stopEntrypoint } from './test-helpers';

/*
 * 記録（data-file）の検査・バックアップ・立て直し（lib.sh）と、続けて落ちたときの entrypoint の動き。
 * 検査は jq で行うので、jq がない環境では飛ばす（mirakc のイメージには入れてある）。
 */

const here = dirname(fileURLToPath(import.meta.url));
const libSh = join(here, 'lib.sh');
const entrypoint = join(here, 'entrypoint.sh');
const hasJq = spawnSync('jq', ['--version']).status === 0;

// 実際の大きさの例は 154,009,600。シェルの処理には値の大きさは関係ないので、スパースファイルを小さくする
const CHUNK = 1_000_000;
const MAX_CHUNKS = 4;

let root: string;
let state: string;
let ring: string;
let running: ChildProcess | undefined;
let stubScript: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-datafile-'));
  state = join(root, 'state');
  ring = join(root, 'ring');
  mkdirSync(state, { recursive: true });
  mkdirSync(ring, { recursive: true });
});

afterEach(async () => {
  // 止まりきるのを待ってから消す。子（差し替えの mirakc、ログの読み手）が書き続けると消せない
  await stopEntrypoint(running);
  running = undefined;
  stubScript = undefined;
  removeTree(root);
});

/** mirakc が読む形の data-file（必須の項目は mirakc 3.4.92 のもの） */
function dataFile(
  options: { chunkSize?: number; maxChunks?: number; marker?: string; omit?: string } = {},
) {
  const body: Record<string, unknown> = {
    service: { id: 3273801040, serviceId: 1040, networkId: 32738, name: '日テレ１' },
    chunk_size: options.chunkSize ?? CHUNK,
    max_chunks: options.maxChunks ?? MAX_CHUNKS,
    records: {},
    points: [],
    marker: options.marker ?? 'v0',
  };
  return JSON.stringify(
    Object.fromEntries(Object.entries(body).filter(([key]) => key !== options.omit)),
  );
}

const data = (name = 'a') => join(ring, `${name}.json`);
const plan = (...names: string[]) =>
  join(root, names.join('-') === '' ? 'plan.tsv' : `plan-${names.join('-')}.tsv`);

function writePlan(names: string[], columns: 'full' | 'legacy' = 'full') {
  const path = plan(...names);
  const size = CHUNK * (MAX_CHUNKS + 1);
  writeFileSync(
    path,
    names
      .map((n) =>
        columns === 'full'
          ? `${ring}/${n}.ts\t${data(n)}\t${size}\t${CHUNK}\t${MAX_CHUNKS}\n`
          : `${ring}/${n}.ts\t${data(n)}\t${size}\n`,
      )
      .join(''),
  );
  return path;
}

/** lib.sh の関数を呼ぶ。標準出力・標準エラー・終了コードを返す */
function lib(script: string) {
  const result = spawnSync('sh', ['-c', `. "${libSh}"; STATE_DIR="${state}"; ${script}`], {
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const files = (dir: string) => readdirSync(dir).sort();
const brokenOf = (name = 'a') => files(ring).filter((f) => f.startsWith(`${name}.json.broken-`));
const repairResults = () => files(state).filter((f) => /^repair-\d+-.*\.result$/.test(f));
const readResult = (file: string) =>
  Object.fromEntries(
    readFileSync(join(state, file), 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const i = line.indexOf('=');
        return [line.slice(0, i), line.slice(i + 1)];
      }),
  );

describe.skipIf(!hasJq)('data_file_ok', () => {
  const ok = (content: string, args = '') => {
    writeFileSync(data(), content);
    return lib(`data_file_ok "${data()}" ${args}`).status === 0;
  };
  const problem = (content: string, args = '') => {
    writeFileSync(data(), content);
    return lib(`data_file_ok "${data()}" ${args}; echo "$DATA_PROBLEM"`).stdout.trim();
  };

  it('正しい記録と、空の記録（記録なし）は正常', () => {
    expect(ok(dataFile())).toBe(true);
    expect(ok('')).toBe(true);
  });

  it('ファイルがない、JSON として読めない、途中で切れている、末尾にごみがある、を弾く', () => {
    expect(lib(`data_file_ok "${data('none')}"`).status).not.toBe(0);
    expect(ok('not json')).toBe(false);
    expect(ok(dataFile().slice(0, 40))).toBe(false);
    expect(ok(`${dataFile()}garbage`)).toBe(false);
    expect(ok('   \n')).toBe(false);
    expect(ok('null')).toBe(false);
    expect(ok('[]')).toBe(false);
  });

  it.each(['records', 'points', 'service', 'chunk_size', 'max_chunks'])(
    '%s がなければ弾く',
    (key) => {
      expect(problem(dataFile({ omit: key }))).toContain(key);
    },
  );

  it('chunk-size と max-chunks が今の設定と違えば弾く', () => {
    expect(ok(dataFile(), `${CHUNK} ${MAX_CHUNKS}`)).toBe(true);
    expect(problem(dataFile({ chunkSize: 1_000 }), `${CHUNK} ${MAX_CHUNKS}`)).toContain(
      'chunk_size',
    );
    expect(problem(dataFile({ maxChunks: 3 }), `${CHUNK} ${MAX_CHUNKS}`)).toContain('max_chunks');
  });

  it('古い計画（設定の値がない）では、ts-file の大きさと合わないものだけを弾く', () => {
    const size = CHUNK * (MAX_CHUNKS + 1);
    expect(ok(dataFile(), `"" "" ${size}`)).toBe(true);
    expect(ok(dataFile({ maxChunks: 9 }), `"" "" ${size}`)).toBe(false);
    expect(ok(dataFile({ chunkSize: 1_000 }), `"" "" ${size}`)).toBe(false);
  });
});

describe.skipIf(!hasJq)('backup_data_files', () => {
  const backup = (planPath: string) => lib(`backup_data_files "${planPath}"`);

  it('検査に通った記録を .bak.1 に取る。変わったら .bak.1 を .bak.2 へ回す', () => {
    const p = writePlan(['a']);
    writeFileSync(data(), dataFile({ marker: 'v1' }));
    backup(p);
    expect(readFileSync(`${data()}.bak.1`, 'utf8')).toContain('v1');
    expect(existsSync(`${data()}.bak.2`)).toBe(false);

    writeFileSync(data(), dataFile({ marker: 'v2' }));
    backup(p);
    expect(readFileSync(`${data()}.bak.1`, 'utf8')).toContain('v2');
    expect(readFileSync(`${data()}.bak.2`, 'utf8')).toContain('v1');

    writeFileSync(data(), dataFile({ marker: 'v3' }));
    backup(p);
    expect(readFileSync(`${data()}.bak.1`, 'utf8')).toContain('v3');
    expect(readFileSync(`${data()}.bak.2`, 'utf8')).toContain('v2');
    // 一時ファイルは残らない
    expect(files(ring).filter((f) => f.includes('.tmp'))).toEqual([]);
  });

  it('同じ中身なら回さない（古い良いバックアップを押し出さない）', () => {
    const p = writePlan(['a']);
    writeFileSync(data(), dataFile({ marker: 'v1' }));
    backup(p);
    writeFileSync(data(), dataFile({ marker: 'v2' }));
    backup(p);
    backup(p);
    backup(p);
    expect(readFileSync(`${data()}.bak.1`, 'utf8')).toContain('v2');
    expect(readFileSync(`${data()}.bak.2`, 'utf8')).toContain('v1');
  });

  it('空や壊れた記録は取らない。いまあるバックアップはそのまま', () => {
    const p = writePlan(['a']);
    writeFileSync(data(), dataFile({ marker: 'v1' }));
    backup(p);
    writeFileSync(data(), '');
    backup(p);
    writeFileSync(data(), 'broken');
    backup(p);
    writeFileSync(data(), dataFile({ chunkSize: 1_000 }));
    backup(p);
    expect(readFileSync(`${data()}.bak.1`, 'utf8')).toContain('v1');
    expect(existsSync(`${data()}.bak.2`)).toBe(false);
  });

  it('.bak.1 が壊れていたら、.bak.2 に回さず捨てる', () => {
    const p = writePlan(['a']);
    writeFileSync(`${data()}.bak.2`, dataFile({ marker: 'good-old' }));
    writeFileSync(`${data()}.bak.1`, 'broken');
    writeFileSync(data(), dataFile({ marker: 'v3' }));
    backup(p);
    expect(readFileSync(`${data()}.bak.1`, 'utf8')).toContain('v3');
    expect(readFileSync(`${data()}.bak.2`, 'utf8')).toContain('good-old');
  });

  it('局ごとに取る', () => {
    const p = writePlan(['a', 'b']);
    writeFileSync(data('a'), dataFile({ marker: 'a1' }));
    writeFileSync(data('b'), dataFile({ marker: 'b1' }));
    backup(p);
    expect(readFileSync(`${data('a')}.bak.1`, 'utf8')).toContain('a1');
    expect(readFileSync(`${data('b')}.bak.1`, 'utf8')).toContain('b1');
  });
});

describe.skipIf(!hasJq)('repair_data_files', () => {
  const repair = (planPath: string, extra = '') =>
    lib(`repair_data_files "${planPath}" ${extra}; echo "repaired=$REPAIRED"`);

  it('正常な記録には触らない（結果も書かない）', () => {
    const p = writePlan(['a']);
    writeFileSync(data(), dataFile({ marker: 'v1' }));
    writeFileSync(`${data()}.bak.1`, dataFile({ marker: 'old' }));
    const out = repair(p);
    expect(out.stdout).toContain('repaired=0');
    expect(readFileSync(data(), 'utf8')).toContain('v1');
    expect(brokenOf()).toEqual([]);
    expect(repairResults()).toEqual([]);
  });

  it('空の記録は正常（記録なし）', () => {
    const p = writePlan(['a']);
    writeFileSync(data(), '');
    expect(repair(p).stdout).toContain('repaired=0');
    expect(repairResults()).toEqual([]);
  });

  it('壊れていれば .bak.1 へ戻し、壊れた記録を退避して、結果を書く', () => {
    const p = writePlan(['a']);
    writeFileSync(data(), 'broken-content');
    writeFileSync(`${data()}.bak.1`, dataFile({ marker: 'b1' }));
    writeFileSync(`${data()}.bak.2`, dataFile({ marker: 'b2' }));
    expect(repair(p).stdout).toContain('repaired=1');

    expect(readFileSync(data(), 'utf8')).toContain('b1');
    const broken = brokenOf();
    expect(broken).toHaveLength(1);
    expect(readFileSync(join(ring, broken[0]!), 'utf8')).toBe('broken-content');
    const [result] = repairResults();
    expect(readResult(result!)).toMatchObject({
      station: 'a',
      method: 'restored',
      source: '1',
      broken: join(ring, broken[0]!),
    });
    expect(Number(readResult(result!).at)).toBeGreaterThan(1_700_000_000);
    // バックアップは残す
    expect(existsSync(`${data()}.bak.1`)).toBe(true);
  });

  it('.bak.1 も壊れていれば .bak.2 へ戻す', () => {
    const p = writePlan(['a']);
    writeFileSync(data(), '{');
    writeFileSync(`${data()}.bak.1`, 'also broken');
    writeFileSync(`${data()}.bak.2`, dataFile({ marker: 'b2' }));
    expect(repair(p).stdout).toContain('repaired=1');
    expect(readFileSync(data(), 'utf8')).toContain('b2');
    expect(readResult(repairResults()[0]!)).toMatchObject({ method: 'restored', source: '2' });
  });

  it('バックアップの chunk-size が今の設定と違えば使わない（.bak.2 へ）', () => {
    const p = writePlan(['a']);
    writeFileSync(data(), '{');
    writeFileSync(`${data()}.bak.1`, dataFile({ chunkSize: 1_000 }));
    writeFileSync(`${data()}.bak.2`, dataFile({ marker: 'b2' }));
    repair(p);
    expect(readFileSync(data(), 'utf8')).toContain('b2');
  });

  it('バックアップの max-chunks が今の設定と違えば使わない。どれも使えなければ作り直す', () => {
    const p = writePlan(['a']);
    writeFileSync(data(), '{');
    writeFileSync(`${data()}.bak.1`, dataFile({ maxChunks: 9 }));
    writeFileSync(`${data()}.bak.2`, dataFile({ chunkSize: 5 }));
    expect(repair(p).stdout).toContain('repaired=1');
    expect(readFileSync(data(), 'utf8')).toBe('');
    expect(readResult(repairResults()[0]!)).toMatchObject({ method: 'reset', source: '-' });
    expect(readFileSync(join(ring, brokenOf()[0]!), 'utf8')).toBe('{');
  });

  it('バックアップが全滅しても、空の記録で起動できる状態にする（壊れたファイルは退避）', () => {
    const p = writePlan(['a']);
    writeFileSync(data(), 'broken');
    writeFileSync(`${data()}.bak.1`, 'broken1');
    writeFileSync(`${data()}.bak.2`, 'broken2');
    repair(p);
    expect(readFileSync(data(), 'utf8')).toBe('');
    expect(brokenOf()).toHaveLength(1);
    expect(readResult(repairResults()[0]!)).toMatchObject({ station: 'a', method: 'reset' });
  });

  it('古い計画（設定の値がない）でも、ts-file の大きさと合うバックアップなら戻せる', () => {
    const p = writePlan(['a'], 'legacy');
    writeFileSync(data(), 'broken');
    writeFileSync(`${data()}.bak.1`, dataFile({ maxChunks: 9 }));
    writeFileSync(`${data()}.bak.2`, dataFile({ marker: 'b2' }));
    repair(p);
    expect(readFileSync(data(), 'utf8')).toContain('b2');
  });

  it('壊れた局だけ立て直す。ほかの局は触らない', () => {
    const p = writePlan(['a', 'b']);
    writeFileSync(data('a'), 'broken');
    writeFileSync(`${data('a')}.bak.1`, dataFile({ marker: 'a-bak' }));
    writeFileSync(data('b'), dataFile({ marker: 'b-now' }));
    repair(p);
    expect(readFileSync(data('a'), 'utf8')).toContain('a-bak');
    expect(readFileSync(data('b'), 'utf8')).toContain('b-now');
    expect(repairResults()).toHaveLength(1);
  });

  it('退避した記録は 5 つまで残す', () => {
    const p = writePlan(['a']);
    for (let i = 0; i < 8; i += 1) {
      writeFileSync(data(), `broken-${i}`);
      // 同じ秒に退避しても名前が重ならない
      repair(p);
    }
    expect(brokenOf().length).toBeLessThanOrEqual(5);
    expect(brokenOf().length).toBeGreaterThan(0);
  });

  describe('検査に通る記録を戻す（続けて落ちたとき）', () => {
    it('段 1：.bak.1 へ戻す。段 2：.bak.2 へ戻す', () => {
      const p = writePlan(['a']);
      writeFileSync(data(), dataFile({ marker: 'inconsistent' }));
      writeFileSync(`${data()}.bak.1`, dataFile({ marker: 'b1' }));
      writeFileSync(`${data()}.bak.2`, dataFile({ marker: 'b2' }));
      expect(repair(p, '1 "" 1').stdout).toContain('repaired=1');
      expect(readFileSync(data(), 'utf8')).toContain('b1');

      writeFileSync(data(), dataFile({ marker: 'inconsistent-again' }));
      expect(repair(p, '2 "" 1').stdout).toContain('repaired=1');
      expect(readFileSync(data(), 'utf8')).toContain('b2');
    });

    it('現在と同じ中身のバックアップは飛ばして、次のバックアップを使う', () => {
      const p = writePlan(['a']);
      writeFileSync(data(), dataFile({ marker: 'same' }));
      writeFileSync(`${data()}.bak.1`, dataFile({ marker: 'same' }));
      writeFileSync(`${data()}.bak.2`, dataFile({ marker: 'older' }));
      repair(p, '1 "" 1');
      expect(readFileSync(data(), 'utf8')).toContain('older');
    });

    it('戻せるバックアップがなければ、段 3 になるまで何もしない。段 3 で作り直す', () => {
      const p = writePlan(['a']);
      writeFileSync(data(), dataFile({ marker: 'inconsistent' }));
      expect(repair(p, '1 "" 1').stdout).toContain('repaired=0');
      expect(repair(p, '2 "" 1').stdout).toContain('repaired=0');
      expect(readFileSync(data(), 'utf8')).toContain('inconsistent');
      expect(repairResults()).toEqual([]);

      expect(repair(p, '3 "" 1').stdout).toContain('repaired=1');
      expect(readFileSync(data(), 'utf8')).toBe('');
      expect(readResult(repairResults()[0]!)).toMatchObject({ method: 'reset' });
    });

    it('疑わしい局だけを対象にする', () => {
      const p = writePlan(['a', 'b']);
      for (const name of ['a', 'b']) {
        writeFileSync(data(name), dataFile({ marker: `${name}-now` }));
        writeFileSync(`${data(name)}.bak.1`, dataFile({ marker: `${name}-bak` }));
      }
      repair(p, '1 "b" 1');
      expect(readFileSync(data('a'), 'utf8')).toContain('a-now');
      expect(readFileSync(data('b'), 'utf8')).toContain('b-bak');
    });
  });
});

describe.skipIf(!hasJq)('prepare_ring とバックアップ', () => {
  it('大きさが変わって記録を消すとき、古い大きさのバックアップも消す', () => {
    const before = join(root, 'before.tsv');
    const after = join(root, 'after.tsv');
    writeFileSync(before, `${ring}/a.ts\t${data()}\t1000000\t1000\t999\n`);
    writeFileSync(after, `${ring}/a.ts\t${data()}\t2000000\t1000\t1999\n`);
    expect(lib(`prepare_ring "${before}"`).status).toBe(0);
    writeFileSync(data(), 'x');
    writeFileSync(`${data()}.bak.1`, 'x');
    writeFileSync(`${data()}.bak.2`, 'x');
    expect(lib(`prepare_ring "${after}" "${before}"`).status).toBe(0);
    expect(readFileSync(data(), 'utf8')).toBe('');
    expect(existsSync(`${data()}.bak.1`)).toBe(false);
    expect(existsSync(`${data()}.bak.2`)).toBe(false);
  });

  it('計画から外れた局のバックアップは orphan へ移す', () => {
    const before = join(root, 'before.tsv');
    const after = join(root, 'after.tsv');
    writeFileSync(
      before,
      `${ring}/a.ts\t${data()}\t1000000\t1000\t999\n${ring}/b.ts\t${data('b')}\t1000000\t1000\t999\n`,
    );
    writeFileSync(after, `${ring}/a.ts\t${data()}\t1000000\t1000\t999\n`);
    lib(`prepare_ring "${before}"`);
    writeFileSync(`${data('b')}.bak.1`, 'x');
    lib(`prepare_ring "${after}" "${before}"`);
    expect(existsSync(`${data('b')}.bak.1`)).toBe(false);
    expect(readdirSync(join(ring, 'orphan')).some((f) => f.startsWith('b.json.bak.1.'))).toBe(true);
  });

  it('設定の値の列は、片方だけでは使えない', () => {
    const p = join(root, 'half.tsv');
    writeFileSync(p, `${ring}/a.ts\t${data()}\t1000000\t1000\n`);
    expect(lib(`prepare_ring "${p}"`).status).not.toBe(0);
  });
});

describe.skipIf(!hasJq)('entrypoint.sh：記録の立て直し（mirakc を差し替えて確かめる）', () => {
  /*
   * 差し替えの mirakc：
   *   記録が BAD を含むと、読み込みの失敗を出して終わる（壊れた JSON に見立てる）
   *   記録が INCONS を含むと、食い違いを出して終わる（JSON は正しいまま、中身が食い違う場合）
   *   記録が NOEVIDENCE を含むと、記録とは関係のない理由で終わる
   *   ほかは動き続ける
   */
  const defaultStub = [
    '#!/bin/sh',
    'marker="$(grep -o \'"marker":"[^"]*"\' "$STUB_DATA" | head -1 | cut -d\'"\' -f4)"',
    'echo "start $marker" | sed \'s/ *$//\' >>"$STUB_LOG"',
    'if grep -q BAD "$STUB_DATA"; then',
    '  echo "ERROR mirakc_core::timeshift::recorder: Failed to load records err=JSON error recorder.name=\\"ch_a\\"" >&2',
    '  exit 1',
    'fi',
    'if grep -q INCONS "$STUB_DATA"; then',
    '  echo "ERROR mirakc_core::timeshift::recorder: INCONSISTENT: data-file may be broken recorder.name=\\"ch_a\\"" >&2',
    '  exit 1',
    'fi',
    'if grep -q NOEVIDENCE "$STUB_DATA"; then',
    '  echo "ERROR tuner failure" >&2',
    '  exit 1',
    'fi',
    'exec sleep 300',
    '',
  ].join('\n');

  const stub = () => {
    const path = join(root, 'mirakc-stub.sh');
    writeFileSync(path, stubScript ?? defaultStub, { mode: 0o755 });
    return path;
  };

  const logPath = () => join(root, 'entrypoint.log');
  const starts = () =>
    existsSync(join(root, 'stub.log'))
      ? readFileSync(join(root, 'stub.log'), 'utf8').trim().split('\n').filter(Boolean)
      : [];
  const entrypointLog = () => (existsSync(logPath()) ? readFileSync(logPath(), 'utf8') : '');

  const waitFor = async (predicate: () => boolean, message: string, limitMs = 20_000) => {
    const limit = Date.now() + limitMs;
    while (Date.now() < limit) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(
      `待っても起きなかった：${message}\n起動：${starts().join(' | ')}\nログ：${entrypointLog()}`,
    );
  };

  const run = (env: Record<string, string> = {}) => {
    running = spawn('sh', [entrypoint], {
      // 片づけでプロセスのまとまりごと終わらせる（test-helpers.ts）
      detached: true,
      env: {
        ...process.env,
        STATE_DIR: state,
        LIB_SH: libSh,
        MIRAKC_BIN: stub(),
        STUB_LOG: join(root, 'stub.log'),
        STUB_DATA: data(),
        PCSCD: '0',
        POLL_INTERVAL: '0.05',
        RESTART_DELAY: '0.1',
        ROLLBACK_WINDOW: '30',
        CRASH_WINDOW: '30',
        CRASH_LIMIT: '3',
        BACKUP_INTERVAL: '3600',
        BACKUP_AFTER: '3600',
        ...env,
      },
      stdio: ['ignore', 'ignore', openSync(logPath(), 'w')],
    });
    return running;
  };

  /** 計画どおりの大きさの ts-file を先に置く（なければ entrypoint が作り、記録を消してしまう） */
  const placeConfig = (marker = 'name: config') => {
    mkdirSync(join(state, 'next'), { recursive: true });
    writeFileSync(join(state, 'next', 'config.yml'), `${marker}\n`);
    writeFileSync(join(state, 'next', 'ring-plan.tsv'), readFileSync(writePlan(['a']), 'utf8'));
    if (!existsSync(`${ring}/a.ts`)) writeFileSync(`${ring}/a.ts`, '');
    truncateSync(`${ring}/a.ts`, CHUNK * (MAX_CHUNKS + 1));
  };

  const stop = async (child: ChildProcess) => {
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  };

  it('起動時に記録が壊れていれば、.bak.1 へ戻してから起動し、結果のファイルを残す', async () => {
    placeConfig();
    mkdirSync(ring, { recursive: true });
    writeFileSync(data(), 'BAD');
    writeFileSync(`${data()}.bak.1`, dataFile({ marker: 'restored-from-1' }));
    const child = run();
    await waitFor(() => starts().length >= 1, '起動');
    expect(starts()).toHaveLength(1);
    expect(starts()[0]).toContain('restored-from-1');
    expect(readFileSync(data(), 'utf8')).toContain('restored-from-1');
    expect(repairResults()).toHaveLength(1);
    expect(readResult(repairResults()[0]!)).toMatchObject({ station: 'a', method: 'restored' });
    expect(entrypointLog()).toContain('記録をバックアップから戻した');
    await stop(child);
  });

  it('バックアップがすべて使えなければ、壊れた記録を退避し、空の記録で起動する', async () => {
    placeConfig();
    writeFileSync(data(), 'BAD');
    writeFileSync(`${data()}.bak.1`, 'BAD');
    writeFileSync(`${data()}.bak.2`, dataFile({ chunkSize: 1_000 }));
    const child = run();
    await waitFor(() => starts().length >= 1, '起動');
    expect(starts()).toEqual(['start']);
    expect(readFileSync(data(), 'utf8')).toBe('');
    expect(brokenOf()).toHaveLength(1);
    expect(readResult(repairResults()[0]!)).toMatchObject({ method: 'reset' });
    // 起動したままで、落ちて繰り返してはいない
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(starts()).toHaveLength(1);
    await stop(child);
  });

  it('動いている間、記録を定期的にバックアップする', async () => {
    placeConfig();
    writeFileSync(data(), dataFile({ marker: 'first' }));
    const child = run({ BACKUP_AFTER: '0', BACKUP_INTERVAL: '1' });
    await waitFor(() => existsSync(`${data()}.bak.1`), '最初のバックアップ');
    expect(readFileSync(`${data()}.bak.1`, 'utf8')).toContain('first');

    // mirakc は rename で書き換える。同じようにして中身を変える
    writeFileSync(`${data()}.new`, dataFile({ marker: 'second' }));
    execFileSync('mv', [`${data()}.new`, data()]);
    await waitFor(
      // .bak.1 を .bak.2 へ回してから新しい .bak.1 を置くまでの一瞬は、.bak.1 がない
      () =>
        existsSync(`${data()}.bak.2`) &&
        existsSync(`${data()}.bak.1`) &&
        readFileSync(`${data()}.bak.1`, 'utf8').includes('second'),
      '回したバックアップ',
    );
    expect(readFileSync(`${data()}.bak.2`, 'utf8')).toContain('first');
    await stop(child);
  });

  it('壊れた記録はバックアップに回さない', async () => {
    placeConfig();
    writeFileSync(data(), dataFile({ marker: 'good' }));
    const child = run({ BACKUP_AFTER: '0', BACKUP_INTERVAL: '1' });
    await waitFor(() => existsSync(`${data()}.bak.1`), '最初のバックアップ');
    // 実行中に壊れた（mirakc は次に書き直すまで気づかない）
    writeFileSync(data(), '{broken');
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(readFileSync(`${data()}.bak.1`, 'utf8')).toContain('good');
    expect(existsSync(`${data()}.bak.2`)).toBe(false);
    await stop(child);
  });

  it('記録の食い違いで続けて落ちたら、3 回目でバックアップへ戻し、起動し直す', async () => {
    placeConfig();
    writeFileSync(data(), dataFile({ marker: 'INCONS' }));
    writeFileSync(`${data()}.bak.1`, dataFile({ marker: 'good-bak' }));
    const child = run();
    await waitFor(() => starts().some((s) => s.includes('good-bak')), '戻したあとの起動');
    const before = starts().filter((s) => s.includes('INCONS'));
    expect(before).toHaveLength(3);
    expect(readFileSync(data(), 'utf8')).toContain('good-bak');
    expect(repairResults()).toHaveLength(1);
    expect(readResult(repairResults()[0]!)).toMatchObject({ station: 'a', method: 'restored' });
    expect(entrypointLog()).toContain('続けて落ちた');
    await stop(child);
  });

  it('バックアップがなければ段を進め、3 回目の立て直しで作り直して起動する', async () => {
    placeConfig();
    writeFileSync(data(), dataFile({ marker: 'INCONS' }));
    const child = run();
    // 3 回ずつ × 3 段 + 作り直したあとの起動
    await waitFor(() => starts().length >= 10, '作り直したあとの起動');
    expect(starts().filter((s) => s.includes('INCONS'))).toHaveLength(9);
    expect(starts()[9]).toBe('start');
    expect(readFileSync(data(), 'utf8')).toBe('');
    expect(repairResults()).toHaveLength(1);
    expect(readResult(repairResults()[0]!)).toMatchObject({ method: 'reset' });
    await stop(child);
  });

  it('立て直しても落ち続けるなら、それ以上は戻さず、無限に作り直さない', async () => {
    placeConfig();
    // どの記録でも落ちる（原因は記録ではない）うえ、ログには記録の異常が出る
    stubScript = [
      '#!/bin/sh',
      'echo "start" >>"$STUB_LOG"',
      'echo "Failed to load records recorder.name=\\"ch_a\\"" >&2',
      'exit 1',
      '',
    ].join('\n');
    writeFileSync(data(), dataFile());
    writeFileSync(`${data()}.bak.1`, dataFile({ marker: 'bak1' }));
    const child = run();
    // 3 段（9 回）で立て直しを尽くし、そのあとも再起動は続ける
    await waitFor(() => starts().length >= 14, '立て直しのあとも続く再起動');
    await waitFor(
      () => entrypointLog().includes('立て直しを尽くした'),
      '立て直しを尽くしたというログ',
    );
    // 作り直し（reset）は 1 回だけ。結果のファイルが増え続けない
    const resets = repairResults().filter((f) => readResult(f).method === 'reset');
    expect(resets.length).toBeLessThanOrEqual(1);
    expect(repairResults().length).toBeLessThanOrEqual(3);
    expect(brokenOf().length).toBeLessThanOrEqual(5);
    await stop(child);
  });

  it('記録の異常がログに見えない落ち方では、バックアップがあっても記録に触らない', async () => {
    placeConfig();
    writeFileSync(data(), dataFile({ marker: 'NOEVIDENCE' }));
    writeFileSync(`${data()}.bak.1`, dataFile({ marker: 'bak' }));
    const child = run();
    await waitFor(() => starts().length >= 7, '続けた再起動');
    expect(readFileSync(data(), 'utf8')).toContain('NOEVIDENCE');
    expect(repairResults()).toEqual([]);
    expect(entrypointLog()).toContain('記録の異常は見当たらない');
    await stop(child);
  });

  it('反映の合図（reload）で mirakc を入れ替えても、記録の検査とバックアップが邪魔をしない', async () => {
    placeConfig('name: first');
    writeFileSync(data(), dataFile({ marker: 'keep-me' }));
    const child = run();
    await waitFor(() => starts().length === 1, '最初の起動');

    // 同じ大きさの設定に入れ替える。記録は残る
    placeConfig('name: second');
    writeFileSync(join(state, 'reload'), '');
    await waitFor(() => starts().length === 2, '入れ替え後の起動');
    expect(readFileSync(data(), 'utf8')).toContain('keep-me');
    expect(repairResults()).toEqual([]);

    // 大きさを変えた設定では、記録は消えて空になる（既存の動き）。空は正常で、立て直しの対象にならない
    mkdirSync(join(state, 'next'), { recursive: true });
    writeFileSync(join(state, 'next', 'config.yml'), 'name: third\n');
    writeFileSync(
      join(state, 'next', 'ring-plan.tsv'),
      `${ring}/a.ts\t${data()}\t${CHUNK * 3}\t${CHUNK}\t2\n`,
    );
    writeFileSync(join(state, 'reload'), '');
    await waitFor(() => starts().length === 3, '大きさを変えた入れ替え後の起動');
    expect(readFileSync(data(), 'utf8')).toBe('');
    expect(statSync(`${ring}/a.ts`).size).toBe(CHUNK * 3);
    expect(repairResults()).toEqual([]);
    await stop(child);
  });
});

import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type ResetPaths,
  archiveCategory,
  deleteResetTargets,
  isOrphanName,
  isRingName,
  isSafeRoot,
  isWorkFileName,
  scanResetFiles,
  summarizeScan,
} from './reset-files';

describe('名前の形', () => {
  it.each([
    '3273801040.ts',
    '3273801040.json',
    '3273801040.json.bak.1',
    '3273801040.json.bak.2',
    '3273801040.json.bak.tmp',
    '3273801040.json.restore.tmp',
    '3273801040.json.new',
    '3273801040.json.broken-20261108-033005',
    '3273801040.json.broken-20261108-033005-2',
  ])('リング %sは合う', (name) => {
    expect(isRingName(name)).toBe(true);
  });

  it.each(['notes.txt', '123.ts.bak', 'abc.ts', '123.json.bak.3', '.ts', '123.tsx', 'orphan'])(
    'リング %sは合わない',
    (name) => {
      expect(isRingName(name)).toBe(false);
    },
  );

  it('orphan/ の中は <ID>.ts.<秒> と <ID>.json[.bak.N].<秒>。有効なリングの名前は合わない', () => {
    expect(isOrphanName('3273801040.ts.1731000000')).toBe(true);
    expect(isOrphanName('3273801040.json.1731000000')).toBe(true);
    expect(isOrphanName('3273801040.json.bak.1.1731000000')).toBe(true);
    expect(isOrphanName('3273801040.ts')).toBe(false);
    expect(isOrphanName('memo.txt')).toBe(false);
  });

  it('変換済みの置き場の下：.ts、.ts.partial、.jpgが合い、DRのコピーは別に数える', () => {
    expect(archiveCategory('1-2.ts')).toBe('converted');
    expect(archiveCategory('1-2-broadcast.ts')).toBe('copy');
    expect(archiveCategory('1-2.ts.partial')).toBe('partial');
    expect(archiveCategory('1-2-broadcast.ts.partial')).toBe('partial');
    expect(archiveCategory('1-2.jpg')).toBe('thumbnail');
    expect(archiveCategory('memo.txt')).toBeNull();
    expect(archiveCategory('1-2.mp4')).toBeNull();
  });

  it('作業ディレクトリの中のファイル', () => {
    for (const name of ['src.ts', 'out.ts', 'video.ts', 'out.jpg', 'extracted.json']) {
      expect(isWorkFileName(name)).toBe(true);
    }
    expect(isWorkFileName('notes.txt')).toBe(false);
  });

  it('浅すぎる置き場は掃かない', () => {
    expect(isSafeRoot('/')).toBe(false);
    expect(isSafeRoot('/srv')).toBe(false);
    expect(isSafeRoot('srv/mirune')).toBe(false);
    expect(isSafeRoot('/srv/mirune/ring')).toBe(true);
  });
});

let base: string;
let paths: ResetPaths;
let outside: string;

const SESSION = '3f2c9a2e-8a6e-4b7e-9a58-0d6c6b7f2a11';

const put = async (path: string, text = 'x') => {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text);
};
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'mirune-reset-files-')));
  outside = join(base, 'outside');
  await mkdir(outside, { recursive: true });
  paths = {
    ringRoot: join(base, 'ring'),
    archiveRoot: join(base, 'archive'),
    workDir: join(base, 'work'),
    hlsDir: join(base, 'hls'),
    logDir: join(base, 'logs'),
    mirakcADir: join(base, 'mirakc-a'),
    mirakcBDir: join(base, 'mirakc-b'),
    backupDir: join(base, 'backup'),
    ringStorages: [join(base, 'ring', 'server1')],
    archiveSweeps: [join(base, 'archive', 'server1')],
    dbFiles: [],
    purgeBackups: false,
  };
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('一覧づくりと削除', () => {
  it('チューナー別のmirakcの形（docs/design/timeshift-hot-change.md §4.4）の一覧・チューナー別のmirakcごとの状態・移行の印も消す。epg/ は残す', async () => {
    const a = join(base, 'mirakc-a');
    await put(join(a, 'layout.tsv'), 't1\t40780\n');
    await put(join(a, 'previous-layout.tsv'));
    await put(join(a, '.last-reload'));
    await put(join(a, '.last-changed'));
    await put(join(a, 'migrate-to-shards'));
    await put(join(a, 'migrate-prepared.json'));
    await put(join(a, '.run', 't1.pid'));
    await put(join(a, 'previous', 'config.yml'));
    await put(join(a, 'next', 'layout.tsv'));
    await put(join(a, 'next', 'shards', 't3', 'config.yml'));
    await put(join(a, 'next', 'shards', 't3', 'ring-plan.tsv'));
    for (const name of ['t1', 't2']) {
      await put(join(a, 'shards', name, 'current', 'config.yml'));
      await put(join(a, 'shards', name, 'current', 'ring-plan.tsv'));
      await put(join(a, 'shards', name, 'previous', 'config.yml'));
      await put(join(a, 'shards', name, '.data-errors'));
      await put(join(a, 'shards', name, 'epg', 'services.json'));
    }
    await put(join(a, 'shards', 't1', 'memo.txt'));

    const scan = await scanResetFiles(paths);
    expect(summarizeScan(scan).state?.files).toBe(11 + 2 * 5);
    expect(scan.unmatched.map((u) => u.path)).toEqual([join(a, 'shards', 't1', 'memo.txt')]);
    const deleted = await deleteResetTargets(scan);
    expect(deleted.failed).toEqual([]);
    expect(await exists(join(a, 'layout.tsv'))).toBe(false);
    expect(await exists(join(a, 'shards', 't2'))).toBe(false);
    expect(await exists(join(a, 'next', 'shards'))).toBe(false);
    // チューナー別のmirakcの形が残らない（初期化のあとは、新しく入れた環境と同じにチューナー別のmirakcの形で始める。設定は reset db が既定に戻す）
    expect(await exists(join(a, 'shards', 't1', 'current'))).toBe(false);
    expect(await exists(join(a, 'shards', 't1', 'memo.txt'))).toBe(true);
  });

  it('Miruneの名前の形に合うファイルだけを消し、形に合わないものと置き場のディレクトリは残す', async () => {
    const ring = join(base, 'ring', 'server1');
    // リング（スパース）と、その控え・退避・一時ファイル
    await mkdir(ring, { recursive: true });
    await writeFile(join(ring, '3273801040.ts'), '');
    await truncate(join(ring, '3273801040.ts'), 50_000_000);
    for (const name of [
      '3273801040.json',
      '3273801040.json.bak.1',
      '3273801040.json.bak.2',
      '3273801040.json.bak.tmp',
      '3273801040.json.new',
      '3273801040.json.restore.tmp',
      '3273801040.json.broken-20261108-033005',
    ]) {
      await put(join(ring, name));
    }
    await put(join(ring, 'orphan', '3273801041.ts.1731000000'));
    await put(join(ring, 'orphan', '3273801041.json.1731000000'));
    await put(join(ring, 'memo.txt'), 'メモ');
    // 変換済み・コピー・サムネイル・書きかけ
    const arc = join(base, 'archive', 'server1', 'NHK総合', '2026', '11');
    await put(join(arc, '1-2.ts'), '12345');
    await put(join(arc, '1-2.jpg'));
    await put(join(arc, '3-4-broadcast.ts'), '1234567890');
    await put(join(arc, '5-6.ts.partial'));
    await put(join(base, 'archive', 'server1', 'README.txt'));
    // 保存先の外（登録されていない別のディレクトリ）には触れない
    await put(join(base, 'archive', 'other', '9-9.ts'));
    // 作業領域
    await put(join(base, 'work', '12', 'src.ts'));
    await put(join(base, 'work', '12', 'extracted.json'));
    await put(join(base, 'work', 'cuda-cache', 'cache.bin'));
    // 再生の断片
    await put(join(base, 'hls', SESSION, 'init.mp4'));
    await put(join(base, 'hls', SESSION, 'seg-0001.m4s'));
    // ログ
    await put(join(base, 'logs', 'jobs', 'convert-12.log'));
    await put(join(base, 'logs', 'jobs', 'notes.txt'));
    // mirakcの状態
    for (const dir of ['mirakc-a', 'mirakc-b']) {
      await put(join(base, dir, 'current', 'config.yml'));
      await put(join(base, dir, 'current', 'ring-plan.tsv'));
      await put(join(base, dir, 'previous', 'config.yml'));
      await put(join(base, dir, 'apply-result'));
      await put(join(base, dir, 'repair-1731000000-ch_1.result'));
      await put(join(base, dir, '.data-errors'));
      await put(join(base, dir, 'epg', 'cache', 'epg.json'));
    }
    // バックアップは、purgeしなければ触れない
    await put(join(base, 'backup', 'mirune-20261108-033000.dump'));

    const scan = await scanResetFiles(paths);
    const summary = summarizeScan(scan);
    expect(summary.ring?.files).toBe(8);
    expect(summary.orphan?.files).toBe(2);
    expect(summary.converted).toEqual({ files: 1, bytes: 5 });
    expect(summary.copy).toEqual({ files: 1, bytes: 10 });
    expect(summary.thumbnail?.files).toBe(1);
    expect(summary.partial?.files).toBe(1);
    expect(summary.work?.files).toBe(2);
    expect(summary.hls?.files).toBe(2);
    expect(summary.log?.files).toBe(1);
    expect(summary.state?.files).toBe(14);
    expect(summary.backup).toBeUndefined();
    // 見かけの大きさ（スパース）を数える
    const ringTs = scan.targets.find((t) => t.path.endsWith('3273801040.ts'));
    expect(ringTs?.bytes).toBe(50_000_000);
    expect(scan.unmatched.map((u) => u.path).sort()).toEqual(
      [
        join(ring, 'memo.txt'),
        join(base, 'archive', 'server1', 'README.txt'),
        join(base, 'logs', 'jobs', 'notes.txt'),
      ].sort(),
    );

    const result = await deleteResetTargets(scan);
    expect(result.failed).toEqual([]);
    expect(result.removed).toBe(scan.targets.length);

    // 残るもの
    expect(await exists(join(ring, 'memo.txt'))).toBe(true);
    expect(await exists(join(base, 'archive', 'server1', 'README.txt'))).toBe(true);
    expect(await exists(join(base, 'archive', 'other', '9-9.ts'))).toBe(true);
    expect(await exists(join(base, 'work', 'cuda-cache', 'cache.bin'))).toBe(true);
    expect(await exists(join(base, 'logs', 'jobs', 'notes.txt'))).toBe(true);
    expect(await exists(join(base, 'backup', 'mirune-20261108-033000.dump'))).toBe(true);
    // 置き場のディレクトリ（マウントの口）と保存先は残る
    for (const dir of ['ring', 'archive', 'work', 'hls', 'logs', 'mirakc-a', 'mirakc-b']) {
      expect(await exists(join(base, dir))).toBe(true);
    }
    expect(await exists(ring)).toBe(true);
    expect(await exists(join(base, 'mirakc-a', 'epg'))).toBe(true);
    // 空になったディレクトリは消える
    expect(await exists(join(arc))).toBe(false);
    expect(await exists(join(base, 'archive', 'server1', 'NHK総合'))).toBe(false);
    expect(await exists(join(ring, 'orphan'))).toBe(false);
    expect(await exists(join(base, 'work', '12'))).toBe(false);
    expect(await exists(join(base, 'hls', SESSION))).toBe(false);
    expect(await exists(join(base, 'mirakc-a', 'current'))).toBe(false);
    expect(await exists(join(base, 'mirakc-a', 'epg', 'cache'))).toBe(false);

    // もう一度流しても、何も起きずに同じ状態（冪等）
    const again = await scanResetFiles(paths);
    expect(again.targets).toEqual([]);
    expect((await deleteResetTargets(again)).removed).toBe(0);
    expect(again.unmatched).toHaveLength(3);
  });

  it('シンボリックリンクは消さず、たどらない（外のファイルは無事）', async () => {
    const ring = join(base, 'ring', 'server1');
    await mkdir(ring, { recursive: true });
    await put(join(outside, 'precious.ts'), 'だいじ');
    await symlink(join(outside, 'precious.ts'), join(ring, '3273801040.ts'));
    // 外を指すディレクトリのリンクを、掃く置き場の中に作る
    const arcStorage = join(base, 'archive', 'server1');
    await mkdir(arcStorage, { recursive: true });
    await put(join(outside, 'dir', '7-7.ts'), 'だいじ');
    await symlink(join(outside, 'dir'), join(arcStorage, 'linked'));
    await symlink(join(outside, 'precious.ts'), join(arcStorage, '8-8.ts'));
    await mkdir(join(base, 'hls'), { recursive: true });
    await symlink(join(outside, 'dir'), join(base, 'hls', SESSION));
    await mkdir(join(base, 'mirakc-a'), { recursive: true });
    await symlink(join(outside, 'dir'), join(base, 'mirakc-a', 'epg'));

    const scan = await scanResetFiles(paths);
    expect(scan.targets).toEqual([]);
    expect(scan.unmatched.map((u) => u.reason)).toEqual(
      expect.arrayContaining(['symlink', 'symlink', 'symlink', 'symlink']),
    );
    expect((await deleteResetTargets(scan)).removed).toBe(0);
    expect(await readFile(join(outside, 'precious.ts'), 'utf8')).toBe('だいじ');
    expect(await readFile(join(outside, 'dir', '7-7.ts'), 'utf8')).toBe('だいじ');
  });

  it('置き場の外にある保存先は掃かない。DBの行が置き場の外を指していても消さない', async () => {
    await put(join(outside, '1-1.ts'), 'だいじ');
    await put(join(outside, '3273801040.ts'), 'だいじ');
    await put(join(base, 'archive', 'server1', '2-2.ts'), 'a');
    const scan = await scanResetFiles({
      ...paths,
      ringStorages: [outside],
      archiveSweeps: [outside],
      dbFiles: [
        join(outside, '1-1.ts'),
        join(base, 'archive', 'server1', '2-2.ts'),
        '相対/パス.ts',
        join(base, 'archive', 'server1', '..', '..', 'outside', '1-1.ts'),
      ],
    });
    expect(scan.targets.map((t) => t.path)).toEqual([join(base, 'archive', 'server1', '2-2.ts')]);
    expect(scan.unmatched.every((u) => u.reason === 'outside')).toBe(true);
    expect((await deleteResetTargets(scan)).removed).toBe(1);
    expect(await exists(join(outside, '1-1.ts'))).toBe(true);
    expect(await exists(join(outside, '3273801040.ts'))).toBe(true);
  });

  it('DBの行が指すファイルは、保存先の外の変換済みの置き場の下でも、名前の形に合えば消す。形が合わなければ消さない', async () => {
    const direct = join(base, 'archive', 'moved', 'a', '5-5.ts');
    const thumb = join(base, 'archive', 'moved', 'a', '5-5.jpg');
    const odd = join(base, 'archive', 'moved', 'a', 'photo.png');
    for (const p of [direct, thumb, odd]) await put(p);
    const orphanTs = join(base, 'ring', 'server1', 'orphan', '3273801041.ts.1731000000');
    const wrongRing = join(base, 'ring', 'server1', '3273801040.ts');
    await put(orphanTs);
    await put(wrongRing);
    const scan = await scanResetFiles({
      ...paths,
      ringStorages: [],
      archiveSweeps: [],
      dbFiles: [direct, thumb, odd, orphanTs, wrongRing],
    });
    const removed = scan.targets.map((t) => t.path).sort();
    expect(removed).toContain(direct);
    expect(removed).toContain(thumb);
    expect(removed).toContain(orphanTs);
    expect(scan.unmatched.map((u) => u.path)).toContain(odd);
    await deleteResetTargets(scan);
    expect(await exists(odd)).toBe(true);
  });

  it('登録された保存先がなければ、リングの置き場と1つ下のディレクトリを調べる。変換済みは掃かない', async () => {
    await put(join(base, 'ring', '3273801040.ts'));
    await put(join(base, 'ring', 'server1', '3273801041.ts'));
    await put(join(base, 'ring', 'server1', 'deep', '3273801042.ts'));
    await put(join(base, 'archive', 'server1', '1-1.ts'));
    const scan = await scanResetFiles({ ...paths, ringStorages: [], archiveSweeps: [] });
    expect(scan.targets.map((t) => t.path).sort()).toEqual([
      join(base, 'ring', '3273801040.ts'),
      join(base, 'ring', 'server1', '3273801041.ts'),
    ]);
  });

  it('バックアップはpurgeのときだけ消す。直前に取ったbefore-resetのうち、いちばん新しい1本は残す', async () => {
    const names = [
      'mirune-20261101-033000.dump',
      'mirune-before-restore-20261102-100000.dump',
      'mirune-before-reset-20261108-100000.dump',
      'mirune-before-reset-20261109-100000.dump',
      'mirune-20261109-033000.dump.partial',
    ];
    for (const name of names) await put(join(base, 'backup', name));
    await put(join(base, 'backup', 'README.txt'));

    const without = await scanResetFiles(paths);
    expect(without.targets).toEqual([]);

    const scan = await scanResetFiles({ ...paths, purgeBackups: true });
    expect(scan.targets.map((t) => t.path.split('/').pop()).sort()).toEqual([
      'mirune-20261101-033000.dump',
      'mirune-20261109-033000.dump.partial',
      'mirune-before-reset-20261108-100000.dump',
      'mirune-before-restore-20261102-100000.dump',
    ]);
    expect(scan.unmatched.map((u) => u.path)).toEqual([join(base, 'backup', 'README.txt')]);
    await deleteResetTargets(scan);
    expect(await readdir(join(base, 'backup'))).toEqual([
      'README.txt',
      'mirune-before-reset-20261109-100000.dump',
    ]);
  });

  it('名前つきパイプ（mirakcのログの経路）は消す。置き場の外のパイプや、名前が違うパイプは消さない', async () => {
    await mkdir(join(base, 'mirakc-a'), { recursive: true });
    execFileSync('mkfifo', [join(base, 'mirakc-a', '.mirakc-log.fifo')]);
    execFileSync('mkfifo', [join(base, 'mirakc-a', 'other.fifo')]);
    const scan = await scanResetFiles(paths);
    expect(scan.targets.map((t) => [t.path.split('/').pop(), t.kind])).toEqual([
      ['.mirakc-log.fifo', 'fifo'],
    ]);
    expect(scan.unmatched.map((u) => u.reason)).toEqual(['kind']);
    await deleteResetTargets(scan);
    expect(await exists(join(base, 'mirakc-a', '.mirakc-log.fifo'))).toBe(false);
    expect(await exists(join(base, 'mirakc-a', 'other.fifo'))).toBe(true);
  });

  it('一覧のあとで置き場の外へのリンクに差し替えられても、消す直前に確かめ直して消さない', async () => {
    const arc = join(base, 'archive', 'server1');
    await put(join(arc, '1-1.ts'), 'a');
    await put(join(outside, '1-1.ts'), 'だいじ');
    const scan = await scanResetFiles(paths);
    // 一覧づくりのあとに、ファイルをリンクに差し替える
    await rm(join(arc, '1-1.ts'));
    await symlink(join(outside, '1-1.ts'), join(arc, '1-1.ts'));
    const result = await deleteResetTargets(scan);
    expect(result.removed).toBe(0);
    expect(result.failed).toHaveLength(1);
    expect(await readFile(join(outside, '1-1.ts'), 'utf8')).toBe('だいじ');
  });

  it('浅すぎる置き場が渡されたら、何も掃かずに失敗する', async () => {
    await expect(scanResetFiles({ ...paths, ringRoot: '/srv' })).rejects.toThrow(/浅すぎる/);
  });
});

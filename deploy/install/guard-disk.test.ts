import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linkRealTools, testShell } from './harness';

/*
 * guardのディスクの作業（docs/design/disk-wizard.md §3・§5）。
 * - disk-op.sh：deploy/lib/disks.sh とつなげて sh -s で実行する（特権コンテナの中と同じ形）。lsblk・wipefs・sfdisk・
 *   mkfs.ext4・blkid・mount・findmnt・systemctl・chown・df は作り物。/etc/fstab は fs/ の下、デバイスは dev/ の下
 * - disk-task.sh：docker は作り物。psql の呼び出し（標準入力のSQLと -v の変数）を記録し、取得の行・保存先・
 *   特権コンテナの出力を返す
 */

const here = dirname(fileURLToPath(import.meta.url));
const deployDir = join(here, '..');
const disksLib = join(deployDir, 'lib', 'disks.sh');
const diskOp = join(deployDir, 'storage', 'disk-op.sh');
const diskTask = join(deployDir, 'storage', 'disk-task.sh');

let root: string;
let bin: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-guard-disk-'));
  bin = join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(join(root, 'fs', 'etc'), { recursive: true });
  mkdirSync(join(root, 'dev', 'dev'), { recursive: true });
  mkdirSync(join(root, 'ring'));
  mkdirSync(join(root, 'archive'));
  writeFileSync(join(root, 'fs', 'etc', 'fstab'), 'UUID=root / ext4 defaults 0 1\n');
  linkRealTools(bin);
  const real = spawnSync('sh', ['-c', 'command -v install'], { encoding: 'utf8' }).stdout.trim();
  tool('install', `exec '${real}' "$@"`);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** 作り物の道具を置く */
function tool(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

/** lsblk -P の1行 */
function row(f: Record<string, string>): string {
  const keys = ['NAME', 'PKNAME', 'TYPE', 'ROTA', 'RO', 'RM', 'SIZE', 'MOUNTPOINT', 'MODEL'];
  const more = ['FSTYPE', 'UUID', 'PTTYPE', 'LABEL', 'PARTUUID', 'PARTLABEL', 'WWN', 'SERIAL'];
  return [...keys, ...more, 'TRAN', 'HOTPLUG'].map((k) => `${k}="${f[k] ?? ''}"`).join(' ');
}

const TB4 = '4000787030016';
const ROOT_DISK = [
  row({ NAME: 'sda', TYPE: 'disk', ROTA: '0', RO: '0', RM: '0', SIZE: '68719476736', PTTYPE: 'gpt', SERIAL: 'OS1', TRAN: 'sata' }),
  row({ NAME: 'sda1', PKNAME: 'sda', TYPE: 'part', ROTA: '0', SIZE: '67645734912', MOUNTPOINT: '/', FSTYPE: 'ext4', UUID: 'root' }),
]; // prettier-ignore
const BLANK = row({ NAME: 'sdc', TYPE: 'disk', ROTA: '1', RO: '0', RM: '0', SIZE: TB4, MODEL: 'WDC WD40EFPX', WWN: '0x50014EE2ABCDEF01', SERIAL: 'WD-AAA', TRAN: 'sata' }); // prettier-ignore
const EXT4 = [
  row({ NAME: 'sdd', TYPE: 'disk', ROTA: '1', RO: '0', RM: '0', SIZE: TB4, MODEL: 'ST4000VN', PTTYPE: 'gpt', SERIAL: 'ZDH1', TRAN: 'sata' }),
  row({ NAME: 'sdd1', PKNAME: 'sdd', TYPE: 'part', ROTA: '1', SIZE: TB4, FSTYPE: 'ext4', UUID: '6d1b4c2e-2222-4a2b-9c3d-000000000002' }),
]; // prettier-ignore
const USB = row({ NAME: 'sde', TYPE: 'disk', ROTA: '1', RO: '0', RM: '0', SIZE: TB4, MODEL: 'Ext HDD', SERIAL: 'USB1', TRAN: 'usb', HOTPLUG: '1' }); // prettier-ignore
const NOID = row({ NAME: 'vdb', TYPE: 'disk', ROTA: '1', RO: '0', RM: '0', SIZE: TB4, MODEL: '' });

/** lsblk の作り物。-d（ディスクのみ）のときは TYPE=disk の行のみ */
function lsblk(lines: string[]) {
  writeFileSync(join(root, 'lsblk.out'), `${lines.join('\n')}\n`);
  tool(
    'lsblk',
    `case " $* " in *" -d "*) grep 'TYPE="disk"' '${join(root, 'lsblk.out')}' ;; *) cat '${join(root, 'lsblk.out')}' ;; esac`,
  );
}

/** フォーマットとマウントの道具の作り物。呼び出しは calls.log に残す */
function hostTools(opts: { wipefs?: string } = {}) {
  const log = join(root, 'calls.log');
  writeFileSync(join(root, 'wipefs.out'), opts.wipefs ?? '');
  tool('wipefs', `echo "wipefs $*" >>'${log}'; cat '${join(root, 'wipefs.out')}'`);
  tool('sfdisk', `echo "sfdisk $*" >>'${log}'; cat >/dev/null; : >"$INSTALL_DEV_ROOT$2"1`);
  for (const t of ['partprobe', 'udevadm', 'mount', 'systemctl', 'findmnt', 'chown']) {
    tool(t, `echo "${t} $*" >>'${log}'`);
  }
  tool('mkfs.ext4', `echo "mkfs.ext4 $*" >>'${log}'`);
  tool('blkid', `echo "blkid $*" >>'${log}'; echo 11111111-aaaa-bbbb-cccc-000000000001`);
  tool(
    'df',
    `echo 'Filesystem 1-blocks Used Available Capacity Mounted'; echo "/dev/x ${TB4} 0 ${TB4} 0% $3"`,
  );
}

function op(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(
    testShell(),
    ['-c', `cat '${disksLib}' '${diskOp}' | '${testShell()}' -s -- "$@"`, 'disk-op', ...args],
    {
      encoding: 'utf8',
      env: {
        PATH: bin,
        INSTALL_FS_ROOT: join(root, 'fs'),
        INSTALL_DEV_ROOT: join(root, 'dev'),
        DISK_PROC_ROOT: join(root, 'proc'),
        DISK_RING_ROOT: join(root, 'ring'),
        DISK_ARCHIVE_ROOT: join(root, 'archive'),
        DISK_UID: '1000',
        DISK_GID: '1000',
        DISK_PROPAGATION: 'rslave',
        ...env,
      },
    },
  );
  const lines = r.stdout.trim().split('\n');
  return {
    status: r.status,
    err: r.stderr,
    lines,
    json: JSON.parse(lines[lines.length - 1] ?? 'null') as Record<string, unknown>,
  };
}

const calls = () =>
  existsSync(join(root, 'calls.log')) ? readFileSync(join(root, 'calls.log'), 'utf8') : '';

describe('disk-op.sh の一覧', () => {
  it('OSのディスクを出さず、空・マウントできる・USB・鍵のないディスクを分類する', () => {
    lsblk([...ROOT_DISK, BLANK, ...EXT4, USB, NOID]);
    const r = op(['list']);
    expect(r.status, r.err).toBe(0);
    expect(r.json).toMatchObject({
      kind: 'disk-list',
      platform: 'linux',
      canMount: true,
      blockReason: null,
    });
    const disks = r.json.disks as Record<string, unknown>[];
    expect(disks.map((d) => [d.device, d.state, d.reason, d.key])).toEqual([
      ['sdc', 'blank', null, 'wwn:0x50014ee2abcdef01'],
      ['sdd1', 'mount', null, 'serial:zdh1'],
      ['sde', 'show', 'usb', 'serial:usb1'],
      ['vdb', 'show', 'no-id', null],
    ]);
    expect(disks[1]).toMatchObject({
      disk: 'sdd',
      model: 'ST4000VN',
      serial: 'ZDH1',
      fsType: 'ext4',
      fsUuid: '6d1b4c2e-2222-4a2b-9c3d-000000000002',
      sizeBytes: Number(TB4),
      media: 'hdd',
      transport: 'sata',
    });
  });

  it('読み取り専用のディスクとパーティションは出さない（WSL 3.0のカーネルのヘッダーの仮想ディスクなど）', () => {
    const roDisk = BLANK.replace('NAME="sdc"', 'NAME="sdg"')
      .replace('RO="0"', 'RO="1"')
      .replace('0x50014EE2ABCDEF01', '0x50014EE2ABCDEF02')
      .replace('WD-AAA', 'WD-BBB');
    const roPart = [
      EXT4[0]!.replace(/sdd/g, 'sdh').replace('ZDH1', 'ZDH2'),
      EXT4[1]!.replace(/sdd/g, 'sdh').replace('RO=""', 'RO="1"'),
    ];
    lsblk([...ROOT_DISK, BLANK, roDisk, ...roPart]);
    const disks = op(['list']).json.disks as Record<string, unknown>[];
    expect(disks.map((d) => [d.device, d.state])).toEqual([['sdc', 'blank']]);
  });

  it('同じシリアル番号のディスクは、鍵を出さずにduplicate-idにする', () => {
    const twin = BLANK.replace('NAME="sdc"', 'NAME="sdf"');
    lsblk([...ROOT_DISK, BLANK, twin]);
    const disks = op(['list']).json.disks as Record<string, unknown>[];
    expect(disks.map((d) => [d.device, d.state, d.reason, d.key])).toEqual([
      ['sdc', 'show', 'duplicate-id', null],
      ['sdf', 'show', 'duplicate-id', null],
    ]);
  });

  it('rslaveでなければcanMountはfalse（propagation）、WSL2ならディスクを返さない', () => {
    lsblk([...ROOT_DISK, BLANK]);
    expect(op(['list'], { DISK_PROPAGATION: 'rprivate' }).json).toMatchObject({
      canMount: false,
      blockReason: 'propagation',
    });
    mkdirSync(join(root, 'proc', 'proc'), { recursive: true });
    writeFileSync(
      join(root, 'proc', 'proc', 'version'),
      'Linux version 6.6 microsoft-standard-WSL2',
    );
    expect(op(['list'], { DISK_PROC_ROOT: join(root, 'proc') }).json).toMatchObject({
      platform: 'wsl',
      canMount: false,
      disks: [],
    });
  });
});

describe('disk-op.sh のフォーマット', () => {
  const KEY = 'wwn:0x50014ee2abcdef01';

  it('機種名が一致し、空なら、フォーマットして根の下のdiskNにマウントする', () => {
    lsblk([...ROOT_DISK, BLANK]);
    hostTools();
    writeFileSync(join(root, 'dev', 'dev', 'sdc'), '');
    const r = op(['format', KEY, 'archive', ' wdc wd40efpx ']);
    expect(r.status, r.err).toBe(0);
    expect(r.lines.filter((l) => l.startsWith('@step'))).toEqual([
      '@step formatting',
      '@step mounting',
    ]);
    const mp = join(root, 'archive', 'disk1');
    expect(r.json).toEqual({
      kind: 'disk-format',
      hostPath: mp,
      containerPath: '/srv/mirune/archive/disk1',
      totalBytes: Number(TB4),
    });
    expect(calls()).toContain('mkfs.ext4 -q -L mirune-disk1 -m 0 /dev/sdc1');
    expect(calls()).toContain(`chown 1000:1000 ${mp}`);
    expect(readFileSync(join(root, 'fs', 'etc', 'fstab'), 'utf8')).toContain(
      `# Miruneの画面から追加しました（docs/design/disk-wizard.md）\nUUID=11111111-aaaa-bbbb-cccc-000000000001 ${mp} ext4 defaults,nofail,noatime 0 2\n`,
    );
  });

  it('機種名が違えば、何もせずにdisk_confirm_mismatch', () => {
    lsblk([...ROOT_DISK, BLANK]);
    hostTools();
    const r = op(['format', KEY, 'archive', 'ST4000VN']);
    expect(r.status).toBe(1);
    expect(r.json).toMatchObject({ failed: 'disk_confirm_mismatch' });
    expect(calls()).not.toMatch(/sfdisk|mkfs/);
  });

  it('直前のwipefs -nで印が見つかれば、何もせずにdisk_not_blank', () => {
    lsblk([...ROOT_DISK, BLANK]);
    hostTools({ wipefs: 'ntfs\n' });
    const r = op(['format', KEY, 'archive', 'WDC WD40EFPX']);
    expect(r.json).toMatchObject({ failed: 'disk_not_blank' });
    expect(calls()).toContain('wipefs -n -i -O TYPE');
    expect(calls()).not.toMatch(/sfdisk|mkfs/);
  });

  it('マウントできるディスクはフォーマットしない（disk_not_blank）', () => {
    lsblk([...ROOT_DISK, ...EXT4]);
    hostTools();
    expect(op(['format', 'serial:zdh1', 'ring', 'ST4000VN']).json).toMatchObject({
      failed: 'disk_not_blank',
    });
    expect(calls()).not.toMatch(/sfdisk|mkfs/);
  });

  it('鍵に該当するディスクがない・2台ある、USBならdisk_not_found', () => {
    lsblk([...ROOT_DISK, BLANK, BLANK.replace('NAME="sdc"', 'NAME="sdf"'), USB]);
    hostTools();
    expect(op(['format', KEY, 'archive', 'WDC WD40EFPX']).json).toMatchObject({
      failed: 'disk_not_found',
    });
    expect(op(['format', 'serial:nothing', 'archive', 'x']).json).toMatchObject({
      failed: 'disk_not_found',
    });
    expect(op(['format', 'serial:usb1', 'archive', 'Ext HDD']).json).toMatchObject({
      failed: 'disk_not_found',
    });
    expect(calls()).not.toMatch(/sfdisk|mkfs/);
  });

  it('rslaveでない・根がない・入力の形が違うときは何もしない', () => {
    lsblk([...ROOT_DISK, BLANK]);
    hostTools();
    expect(
      op(['format', KEY, 'archive', 'WDC WD40EFPX'], { DISK_PROPAGATION: '' }).json,
    ).toMatchObject({ failed: 'disk_propagation' });
    expect(
      op(['format', KEY, 'archive', 'WDC WD40EFPX'], { DISK_ARCHIVE_ROOT: join(root, 'none') })
        .json,
    ).toMatchObject({ failed: 'disk_root_missing' });
    expect(op(['format', 'sdc', 'archive', 'x']).json).toMatchObject({ failed: 'disk_invalid' });
    expect(op(['format', KEY, 'backup', 'x']).json).toMatchObject({ failed: 'disk_invalid' });
    expect(op(['wipe', KEY, 'archive', 'x']).json).toMatchObject({ failed: 'disk_invalid' });
    expect(calls()).not.toMatch(/sfdisk|mkfs|mount/);
  });
});

describe('disk-op.sh のマウント', () => {
  it('UUIDが一致するファイルシステムを、中身を削除せずに登録済みでないdiskNにマウントする', () => {
    lsblk([...ROOT_DISK, ...EXT4]);
    hostTools();
    const r = op(['mount', 'serial:zdh1', 'ring', '6d1b4c2e-2222-4a2b-9c3d-000000000002'], {
      DISK_TAKEN: `${join(root, 'ring')}/disk1 `,
    });
    expect(r.status, r.err).toBe(0);
    expect(r.json).toMatchObject({
      kind: 'disk-mount',
      hostPath: join(root, 'ring', 'disk2'),
      containerPath: '/srv/mirune/ring/disk2',
    });
    expect(calls()).not.toMatch(/wipefs|sfdisk|mkfs/);
    expect(calls()).toContain(`mount ${join(root, 'ring', 'disk2')}`);
  });

  it('UUIDが違えば、disk_not_mountable', () => {
    lsblk([...ROOT_DISK, ...EXT4]);
    hostTools();
    expect(op(['mount', 'serial:zdh1', 'ring', 'abcdef00-0000']).json).toMatchObject({
      failed: 'disk_not_mountable',
    });
  });
});

/* ---------- disk-task.sh ---------- */

/**
 * docker の作り物。psql の呼び出しは psql-N.sql（標準入力）と psql-N.args（引数）に残す。
 * 取得（RETURNING）には claim.out を1回だけ返し、保存先の一覧には storages.out を返す。
 * run は run.args に引数を残し、run.out・run.err を出して run.rc で終える
 */
function fakeDocker() {
  const d = join(root, 'docker');
  mkdirSync(d);
  tool(
    'docker',
    `D='${d}'
case "$1" in
  ps) case "$*" in *service=postgres*) echo pg1 ;; esac ;;
  exec)
    n=$(ls "$D" | grep -c '^psql-.*\\.sql$' || true)
    printf '%s\\n' "$@" >"$D/psql-$n.args"
    cat >"$D/psql-$n.sql"
    if grep -q 'RETURNING id' "$D/psql-$n.sql"; then
      if [ -f "$D/claim.out" ]; then cat "$D/claim.out"; rm -f "$D/claim.out"; fi
    elif grep -q 'FROM storages' "$D/psql-$n.sql"; then
      [ ! -f "$D/storages.out" ] || cat "$D/storages.out"
    fi ;;
  run)
    printf '%s\\n' "$@" >"$D/run.args"
    [ ! -f "$D/run.sleep" ] || sleep "$(cat "$D/run.sleep")"
    [ ! -f "$D/run.out" ] || cat "$D/run.out"
    [ ! -f "$D/run.err" ] || cat "$D/run.err" >&2
    exit "$(cat "$D/run.rc" 2>/dev/null || echo 0)" ;;
  kill) echo "$*" >>"$D/kill.log" ;;
esac`,
  );
  return d;
}

const US = '\x1f';

function task(d: string, env: Record<string, string> = {}) {
  writeFileSync(
    join(root, '.env'),
    [
      `MIRUNE_RING_ROOT=${join(root, 'ring')}`,
      `MIRUNE_ARCHIVE_ROOT='${join(root, 'archive')}'`,
      'MIRUNE_UID=1001',
      'MIRUNE_GID=1002',
      'MIRUNE_BIND_PROPAGATION=rslave',
    ].join('\n'),
  );
  const r = spawnSync(testShell(), [diskTask], {
    encoding: 'utf8',
    env: {
      PATH: bin,
      MIRUNE_DEPLOY_DIR: root,
      MIRUNE_GUARD_IMAGE: 'mirune-guard:dev',
      DISK_POLL: '1',
      ...env,
    },
  });
  const sqls = readdirSync(d)
    .filter((f) => /^psql-\d+\.sql$/.test(f))
    .sort((a, b) => Number(a.slice(5, -4)) - Number(b.slice(5, -4)))
    .map((f) => ({
      sql: readFileSync(join(d, f), 'utf8'),
      args: readFileSync(join(d, f.replace('.sql', '.args')), 'utf8')
        .trim()
        .split('\n'),
    }));
  return { status: r.status, out: r.stdout, err: r.stderr, sqls };
}

/** 結果を書いたpsqlの呼び出しの変数 */
function finished(sqls: { sql: string; args: string[] }[]) {
  const last = sqls.filter((s) => s.sql.includes("status = :'st'")).at(-1);
  if (last === undefined) return null;
  const vars: Record<string, string> = {};
  for (let i = 0; i < last.args.length; i += 1) {
    if (last.args[i] === '-v') {
      const [k, ...v] = (last.args[i + 1] ?? '').split('=');
      vars[k!] = v.join('=');
    }
  }
  return vars;
}

describe('disk-task.sh', () => {
  it('queuedの行がなければ、片づけと取得のみで何もしない', () => {
    const d = fakeDocker();
    const r = task(d);
    expect(r.status, r.err).toBe(0);
    expect(r.sqls.map((s) => (s.sql.includes('disk_interrupted') ? 'stale' : 'claim'))).toEqual([
      'stale',
      'claim',
    ]);
    expect(r.sqls[0]!.args).toContain('stale=1200');
    expect(existsSync(join(d, 'run.args'))).toBe(false);
  });

  it('フォーマットの行を取得し、検証した値と.envの置き場所を特権コンテナに渡し、結果を書く', () => {
    const d = fakeDocker();
    writeFileSync(
      join(d, 'claim.out'),
      `7${US}disk-format${US}wwn:0x50014ee2abcdef01${US}archive${US}WDC WD40EFPX${US}\n`,
    );
    writeFileSync(join(d, 'storages.out'), '/srv/mirune/archive/main\n/srv/mirune/ring/disk1\n');
    const result =
      '{"kind":"disk-format","hostPath":"/x/disk1","containerPath":"/srv/mirune/archive/disk1","totalBytes":1}';
    writeFileSync(join(d, 'run.out'), `@step formatting\n@step mounting\n${result}\n`);
    const r = task(d);
    expect(r.status, r.err).toBe(0);
    const args = readFileSync(join(d, 'run.args'), 'utf8').trim().split('\n');
    expect(args.slice(0, 6)).toEqual([
      'run',
      '--rm',
      '--privileged',
      '--pid=host',
      '--network=none',
      '--label',
    ]);
    expect(args).toContain(`DISK_ARCHIVE_ROOT=${join(root, 'archive')}`);
    expect(args).toContain('DISK_UID=1001');
    expect(args).toContain('DISK_PROPAGATION=rslave');
    expect(args).toContain(`DISK_TAKEN=${join(root, 'archive')}/main ${join(root, 'ring')}/disk1 `);
    expect(args.slice(-7)).toEqual([
      'mirune-guard:dev',
      'sh',
      '/opt/mirune/disk-run.sh',
      'format',
      'wwn:0x50014ee2abcdef01',
      'archive',
      'WDC WD40EFPX',
    ]);
    expect(finished(r.sqls)).toMatchObject({ st: 'done', res: result, err: '', id: '7' });
  });

  it('特権コンテナの失敗の理由を、そのまま失敗の種類にする', () => {
    const d = fakeDocker();
    writeFileSync(
      join(d, 'claim.out'),
      `8${US}disk-mount${US}serial:zdh1${US}ring${US}${US}6d1b4c2e-2222\n`,
    );
    writeFileSync(join(d, 'run.out'), '{"failed":"disk_not_mountable","message":"状態が違う"}\n');
    writeFileSync(join(d, 'run.rc'), '1');
    const r = task(d);
    expect(finished(r.sqls)).toMatchObject({
      st: 'failed',
      res: '{"kind":"failed","reason":"disk_not_mountable"}',
      err: '状態が違う',
    });
  });

  it('入力の形が違えば、特権コンテナを起動せずにdisk_invalid', () => {
    for (const claim of [
      `9${US}disk-format${US}sdc${US}archive${US}x${US}`,
      `9${US}disk-format${US}serial:a${US}backup${US}x${US}`,
      `9${US}disk-format${US}serial:a${US}ring${US}a?b${US}`,
      `9${US}disk-mount${US}serial:a${US}ring${US}${US}../etc`,
      `9${US}disk-format${US}serial:a b${US}ring${US}x${US}`,
    ]) {
      rmSync(join(root, 'docker'), { recursive: true, force: true });
      const d = fakeDocker();
      writeFileSync(join(d, 'claim.out'), `${claim}\n`);
      const r = task(d);
      expect(finished(r.sqls), claim).toMatchObject({
        st: 'failed',
        res: '{"kind":"failed","reason":"disk_invalid"}',
      });
      expect(existsSync(join(d, 'run.args')), claim).toBe(false);
    }
  });

  it('時間の上限を過ぎたら、ラベルのコンテナを止めてtimeoutにする', () => {
    const d = fakeDocker();
    writeFileSync(join(d, 'claim.out'), `10${US}disk-list${US}${US}${US}${US}\n`);
    writeFileSync(join(d, 'run.sleep'), '5');
    const r = task(d, { DISK_LIST_TIMEOUT: '2' });
    expect(finished(r.sqls)).toMatchObject({
      st: 'failed',
      res: '{"kind":"failed","reason":"timeout"}',
    });
  });

  it('JSONでない出力で終わったら、disk_failed', () => {
    const d = fakeDocker();
    writeFileSync(join(d, 'claim.out'), `11${US}disk-list${US}${US}${US}${US}\n`);
    writeFileSync(join(d, 'run.err'), 'nsenter: cannot open\n');
    writeFileSync(join(d, 'run.rc'), '1');
    const r = task(d);
    expect(finished(r.sqls)).toMatchObject({
      st: 'failed',
      res: '{"kind":"failed","reason":"disk_failed"}',
      err: 'nsenter: cannot open',
    });
  });
});

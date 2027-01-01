import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linkRealTools, testShell } from './harness';

/*
 * deploy/lib/disks.sh の関数（docs/design/disk-wizard.md §4・§5.1）。読み込む側が定義する補助（say・warn・die・
 * run_priv・fs_path・dev_path・human_bytes）は、guard の作業と同じく最小のものをここで定義して読み込む。lsblk は作り物
 */

const here = dirname(fileURLToPath(import.meta.url));
const disks = join(here, '..', 'lib', 'disks.sh');

const HELPERS = `
say() { printf '%s\\n' "$*"; }
warn() { printf '警告：%s\\n' "$*" >&2; }
die() { printf 'エラー：%s\\n' "$*" >&2; exit 1; }
run_priv() { "$@"; }
fs_path() { printf '%s%s' "\${INSTALL_FS_ROOT-}" "$1"; }
dev_path() { printf '%s%s' "\${INSTALL_DEV_ROOT-}" "$1"; }
human_bytes() { printf '%s B' "$1"; }
`;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-disks-'));
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'fs', 'etc'), { recursive: true });
  linkRealTools(join(root, 'bin'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function fakeLsblk(lines: string[]) {
  writeFileSync(join(root, 'lsblk.out'), `${lines.join('\n')}\n`);
  const bin = join(root, 'bin', 'lsblk');
  writeFileSync(bin, `#!/bin/sh\ncat '${join(root, 'lsblk.out')}'\n`);
  chmodSync(bin, 0o755);
}

function sh(script: string) {
  const r = spawnSync(testShell(), ['-c', `${HELPERS}\n. '${disks}'\n${script}`], {
    encoding: 'utf8',
    env: { PATH: join(root, 'bin'), INSTALL_FS_ROOT: join(root, 'fs') },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

/** lsblk -P -d の1行（ない欄は空） */
function row(f: Record<string, string>): string {
  return ['NAME', 'TYPE', 'WWN', 'SERIAL', 'TRAN', 'HOTPLUG']
    .map((k) => `${k}="${f[k] ?? ''}"`)
    .join(' ');
}

describe('disk_identities', () => {
  it('WWNがあればwwn:、なければserial:を鍵にし、小文字にして前後の空白を除く', () => {
    fakeLsblk([
      row({
        NAME: 'sda',
        TYPE: 'disk',
        WWN: '0x5000C500ABCDEF01',
        SERIAL: 'ZA1234',
        TRAN: 'sata',
        HOTPLUG: '0',
      }),
      row({ NAME: 'sdb', TYPE: 'disk', SERIAL: ' WD-WX12AB34 ', TRAN: 'sata', HOTPLUG: '0' }),
      row({ NAME: 'sr0', TYPE: 'rom', SERIAL: 'CD1' }),
    ]);
    expect(sh('disk_identities').out).toBe(
      'sda|wwn:0x5000c500abcdef01|ZA1234|sata|ok\nsdb|serial:wd-wx12ab34|WD-WX12AB34|sata|ok\n',
    );
  });

  it('鍵のないディスクはno-id、同じ鍵のディスクが2台以上あればduplicate-id', () => {
    fakeLsblk([
      row({ NAME: 'vda', TYPE: 'disk' }),
      row({ NAME: 'sdc', TYPE: 'disk', SERIAL: 'SAME', TRAN: 'usb', HOTPLUG: '1' }),
      row({ NAME: 'sdd', TYPE: 'disk', SERIAL: 'same', TRAN: 'usb', HOTPLUG: '1' }),
    ]);
    expect(sh('disk_identities').out).toBe(
      'vda||||no-id\n' +
        'sdc|serial:same|SAME|usb|duplicate-id\nsdd|serial:same|same|usb|duplicate-id\n',
    );
  });

  it('接続が不明で取り外せる（HOTPLUG=1）ものはhotplug', () => {
    fakeLsblk([row({ NAME: 'sde', TYPE: 'disk', SERIAL: 'X1', HOTPLUG: '1' })]);
    expect(sh('disk_identities').out).toBe('sde|serial:x1|X1|hotplug|ok\n');
  });
});

describe('next_mountpoint', () => {
  it('置き場の親を引数で渡すと、その直下のdiskNを返す', () => {
    const base = join(root, 'archive');
    mkdirSync(join(base, 'disk1'), { recursive: true });
    writeFileSync(join(base, 'disk1', 'x'), '');
    expect(sh(`next_mountpoint '' '${base}/'`).out).toBe(`${base}/disk2`);
  });

  it('/etc/fstabにあるもの、$1にあるものは避ける', () => {
    const base = join(root, 'ring');
    writeFileSync(join(root, 'fs', 'etc', 'fstab'), `UUID=a ${base}/disk1 ext4 defaults 0 2\n`);
    expect(sh(`next_mountpoint '${base}/disk2' '${base}'`).out).toBe(`${base}/disk3`);
  });

  it('親を省略すると、INSTALL_DISK_BASEか/srv/mirune', () => {
    expect(sh(`INSTALL_DISK_BASE='${root}/srv'; next_mountpoint ''`).out).toBe(`${root}/srv/disk1`);
  });
});

describe('add_fstab_and_mount の印', () => {
  it('DISK_FSTAB_MARKがあれば、その注釈を/etc/fstabに書く', () => {
    const bin = join(root, 'bin');
    for (const name of ['mount', 'systemctl', 'findmnt']) {
      writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n');
      chmodSync(join(bin, name), 0o755);
    }
    const real = spawnSync('sh', ['-c', 'command -v install'], { encoding: 'utf8' }).stdout.trim();
    symlinkSync(real, join(bin, 'install'));
    writeFileSync(join(root, 'fs', 'etc', 'fstab'), 'UUID=root / ext4 defaults 0 1\n');
    const mp = join(root, 'archive', 'disk1');
    const r = sh(
      `DISK_FSTAB_MARK=$FSTAB_MARK_WIZARD; add_fstab_and_mount /dev/sdc1 u-1 ext4 '${mp}'; cat "$(fs_path /etc/fstab)"`,
    );
    expect(r.err).toBe('');
    expect(r.status).toBe(0);
    expect(r.out).toContain(
      `# Miruneの画面から追加しました（docs/design/disk-wizard.md）\nUUID=u-1 ${mp} ext4 defaults,nofail,noatime 0 2\n`,
    );
  });
});

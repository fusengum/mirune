import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { envValue, standard, type Machine } from './harness';

/*
 * インストーラー（install.sh）の流れ：録画用のディスクの用意（docs/design/installer.md §16）。
 * lsblk・wipefs・sfdisk・partprobe・udevadm・mkfs.ext4・blkid・mount・umount・findmntは作り物（harness.ts）。
 * /etc/fstab はfsroot/ の下、マウント先はsrv/mirune/ の下（INSTALL_DISK_BASE）。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

const TB4 = '4000787030016';
const UUID_D = '6d1b4c2e-1111-4a2b-9c3d-000000000001';
const UUID_F = '6d1b4c2e-2222-4a2b-9c3d-000000000002';

/** lsblk -P の1行（ない欄は空） */
function row(f: Record<string, string>): string {
  const keys = ['NAME', 'PKNAME', 'TYPE', 'ROTA', 'RO', 'RM', 'SIZE', 'MOUNTPOINT', 'MODEL'];
  const more = ['FSTYPE', 'UUID', 'PTTYPE', 'LABEL', 'PARTUUID', 'PARTLABEL'];
  return [...keys, ...more].map((k) => `${k}="${f[k] ?? ''}"`).join(' ');
}

const ROOT_DISK = [
  row({ NAME: 'sda', TYPE: 'disk', ROTA: '0', RO: '0', RM: '0', SIZE: '68719476736', PTTYPE: 'gpt' }),
  row({ NAME: 'sda1', PKNAME: 'sda', TYPE: 'part', ROTA: '0', SIZE: '1073741824', MOUNTPOINT: '/boot/efi', FSTYPE: 'vfat' }),
  row({ NAME: 'sda2', PKNAME: 'sda', TYPE: 'part', ROTA: '0', SIZE: '67645734912', MOUNTPOINT: '/', FSTYPE: 'ext4', UUID: 'root-uuid' }),
]; // prettier-ignore

/** 何も入っていないHDD（sdc） */
const BLANK = row({
  NAME: 'sdc',
  TYPE: 'disk',
  ROTA: '1',
  RO: '0',
  RM: '0',
  SIZE: TB4,
  MODEL: 'ST4000VN008',
});
/** フォーマット済みでマウントしていないHDD（sdd1、ext4） */
const FORMATTED = [
  row({ NAME: 'sdd', TYPE: 'disk', ROTA: '1', RO: '0', RM: '0', SIZE: TB4, MODEL: 'WDC WD40EFRX', PTTYPE: 'gpt' }),
  row({ NAME: 'sdd1', PKNAME: 'sdd', TYPE: 'part', ROTA: '1', SIZE: TB4, FSTYPE: 'ext4', UUID: UUID_D }),
]; // prettier-ignore

/** ルートのディスクのほかに、与えたディスクだけがある機械（録画用のディスクはまだマウントしていない） */
function machine(lines: string[]): Machine {
  const mm = standard();
  mm.put('lsblk.out', [...ROOT_DISK, ...lines, ''].join('\n'));
  mm.put('mounts', '/ 1 41943040\n');
  writeFileSync(join(mm.dev, 'dev', 'sdc'), '');
  return mm;
}

const fstabPath = () => join(m.fsroot, 'etc', 'fstab');
const fstab = () => readFileSync(fstabPath(), 'utf8');
const base = () => join(m.root, 'srv', 'mirune');
const ORIGINAL_FSTAB = 'UUID=root-uuid / ext4 defaults 0 1\n/swap.img none swap sw 0 0\n';

function putFstab(text = ORIGINAL_FSTAB) {
  mkdirSync(join(m.fsroot, 'etc'), { recursive: true });
  writeFileSync(fstabPath(), text);
}

/** 置き場所の質問のほかは、すべて答えを渡す（置き場所の既定は、用意したディスクを指すかを見る） */
function sets(extra: Record<string, string> = {}): string[] {
  const all: Record<string, string> = {
    RUN_USER: 'tester',
    DATA_DIR: m.data,
    DB_DIR: m.data,
    WORK_ROOT: `${m.data}/work`,
    HLS_ROOT: `${m.data}/hls`,
    GPU: 'nvidia',
    LOCAL_TUNERS: 'yes',
    CARD_READER: 'yes',
    WORKER_NAME: 'recording-server',
    LAN_ACCESS: 'yes',
    HTTP_PORT: '8730',
    TAILSCALE_SERVE: 'no',
    GPU_SMOKE_TEST: 'yes',
    ...extra,
  };
  return Object.entries(all).flatMap(([k, v]) => ['--set', `${k}=${v}`]);
}

const touched = (mm: Machine) =>
  mm.called(/^(sudo |mount |umount |sfdisk |mkfs|wipefs |partprobe |install -m 0644 .*fstab)/);

describe('ディスクの見分け', () => {
  it('使える・空・使用できないを分け、OSのディスク、LVM、小さいもの、取り外せるもの、読み取り専用は出さない', () => {
    m = machine([
      BLANK,
      ...FORMATTED,
      row({ NAME: 'sde', TYPE: 'disk', ROTA: '1', SIZE: TB4, MODEL: 'NTFSDISK', PTTYPE: 'gpt' }),
      row({ NAME: 'sde1', PKNAME: 'sde', TYPE: 'part', SIZE: TB4, FSTYPE: 'ntfs', UUID: 'ntfs-1' }),
      row({ NAME: 'sdf', TYPE: 'disk', ROTA: '1', SIZE: TB4, MODEL: 'INFSTAB', PTTYPE: 'gpt' }),
      row({ NAME: 'sdf1', PKNAME: 'sdf', TYPE: 'part', SIZE: TB4, FSTYPE: 'ext4', UUID: UUID_F }),
      row({
        NAME: 'sdg',
        TYPE: 'disk',
        ROTA: '1',
        SIZE: TB4,
        MODEL: 'LVMDISK',
        FSTYPE: 'LVM2_member',
      }),
      row({ NAME: 'sdh', TYPE: 'disk', ROTA: '1', SIZE: '16008609792', MODEL: 'SMALLDISK' }),
      row({ NAME: 'sdi', TYPE: 'disk', ROTA: '1', RM: '1', SIZE: TB4, MODEL: 'USBSTICK' }),
      row({ NAME: 'sdj', TYPE: 'disk', ROTA: '1', RO: '1', SIZE: TB4, MODEL: 'READONLY' }),
      row({ NAME: 'sdk', TYPE: 'disk', ROTA: '1', SIZE: TB4, MODEL: 'SWAPDISK', PTTYPE: 'gpt' }),
      row({
        NAME: 'sdk1',
        PKNAME: 'sdk',
        TYPE: 'part',
        SIZE: TB4,
        FSTYPE: 'swap',
        MOUNTPOINT: '[SWAP]',
      }),
      row({ NAME: 'sdl', TYPE: 'disk', ROTA: '1', SIZE: TB4, MODEL: 'MDDISK', PTTYPE: 'gpt' }),
      row({
        NAME: 'md0',
        PKNAME: 'sdl',
        TYPE: 'raid1',
        SIZE: TB4,
        FSTYPE: 'ext4',
        UUID: 'md-uuid',
      }),
      row({ NAME: 'sdm', TYPE: 'disk', ROTA: '1', SIZE: TB4, MODEL: 'GPTONLY', PTTYPE: 'gpt' }),
      row({ NAME: 'vdb', TYPE: 'disk', ROTA: '1', SIZE: '107374182400', MODEL: '' }),
    ]);
    putFstab(`${ORIGINAL_FSTAB}UUID=${UUID_F} /srv/old ext4 defaults,nofail 0 2\n`);
    // 対話の一覧（--dry-runで、どの質問にもnoと答える）
    const r = m.run(['--dry-run', ...sets()], 'n\nn\nn\n\n\n\n');
    expect(r.out).toContain('使用できる     /dev/sdd1（ext4）、容量3.6 TB、WDC WD40EFRX、HDD');
    expect(r.out).toContain('空          /dev/sdc、容量3.6 TB、ST4000VN008、HDD');
    expect(r.out).toContain(
      '空          /dev/vdb、容量100 GB、仮想ディスク（HDDかSSDか判別できません。録画には、HDDの上に作成した仮想ディスクを使用してください）',
    );
    expect(r.out).toContain(
      '使用できません /dev/sde1（ntfs）、容量3.6 TB、NTFSDISK、HDD：ntfs（Linuxの所有者と権限を持てない',
    );
    expect(r.out).toContain(
      '使用できません /dev/sdf1（ext4）、容量3.6 TB、INFSTAB、HDD：/etc/fstab に記述されています',
    );
    expect(r.out).toContain(
      '使用できません /dev/sdm、容量3.6 TB、GPTONLY、HDD：パーティションの表のみがあります',
    );
    for (const hidden of [
      'sda',
      'LVMDISK',
      'SMALLDISK',
      'USBSTICK',
      'READONLY',
      'SWAPDISK',
      'MDDISK',
    ]) {
      expect(r.out, hidden).not.toContain(hidden === 'sda' ? '/dev/sda' : hidden);
    }
    expect(touched(m)).toBe(false);
  });

  it('/etc/fstab にLABEL=やPARTUUID=で書かれたディスクも、「fstabに書かれています」とし、録画に使用できるディスクに出さない', () => {
    m = machine([
      row({ NAME: 'sde', TYPE: 'disk', ROTA: '1', RO: '0', RM: '0', SIZE: TB4, MODEL: 'BYLABEL', PTTYPE: 'gpt' }),
      row({ NAME: 'sde1', PKNAME: 'sde', TYPE: 'part', ROTA: '1', SIZE: TB4, FSTYPE: 'ext4', UUID: UUID_F, LABEL: 'recdisk', PARTUUID: 'p-1' }),
    ]); // prettier-ignore
    putFstab(`${ORIGINAL_FSTAB}LABEL=recdisk /srv/old ext4 defaults,nofail 0 2\n`);
    const r = m.run(['--dry-run', '--yes', ...sets({ MOUNT_DISKS: 'none' })]);
    expect(r.out).toContain(
      '使用できません /dev/sde1（ext4）、容量3.6 TB、BYLABEL、HDD：/etc/fstab に記述されています',
    );
    expect(r.out).not.toContain('使用できる     /dev/sde1');
    putFstab(`${ORIGINAL_FSTAB}PARTUUID=p-1 /srv/old ext4 defaults,nofail 0 2\n`);
    expect(m.run(['--dry-run', '--yes', ...sets({ MOUNT_DISKS: 'none' })]).out).toContain(
      '/dev/sde1（ext4）、容量3.6 TB、BYLABEL、HDD：/etc/fstab に記述されています',
    );
  });

  it('--checkは候補を情報で出すのみで、何もしない。録画用のディスクがなくても、準備できれば警告にしない', () => {
    m = machine([BLANK, ...FORMATTED]);
    const r = m.run(['--check']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('録画に使用できるディスク：/dev/sdd1（ext4）');
    expect(r.out).toContain('未使用のディスク：/dev/sdc');
    expect(r.out).toContain('上記のディスクは、インストールの途中で録画用に準備できます');
    expect(r.out).not.toContain('ルート以外のディスクがマウントされていません');
    expect(touched(m)).toBe(false);
    expect(existsSync(fstabPath())).toBe(false);
  });
  it('Dockerがない--dry-runでも、ディスクの扱いを示す（何もしない）', () => {
    m = standard({ docker: false, nvidia: false });
    m.put('lsblk.out', [...ROOT_DISK, BLANK, ...FORMATTED, ''].join('\n'));
    m.put('mounts', '/ 1 41943040\n');
    const r = m.run(['--dry-run', '--yes', ...sets({ MOUNT_DISKS: 'sdd1', FORMAT_DISKS: 'sdc' })]);
    expect(r.out).toContain('sudo apt-get install -y docker-ce');
    expect(r.out).toContain(`/dev/sdd1 を ${base()}/disk1 にマウントします`);
    expect(r.out).toContain(`/dev/sdc をフォーマットして ${base()}/disk2 にマウントします`);
    expect(touched(m)).toBe(false);
    expect(m.called(/^apt-get/)).toBe(false);
  });
});

describe('フォーマット済みのディスクをマウントする', () => {
  it('--set MOUNT_DISKSで、/etc/fstabに印つきの行を追加してマウントし、置き場所の既定に使用する', () => {
    m = machine([...FORMATTED]);
    putFstab();
    const r = m.run(['--yes', ...sets({ MOUNT_DISKS: 'sdd1' })]);
    expect([0, 2]).toContain(r.status);
    const mp = `${base()}/disk1`;
    expect(fstab()).toBe(
      `${ORIGINAL_FSTAB}# Miruneのインストーラーが足しました（docs/design/installer.md §16）\nUUID=${UUID_D} ${mp} ext4 defaults,nofail,noatime 0 2\n`,
    );
    expect(readFileSync(join(m.fsroot, 'etc', 'fstab.mirune.bak'), 'utf8')).toBe(ORIGINAL_FSTAB);
    expect(m.called(new RegExp(`^findmnt --verify --tab-file `))).toBe(true);
    expect(m.called(new RegExp(`^mount ${mp}$`))).toBe(true);
    // /etc/fstabを書いたあと、マウントの前にdaemon-reloadして、systemdに変わりを知らせる（古いmountの単位を残さない）
    const order = m.calls();
    const unit = order.findIndex((l) => l.endsWith('mirune-storage-watch.service'));
    const reload = order.findIndex((l) => l.startsWith('systemctl daemon-reload'));
    const mountAt = order.findIndex((l) => l.startsWith('mount '));
    expect(reload).toBeGreaterThanOrEqual(0);
    expect(reload).toBeLessThan(mountAt);
    expect(mountAt).toBeLessThan(unit);
    // 中身は消さない
    expect(m.called(/^(sfdisk|mkfs|wipefs)/)).toBe(false);
    expect(envValue(m, 'MIRUNE_RING_ROOT')).toBe(`${mp}/mirune/ring`);
    expect(envValue(m, 'MIRUNE_ARCHIVE_ROOT')).toBe(`${mp}/mirune/archive`);
    expect(envValue(m, 'MIRUNE_BACKUP_ROOT')).toBe(`${mp}/mirune/backup`);
  });

  it('対話では、ほかに録画用のディスクがなければ既定でyes。xfsはnoatimeとfsckを付けない', () => {
    m = machine([
      row({ NAME: 'sdd', TYPE: 'disk', ROTA: '1', SIZE: TB4, MODEL: 'XFSDISK', PTTYPE: 'gpt' }),
      row({ NAME: 'sdd1', PKNAME: 'sdd', TYPE: 'part', SIZE: TB4, FSTYPE: 'xfs', UUID: UUID_D }),
    ]);
    // ディスクの質問（既定）、置き場所の3つ（既定）、ディスクの見張り、最後の確認
    const r = m.run(sets(), '\n\n\n\n\n\n');
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(
      '/dev/sdd1（xfs）、容量3.6 TB、XFSDISK、HDD を録画に使用しますか？（中身は削除せずにマウントします。yes / no） [Y/n]',
    );
    expect(fstab()).toContain(`UUID=${UUID_D} ${base()}/disk1 xfs defaults,nofail 0 0`);
    expect(envValue(m, 'MIRUNE_RING_ROOT')).toBe(`${base()}/disk1/mirune/ring`);
  });

  it('ほかに録画用のディスクがあれば、対話の既定はno', () => {
    m = machine([...FORMATTED]);
    m.put('mounts', `/ 1 41943040\n${m.hdd} 2 2900000000\n`);
    m.put(
      'lsblk.out',
      [
        ...ROOT_DISK,
        ...FORMATTED,
        row({ NAME: 'sdb', TYPE: 'disk', ROTA: '1', SIZE: TB4, PTTYPE: 'gpt' }),
        row({
          NAME: 'sdb1',
          PKNAME: 'sdb',
          TYPE: 'part',
          ROTA: '1',
          SIZE: TB4,
          MOUNTPOINT: m.hdd,
          FSTYPE: 'ext4',
        }),
        '',
      ].join('\n'),
    );
    const r = m.run(['--dry-run', ...sets()], '\n\n\n\n');
    expect(r.out).toContain(
      'を録画に使用しますか？（中身は削除せずにマウントします。yes / no） [y/N]',
    );
    expect(r.out).not.toContain('disk1 にマウントします');
  });

  it('--yesのみではマウントしない。候補にないデバイスを指定したら、何もせずに停止する', () => {
    m = machine([...FORMATTED]);
    let r = m.run(['--yes', '--dry-run', ...sets()]);
    expect(r.out).toContain(
      '--yesのため、ディスクはマウントしません。使用するときは --set MOUNT_DISKS=デバイス名',
    );
    r = m.run(['--yes', ...sets({ MOUNT_DISKS: 'sdx1' })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      'MOUNT_DISKSのデバイス（sdx1）は、録画に使用できるフォーマット済みのディスクではありません（候補：sdd1）',
    );
    expect(touched(m)).toBe(false);
  });

  it('マウント先は、/etc/fstabにある場所と、空でないディレクトリを避ける', () => {
    m = machine([...FORMATTED]);
    putFstab(
      `${ORIGINAL_FSTAB}UUID=other ${join(m.root, 'srv', 'mirune', 'disk1')} ext4 defaults,nofail 0 2\n`,
    );
    mkdirSync(join(base(), 'disk2'), { recursive: true });
    writeFileSync(join(base(), 'disk2', 'keep.txt'), 'x');
    m.run(['--yes', ...sets({ MOUNT_DISKS: 'sdd1' })]);
    expect(fstab()).toContain(`UUID=${UUID_D} ${base()}/disk3 ext4`);
  });

  it('追加する行の確認に通らなければ、/etc/fstabを変更せずに停止する', () => {
    m = machine([...FORMATTED]);
    putFstab();
    m.put('fail-fstab-verify', '');
    const r = m.run(['--yes', ...sets({ MOUNT_DISKS: 'sdd1' })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('の確認に通りませんでした。/etc/fstab は変更していません');
    expect(fstab()).toBe(ORIGINAL_FSTAB);
    expect(m.called(/^mount /)).toBe(false);
  });

  it('マウントに失敗したら、/etc/fstabを元に戻して停止する', () => {
    m = machine([...FORMATTED]);
    putFstab();
    m.put('fail-mount', '');
    const r = m.run(['--yes', ...sets({ MOUNT_DISKS: 'sdd1' })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('マウントできませんでした。/etc/fstab は元の内容に復元しました');
    expect(fstab()).toBe(ORIGINAL_FSTAB);
  });

  it('--dry-runは、マウントする場所と追加する行を示すのみで、何もしない', () => {
    m = machine([...FORMATTED]);
    const r = m.run(['--dry-run', '--yes', ...sets({ MOUNT_DISKS: 'sdd1' })]);
    expect(r.out).toContain(
      `/dev/sdd1 を ${base()}/disk1 にマウントします（/etc/fstab に UUID=${UUID_D} ${base()}/disk1 ext4 defaults,nofail,noatime 0 2 を追加します。--dry-runのため、していません）`,
    );
    expect(touched(m)).toBe(false);
    expect(existsSync(fstabPath())).toBe(false);
  });

  it('インストール済みの環境では、ディスクのことは聞かない', () => {
    m = machine([...FORMATTED]);
    m.run(['--yes', ...sets({ MOUNT_DISKS: 'sdd1' })]);
    m.put('calls.log', '');
    const r = m.run(['--yes', ...sets()]);
    expect(r.out).not.toContain('録画用のディスクの候補です');
    expect(fstab().match(/Miruneのインストーラーが足しました/g)?.length).toBe(1);
  });
});

describe('何も入っていないディスクをフォーマットする', () => {
  it('対話では、デバイス名を打ち込んで一致したときのみ、GPTのパーティションを1つ切ってext4にし、マウントする', () => {
    m = machine([BLANK]);
    putFstab();
    m.put('blkid-sdc1', `${UUID_D}\n`);
    const r = m.run(sets(), 'y\nsdc\n\n\n\n\n\n');
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(
      '/dev/sdc、容量3.6 TB、ST4000VN008、HDD をext4にフォーマットして、録画に使用しますか？（中身はすべて削除されます。yes / no） [y/N]',
    );
    expect(r.out).toContain('確認のため、デバイス名（sdc）をそのまま入力してください');
    const calls = m.calls();
    const at = (re: RegExp) => calls.findIndex((l) => re.test(l));
    expect(at(/^wipefs -n -i -O TYPE \/dev\/sdc$/)).toBeGreaterThanOrEqual(0);
    expect(at(/^sfdisk --quiet \/dev\/sdc$/)).toBeGreaterThan(at(/^wipefs/));
    expect(readFileSync(join(m.fake, 'sfdisk.in'), 'utf8')).toBe('label: gpt\n,,L\n');
    expect(at(/^mkfs\.ext4 -q -L mirune-disk1 -m 0 \/dev\/sdc1$/)).toBeGreaterThan(at(/^sfdisk/));
    expect(at(/^blkid -p -s UUID -o value \/dev\/sdc1$/)).toBeGreaterThan(at(/^mkfs/));
    expect(fstab()).toContain(`UUID=${UUID_D} ${base()}/disk1 ext4 defaults,nofail,noatime 0 2`);
    expect(at(new RegExp(`^mount ${base()}/disk1$`))).toBeGreaterThan(at(/^blkid/));
    expect(envValue(m, 'MIRUNE_RING_ROOT')).toBe(`${base()}/disk1/mirune/ring`);
  });

  it('打ち込んだ名前が違えば、フォーマットしない', () => {
    m = machine([BLANK]);
    const r = m.run(['--dry-run', ...sets()], 'y\nsdd\n\n\n\n');
    expect(r.out).toContain('入力（sdd）がsdcと一致しないため、フォーマットしません');
    expect(r.out).not.toContain('をフォーマットして');
    expect(touched(m)).toBe(false);
  });

  it('--yesのみではフォーマットしない。FORMAT_DISKSで明示したときのみ行う', () => {
    m = machine([BLANK]);
    let r = m.run(['--yes', ...sets()]);
    expect(r.out).toContain('--yesのみでは、ディスクをフォーマットしません');
    expect(m.called(/^(sfdisk|mkfs|wipefs)/)).toBe(false);
    m.cleanup();

    m = machine([BLANK]);
    r = m.run(['--yes', ...sets({ FORMAT_DISKS: 'sdc' })]);
    expect([0, 2]).toContain(r.status);
    expect(m.called(/^mkfs\.ext4 -q -L mirune-disk1 -m 0 \/dev\/sdc1$/)).toBe(true);
    expect(r.out).not.toContain('確認のため、デバイス名');
  });

  it('FORMAT_DISKSが空のディスクに当たらなければ、何もせずに停止する', () => {
    m = machine([BLANK, ...FORMATTED]);
    const r = m.run(['--yes', ...sets({ FORMAT_DISKS: 'sdd' })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      'FORMAT_DISKSのデバイス（sdd）は、未使用のディスクではありません（候補：sdc）',
    );
    expect(touched(m)).toBe(false);
  });

  it('フォーマットの直前に署名が見つかれば、何もせずに停止する', () => {
    m = machine([BLANK]);
    m.put('wipefs-sdc', 'gpt\nPMBR\n');
    const r = m.run(['--yes', ...sets({ FORMAT_DISKS: 'sdc' })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('ファイルシステムかパーティションの印が見つかりました（gpt PMBR');
    expect(m.called(/^(sfdisk|mkfs)/)).toBe(false);
    expect(existsSync(fstabPath())).toBe(false);
  });

  it('フォーマットの途中で失敗したら、切ったパーティションの表を削除して、何も入っていないディスクに戻す', () => {
    m = machine([BLANK]);
    m.put('fail-mkfs', '');
    const r = m.run(['--yes', ...sets({ FORMAT_DISKS: 'sdc' })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      'をフォーマットできませんでした。パーティションを作成する前の、未使用の状態に戻しました',
    );
    const calls = m.calls();
    const mkfs = calls.findIndex((l) => l.startsWith('mkfs.ext4'));
    expect(calls.findIndex((l) => l === 'wipefs -a /dev/sdc')).toBeGreaterThan(mkfs);
    expect(existsSync(fstabPath())).toBe(false);
  });

  it('マウントのあとで停止して実行し直しても、準備したディスクを置き場所の既定に使用する', () => {
    m = machine([]);
    const mp = `${base()}/disk1`;
    mkdirSync(join(m.deploy, '.install-state'), { recursive: true });
    writeFileSync(join(m.deploy, '.install-state', 'prepared-mounts'), `${mp}\n`);
    mkdirSync(join(m.proc, 'proc', 'self'), { recursive: true });
    writeFileSync(join(m.proc, 'proc', 'self', 'mounts'), `/dev/sdd1 ${mp} ext4 rw 0 0\n`);
    m.put('mounts', `/ 1 41943040\n${mp} 2 2900000000\n`);
    mkdirSync(mp, { recursive: true });
    const r = m.run(['--dry-run', '--yes', ...sets()]);
    expect(r.out).toContain(
      `前の実行で準備した録画用のディスク（${mp}）を、置き場所の既定に使用します`,
    );
    expect(r.out).toContain(`全録の録画            ${mp}/mirune/ring`);
  });

  it('デバイスが見つからなければ、何もせずに停止する', () => {
    m = machine([BLANK]);
    m.put('lsblk.out', [...ROOT_DISK, BLANK, ''].join('\n'));
    // lsblkには出るが、/dev/sdc がない（抜かれた）
    const r = m.run(['--yes', ...sets({ FORMAT_DISKS: 'sdc' })], '', {
      INSTALL_DEV_ROOT: join(m.root, 'nodev'),
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain('/dev/sdc が見つかりません。何もせずに停止します');
    expect(m.called(/^(sfdisk|mkfs|wipefs)/)).toBe(false);
  });

  it('--dry-runは、フォーマットのコマンドを示すのみで、何もしない', () => {
    m = machine([BLANK]);
    const r = m.run(['--dry-run', '--yes', ...sets({ FORMAT_DISKS: 'sdc' })]);
    expect(r.out).toContain(`/dev/sdc をフォーマットして ${base()}/disk1 にマウントします`);
    expect(touched(m)).toBe(false);
  });
});

describe('アンインストーラー', () => {
  it('インストーラーが追加した行を、マウントを外してから/etc/fstabから削除する。ほかの行とディスクの中身は残す', () => {
    m = machine([...FORMATTED]);
    putFstab();
    m.run(['--yes', ...sets({ MOUNT_DISKS: 'sdd1' })]);
    const mp = `${base()}/disk1`;
    let r = m.uninstall(['--dry-run']);
    expect(r.out).toContain(`インストーラーが/etc/fstabに追加した、録画用のディスクの行（${mp}）`);
    r = m.uninstall(['--yes', '--with', 'fstab']);
    expect([0, 2]).toContain(r.status);
    expect(m.called(new RegExp(`^umount ${mp}$`))).toBe(true);
    expect(fstab()).toBe(ORIGINAL_FSTAB);
    expect(m.called(/^(mkfs|wipefs|sfdisk)/)).toBe(false);
  });

  it('空のマウント先は削除し、入れ修正すると同じ場所（disk1）を使用する', () => {
    m = machine([...FORMATTED]);
    putFstab();
    m.run(['--yes', ...sets({ MOUNT_DISKS: 'sdd1' })]);
    const mp = `${base()}/disk1`;
    // 本物では、マウントを外すとマウント先は空になる（作り物のmountは場所を替えないので、中を消しておく）
    rmSync(mp, { recursive: true, force: true });
    mkdirSync(mp);
    const r = m.uninstall(['--yes', '--with', 'fstab']);
    expect(r.out).toContain(`空のマウント先 ${mp} を削除しました`);
    expect(existsSync(mp)).toBe(false);
    expect(existsSync(base())).toBe(false);

    // 入れ直す（設定ファイルなどは消えている）
    m.put('calls.log', '');
    m.put('mounts', '/ 1 41943040\n');
    m.run(['--yes', ...sets({ MOUNT_DISKS: 'sdd1' })]);
    expect(fstab()).toContain(`UUID=${UUID_D} ${mp} ext4`);
  });

  it('空でないマウント先（ディスクが外れている間に書かれたもの）は残して知らせる', () => {
    m = machine([...FORMATTED]);
    putFstab();
    m.run(['--yes', ...sets({ MOUNT_DISKS: 'sdd1' })]);
    const mp = `${base()}/disk1`;
    writeFileSync(join(mp, 'written-while-unmounted'), 'x');
    const r = m.uninstall(['--yes', '--with', 'fstab']);
    expect(r.out).toContain(`${mp} は空でないため残しました`);
    expect(existsSync(join(mp, 'written-while-unmounted'))).toBe(true);
  });

  it('マウントを外せなければ、行を残す', () => {
    m = machine([...FORMATTED]);
    putFstab();
    m.run(['--yes', ...sets({ MOUNT_DISKS: 'sdd1' })]);
    m.put('fail-umount', '');
    const r = m.uninstall(['--yes', '--with', 'fstab']);
    expect(r.status).toBe(2);
    expect(r.out).toContain('のマウントを解除できませんでした');
    expect(fstab()).toContain('Miruneのインストーラーが足しました');
  });
});

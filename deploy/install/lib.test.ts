import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linkRealTools, tailscaleStatus, testShell } from './harness';

/*
 * lib.shの関数。shで読み込んで1つずつ呼ぶ（lsblkとssは作り物）。PATHは作り物と本物の基本の道具だけの
 * 置き場にして、手元やCIの入れ物に入っているlsblk・ssを拾わない
 */

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, 'lib.sh');

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mirune-installlib-'));
  mkdirSync(join(root, 'bin'));
  linkRealTools(join(root, 'bin'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function fakeCommand(name: string, output: string) {
  const bin = join(root, 'bin');
  writeFileSync(join(root, `${name}.out`), output);
  writeFileSync(join(bin, name), `#!/bin/sh\ncat '${join(root, `${name}.out`)}'\n`);
  chmodSync(join(bin, name), 0o755);
}

function sh(script: string, env: Record<string, string> = {}) {
  const r = spawnSync(testShell(), ['-c', `. '${lib}'\n${script}`], {
    encoding: 'utf8',
    env: { PATH: join(root, 'bin'), ...env },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

describe('小さな道具', () => {
  it('version_geは数字をドットで区切ったバージョンを比べる', () => {
    const ge = (a: string, b: string) => sh(`version_ge '${a}' '${b}'`).status === 0;
    expect(ge('29.1.0', '24')).toBe(true);
    expect(ge('24.0.7', '24')).toBe(true);
    expect(ge('23.0.6', '24')).toBe(false);
    expect(ge('2.20.2', '2.20')).toBe(true);
    expect(ge('v2.19.9', '2.20')).toBe(false);
    expect(ge('5.6.1', '2.20')).toBe(true);
    expect(ge('2.100.0', '2.20')).toBe(true);
  });

  it('valid_pathは絶対パスで、安全な文字のみのとき成功する', () => {
    const ok = (p: string) => sh(`valid_path '${p}'`).status === 0;
    expect(ok('/srv/hdd/mirune/ring')).toBe(true);
    expect(ok('/var/lib/mirune-db_1.0')).toBe(true);
    expect(ok('relative/path')).toBe(false);
    expect(ok('/with space')).toBe(false);
    expect(ok('/with$dollar')).toBe(false);
    expect(ok('/with#hash')).toBe(false);
    expect(ok('')).toBe(false);
  });

  it('human_bytesは桁に合わせて単位を選ぶ', () => {
    const h = (b: number) => sh(`human_bytes ${b}`).out;
    expect(h(512)).toBe('512 B');
    expect(h(64 * 1024 ** 3)).toBe('64.0 GB');
    expect(h(3_000_592_982_016)).toBe('2.7 TB');
    expect(h(500 * 1024 ** 3)).toBe('500 GB');
  });

  it('kv_getは最後に出てくる値を返す。値の記号はそのまま', () => {
    const r = sh(`kv_get 'A=1
B=x&y/z
A=2' A; kv_get 'B=x&y/z' B`);
    expect(r.out).toBe('2\nx&y/z\n');
  });

  it('norm_yesno', () => {
    const n = (v: string) => sh(`norm_yesno '${v}'`);
    expect(n('Y').out).toBe('yes');
    expect(n('yes').out).toBe('yes');
    expect(n('no').out).toBe('no');
    expect(n('0').out).toBe('no');
    expect(n('maybe').status).not.toBe(0);
  });

  it('validate_answerは種類ごとに確認する', () => {
    const v = (kind: string, value: string) =>
      sh(`validate_answer '${kind}' '${value}' && printf '%s' "$ANSWER"`);
    expect(v('choice:nvidia/intel/none', 'intel').out).toBe('intel');
    expect(v('choice:nvidia/intel/none', 'amd').status).not.toBe(0);
    expect(v('name', 'recording-server').out).toBe('recording-server');
    expect(v('name', 'bad name').status).not.toBe(0);
    expect(v('yesno', 'y').out).toBe('yes');
    expect(v('path', '/srv/x').out).toBe('/srv/x');
  });
});

describe('ディスクの見分け', () => {
  const run = (lsblk: string) => {
    fakeCommand('lsblk', lsblk);
    return sh('disk_table').out.trim().split('\n');
  };

  it('ROTAでSSDとHDDを分け、/boot・スワップ・ループデバイスは除く', () => {
    const rows = run(
      [
        'NAME="sda" PKNAME="" TYPE="disk" ROTA="0" SIZE="512110190592" MOUNTPOINT="" MODEL="Samsung SSD 860"',
        'NAME="sda1" PKNAME="sda" TYPE="part" ROTA="0" SIZE="536870912" MOUNTPOINT="/boot/efi" MODEL=""',
        'NAME="sda2" PKNAME="sda" TYPE="part" ROTA="0" SIZE="511000000000" MOUNTPOINT="/" MODEL=""',
        'NAME="sda3" PKNAME="sda" TYPE="part" ROTA="0" SIZE="8589934592" MOUNTPOINT="[SWAP]" MODEL=""',
        'NAME="sdb" PKNAME="" TYPE="disk" ROTA="1" SIZE="4000787030016" MOUNTPOINT="" MODEL="WDC WD40EFRX"',
        'NAME="sdb1" PKNAME="sdb" TYPE="part" ROTA="1" SIZE="4000787030016" MOUNTPOINT="/srv/hdd" MODEL=""',
        'NAME="loop0" PKNAME="" TYPE="loop" ROTA="0" SIZE="65536" MOUNTPOINT="/snap/core/1" MODEL=""',
        '',
      ].join('\n'),
    );
    expect(rows).toEqual(['/|ssd|511000000000|sda2', '/srv/hdd|hdd|4000787030016|sdb1']);
  });

  it('LVMは親のディスクをたどって仮想かどうかを判断する', () => {
    const rows = run(
      [
        'NAME="vda" PKNAME="" TYPE="disk" ROTA="1" SIZE="1000" MOUNTPOINT="" MODEL=""',
        'NAME="vda3" PKNAME="vda" TYPE="part" ROTA="1" SIZE="1000" MOUNTPOINT="" MODEL=""',
        'NAME="ubuntu--vg-ubuntu--lv" PKNAME="vda3" TYPE="lvm" ROTA="1" SIZE="1000" MOUNTPOINT="/" MODEL=""',
        'NAME="vdb" PKNAME="" TYPE="disk" ROTA="0" SIZE="2000" MOUNTPOINT="/data" MODEL=""',
        'NAME="sdc" PKNAME="" TYPE="disk" ROTA="1" SIZE="3000" MOUNTPOINT="/vmware" MODEL="VMware Virtual disk"',
        '',
      ].join('\n'),
    );
    // 仮想ディスクのROTA=1は「不明」。ROTA=0は仮想側がSSDと明示したものなのでssd
    expect(rows).toEqual([
      '/|unknown|1000|ubuntu--vg-ubuntu--lv',
      '/data|ssd|2000|vdb',
      '/vmware|unknown|3000|sdc',
    ]);
  });

  it('lsblkがなければ空', () => {
    expect(sh('disk_table').out).toBe('');
  });
});

describe('ポートの検出', () => {
  const listener = (ss: string, port: number, bind = '') => {
    fakeCommand('ss', ss);
    return sh(`port_listener ${port} ${bind}`);
  };

  it('0.0.0.0で待ち受けるとき（画面）は、どのIPv4のアドレスと、すべてのアドレスの待ち受けとも取り合う。プロセス名を返す', () => {
    const r = listener('LISTEN 0 4096 0.0.0.0:8730 0.0.0.0:* users:(("nginx",pid=1,fd=6))\n', 8730);
    expect(r.status).toBe(0);
    expect(r.out).toBe('nginx');
    expect(listener('LISTEN 0 128 *:40772 *:*\n', 40772).out).toBe('別のプログラム');
    expect(listener('LISTEN 0 128 [::]:40773 [::]:*\n', 40773).status).toBe(0);
    expect(listener('LISTEN 0 128 127.0.0.1:8730 0.0.0.0:*\n', 8730).status).toBe(0);
    expect(listener('LISTEN 0 128 192.0.2.10:8730 0.0.0.0:*\n', 8730).status).toBe(0);
    expect(listener('LISTEN 0 128 100.64.0.1:8730 0.0.0.0:*\n', 8730).status).toBe(0);
    // IPv4だけで待ち受けるので、IPv6の特定のアドレスとは取り合わない
    expect(listener('LISTEN 0 128 [::1]:8730 [::]:*\n', 8730).status).not.toBe(0);
    expect(listener('LISTEN 0 128 [fd7a:115c:a1e0::1]:8730 [::]:*\n', 8730).status).not.toBe(0);
  });

  it('127.0.0.1で待ち受けるとき（全録、予約・視聴）は、127.0.0.1とすべてのアドレスの待ち受けとのみ取り合う', () => {
    const at = (line: string, port: number) => listener(line, port, '127.0.0.1').status;
    expect(at('LISTEN 0 128 127.0.0.1:40773 0.0.0.0:*\n', 40773)).toBe(0);
    expect(at('LISTEN 0 128 0.0.0.0:40773 0.0.0.0:*\n', 40773)).toBe(0);
    expect(at('LISTEN 0 128 *:40773 *:*\n', 40773)).toBe(0);
    expect(at('LISTEN 0 128 [::]:40773 [::]:*\n', 40773)).toBe(0);
    // tailscale serve --tcp 40773 のtailscaledは、tailnetのアドレスだけで待ち受ける
    const ts =
      'LISTEN 0 4096 100.64.0.1:40773 0.0.0.0:* users:(("tailscaled",pid=7,fd=30))\n' +
      'LISTEN 0 4096 [fd7a:115c:a1e0::1]:40773 [::]:* users:(("tailscaled",pid=7,fd=31))\n';
    expect(at(ts, 40773)).not.toBe(0);
    expect(at('LISTEN 0 128 192.0.2.10:40772 0.0.0.0:*\n', 40772)).not.toBe(0);
    expect(at('LISTEN 0 128 [::1]:40772 [::]:*\n', 40772)).not.toBe(0);
    expect(at('LISTEN 0 128 127.0.0.53%lo:40772 0.0.0.0:*\n', 40772)).not.toBe(0);
    // 同じポートに、取り合わない待ち受けと取り合う待ち受けがあれば、取り合うほうを返す
    expect(
      listener(
        ts + 'LISTEN 0 128 127.0.0.1:40773 0.0.0.0:* users:(("other",pid=9,fd=3))\n',
        40773,
        '127.0.0.1',
      ).out,
    ).toBe('other');
  });

  it('別のポートは取り合わない。ポート番号の前方一致・後方一致も除く', () => {
    expect(listener('LISTEN 0 128 127.0.0.1:87301 0.0.0.0:*\n', 8730).status).not.toBe(0);
    expect(listener('LISTEN 0 128 127.0.0.1:18730 0.0.0.0:*\n', 8730).status).not.toBe(0);
    expect(listener('LISTEN 0 128 0.0.0.0:3000 0.0.0.0:*\n', 8730).status).not.toBe(0);
    expect(listener('', 8730).status).not.toBe(0);
  });
});

describe('Tailscaleの状態', () => {
  const ts = (state: string, certs: string[] = ['machine.example.ts.net']) => {
    fakeCommand('tailscale', tailscaleStatus(state, certs));
  };

  it('BackendStateがRunningのときのみ接続済み。名前は末尾のドットを除く', () => {
    ts('Running');
    expect(sh('tailscale_backend_state').out).toBe('Running\n');
    expect(sh('tailscale_running').status).toBe(0);
    expect(sh('tailscale_dnsname').out).toBe('machine.example.ts.net');
    for (const state of ['NeedsLogin', 'Stopped', 'Starting']) {
      ts(state);
      expect(sh('tailscale_backend_state').out).toBe(`${state}\n`);
      expect(sh('tailscale_running').status).not.toBe(0);
      expect(sh('tailscale_dnsname').status).not.toBe(0);
    }
  });

  it('tailscaleのコマンドがなければ、状態は空で接続済みではない', () => {
    expect(sh('tailscale_backend_state').out).toBe('');
    expect(sh('tailscale_running').status).not.toBe(0);
    expect(sh('tailscale_https_ready').status).not.toBe(0);
  });

  it('CertDomainsが空（null、[]）ならHTTPS証明書は無効、1つ以上あれば有効', () => {
    ts('Running', []);
    expect(sh('tailscale_https_ready').status).not.toBe(0);
    fakeCommand('tailscale', '{ "BackendState": "Running", "CertDomains": [], "Peer": {} }\n');
    expect(sh('tailscale_https_ready').status).not.toBe(0);
    ts('Running', ['machine.example.ts.net']);
    expect(sh('tailscale_https_ready').status).toBe(0);
  });
});

describe('LANのアドレス', () => {
  it('ip route getの送り元のアドレスを返す', () => {
    fakeCommand('ip', '192.0.2.1 via 192.0.2.254 dev eth0 src 192.0.2.10 uid 1000\n    cache\n');
    expect(sh('lan_address').out).toBe('192.0.2.10');
  });

  it('ipで分からなければ、hostname -Iの最初のアドレス。ループバックのみなら失敗', () => {
    fakeCommand('hostname', '192.0.2.20 172.17.0.1\n');
    expect(sh('lan_address').out).toBe('192.0.2.20');
    fakeCommand('hostname', '127.0.0.1\n');
    expect(sh('lan_address').status).not.toBe(0);
  });
});

describe('compose.local.ymlの生成', () => {
  const render = (dvb: string, nodes: string, card: string) =>
    sh(`USE_DVB=${dvb} USE_CARD=${card} USE_NODES='${nodes}'; render_compose_local`).out;
  const body = (text: string) =>
    text
      .split('\n')
      .filter((l) => !l.startsWith('#'))
      .join('\n');

  it('DVBとカードリーダー', () => {
    expect(body(render('yes', '', 'yes'))).toBe(
      [
        'services:',
        '  mirakc-a:',
        '    volumes:',
        '      - /dev/dvb:/dev/dvb',
        '      - /dev/bus/usb:/dev/bus/usb',
        '    device_cgroup_rules:',
        "      - 'c 212:* rmw'",
        "      - 'c 189:* rmw'",
        '  mirakc-b:',
        '    volumes:',
        '      - /dev/dvb:/dev/dvb',
        '    device_cgroup_rules:',
        "      - 'c 212:* rmw'",
        '',
      ].join('\n'),
    );
  });

  it('動的な番号は小さい順に重複なく並べ、212と189の重複は除く。並びはdvb → 動的 → 189', () => {
    const out = render(
      'yes',
      '/dev/px4video0 244\n/dev/px4video1 244\n/dev/pt3video0 189\n/dev/pt1video0 51',
      'yes',
    );
    const rules = out.split('\n').filter((l) => l.includes('rmw'));
    expect(rules.slice(0, 4)).toEqual([
      "      - 'c 212:* rmw'",
      "      - 'c 51:* rmw'",
      "      - 'c 244:* rmw'",
      "      - 'c 189:* rmw'",
    ]);
    const a = out.split('  mirakc-b:')[0] ?? '';
    expect(a.match(/ devices:/g)).toHaveLength(1);
    expect(a).toContain('      - /dev/px4video1:/dev/px4video1\n');
  });

  it('何もなければ空のservices', () => {
    expect(body(render('no', '', 'no'))).toBe('services: {}\n');
  });

  it('同じ入力から、いつも同じ内容（日付などを含まない）', () => {
    expect(render('yes', '/dev/px4video0 244', 'yes')).toBe(
      render('yes', '/dev/px4video0 244', 'yes'),
    );
    expect(render('yes', '', 'yes')).not.toMatch(/20\d\d/);
  });
});

describe('.envの編集', () => {
  const env = () => join(root, 'env');

  it('値の記号（& / \\ $ #）をそのまま書き、重複を1つにして、ほかの行を残す', () => {
    writeFileSync(env(), '# メモ\nA=old\nKEEP=1\nA=dup\n');
    const r = sh(`env_put '${env()}' A 'x&y/z\\w$v#q'`);
    expect(r.status).toBe(0);
    expect(readFileSync(env(), 'utf8')).toBe('# メモ\nA=x&y/z\\w$v#q\nKEEP=1\n');
  });

  it('なければ注釈つきで末尾に追加する。env_getは引用符を外す', () => {
    writeFileSync(env(), 'A=1\nQ="quoted"\n');
    sh(`env_put '${env()}' B 2 '説明'`);
    expect(readFileSync(env(), 'utf8')).toBe('A=1\nQ="quoted"\n\n# 説明\nB=2\n');
    expect(sh(`env_get '${env()}' Q`).out).toBe('quoted\n');
    expect(sh(`env_get '${env()}' NOPE`).out).toBe('');
  });

  it('env_put_optは既定と同じ値なら書かない。すでにあれば更新する', () => {
    writeFileSync(env(), 'A=1\n');
    sh(`env_put_opt '${env()}' B same same; env_put_opt '${env()}' A new old`);
    expect(readFileSync(env(), 'utf8')).toBe('A=new\n');
  });

  it('env_dropはキーの行を削除する', () => {
    writeFileSync(env(), 'A=1\nB=2\n');
    sh(`env_drop '${env()}' A`);
    expect(readFileSync(env(), 'utf8')).toBe('B=2\n');
  });

  it('existing_answersは .envから質問の答えに戻す', () => {
    writeFileSync(
      env(),
      'MIRUNE_DATA_DIR=/d\nMIRUNE_RING_ROOT=/r\nMIRUNE_WORKER_FLAVOR=cpu\nCOMPOSE_PROFILES=managed-b,tools\n',
    );
    const out = sh(`existing_answers '${env()}'`).out.split('\n');
    expect(out).toContain('DATA_DIR=/d');
    expect(out).toContain('RING_ROOT=/r');
    expect(out).toContain('GPU=none');
    // 予約・視聴の仕組みは質問から外れたので、答えには戻さない
    expect(out.join('\n')).not.toContain('MANAGE_B');
    expect(sh(`existing_answers '${join(root, 'none')}'`).out).toBe('');
  });
});

describe('io_scheduler_advice（全録のディスクのI/Oスケジューラ）', () => {
  const disk = (name: string, scheduler: string, rotational = '1') => {
    const q = join(root, 'fsroot', 'sys', 'block', name, 'queue');
    mkdirSync(q, { recursive: true });
    writeFileSync(join(q, 'scheduler'), scheduler + '\n');
    writeFileSync(join(q, 'rotational'), rotational + '\n');
  };
  const advice = (name: string) =>
    sh(`io_scheduler_advice '${name}'`, { INSTALL_FS_ROOT: join(root, 'fsroot') }).out;

  it('回転ディスクでnoneなら、mq-deadlineを勧める。何も変えない', () => {
    disk('sdb', '[none] mq-deadline bfq');
    expect(advice('sdb')).toContain('mq-deadline にすることをおすすめします');
    expect(
      readFileSync(join(root, 'fsroot', 'sys', 'block', 'sdb', 'queue', 'scheduler'), 'utf8'),
    ).toBe('[none] mq-deadline bfq\n');
  });

  it('mq-deadlineがなければbfqを勧める。なにも選べなければ黙る', () => {
    disk('sdb', '[none] bfq');
    expect(advice('sdb')).toContain('bfq にすることをおすすめします');
    disk('sdc', '[none]');
    expect(advice('sdc')).toBe('');
  });

  it('noneでなければ、SSD（sd*で回転でない）、NVMe、名前が分からないときは黙る。仮想ディスク（vd*）は印によらず勧める', () => {
    disk('sdb', 'none [mq-deadline] bfq');
    expect(advice('sdb')).toBe('');
    disk('sdd', '[none] mq-deadline', '0');
    expect(advice('sdd')).toBe('');
    disk('nvme0n1', '[none] mq-deadline');
    expect(advice('nvme0n1')).toBe('');
    expect(advice('')).toBe('');
    expect(advice('nosuch')).toBe('');
    disk('vdb', '[none] mq-deadline', '0');
    expect(advice('vdb')).toContain('vdb');
  });
});

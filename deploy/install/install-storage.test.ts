import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { envValue, standard, standardSets, testShell, type Machine } from './harness';

/*
 * 録画用のディスクが外れているときに、ルートのディスクへ書かないための仕組み（docs/design/installer.md §17）。
 * - インストーラー：置き場所の目印（.mirune-storage）、.envの鍵、Miruneの外の見張り（systemdの部品）
 * - 見張り（deploy/storage/watch.sh）：目印がなければ知らせ、戻ったらMiruneのコンテナを起こし直す
 * systemctl・systemd-escape・docker・curlは作り物（harness.ts）。/etc はfsroot/ の下。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

const unitDir = () => join(m.fsroot, 'etc', 'systemd', 'system');
const readUnit = (name: string) => readFileSync(join(unitDir(), name), 'utf8');
const marker = (dir: string) => join(dir, '.mirune-storage');
const ring = () => `${m.hdd}/mirune/ring`;
const archive = () => `${m.hdd}/mirune/archive`;
const backup = () => `${m.hdd}/mirune/backup`;

describe('インストーラー：置き場所の目印', () => {
  it('別のディスクの置き場所に目印を置き、.envに鍵を入れ、監視のsystemdの部品を置く', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    const id = envValue(m, 'MIRUNE_INSTALL_ID') ?? '';
    expect(id).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(envValue(m, 'MIRUNE_STORAGE_MARKERS')).toBe('ring,archive,backup');
    for (const [kind, dir] of [
      ['ring', ring()],
      ['archive', archive()],
      ['backup', backup()],
    ] as const) {
      const text = readFileSync(marker(dir), 'utf8');
      expect(text).toContain('mirune_storage=1\n');
      expect(text).toContain(`kind=${kind}\n`);
      expect(text).toContain(`install_id=${id}\n`);
      expect(text).toContain(`host_path=${dir}\n`);
      expect(text).toMatch(/created=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/);
    }
    expect(
      m.called(new RegExp(`^install -m 0644 -o 1000 -g 1000 .* ${ring()}/\\.mirune-storage$`)),
    ).toBe(true);
    // 見張り：動作ユーザーで、リポジトリのwatch.shを1分ごとに
    const svc = readUnit('mirune-storage-watch.service');
    expect(svc).toContain('User=tester\n');
    expect(svc).toContain(`ExecStart=/bin/sh ${m.deploy}/storage/watch.sh\n`);
    expect(svc).toContain(`Environment=MIRUNE_DEPLOY_DIR=${m.deploy}\n`);
    expect(readUnit('mirune-storage-watch.timer')).toContain('OnUnitActiveSec=60s\n');
    // Dockerは録画用のディスクのマウントを待つ（Requiresにしない）
    const unit = `${m.hdd.slice(1).split('/').join('-')}.mount`;
    const dropin = readFileSync(join(unitDir(), 'docker.service.d', 'mirune-storage.conf'), 'utf8');
    expect(dropin).toContain(`Wants=${unit}\n`);
    expect(dropin).toContain(`After=${unit}\n`);
    expect(dropin).not.toContain('Requires');
    expect(m.called(/^systemctl daemon-reload$/)).toBe(true);
    expect(m.called(/^systemctl enable --now mirune-storage-watch\.timer$/)).toBe(true);
    // 目印は、置き場所のディレクトリを作ったあとに置く
    const calls = m.calls();
    expect(
      calls.findIndex((l) => l.includes(`install -d -o 1000 -g 1000 -m 0755 ${ring()}`)),
    ).toBeLessThan(calls.findIndex((l) => l.endsWith(`${ring()}/.mirune-storage`)));
  });

  it('システムのディスクの上の置き場所には置かない（鍵は空）。待つマウントもない', () => {
    m = standard();
    const r = m.run([
      '--yes',
      ...standardSets(m, {
        RING_ROOT: `${m.data}/ring`,
        ARCHIVE_ROOT: `${m.data}/archive`,
        BACKUP_ROOT: `${m.hdd}/mirune/backup`,
      }),
    ]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(
      `全録の録画先（${m.data}/ring）はシステムのディスクの上にあるため、目印は配置しません`,
    );
    expect(existsSync(marker(`${m.data}/ring`))).toBe(false);
    expect(envValue(m, 'MIRUNE_STORAGE_MARKERS')).toBe('backup');
    expect(existsSync(marker(backup()))).toBe(true);
  });

  it('/etc/fstabのマウント先の下なのに、そこがマウントされていなければ（新規）、ディレクトリも目印も作らずに停止する', () => {
    m = standard();
    const target = join(m.root, 'mnt', 'rec');
    mkdirSync(join(m.fsroot, 'etc'), { recursive: true });
    writeFileSync(join(m.fsroot, 'etc', 'fstab'), `UUID=x ${target} ext4 defaults,nofail 0 2\n`);
    const r = m.run(['--yes', ...standardSets(m, { RING_ROOT: `${target}/mirune/ring` })]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(
      `全録の録画先（${target}/mirune/ring）はシステムのディスクの上にあり、/etc/fstab の ${target} がマウントされていません。ディスクが外れているため、ルートのディスクに録画を開始しないよう停止します`,
    );
    expect(existsSync(marker(`${target}/mirune/ring`))).toBe(false);
    expect(existsSync(`${target}/mirune/ring`)).toBe(false);
    expect(existsSync(join(m.deploy, '.env'))).toBe(false);
  });

  it('ディスクが外れている間の--regenerate-composeでも、前から守っている種類は.envから落とさず、目印も置き直さない', () => {
    m = standard();
    // 全録の録画先は、別のディスク（hdd2）。変換済みとバックアップはhdd
    const hdd2 = join(m.root, 'hdd2');
    const ring2 = `${hdd2}/mirune/ring`;
    const mounts = `/ 1 41943040\n${m.hdd} 2 2900000000\n${hdd2} 3 2900000000\n`;
    m.put('mounts', mounts);
    m.run(['--yes', ...standardSets(m, { RING_ROOT: ring2 })]);
    expect(envValue(m, 'MIRUNE_STORAGE_MARKERS')).toBe('ring,archive,backup');
    // hdd2が外れた：録画先がルートのディスクの上に見える（マウントがなく、目印のファイルも見えない）
    m.put('mounts', `/ 1 41943040\n${m.hdd} 2 2900000000\n`);
    rmSync(marker(ring2));
    m.put('calls.log', '');
    const r = m.run(['--regenerate-compose', '--yes']);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(
      'は目印で保護していますが、現在はシステムのディスクの上にあると判定されました',
    );
    expect(envValue(m, 'MIRUNE_STORAGE_MARKERS')).toBe('ring,archive,backup');
    expect(existsSync(marker(ring2))).toBe(false);
    expect(m.called(/ring\/\.mirune-storage$/)).toBe(false);
  });

  it('前から守っていた置き場所を、別の場所に変更したなら（外れているためはない）、ルートのディスクの上では守りから外す', () => {
    m = standard();
    const hdd2 = join(m.root, 'hdd2');
    m.put('mounts', `/ 1 41943040\n${m.hdd} 2 2900000000\n${hdd2} 3 2900000000\n`);
    m.run(['--yes', ...standardSets(m, { RING_ROOT: `${hdd2}/mirune/ring` })]);
    const r = m.run([
      '--reconfigure',
      '--yes',
      ...standardSets(m, { RING_ROOT: `${m.data}/ring` }),
    ]);
    expect([0, 2]).toContain(r.status);
    expect(envValue(m, 'MIRUNE_STORAGE_MARKERS')).toBe('archive,backup');
  });

  it('--reconfigureで置き場所を変更すると、新しい置き場所に目印を置き、目印の確認を合わせる', () => {
    m = standard();
    m.run(['--yes', ...standardSets(m)]);
    const id = envValue(m, 'MIRUNE_INSTALL_ID');
    const newRing = `${m.hdd}/mirune/ring2`;
    expect(existsSync(marker(newRing))).toBe(false);
    const r = m.run(['--reconfigure', '--yes', ...standardSets(m, { RING_ROOT: newRing })]);
    expect([0, 2]).toContain(r.status);
    expect(envValue(m, 'MIRUNE_RING_ROOT')).toBe(newRing);
    const text = readFileSync(marker(newRing), 'utf8');
    expect(text).toContain(`install_id=${id}\n`);
    expect(text).toContain('kind=ring\n');
    expect(envValue(m, 'MIRUNE_STORAGE_MARKERS')).toBe('ring,archive,backup');
    // 見張りが入っているので、新しい置き場所のマウントを待つ部品も合わせる（変わらなければ書き直さない）
    expect(existsSync(join(unitDir(), 'mirune-storage-watch.timer'))).toBe(true);
  });

  it('--reconfigureで置き場所を変えないなら、目印には触れない', () => {
    m = standard();
    m.run(['--yes', ...standardSets(m)]);
    m.put('calls.log', '');
    m.run(['--reconfigure', '--yes', ...standardSets(m), '--set', 'HTTP_PORT=8731']);
    expect(m.called(/\.mirune-storage$/)).toBe(false);
  });

  it('監視のサービスにdockerグループを追加する。グループがなければ警告する', () => {
    m = standard();
    m.run(['--yes', ...standardSets(m)]);
    expect(readUnit('mirune-storage-watch.service')).toContain(
      'User=tester\nSupplementaryGroups=docker\n',
    );
    m.cleanup();

    m = standard();
    rmSync(join(m.fsroot, 'etc', 'group'));
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.out).toContain('dockerグループが見つかりません');
    expect(readUnit('mirune-storage-watch.service')).not.toContain('SupplementaryGroups');
  });

  it('ホストのマウントが伝えられる（shared）ときのみ、置き場所のバインドをrslaveにする鍵を書く', () => {
    m = standard();
    m.run(['--yes', ...standardSets(m)]);
    expect(envValue(m, 'MIRUNE_BIND_PROPAGATION')).toBeUndefined();
    m.cleanup();

    m = standard();
    mkdirSync(join(m.proc, 'proc', 'self'), { recursive: true });
    writeFileSync(
      join(m.proc, 'proc', 'self', 'mountinfo'),
      [
        '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/vda1 rw',
        `40 22 8:17 / ${m.hdd} rw,relatime shared:7 - ext4 /dev/sdb1 rw`,
        '',
      ].join('\n'),
    );
    m.run(['--yes', ...standardSets(m)]);
    expect(envValue(m, 'MIRUNE_BIND_PROPAGATION')).toBe('rslave');
    m.cleanup();

    // 置き場所のマウントがprivateなら書かない（rslaveにするとDockerがコンテナを作れない）
    m = standard();
    mkdirSync(join(m.proc, 'proc', 'self'), { recursive: true });
    writeFileSync(
      join(m.proc, 'proc', 'self', 'mountinfo'),
      [
        '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/vda1 rw',
        `40 22 8:17 / ${m.hdd} rw,relatime - ext4 /dev/sdb1 rw`,
        '',
      ].join('\n'),
    );
    m.run(['--yes', ...standardSets(m)]);
    expect(envValue(m, 'MIRUNE_BIND_PROPAGATION')).toBeUndefined();
  });

  it('STORAGE_WATCH=noなら、目印は置き、systemdの部品は置かない', () => {
    m = standard();
    m.run(['--yes', ...standardSets(m, { STORAGE_WATCH: 'no' })]);
    expect(existsSync(marker(ring()))).toBe(true);
    expect(existsSync(join(unitDir(), 'mirune-storage-watch.service'))).toBe(false);
    expect(m.called(/^systemctl enable .*mirune-storage-watch/)).toBe(false);
  });

  it('--dry-runは、置くものを示すのみで、何も置かない', () => {
    m = standard();
    const r = m.run(['--dry-run', '--yes', ...standardSets(m)]);
    expect(r.out).toContain(
      `全録の録画先（${ring()}）に目印（.mirune-storage）を配置します（--dry-runのため、配置していません）`,
    );
    expect(r.out).toContain(
      '/etc/systemd/system/mirune-storage-watch.service を配置します（--dry-runのため',
    );
    expect(existsSync(marker(ring()))).toBe(false);
    expect(existsSync(unitDir())).toBe(false);
    expect(m.called(/^systemctl (daemon-reload|enable)/)).toBe(false);
  });

  it('既存の環境（目印なし）は、--regenerate-composeで目印・鍵・監視が入る。2回目は何も変えない', () => {
    m = standard();
    m.run(['--yes', ...standardSets(m, { STORAGE_WATCH: 'no' })]);
    // 目印より前のバージョンで導入した環境に戻す
    const env = readFileSync(join(m.deploy, '.env'), 'utf8')
      .split('\n')
      .filter((l) => !/^MIRUNE_(INSTALL_ID|STORAGE_MARKERS)=/.test(l))
      .join('\n');
    writeFileSync(join(m.deploy, '.env'), env);
    for (const d of [ring(), archive(), backup()]) rmSync(marker(d));
    m.put('calls.log', '');

    let r = m.run(['--regenerate-compose']);
    expect([0, 2]).toContain(r.status);
    expect(envValue(m, 'MIRUNE_STORAGE_MARKERS')).toBe('ring,archive,backup');
    expect(existsSync(marker(ring()))).toBe(true);
    expect(r.out).toContain(
      '.envに、目印の鍵（MIRUNE_INSTALL_ID、MIRUNE_STORAGE_MARKERS）を記述しました',
    );
    expect(r.out).toContain('./update/update.sh を実行してください');
    expect(existsSync(join(unitDir(), 'mirune-storage-watch.timer'))).toBe(true);
    const id = envValue(m, 'MIRUNE_INSTALL_ID');

    m.put('calls.log', '');
    r = m.run(['--regenerate-compose']);
    expect(envValue(m, 'MIRUNE_INSTALL_ID')).toBe(id);
    expect(r.out).toContain('全録の録画先（' + ring() + '）の目印は、配置済みです');
    expect(m.called(/^systemctl daemon-reload$/)).toBe(false);
    expect(m.called(/\.mirune-storage$/)).toBe(false);
  });

  it('アンインストーラーは、監視を先に停止して部品を外し、目印も削除する', () => {
    m = standard();
    m.run(['--yes', ...standardSets(m)]);
    m.put('calls.log', '');
    const r = m.uninstall(['--yes']);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain('録画用のディスクの監視（systemd：');
    const calls = m.calls();
    const stop = calls.findIndex((l) => l === 'systemctl disable --now mirune-storage-watch.timer');
    expect(stop).toBeGreaterThanOrEqual(0);
    // コンテナを消すより前に止める
    expect(stop).toBeLessThan(calls.findIndex((l) => /^docker (rm|compose .*down)/.test(l)));
    expect(existsSync(join(unitDir(), 'mirune-storage-watch.service'))).toBe(false);
    expect(existsSync(join(unitDir(), 'docker.service.d', 'mirune-storage.conf'))).toBe(false);
    expect(existsSync(marker(ring()))).toBe(false);
    expect(m.called(/^systemctl daemon-reload$/)).toBe(true);
  });
});

describe('Miruneの外の監視（deploy/storage/watch.sh）', () => {
  const T0 = 1_800_000_000;
  const ID = 'abcdefabcdefabcdefabcdefabcdef12';
  const WEBHOOK = 'https://discord.example/api/webhooks/1/secret-token';

  function setup(opts: { markers?: string; withMarkers?: string[] } = {}) {
    m = standard();
    mkdirSync(m.data, { recursive: true });
    writeFileSync(
      join(m.deploy, '.env'),
      [
        `MIRUNE_DATA_DIR=${m.data}`,
        `MIRUNE_RING_ROOT=${ring()}`,
        `MIRUNE_ARCHIVE_ROOT=${archive()}`,
        `MIRUNE_BACKUP_ROOT=${backup()}`,
        `MIRUNE_INSTALL_ID=${ID}`,
        `MIRUNE_STORAGE_MARKERS=${opts.markers ?? 'ring,archive,backup'}`,
        '',
      ].join('\n'),
    );
    for (const d of [ring(), archive(), backup()]) mkdirSync(d, { recursive: true });
    for (const kind of opts.withMarkers ?? ['ring', 'archive', 'backup']) putMarker(kind);
    // postgresは動いている。Webhookは設定済み。workerは動いていない
    m.put('mirune-containers', 'pg1\n');
    m.put('webhook', `${WEBHOOK}\n`);
  }

  function putMarker(kind: string, id = ID) {
    const dir = { ring: ring(), archive: archive(), backup: backup() }[kind] ?? '';
    writeFileSync(marker(dir), `mirune_storage=1\nkind=${kind}\ninstall_id=${id}\n`);
  }

  function watch(now: number, extra: Record<string, string> = {}) {
    const r = spawnSync(testShell(), [join(m.deploy, 'storage', 'watch.sh')], {
      encoding: 'utf8',
      env: {
        PATH: m.bin,
        FAKE: m.fake,
        HOME: m.root,
        MIRUNE_DEPLOY_DIR: m.deploy,
        WATCH_NOW: String(now),
        ...extra,
      },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  }

  const sent = () => m.calls().filter((l) => l.startsWith('curl ')).length;
  const body = () => readFileSync(join(m.fake, 'curl-body'), 'utf8');

  it('鍵がなければ何もしない。すべての目印があれば何もしない', () => {
    setup({ markers: '' });
    expect(watch(T0).status).toBe(0);
    expect(existsSync(join(m.data, 'storage-watch'))).toBe(false);
    m.cleanup();
    setup();
    expect(watch(T0).status).toBe(0);
    expect(m.called(/^docker (start|restart)|^curl/)).toBe(false);
  });

  it('目印がないと、3分続いてから1回知らせ、続く間は6時間ごとに知らせる', () => {
    setup({ withMarkers: ['archive', 'backup'] });
    expect(watch(T0).out).toContain('録画用のディスクの目印が見つからない：ring');
    expect(sent()).toBe(0);
    watch(T0 + 120);
    expect(sent()).toBe(0);
    watch(T0 + 200);
    expect(sent()).toBe(1);
    const payload = JSON.parse(body()) as {
      username: string;
      allowed_mentions: { parse: string[] };
      embeds: { title: string; description: string; color: number }[];
    };
    expect(payload.username).toBe('Mirune');
    expect(payload.allowed_mentions.parse).toEqual([]);
    expect(payload.embeds[0]?.title).toBe('録画用のディスクが見つかりません');
    expect(payload.embeds[0]?.description).toBe(
      '録画用のディスクが見つかりません（全録の録画先）。ディスクが戻るまで、Miruneは全録と変換を停止しています。録画サーバーで、ディスクの接続とマウントを確認してください。',
    );
    // Webhookは、コマンドの引数にもログにも出さない（curlの設定を標準入力で渡す）
    expect(readFileSync(join(m.fake, 'curl-config'), 'utf8')).toBe(`url = "${WEBHOOK}"\n`);
    expect(m.calls().join('\n')).not.toContain('secret-token');
    watch(T0 + 3600);
    expect(sent()).toBe(1);
    watch(T0 + 200 + 21_600);
    expect(sent()).toBe(2);
  });

  it('workerが動作していて、coordinatorが知らせているなら、送らない', () => {
    setup({ withMarkers: [] });
    m.put('worker-container', 'w1\n');
    m.put('coord-notified', '1\n');
    watch(T0);
    watch(T0 + 600);
    expect(sent()).toBe(0);
  });

  it('workerが動作していても、coordinatorの通知が出ないまま待ったら、監視が自分で知らせる（動作している最中にディスクが外れた）', () => {
    setup({ withMarkers: [] });
    m.put('worker-container', 'w1\n');
    watch(T0);
    // 3分のしきい値と、coordinatorを待つ猶予（4分）の前は、送らない
    watch(T0 + 200);
    expect(sent()).toBe(0);
    const r = watch(T0 + 450);
    expect(r.out).toContain('coordinatorの通知が出ていない');
    expect(sent()).toBe(1);
    const payload = JSON.parse(body()) as { embeds: { description: string }[] };
    expect(payload.embeds[0]?.description).toContain(
      'Miruneはまだ動作していますが、ディスクが外れているおそれがあります',
    );
    // 続く間は6時間ごと
    watch(T0 + 3600);
    expect(sent()).toBe(1);
    watch(T0 + 450 + 21_600);
    expect(sent()).toBe(2);
  });

  it('workerが動作していて、通知の有無を確認できない（データベースが動作していない）ときは、送らない', () => {
    setup({ withMarkers: [] });
    m.put('worker-container', 'w1\n');
    m.rm('mirune-containers');
    watch(T0);
    watch(T0 + 600);
    expect(sent()).toBe(0);
  });

  it('dockerを使用できない・一時的に失敗したときは、workerが動作していないと読み違えず、状態を残して知らせない', () => {
    setup({ withMarkers: [] });
    m.put('docker-broken', '');
    const first = watch(T0);
    expect(first.out).toContain('dockerを使えないため、workerが動いているかを読めない');
    watch(T0 + 600);
    expect(sent()).toBe(0);
    expect(readFileSync(join(m.data, 'storage-watch', 'missing-since'), 'utf8')).toBe(`${T0}\n`);
    // 戻ったあとも、dockerが失敗するあいだは、状態を消さず、コンテナにも触らない
    for (const k of ['ring', 'archive', 'backup']) putMarker(k);
    const back = watch(T0 + 700);
    expect(back.out).toContain('コンテナの一覧を読めない');
    expect(existsSync(join(m.data, 'storage-watch', 'missing-since'))).toBe(true);
    // dockerが利用できるようになった回に、起こし直しと状態の片づけをする
    m.rm('docker-broken');
    m.put('mirune-names', 'mirune-worker-1 running worker\n');
    m.put('mounts-mirune-worker-1', MOUNTS());
    m.put('nomarker-mirune-worker-1', '');
    watch(T0 + 800);
    expect(m.called(/^docker restart mirune-worker-1$/)).toBe(true);
    expect(existsSync(join(m.data, 'storage-watch', 'missing-since'))).toBe(false);
  });

  it('Webhookが未設定、またはデータベースが動作していなければ送らない', () => {
    setup({ withMarkers: [] });
    m.rm('webhook');
    watch(T0);
    expect(watch(T0 + 600).out).toContain('DiscordのWebhookが未設定のため、知らせない');
    expect(sent()).toBe(0);
    m.put('webhook', `${WEBHOOK}\n`);
    m.rm('mirune-containers');
    expect(watch(T0 + 700).out).toContain('データベースが動いていないため');
    expect(sent()).toBe(0);
  });

  it('別のインストールの目印は、見つからない扱いにする', () => {
    setup({ withMarkers: ['archive', 'backup'] });
    putMarker('ring', 'otherotherotherotherotherother12');
    expect(watch(T0).out).toContain('見つからない：ring');
  });

  const MOUNTS = () =>
    [
      `${ring()} /srv/mirune/ring`,
      `${archive()} /srv/mirune/archive`,
      `${backup()} /srv/mirune/backup`,
      '',
    ].join('\n');

  it('戻ったら、起動できなかったコンテナはstartし、置き場所が見えていないコンテナのみrestartし、知らせていたなら戻ったことを送る', () => {
    setup({ withMarkers: ['backup'] });
    watch(T0);
    watch(T0 + 200);
    expect(sent()).toBe(1);
    putMarker('ring');
    putMarker('archive');
    m.put(
      'mirune-names',
      [
        'mirune-mirakc-a-1 created mirakc-a',
        'mirune-worker-1 running worker',
        'mirune-web-1 running web',
        'mirune-mirakc-b-1 exited mirakc-b',
        'mirune-postgres-1 running postgres',
        'mirune-db-migrate-1 exited db-migrate',
        '',
      ].join('\n'),
    );
    // workerは中から目印が見えない（マウントの前に起動した）。webは正常に起動していて、見えている
    for (const name of ['mirune-worker-1', 'mirune-web-1']) m.put(`mounts-${name}`, MOUNTS());
    m.put('nomarker-mirune-worker-1', '');
    // mirakc-bはマウントの失敗で起動できなかった（エラーが残っている）
    m.put(
      'error-mirune-mirakc-b-1',
      'invalid mount config for type bind: bind source path does not exist\n',
    );
    const r = watch(T0 + 400);
    expect(r.out).toContain('Miruneのコンテナを確認する');
    expect(m.called(/^docker start mirune-mirakc-a-1$/)).toBe(true);
    expect(m.called(/^docker start mirune-mirakc-b-1$/)).toBe(true);
    expect(m.called(/^docker restart mirune-worker-1$/)).toBe(true);
    // 正常に起動したwebは起動し直さない
    expect(m.called(/^docker restart mirune-web-1$/)).toBe(false);
    expect(r.out).toContain('mirune-web-1 は、置き場所が見えているため、そのままにする');
    expect(m.called(/mirune-postgres-1|mirune-db-migrate-1/)).toBe(false);
    expect(sent()).toBe(2);
    const payload = JSON.parse(body()) as { embeds: { title: string; description: string }[] };
    expect(payload.embeds[0]?.title).toBe('録画用のディスクが戻りました');
    expect(payload.embeds[0]?.description).toBe(
      '録画用のディスクが戻りました（全録の録画先、変換済みの番組の保存先）。全録を再開しました。',
    );
    // 次の回は何もしない（起こしたものは動いている）
    m.put(
      'mirune-names',
      'mirune-mirakc-a-1 running mirakc-a\nmirune-mirakc-b-1 running mirakc-b\n',
    );
    m.put('calls.log', '');
    watch(T0 + 500);
    expect(m.called(/^docker (start|restart)|^curl/)).toBe(false);
  });

  it('利用者が停止していたコンテナ（エラーなしで停止している）は、起こさない', () => {
    setup({ markers: 'ring', withMarkers: [] });
    watch(T0);
    putMarker('ring');
    m.put('mirune-names', 'mirune-web-1 exited web\nmirune-worker-1 exited worker\n');
    m.put('error-mirune-worker-1', 'driver failed programming external connectivity\n');
    const r = watch(T0 + 100);
    expect(m.called(/^docker start mirune-web-1$/)).toBe(false);
    expect(r.out).toContain('mirune-web-1 は止まっている');
    expect(m.called(/^docker start mirune-worker-1$/)).toBe(true);
  });

  it('ディスクが外れる前から動作しているコンテナは、中から目印が見えていても、古いマウントを握っているため再起動する。起動の直後のものは触らない', () => {
    setup({ markers: 'ring', withMarkers: [] });
    // 外れた時刻（T0）の10分前に起動したmirakc-aと、外れたあとに起動したworker
    watch(T0);
    putMarker('ring');
    const iso = (sec: number) => new Date(sec * 1000).toISOString();
    m.put(
      'mirune-names',
      ['mirune-mirakc-a-1 running mirakc-a', 'mirune-worker-1 running worker', ''].join('\n'),
    );
    for (const name of ['mirune-mirakc-a-1', 'mirune-worker-1']) m.put(`mounts-${name}`, MOUNTS());
    m.put('started-mirune-mirakc-a-1', iso(T0 - 600));
    m.put('started-mirune-worker-1', iso(T0 + 30));
    watch(T0 + 100);
    expect(m.called(/^docker restart mirune-mirakc-a-1$/)).toBe(true);
    expect(m.called(/^docker restart mirune-worker-1$/)).toBe(false);
  });

  it('知らせていなければ（workerが知らせていた）、起こし直すのみで送らない', () => {
    setup({ withMarkers: [] });
    m.put('worker-container', 'w1\n');
    m.put('coord-notified', '1\n');
    watch(T0);
    watch(T0 + 600);
    for (const k of ['ring', 'archive', 'backup']) putMarker(k);
    m.put('mirune-names', 'mirune-worker-1 running worker\n');
    m.put('mounts-mirune-worker-1', MOUNTS());
    m.put('nomarker-mirune-worker-1', '');
    watch(T0 + 700);
    expect(m.called(/^docker restart mirune-worker-1$/)).toBe(true);
    expect(sent()).toBe(0);
  });

  describe('起動に失敗して停止した全録の起こし直し（docs/design/recording-stability.md §4）', () => {
    const FAILED = 'error gathering device information: no such file or directory\n';
    const stopWithError = (state = 'exited') => {
      m.put(
        'mirune-names',
        `mirune-mirakc-a-1 ${state} mirakc-a\nmirune-worker-1 running worker\n`,
      );
      m.put('error-mirune-mirakc-a-1', FAILED);
    };
    const starts = () => m.calls().filter((l) => l === 'docker start mirune-mirakc-a-1').length;

    it('鍵がなくても、エラーで停止した全録を起こし直す。ほかのコンテナには触れない', () => {
      setup({ markers: '' });
      stopWithError();
      const r = watch(T0);
      expect(starts()).toBe(1);
      expect(r.out).toContain('起こし直す（1/8回目）');
      expect(m.called(/^docker (start|restart) mirune-worker-1$/)).toBe(false);
    });

    it('間隔を倍にして起こし直し、上限の回数で諦める（諦めたことは1回だけ残す）', () => {
      setup();
      stopWithError();
      watch(T0);
      // 60秒たたないうちは起こさない
      watch(T0 + 30);
      expect(starts()).toBe(1);
      // 2回目は60秒後、3回目はそのあと120秒後
      watch(T0 + 60);
      expect(starts()).toBe(2);
      watch(T0 + 120);
      expect(starts()).toBe(2);
      watch(T0 + 180);
      expect(starts()).toBe(3);
      // 間隔は1800秒で止まる。8回で諦める
      let t = T0 + 180;
      let giveUp = 0;
      for (let i = 0; i < 20; i++) {
        t += 1800;
        if (watch(t).out.includes('これ以上は起こさない')) giveUp++;
      }
      expect(starts()).toBe(8);
      expect(giveUp).toBe(1);
    });

    it('動作していれば数え修正する。利用者が止めたもの（エラーなし）と、作成されていないものは起こさない', () => {
      setup();
      stopWithError();
      watch(T0);
      m.put('mirune-names', 'mirune-mirakc-a-1 running mirakc-a\n');
      watch(T0 + 100);
      stopWithError();
      watch(T0 + 110);
      expect(starts()).toBe(2);
      m.put(
        'mirune-names',
        'mirune-mirakc-a-1 exited mirakc-a\nmirune-mirakc-b-1 created mirakc-b\n',
      );
      m.put('error-mirune-mirakc-a-1', '');
      m.put('calls.log', '');
      watch(T0 + 1000);
      expect(m.called(/^docker start/)).toBe(false);
    });

    it('更新の最中（印のpidが生きている）は起こさない。pidが死んでいれば起こす', () => {
      setup();
      stopWithError();
      const running = join(m.deploy, '.update-state', 'running');
      mkdirSync(join(m.deploy, '.update-state'), { recursive: true });
      writeFileSync(running, `${process.pid}\n`);
      const r = watch(T0);
      expect(starts()).toBe(0);
      expect(r.out).toContain('更新の最中のため起こさない');
      writeFileSync(running, '999999999\n');
      watch(T0 + 100);
      expect(starts()).toBe(1);
    });

    it('録画用のディスクが見つからない間は、ディスクの監視に任せて起こさない', () => {
      setup({ withMarkers: [] });
      stopWithError();
      watch(T0);
      expect(starts()).toBe(0);
    });

    it('worker・webも、起動に失敗して止まっていれば起こし直す', () => {
      setup({ markers: '' });
      m.put('mirune-names', 'mirune-worker-1 exited worker\nmirune-web-1 dead web\n');
      m.put('error-mirune-worker-1', FAILED);
      m.put('error-mirune-web-1', FAILED);
      watch(T0);
      expect(m.called(/^docker start mirune-worker-1$/)).toBe(true);
      expect(m.called(/^docker start mirune-web-1$/)).toBe(true);
    });
  });

  describe('guardコンテナ（MIRUNE_HOST_ROOT。docs/design/installer.md §17.4）', () => {
    const hostRoot = () => join(m.root, 'hostroot');
    const putHostMarkers = () => {
      for (const [kind, dir] of [
        ['ring', ring()],
        ['archive', archive()],
        ['backup', backup()],
      ] as const) {
        mkdirSync(join(hostRoot(), dir), { recursive: true });
        writeFileSync(
          join(hostRoot(), dir, '.mirune-storage'),
          `mirune_storage=1\nkind=${kind}\ninstall_id=${ID}\n`,
        );
      }
    };

    it('置き場所の目印は、ホストのパスに/host相当の前置きを付けて確かめる', () => {
      setup({ withMarkers: [] });
      const env = { MIRUNE_HOST_ROOT: hostRoot() };
      expect(watch(T0, env).out).toContain('目印が見つからない');
      putHostMarkers();
      expect(watch(T0 + 10, env).out).not.toContain('目印が見つからない');
    });

    it('ホストにsystemdの見張りの部品がある間は、何もしない（ログは1回だけ）', () => {
      setup({ withMarkers: [] });
      const timer = join(hostRoot(), 'etc', 'systemd', 'system', 'mirune-storage-watch.timer');
      mkdirSync(join(timer, '..'), { recursive: true });
      writeFileSync(timer, '');
      m.put('mirune-names', 'mirune-mirakc-a-1 exited mirakc-a\n');
      m.put('error-mirune-mirakc-a-1', 'no such device\n');
      const env = { MIRUNE_HOST_ROOT: hostRoot() };
      expect(watch(T0, env).out).toContain('何もしない');
      expect(watch(T0 + 300, env).out).not.toContain('何もしない');
      expect(m.called(/^docker (start|restart)|^curl/)).toBe(false);
      // 部品が消えれば動く
      rmSync(timer);
      putHostMarkers();
      watch(T0 + 600, env);
      expect(m.called(/^docker start mirune-mirakc-a-1$/)).toBe(true);
    });

    it('更新の最中の印のpidは、ホストの/procで見る', () => {
      setup({ markers: '' });
      m.put('mirune-names', 'mirune-mirakc-a-1 exited mirakc-a\n');
      m.put('error-mirune-mirakc-a-1', 'no such device\n');
      mkdirSync(join(m.deploy, '.update-state'), { recursive: true });
      writeFileSync(join(m.deploy, '.update-state', 'running'), '4242\n');
      const env = { MIRUNE_HOST_ROOT: hostRoot() };
      mkdirSync(join(hostRoot(), 'proc', '4242'), { recursive: true });
      expect(watch(T0, env).out).toContain('更新の最中のため起こさない');
      rmSync(join(hostRoot(), 'proc', '4242'), { recursive: true });
      watch(T0 + 100, env);
      expect(m.called(/^docker start mirune-mirakc-a-1$/)).toBe(true);
    });
  });
});

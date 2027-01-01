import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { envOf, envValue, standard, standardSets, type Machine } from './harness';

/*
 * インストーラー（install.sh）の流れ：質問、動作確認と失敗、権限。
 * 本物のdockerやデバイスは使わず、PATHを作り物の置き場だけにして確かめる（作り物はharness.ts）。
 * 実際のdocker composeに通す試験はcompose.test.ts。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

describe('質問', () => {
  it('--yesと --answersなら、入力を1回も読まない（stdinを閉じて流す）', () => {
    m = standard();
    const answers = join(m.root, 'answers.env');
    writeFileSync(
      answers,
      [
        '# コメント',
        `DATA_DIR=${m.data}`,
        `RING_ROOT=${m.hdd}/mirune/ring`,
        `ARCHIVE_ROOT=${m.hdd}/mirune/archive`,
        `BACKUP_ROOT=${m.hdd}/mirune/backup`,
        'WORKER_NAME=my-server',
        'POSTGRES_PASSWORD=ShouldBeIgnored',
        '',
      ].join('\n'),
    );
    const r = m.run(['--answers', answers, '--yes']);
    expect(r.status).toBe(2);
    expect(r.out).toContain('秘密の値（POSTGRES_PASSWORD）が記述されています。無視します');
    expect(envOf(m)).not.toContain('ShouldBeIgnored');
    expect(envValue(m, 'MIRUNE_WORKER_NAME')).toBe('my-server');
    // 予約・視聴の仕組みは、初期設定で決める。コンテナはいつも用意する
    expect(envValue(m, 'COMPOSE_PROFILES')).toContain('managed-b');
    expect(envValue(m, 'MIRAKC_B_URL')).toBe('http://mirakc-b:40773');
    expect(r.out).not.toMatch(/\[Y\/n\]|\[\/.*\] $/m);
  });

  it('予約・視聴の仕組みは聞かない。前のバージョンの答え（MANAGE_B）が残っていても、停止せずに読み捨てる', () => {
    m = standard();
    const r = m.run(['--yes', '--set', `DATA_DIR=${m.data}`, '--set', 'MANAGE_B=no']);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain('MANAGE_B は、質問から外れたため無視します');
    expect(r.out).not.toContain('予約・視聴の受信も、このマシンで準備しますか');
    expect(envValue(m, 'COMPOSE_PROFILES')).toContain('managed-b');
    expect(m.called(/^docker compose up -d --no-deps mirakc-b$/)).toBe(true);
    expect(readFileSync(join(m.deploy, '.install-state', 'answers.env'), 'utf8')).not.toContain(
      'MANAGE_B',
    );
  });

  it('前に予約・視聴を準備しないで導入した環境は、再実行してもそのまま（勝手に追加しない）', () => {
    m = standard();
    m.run(['--yes', '--set', `DATA_DIR=${m.data}`]);
    const env = readFileSync(join(m.deploy, '.env'), 'utf8')
      .split('\n')
      .filter((l) => !/^(COMPOSE_PROFILES|MIRAKC_B_URL)=/.test(l))
      .join('\n');
    writeFileSync(join(m.deploy, '.env'), env);
    const r = m.run(['--yes']);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain('準備しない（前に、準備しないで導入した環境です）');
    expect(envOf(m)).not.toMatch(/^COMPOSE_PROFILES=.*managed-b/m);
  });

  it('既定値のない答えが正しくなければ停止する', () => {
    m = standard();
    const r = m.run(['--yes', '--set', 'DATA_DIR=relative/path']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('DATA_DIRの指定が正しくありません');
  });

  it('対話では、質問を表示し、空の入力で既定値を使用する', () => {
    m = standard();
    const r = m.run(['--set', `DATA_DIR=${m.data}`], '\n'.repeat(30));
    expect(r.status).toBe(0);
    expect(r.out).toContain('Miruneを動作させるユーザー [tester]');
    expect(r.out).toContain(`全録の録画先（HDDをおすすめします） [${m.hdd}/mirune/ring]`);
    expect(r.out).toContain('この内容でインストールを開始しますか？');
    expect(envValue(m, 'MIRUNE_RING_ROOT')).toBe(`${m.hdd}/mirune/ring`);
  });

  it('対話で答えた値を使い、入力が正しくなければ聞き修正する', () => {
    m = standard();
    const input = [
      '',
      '',
      'not-absolute',
      `${m.hdd}/mine/ring`,
      ...Array<string>(30).fill(''),
    ].join('\n');
    const r = m.run(['--set', `DATA_DIR=${m.data}`], input + '\n');
    expect(r.status).toBe(0);
    expect(r.out).toContain('/ で始まり、英数字と / . _ - @ + のみで入力してください。');
    expect(envValue(m, 'MIRUNE_RING_ROOT')).toBe(`${m.hdd}/mine/ring`);
  });

  it('入力が閉じられていて --yesもなければ、停止する', () => {
    m = standard();
    const r = m.run(['--set', `DATA_DIR=${m.data}`], '');
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      '入力が閉じられています。質問に回答せずに進めるには --yesを指定してください',
    );
    expect(m.called(/^sudo /)).toBe(false);
  });

  it('確認でnと答えたら、何も作らずに終わる', () => {
    m = standard();
    const r = m.run(['--set', `DATA_DIR=${m.data}`], '\n'.repeat(16) + 'n\n');
    expect(r.status).toBe(1);
    expect(r.out).toContain('インストールを開始せずに終了します');
    expect(m.called(/^sudo |docker compose (build|up|run)/)).toBe(false);
  });
});

describe('動作確認と失敗', () => {
  beforeEach(() => {
    m = standard();
  });

  it('画面が応答しなければ、原因の確認方法を示して停止する', () => {
    m.put('web-down', '');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('画面（http://127.0.0.1:8730）が応答しません');
    expect(r.out).toContain('docker compose logs web');
  });

  it('コンテナが動作していなければ停止する', () => {
    m.put(
      'ps.out',
      'postgres running healthy\nredis running healthy\nweb exited \nworker running \nmirakc-b running unhealthy\nmirakc-a running unhealthy\n',
    );
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('webが動作していません（状態：exited）');
  });

  it('全録と予約・視聴の仕組みが設定前にunhealthyでも、停止する理由にしない', () => {
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('mirakc-aは動作しています');
    expect(r.out).toContain('mirakc-bは動作しています');
  });

  it('予約・視聴（mirakc-b）は起動のみして待たない。--waitの対象に含めない', () => {
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(m.called(/^docker compose up -d --no-deps mirakc-b$/)).toBe(true);
    expect(m.calls().filter((l) => l.includes('--wait') && l.includes('mirakc-b'))).toEqual([]);
  });

  it('全録の設定があるのに応答しなければ停止する', () => {
    mkdirSync(join(m.data, 'mirakc-a', 'current'), { recursive: true });
    writeFileSync(join(m.data, 'mirakc-a', 'current', 'config.yml'), 'server: {}\n');
    m.put('mirakc-down', '');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('全録の仕組み（ポート40772）が応答しません');
  });

  it('チューナー別のmirakcの形（layout.tsv）なら、チューナー別のmirakcごとのポートを確認する', () => {
    mkdirSync(join(m.data, 'mirakc-a'), { recursive: true });
    writeFileSync(join(m.data, 'mirakc-a', 'layout.tsv'), 't1\t40780\nt3\t40781\n');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('全録の仕組みが応答しています');
  });

  it('チューナー別のmirakcの形で、チューナー別のmirakcが応答しなければ停止する', () => {
    mkdirSync(join(m.data, 'mirakc-a'), { recursive: true });
    writeFileSync(join(m.data, 'mirakc-a', 'layout.tsv'), 't1\t40780\nt3\t40781\n');
    m.put('mirakc-down', '');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('全録の仕組み（ポート40780 40781）が応答しません');
  });

  it('ログインはないため、利用者の確認の有無を確認する要求は出さない', () => {
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(r.out).not.toContain('利用者の確認なしの要求');
    expect(m.called(/api\/status/)).toBe(false);
    expect(m.called(/^curl .*127\.0\.0\.1:8730\/api\/health/)).toBe(true);
  });

  it('途中で停止したら、できたところと、同じコマンドをもう一度実行できることを示す', () => {
    m.put('fail-build', '');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('インストールを途中で中止しました（手順：ビルド');
    expect(r.out).toContain('同じコマンドをもう一度実行してください');
    // 設定ファイルは書かれているが、完了の印はない
    expect(existsSync(join(m.deploy, '.env'))).toBe(true);
    expect(existsSync(join(m.deploy, '.install-state', 'completed'))).toBe(false);
  });

  it('停止したあとにもう一度実行すると、インストール済みの扱いにせず続きから進め、秘密を引き継ぐ', () => {
    m.put('fail-build', '');
    m.run(['--yes', ...standardSets(m)]);
    const secret = envValue(m, 'POSTGRES_PASSWORD');
    m.rm('fail-build');
    m.put('calls.log', '');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('前回のインストールが途中で停止しています。');
    expect(r.out).not.toContain('インストール済みの環境です（');
    expect(m.called(/^docker compose --profile \* up -d --no-deps mirakc-a$/)).toBe(true);
    expect(envValue(m, 'POSTGRES_PASSWORD')).toBe(secret);
    expect(existsSync(join(m.deploy, '.install-state', 'completed'))).toBe(true);
    // 完了したあとの再実行は、インストール済みとして守る
    m.put('calls.log', '');
    const again = m.run(['--yes', ...standardSets(m)]);
    expect(again.status).toBe(0);
    expect(again.out).toContain('インストール済みです。更新は ./update/update.sh で行います');
    expect(m.called(/docker compose (build|up|run)/)).toBe(false);
  });

  it('動作確認で停止したときも、完了の印を残さない', () => {
    m.put('web-down', '');
    m.run(['--yes', ...standardSets(m)]);
    expect(existsSync(join(m.deploy, '.install-state', 'completed'))).toBe(false);
  });

  it('tailscale serveが設定できなかったときは警告し、終了コード2', () => {
    m.put('fail-serve', '');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(2);
    expect(r.out).toContain('tailscale serveを設定できませんでした');
  });

  it('Tailscaleがなくても警告にせず、聞かずに進み、LANのアドレスと入れ方を案内する', () => {
    m.cleanup();
    m = standard({ tailscale: false });
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('Tailscaleは見つかりません。');
    expect(r.out).not.toContain('警告');
    expect(r.out).toContain('http://192.0.2.10:8730/ を開くと、初期設定が始まります');
    expect(r.out).toContain('Tailscaleを導入して tailscale serve を設定できます（手順書3.7）');
    expect(m.called(/tailscale/)).toBe(false);
  });

  it('Tailscaleがなければ、tailscale serveの質問は出さない（質問の数が1つ減る）', () => {
    m.cleanup();
    m = standard({ tailscale: false });
    const r = m.run(['--set', `DATA_DIR=${m.data}`], '\n'.repeat(16));
    expect(r.status).toBe(0);
    expect(r.out).not.toContain('tailscale serveを設定して');
    expect(r.out).toContain('この内容でインストールを開始しますか？');
  });

  it('TAILSCALE_SERVE=noならserveを設定せず、実行するコマンドを案内する', () => {
    const r = m.run(['--yes', ...standardSets(m, { TAILSCALE_SERVE: 'no' })]);
    expect(r.status).toBe(0);
    expect(m.called(/tailscale serve --bg/)).toBe(false);
    expect(r.out).toContain('HTTPSで開くには、次を実行してください');
    expect(r.out).toContain('sudo tailscale serve --bg --https=443 http://127.0.0.1:8730');
    // ログイン済みなので、ログインの案内は付けない
    expect(r.out).not.toContain('sudo tailscale up');
  });
});

describe('権限', () => {
  it('root（sudo経由）で実行されたら、sudoを呼んだユーザーを動作ユーザーにし、sudoを重ねない', () => {
    m = standard();
    m.put('uid', '0\n');
    const r = m.run(['--yes', ...standardSets(m)], '', { SUDO_USER: 'tester' });
    expect(r.out).toContain('root（sudo）で実行されています');
    expect(r.out).toContain('動作ユーザー          tester');
    expect(m.called(/^sudo install/)).toBe(false);
    expect(m.called(/^install -d -o 1000 -g 1000/)).toBe(true);
  });

  it('sudo（root）で実行したら、書いた設定ファイルと状態のディレクトリを動作ユーザーのものにする（.envは600のまま）', () => {
    m = standard();
    m.put('uid', '0\n');
    const r = m.run(['--yes', ...standardSets(m)], '', { SUDO_USER: 'tester' });
    expect([0, 2]).toContain(r.status);
    for (const f of ['.env', 'compose.local.yml', '.install-state', '.update-state']) {
      expect(
        m.called(new RegExp(`^chown -R 1000:1000 ${join(m.deploy, f).replace(/[.]/g, '[.]')}$`)),
        f,
      ).toBe(true);
    }
    expect(statSync(join(m.deploy, '.env')).mode & 0o777).toBe(0o600);

    // --regenerate-composeと --reconfigureでも同じ
    for (const args of [['--regenerate-compose'], ['--reconfigure', '--yes']]) {
      m.put('calls.log', '');
      m.run(args, '', { SUDO_USER: 'tester' });
      expect(m.called(/^chown -R 1000:1000 .*\/deploy\/\.env$/), args[0]).toBe(true);
    }
  });

  it('一般のユーザーで実行したときは、所有者を変えない', () => {
    m = standard();
    m.run(['--yes', ...standardSets(m)]);
    expect(m.called(/^chown/)).toBe(false);
  });
});

describe('すでにある置き場に、動作ユーザーが書き込めないとき', () => {
  it('--yesなら、置き場のディレクトリのみ所有者を動作ユーザーにする', () => {
    m = standard();
    mkdirSync(m.data, { recursive: true });
    m.put('owner-uid', '0\n');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect([0, 2]).toContain(r.status);
    expect(r.out).toContain(
      `次の置き場所はすでにありますが、Miruneの動作ユーザー（tester）が書き込めません`,
    );
    expect(r.out).toContain(`${m.data}（所有者：uid 0）`);
    expect(m.called(new RegExp(`^chown 1000:1000 ${m.data}$`))).toBe(true);
    expect(m.called(/^chown -R/)).toBe(false);
    expect(r.out).toContain(`${m.data} の所有者をtesterにしました`);
  });

  it('断ると、手動で修正する方法を示して停止する。何も作らない', () => {
    m = standard();
    mkdirSync(m.data, { recursive: true });
    m.put('owner-uid', '0\n');
    const r = m.run(['--yes', '--set', 'FIX_DIR_OWNER=no', ...standardSets(m)]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(`sudo chown 1000:1000 ${m.data} を実行してから`);
    expect(m.called(/^chown|^install -d/)).toBe(false);
  });

  it('グループやほかのユーザーに書き込みの権限があれば、そのまま使用する', () => {
    m = standard();
    mkdirSync(m.data, { recursive: true });
    m.put(`stat-${basename(m.data)}`, '0 1000 775\n');
    let r = m.run(['--yes', ...standardSets(m)]);
    expect(r.out).not.toContain('書き込めません');
    expect(m.called(/^chown/)).toBe(false);
    m.cleanup();

    m = standard();
    mkdirSync(m.data, { recursive: true });
    m.put(`stat-${basename(m.data)}`, '0 0 1777\n');
    r = m.run(['--yes', ...standardSets(m)]);
    expect(r.out).not.toContain('書き込めません');
  });

  it('システムのディレクトリは所有者を変更せずに停止する', () => {
    m = standard();
    m.put('owner-uid', '0\n');
    const r = m.run(['--yes', ...standardSets(m, { RING_ROOT: '/tmp' })]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      '/tmp には、Miruneの動作ユーザー（tester）が書き込めません。システムのディレクトリのため、所有者は変更しません',
    );
    expect(m.called(/^chown|^install -d/)).toBe(false);
  });
});

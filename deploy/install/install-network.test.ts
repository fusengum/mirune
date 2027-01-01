import { dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  envOf,
  envValue,
  standard,
  standardSets,
  tailscaleStatus,
  type Machine,
  type Options,
} from './harness';

/*
 * インストーラー（install.sh）の流れ：画面を開くアドレス（LANの8730、127.0.0.1のみ）と、
 * tailscale serveのためのTailscaleのログインの手伝い（設計は docs/design/plain-server.md）。
 * 偽のtailscaleは harness.ts。upは、login-urlのアドレスを出し、login-completeがあれば2秒後に接続した状態になる。
 */

let m: Machine;

afterEach(() => {
  m.cleanup();
});

const LOGIN_URL = 'https://login.tailscale.com/a/abc123';
// 待つ間隔を1秒、回数を6回（上限6秒）にする。偽のupがログインを終えるのは約2秒後
const FAST = { INSTALL_TAILSCALE_POLL: '1', INSTALL_TAILSCALE_TRIES: '6' };

/** 未ログインのTailscale。ログインのアドレスを出し、ログインを終えると接続した状態（certDomains）に替わる */
function loggedOut(opts: Options & { certDomains?: string[]; complete?: boolean } = {}): void {
  const { certDomains, complete = true, ...machine } = opts;
  m = standard(machine);
  m.put('tailscale.json', tailscaleStatus('NeedsLogin'));
  m.put('tailscale-running.json', tailscaleStatus('Running', certDomains));
  m.put('login-url', `${LOGIN_URL}\n`);
  if (complete) m.put('login-complete', '');
}

const serveCalled = () => m.called(/^sudo tailscale serve --bg --https=443 http:\/\/127\.0\.0\.1:/);

describe('LANから開く', () => {
  it('既定はLAN（0.0.0.0:8730）。.envに書かず、LANのアドレスを案内する', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(envOf(m)).not.toMatch(/MIRUNE_HTTP_ADDRESS|MIRUNE_HTTP_PORT|MIRUNE_WEB_PORT/);
    expect(r.out).toContain('LANのPC・スマホのブラウザで http://192.0.2.10:8730/ を開くと');
    expect(r.out).toContain('ログインはありません');
  });

  it('LANのアドレスが分からなければ、アドレスの書き方を示す', () => {
    m = standard();
    m.rm('ip-route.out');
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.out).toContain('http://<このマシンのアドレス>:8730/ を開くと');
  });

  it('LAN_ACCESS=noなら、.envにMIRUNE_HTTP_ADDRESS=127.0.0.1を書き、127.0.0.1のみで待ち受けると案内する', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m, { LAN_ACCESS: 'no' })]);
    expect(r.status).toBe(0);
    expect(envValue(m, 'MIRUNE_HTTP_ADDRESS')).toBe('127.0.0.1');
    expect(envValue(m, 'MIRUNE_HTTP_PORT')).toBeUndefined();
    expect(r.out).toContain('http://127.0.0.1:8730/ でのみ待ち受けています');
    expect(r.out).toContain('このマシンでtailscale serveを設定してください');
    expect(r.out).toContain('アクセスできるのはLANとTailscaleからのみです');
    expect(r.out).not.toContain('192.0.2.10');
  });

  it('HTTP_PORTを指定すると、.env・動作確認・tailscale serve・案内がそのポートになる', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m, { HTTP_PORT: '8800' })]);
    expect(r.status).toBe(0);
    expect(envValue(m, 'MIRUNE_HTTP_PORT')).toBe('8800');
    expect(m.called(/^curl .*http:\/\/127\.0\.0\.1:8800\/api\/health/)).toBe(true);
    expect(r.out).toContain('http://192.0.2.10:8800/ を開くと');
    expect(m.called(/^sudo tailscale serve --bg --https=443 http:\/\/127\.0\.0\.1:8800$/)).toBe(
      true,
    );
  });

  it('前のバージョンの.envのMIRUNE_WEB_PORTは読まない（既定の8730のまま）', () => {
    m = standard();
    expect(m.run(['--yes', ...standardSets(m)]).status).toBe(0);
    const r = m.run(['--check'], '', {});
    expect(r.out).toContain('ポート8730（画面）');
  });

  it('対話で、LANから開くか（n）とポートを答えられる', () => {
    m = standard();
    // 質問の12番目がLAN_ACCESS、13番目がHTTP_PORT（DATA_DIRは指定済み）
    const input = [...Array<string>(11).fill(''), 'n', '8801', ...Array<string>(10).fill('')].join(
      '\n',
    );
    const r = m.run(['--set', `DATA_DIR=${m.data}`], input + '\n');
    expect(r.status).toBe(0);
    expect(r.out).toContain(
      'LANのほかの端末（PC、スマホ、テレビ）から、ブラウザからアクセスできるようにしますか？',
    );
    expect(envValue(m, 'MIRUNE_HTTP_ADDRESS')).toBe('127.0.0.1');
    expect(envValue(m, 'MIRUNE_HTTP_PORT')).toBe('8801');
  });

  it('対話で答えたポートがふさがっていれば停止する', () => {
    m = standard();
    m.put('ss.out', 'LISTEN 0 4096 192.0.2.10:8802 0.0.0.0:* users:(("nginx",pid=3,fd=6))\n');
    const input = [...Array<string>(12).fill(''), '8802', ''].join('\n');
    const r = m.run(['--set', `DATA_DIR=${m.data}`], input + '\n');
    expect(r.status).toBe(1);
    expect(r.out).toContain('ポート8802は、ほかのプログラムが使用しています');
    expect(m.called(/docker compose (build|up|run)/)).toBe(false);
  });
});

describe('Tailscaleのログインの手伝い', () => {
  it('ログイン済みなら、聞かれずに既定のyesでtailscale serveを設定する（ログインは動かさない）', () => {
    m = standard();
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(m.called(/tailscale up/)).toBe(false);
    expect(serveCalled()).toBe(true);
  });

  it('未ログインの既定はno。serveもログインも動かさず、ログインのあとに実行するコマンドを案内する', () => {
    loggedOut();
    const r = m.run(['--yes', ...standardSets(m)]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('Tailscaleにログインしていません');
    expect(m.called(/tailscale up/)).toBe(false);
    expect(serveCalled()).toBe(false);
    expect(r.out).toContain(
      '  sudo tailscale up\n  sudo tailscale serve --bg --https=443 http://127.0.0.1:8730',
    );
  });

  it('未ログインでも質問は出る（既定はno）。Tailscaleのコマンドがあるため', () => {
    loggedOut();
    // 14番目の質問がTAILSCALE_SERVE。yで答えるとログインに進む（あとはGPUの確認、ディスクの見張り、最後の確認）
    const input = [...Array<string>(13).fill(''), 'y', '', '', ''].join('\n');
    const r = m.run(['--set', `DATA_DIR=${m.data}`], input + '\n', FAST);
    expect(r.out).toContain('tailscale serveを設定して');
    expect(r.out).toContain('ログインしていなければ、最後にログインを案内します） [y/N]');
    expect(r.status).toBe(0);
    expect(r.out).toContain(LOGIN_URL);
    expect(serveCalled()).toBe(true);
  });

  it('yesで未ログインなら、serveの前にtailscale upを動かし、ログインのアドレスをそのまま表示する。QRコードも添える', () => {
    loggedOut({ qrencode: true });
    const r = m.run(['--yes', ...standardSets(m, { TAILSCALE_SERVE: 'yes' })], '', FAST);
    expect(r.status).toBe(0);
    expect(r.out).toContain('Tailscaleにログインしていないため、先にログインします。');
    expect(r.out).toMatch(/実行：sudo tailscale up --timeout=\d+s/);
    expect(r.out).toContain(`  ${LOGIN_URL}`);
    expect(r.out).toContain(`QRCODE[${LOGIN_URL}]`);
    expect(r.out).toContain('ログインの完了待ちです…');
    expect(r.out).toContain('OK      Tailscaleにログインしました');
    expect(m.called(/^qrencode -t ANSIUTF8 https:\/\/login\.tailscale\.com\/a\/abc123$/)).toBe(
      true,
    );
    const log = m.calls();
    const up = log.findIndex((l) => /^sudo tailscale up --timeout=\d+s$/.test(l));
    const serve = log.findIndex((l) => l.startsWith('sudo tailscale serve --bg --https=443 '));
    expect(up).toBeGreaterThanOrEqual(0);
    expect(serve).toBeGreaterThan(up);
    expect(r.out).toContain('https://machine.example.ts.net/ でアクセスできます');
    expect(r.out).not.toContain('警告');
  });

  it('qrencodeがなければ、アドレスのみを表示する', () => {
    loggedOut();
    const r = m.run(['--yes', ...standardSets(m, { TAILSCALE_SERVE: 'yes' })], '', FAST);
    expect(r.status).toBe(0);
    expect(r.out).toContain(`  ${LOGIN_URL}`);
    expect(r.out).not.toContain('QRコード');
    expect(m.called(/qrencode/)).toBe(false);
    expect(serveCalled()).toBe(true);
  });

  it('停止中（Stopped）でも、同じようにログインして進む', () => {
    loggedOut();
    m.put('tailscale.json', tailscaleStatus('Stopped'));
    const r = m.run(['--yes', ...standardSets(m, { TAILSCALE_SERVE: 'yes' })], '', FAST);
    expect(r.status).toBe(0);
    expect(serveCalled()).toBe(true);
  });

  it('上限までにログインされなければ、serveを飛ばし、あとで実行するコマンドを案内して進む（失敗にしない）', () => {
    loggedOut({ complete: false });
    const r = m.run(['--yes', ...standardSets(m, { TAILSCALE_SERVE: 'yes' })], '', {
      INSTALL_TAILSCALE_POLL: '1',
      INSTALL_TAILSCALE_TRIES: '3',
    });
    expect(r.status).toBe(2);
    expect(r.out).toContain(`  ${LOGIN_URL}`);
    expect(r.out).toContain(
      'Tailscaleのログインが完了しなかったため、tailscale serveの設定はスキップします',
    );
    expect(r.out).toContain(
      '  sudo tailscale up\n  sudo tailscale serve --bg --https=443 http://127.0.0.1:8730',
    );
    expect(serveCalled()).toBe(false);
    // インストール自体は完了している
    expect(r.out).toContain('これからすること：');
    // 終わりの案内は、どこからでも打てるように、deployの場所を導入する
    expect(r.out).toContain(`cd ${m.deploy} && ./update/update.sh`);
    // 「deploy/..」のような、正規化していないパスを出さない
    expect(r.out).toContain(`cd ${dirname(m.deploy)} && git fetch --tags`);
    expect(r.out).not.toContain('/..');
    expect(r.out).toContain(`cd ${m.deploy} && ./install/install.sh --footprint`);
  });

  it('tailscale upがすぐ失敗したときは、その出力を見せて、serveをスキップする', () => {
    loggedOut();
    m.put('up-fail', '');
    m.rm('login-url');
    const r = m.run(['--yes', ...standardSets(m, { TAILSCALE_SERVE: 'yes' })], '', FAST);
    expect(r.status).toBe(2);
    expect(r.out).toContain('failed to connect to local tailscaled');
    expect(r.out).toContain('tailscale serveの設定はスキップします');
    expect(serveCalled()).toBe(false);
  });

  it('HTTPS証明書が無効（CertDomainsが空）なら、serveを試さずに、MagicDNSとHTTPS証明書の有効化を案内する', () => {
    m = standard();
    m.put('tailscale.json', tailscaleStatus('Running', []));
    const r = m.run(['--yes', ...standardSets(m, { TAILSCALE_SERVE: 'yes' })]);
    expect(r.status).toBe(2);
    expect(r.out).toContain('TailscaleのHTTPS証明書が有効になっていない');
    expect(r.out).toContain('https://login.tailscale.com/admin/dns');
    expect(r.out).toContain('MagicDNSとHTTPS証明書を有効にしてください（手順書3.7）');
    expect(r.out).toContain('  sudo tailscale serve --bg --https=443 http://127.0.0.1:8730');
    expect(m.called(/tailscale serve --bg/)).toBe(false);
  });

  it('ログインのあとでHTTPS証明書が無効だった場合も、同じ案内を出す', () => {
    loggedOut({ certDomains: [] });
    const r = m.run(['--yes', ...standardSets(m, { TAILSCALE_SERVE: 'yes' })], '', FAST);
    expect(r.status).toBe(2);
    expect(r.out).toContain('OK      Tailscaleにログインしました');
    expect(r.out).toContain('TailscaleのHTTPS証明書が有効になっていない');
    expect(m.called(/tailscale serve --bg/)).toBe(false);
  });

  it('tailscaleのコマンドがなければ、質問せず、ログインも動かさない。入れ方は手順書を案内する', () => {
    m = standard({ tailscale: false });
    const r = m.run(['--yes', ...standardSets(m, { TAILSCALE_SERVE: 'yes' })]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('手順書3.7');
    expect(m.called(/tailscale/)).toBe(false);
  });

  it('--dry-runでは、未ログインのときに先に実行するtailscale upを示し、何も動かさない', () => {
    loggedOut();
    const r = m.run(['--yes', '--dry-run', ...standardSets(m, { TAILSCALE_SERVE: 'yes' })]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('sudo tailscale up（Tailscaleにログインしていないときのみ');
    expect(r.out).toContain('sudo tailscale serve --bg --https=443 http://127.0.0.1:8730');
    expect(m.called(/tailscale up|tailscale serve/)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { HelpRequested, UsageError, parseAdminArgs, parseJstInstant } from './args';

describe('parseAdminArgsのcaptions', () => {
  it('extract：実体のIDと--dry-runが要る', () => {
    expect(parseAdminArgs(['captions', 'extract', '123', '--dry-run'])).toEqual({
      kind: 'captions.extract',
      mediaId: 123,
    });
    for (const bad of [
      ['captions', 'extract', '123'],
      ['captions', 'extract', '--dry-run'],
      ['captions', 'extract', '0', '--dry-run'],
      ['captions', 'extract', 'a', '--dry-run'],
      ['captions', 'extract', '1', '2', '--dry-run'],
    ]) {
      expect(() => parseAdminArgs(bad)).toThrow(UsageError);
    }
  });
});

describe('parseAdminArgsのthumbnails', () => {
  it('redo：--channel、--media、--allのどれか（--allは単独）', () => {
    expect(parseAdminArgs(['thumbnails', 'redo', '--all'])).toEqual({
      kind: 'thumbnails.redo',
      channelId: null,
      mediaId: null,
    });
    expect(parseAdminArgs(['thumbnails', 'redo', '--channel', '3'])).toEqual({
      kind: 'thumbnails.redo',
      channelId: 3,
      mediaId: null,
    });
    expect(parseAdminArgs(['thumbnails', 'redo', '--media', '9', '--channel', '3'])).toEqual({
      kind: 'thumbnails.redo',
      channelId: 3,
      mediaId: 9,
    });
    for (const bad of [
      ['thumbnails', 'redo'],
      ['thumbnails', 'redo', '--all', '--media', '1'],
      ['thumbnails', 'redo', '--media', '0'],
    ]) {
      expect(() => parseAdminArgs(bad)).toThrow(UsageError);
    }
  });
});

describe('parseAdminArgsのtelops', () => {
  it('status、set、requeue', () => {
    expect(parseAdminArgs(['telops', 'status'])).toEqual({ kind: 'telops.status' });
    expect(parseAdminArgs(['telops', 'set', '--enabled', 'off', '--genres', '5, 15'])).toEqual({
      kind: 'telops.set',
      enabled: false,
      genres: [5, 15],
    });
    expect(parseAdminArgs(['telops', 'requeue'])).toEqual({
      kind: 'telops.requeue',
      recordingId: null,
    });
    expect(parseAdminArgs(['telops', 'requeue', '--recording', '7'])).toEqual({
      kind: 'telops.requeue',
      recordingId: 7,
    });
  });

  it('変更する項目がない、値が正しくない、--failedと --recordingの同時は断る', () => {
    for (const bad of [
      ['telops', 'set'],
      ['telops', 'set', '--enabled', 'yes'],
      ['telops', 'set', '--genres', '16'],
      ['telops', 'requeue', '--failed', '--recording', '7'],
    ]) {
      expect(() => parseAdminArgs(bad)).toThrow(UsageError);
    }
  });
});

describe('parseAdminArgsのtranscripts', () => {
  it('status、set、requeue', () => {
    expect(parseAdminArgs(['transcripts', 'status'])).toEqual({ kind: 'transcripts.status' });
    expect(parseAdminArgs(['transcripts', 'set', '--enabled', 'off', '--genres', '3, 15'])).toEqual(
      {
        kind: 'transcripts.set',
        enabled: false,
        genres: [3, 15],
      },
    );
    expect(parseAdminArgs(['transcripts', 'requeue'])).toEqual({
      kind: 'transcripts.requeue',
      recordingId: null,
    });
    expect(parseAdminArgs(['transcripts', 'requeue', '--recording', '7'])).toEqual({
      kind: 'transcripts.requeue',
      recordingId: 7,
    });
  });

  it('変更する項目がない、値が正しくない、--failedと --recordingの同時は断る', () => {
    for (const bad of [
      ['transcripts', 'set'],
      ['transcripts', 'set', '--enabled', 'yes'],
      ['transcripts', 'set', '--genres', 'a'],
      ['transcripts', 'set', '--genres', '16'],
      ['transcripts', 'requeue', '--failed', '--recording', '7'],
      ['transcripts', 'requeue', '--recording', '0'],
    ]) {
      expect(() => parseAdminArgs(bad)).toThrow(UsageError);
    }
  });

  it('run：実体のIDと--dry-runが要る。--asr-urlと--no-captionsは任意', () => {
    expect(parseAdminArgs(['transcripts', 'run', '123', '--dry-run'])).toEqual({
      kind: 'transcripts.run',
      mediaId: 123,
      asrUrl: null,
      noCaptions: false,
    });
    expect(
      parseAdminArgs([
        ...['transcripts', 'run', '7', '--dry-run'],
        ...['--asr-url', 'http://asr:9200', '--no-captions'],
      ]),
    ).toEqual({
      kind: 'transcripts.run',
      mediaId: 7,
      asrUrl: 'http://asr:9200',
      noCaptions: true,
    });
    for (const bad of [
      ['transcripts', 'run', '123'],
      ['transcripts', 'run', '--dry-run'],
      ['transcripts', 'run', '0', '--dry-run'],
      ['transcripts', 'run', '1', '2', '--dry-run'],
    ]) {
      expect(() => parseAdminArgs(bad)).toThrow(UsageError);
    }
  });
});

describe('parseAdminArgsのconvert', () => {
  it('drain：既定は待たず、--waitで待つ。--timeoutは分（既定60）', () => {
    expect(parseAdminArgs(['convert', 'drain'])).toEqual({
      kind: 'convert.drain',
      wait: false,
      timeoutMinutes: 60,
    });
    expect(parseAdminArgs(['convert', 'drain', '--wait', '--timeout', '90'])).toEqual({
      kind: 'convert.drain',
      wait: true,
      timeoutMinutes: 90,
    });
  });

  it('drain：--timeoutは1分以上1日以下の整数', () => {
    for (const bad of ['0', '-3', '1441', 'abc', '1.5']) {
      expect(() => parseAdminArgs(['convert', 'drain', '--timeout', bad])).toThrow(UsageError);
    }
  });

  it('resumeとstatus', () => {
    expect(parseAdminArgs(['convert', 'resume'])).toEqual({ kind: 'convert.resume' });
    expect(parseAdminArgs(['convert', 'status'])).toEqual({ kind: 'convert.status' });
    expect(() => parseAdminArgs(['convert', 'status', '--wait'])).toThrow(UsageError);
    expect(() => parseAdminArgs(['convert', 'nope'])).toThrow(UsageError);
  });
});

describe('parseAdminArgs', () => {
  it('localのマシンとチューナー', () => {
    expect(parseAdminArgs(['host', 'add', '--name', 'local', '--kind', 'local'])).toEqual({
      kind: 'host.add',
      name: 'local',
      hostKind: 'local',
      url: null,
    });
    expect(
      parseAdminArgs([
        'tuner',
        'add',
        '--host',
        'local',
        '--name',
        'pt3-t1',
        '--band',
        'gr',
        '--role',
        'timeshift',
        '--command',
        'recdvb --dev 1 {{{channel}}} {{{duration}}} -',
      ]),
    ).toEqual({
      kind: 'tuner.add',
      host: 'local',
      name: 'pt3-t1',
      band: 'gr',
      role: 'timeshift',
      command: 'recdvb --dev 1 {{{channel}}} {{{duration}}} -',
      preset: null,
      order: 0,
    });
  });

  it('ネットワーク越しのマシンには --urlが要り、localには付けられない', () => {
    expect(() => parseAdminArgs(['host', 'add', '--name', 'pc', '--kind', 'mirakc'])).toThrow(
      /--url/,
    );
    expect(() =>
      parseAdminArgs(['host', 'add', '--name', 'l', '--kind', 'local', '--url', 'http://x']),
    ).toThrow(UsageError);
  });

  it('局：既定の日数は2、--timeshiftで全録、--no-timeshiftで外す', () => {
    const base = [
      'channel',
      'add',
      '--network-id',
      '32738',
      '--service-id',
      '1040',
      '--name',
      '日テレ',
      '--type',
      'GR',
      '--channel',
      '25',
    ];
    expect(parseAdminArgs(base)).toMatchObject({ timeshift: false, ringDays: 2, storage: null });
    expect(parseAdminArgs([...base, '--timeshift', '--ring-days', '1.5'])).toMatchObject({
      timeshift: true,
      ringDays: 1.5,
    });
    expect(
      parseAdminArgs(['channel', 'set', '--service', '3273801040', '--no-timeshift']),
    ).toMatchObject({ mirakcServiceId: 3273801040, timeshift: false });
  });

  it('保存先のパスは絶対パスで、末尾の / を落とす', () => {
    expect(
      parseAdminArgs([
        'storage',
        'add',
        '--name',
        'r',
        '--kind',
        'ring',
        '--path',
        '/srv/mirune/ring/',
      ]),
    ).toMatchObject({ path: '/srv/mirune/ring', enabled: true });
    expect(() =>
      parseAdminArgs(['storage', 'add', '--name', 'r', '--kind', 'ring', '--path', 'ring']),
    ).toThrow(/--path/);
  });

  it('mirakc reserve-busy', () => {
    expect(parseAdminArgs(['mirakc', 'reserve-busy'])).toEqual({ kind: 'mirakc.reserveBusy' });
  });

  it('mirakc generate：Bは --outを省ける（Bの状態ディレクトリのnext/ に置く）。Bにも --reloadを付けられる', () => {
    expect(parseAdminArgs(['mirakc', 'generate', '--reload'])).toEqual({
      kind: 'mirakc.generate',
      target: 'all',
      out: null,
      reload: 'always',
      remotePriority: 0,
      reassign: false,
    });
    expect(parseAdminArgs(['mirakc', 'generate', '--target', 'b', '--reload'])).toEqual({
      kind: 'mirakc.generate',
      target: 'b',
      out: null,
      reload: 'always',
      remotePriority: 0,
      reassign: false,
    });
    expect(parseAdminArgs(['mirakc', 'generate', '--target', 'a', '--reassign'])).toMatchObject({
      target: 'a',
      reassign: true,
    });
    expect(
      parseAdminArgs(['mirakc', 'generate', '--target', 'b', '--reload-if-changed']),
    ).toMatchObject({ reload: 'ifChanged' });
    expect(parseAdminArgs(['mirakc', 'generate'])).toMatchObject({ reload: 'never' });
    expect(() => parseAdminArgs(['mirakc', 'generate', '--reload', '--reload-if-changed'])).toThrow(
      UsageError,
    );
    // 全録を次のメンテナンス時刻に反映する（更新のコマンドが使う）。Aのみ、ほかの反映の指定と一緒にしない
    expect(
      parseAdminArgs(['mirakc', 'generate', '--target', 'a', '--at-maintenance']),
    ).toMatchObject({ target: 'a', reload: 'atMaintenance' });
    for (const args of [
      ['--at-maintenance'],
      ['--target', 'b', '--at-maintenance'],
      ['--target', 'a', '--at-maintenance', '--reload'],
      ['--target', 'a', '--at-maintenance', '--out', '/tmp/x'],
    ]) {
      expect(() => parseAdminArgs(['mirakc', 'generate', ...args])).toThrow(UsageError);
    }
    expect(() => parseAdminArgs(['mirakc', 'generate', '--target', 'c'])).toThrow(UsageError);
    // 優先度の基準は負も指定できる（-10〜10。負の値は --remote-priority=-3の形で渡す）
    expect(parseAdminArgs(['mirakc', 'generate', '--remote-priority=-3'])).toMatchObject({
      remotePriority: -3,
    });
    expect(() => parseAdminArgs(['mirakc', 'generate', '--remote-priority=-11'])).toThrow(
      UsageError,
    );
    expect(() => parseAdminArgs(['mirakc', 'generate', '--remote-priority', '11'])).toThrow(
      UsageError,
    );
    // 両方を作るときは置き場が2つあるので、--outは対象を1つに決めたときのみ
    expect(() => parseAdminArgs(['mirakc', 'generate', '--out', '/tmp/x'])).toThrow(UsageError);
  });

  it('tuner command-revert', () => {
    expect(parseAdminArgs(['tuner', 'command-revert'])).toEqual({ kind: 'tuner.command-revert' });
  });

  it('tuner set：用途などだけを変える。変更する項目がなければエラー', () => {
    expect(
      parseAdminArgs(['tuner', 'set', '--host', 'local', '--name', 'pt3-t3', '--role', 'reserve']),
    ).toEqual({
      kind: 'tuner.set',
      host: 'local',
      name: 'pt3-t3',
      role: 'reserve',
      band: null,
      order: null,
      lnb: null,
    });
    expect(
      parseAdminArgs(['tuner', 'set', '--host', 'local', '--name', 's1', '--lnb', 'on']),
    ).toMatchObject({ kind: 'tuner.set', lnb: true });
    expect(() => parseAdminArgs(['tuner', 'set', '--host', 'local', '--name', 'pt3-t3'])).toThrow(
      /変更する項目/,
    );
    expect(() =>
      parseAdminArgs(['tuner', 'set', '--host', 'local', '--name', 'x', '--role', 'rsv']),
    ).toThrow(UsageError);
  });

  it('channel set：--timeshiftで全録に入れ、--no-timeshiftで外す', () => {
    expect(
      parseAdminArgs(['channel', 'set', '--service', '3273601024', '--no-timeshift']),
    ).toMatchObject({ kind: 'channel.set', mirakcServiceId: 3273601024, timeshift: false });
    expect(
      parseAdminArgs(['channel', 'set', '--service', '3273601024', '--timeshift']),
    ).toMatchObject({ timeshift: true });
  });

  it('局の取り込みはURLかファイルのどちらか1つ', () => {
    expect(parseAdminArgs(['channel', 'import', '--from-file', '-'])).toMatchObject({
      fromFile: '-',
      fromUrl: null,
    });
    expect(() => parseAdminArgs(['channel', 'import'])).toThrow(UsageError);
    expect(() =>
      parseAdminArgs(['channel', 'import', '--from-file', '-', '--from-url', 'http://x']),
    ).toThrow(UsageError);
  });

  it('--helpはどの操作でも使い方を返す（エラーにしない）', () => {
    expect(() => parseAdminArgs(['channel', 'set', '--help'])).toThrow(HelpRequested);
    expect(() => parseAdminArgs(['mirakc', 'generate', '--help'])).toThrow(HelpRequested);
    expect(() => parseAdminArgs(['host', 'add', '-h'])).toThrow(HelpRequested);
    expect(() => parseAdminArgs(['--help'])).toThrow(HelpRequested);
  });

  it('間違いはUsageError', () => {
    expect(() => parseAdminArgs([])).toThrow(UsageError);
    expect(() => parseAdminArgs(['host', 'nothing'])).toThrow(UsageError);
    expect(() => parseAdminArgs(['host', 'list', '--bogus'])).toThrow(UsageError);
    expect(() =>
      parseAdminArgs([
        'tuner',
        'add',
        '--host',
        'l',
        '--name',
        'x',
        '--band',
        'uhf',
        '--role',
        'timeshift',
      ]),
    ).toThrow(/--band/);
  });
});

describe('自動削除と通知のコマンド', () => {
  it('retention-planは1語でも2語でも書け、--free-percentで空きを仮定する', () => {
    expect(parseAdminArgs(['retention-plan'])).toEqual({
      kind: 'retention.plan',
      freePercent: null,
    });
    expect(parseAdminArgs(['retention', 'plan', '--free-percent', '3.5'])).toEqual({
      kind: 'retention.plan',
      freePercent: 3.5,
    });
    expect(() => parseAdminArgs(['retention-plan', '--free-percent', '120'])).toThrow(
      /--free-percent/,
    );
    expect(() => parseAdminArgs(['retention-plan', '--free-percent', 'abc'])).toThrow(UsageError);
  });

  it('programs-planは引数なしで、2語でも書ける', () => {
    expect(parseAdminArgs(['programs-plan'])).toEqual({ kind: 'programs.plan' });
    expect(parseAdminArgs(['programs', 'plan'])).toEqual({ kind: 'programs.plan' });
  });

  it('store-modeは番組の残し方を見る・変える', () => {
    expect(parseAdminArgs(['store-mode'])).toEqual({ kind: 'store.mode', set: null });
    expect(parseAdminArgs(['store-mode', '--set', 'dr'])).toEqual({
      kind: 'store.mode',
      set: 'dr',
    });
    expect(() => parseAdminArgs(['store-mode', '--set', 'x'])).toThrow(UsageError);
  });

  it('retention-setは有効・無効と上限を変える', () => {
    expect(parseAdminArgs(['retention-set', '--disable'])).toEqual({
      kind: 'retention.set',
      enabled: false,
      maxDeletes: null,
    });
    expect(parseAdminArgs(['retention', 'set', '--enable', '--max-deletes', '100'])).toEqual({
      kind: 'retention.set',
      enabled: true,
      maxDeletes: 100,
    });
    expect(() => parseAdminArgs(['retention-set'])).toThrow(UsageError);
    expect(() => parseAdminArgs(['retention-set', '--enable', '--disable'])).toThrow(UsageError);
    expect(() => parseAdminArgs(['retention-set', '--max-deletes', '0'])).toThrow(/--max-deletes/);
  });

  it('keep usage、keep retry（番組を指す／すべて）', () => {
    expect(parseAdminArgs(['keep', 'usage'])).toEqual({ kind: 'keep.usage' });
    expect(parseAdminArgs(['keep', 'retry'])).toEqual({ kind: 'keep.retry', programId: null });
    expect(parseAdminArgs(['keep', 'retry', '--program', '327380104010752'])).toEqual({
      kind: 'keep.retry',
      programId: 327380104010752,
    });
    expect(() => parseAdminArgs(['keep', 'retry', '--program', '0'])).toThrow(/--program/);
  });

  it('keep delayは0〜1440分', () => {
    expect(parseAdminArgs(['keep', 'delay', '--minutes', '5'])).toEqual({
      kind: 'keep.delay',
      minutes: 5,
    });
    expect(parseAdminArgs(['keep', 'delay', '--minutes', '0'])).toEqual({
      kind: 'keep.delay',
      minutes: 0,
    });
    expect(() => parseAdminArgs(['keep', 'delay', '--minutes', '-1'])).toThrow(/--minutes/);
    expect(() => parseAdminArgs(['keep', 'delay', '--minutes', '2000'])).toThrow(/--minutes/);
    expect(() => parseAdminArgs(['keep', 'delay'])).toThrow(UsageError);
  });

  it('detached list、detached purgeは --serviceか --allのどちらか1つ', () => {
    expect(parseAdminArgs(['detached', 'list'])).toEqual({ kind: 'detached.list' });
    expect(parseAdminArgs(['detached', 'purge', '--service', '3273601024'])).toEqual({
      kind: 'detached.purge',
      serviceId: 3273601024,
    });
    expect(parseAdminArgs(['detached', 'purge', '--all'])).toEqual({
      kind: 'detached.purge',
      serviceId: null,
    });
    expect(() => parseAdminArgs(['detached', 'purge'])).toThrow(UsageError);
    expect(() => parseAdminArgs(['detached', 'purge', '--all', '--service', '1'])).toThrow(
      UsageError,
    );
    expect(() => parseAdminArgs(['detached', 'purge', '--service', 'abc'])).toThrow(UsageError);
  });

  it('logos collectは --groupか --all（どちらも付けないと足りない電波）。同時には付けられない', () => {
    expect(parseAdminArgs(['logos', 'collect'])).toEqual({
      kind: 'logos.collect',
      group: null,
      all: false,
    });
    expect(parseAdminArgs(['logos', 'collect', '--group', 'GR25'])).toEqual({
      kind: 'logos.collect',
      group: 'GR25',
      all: false,
    });
    expect(parseAdminArgs(['logos', 'collect', '--all'])).toEqual({
      kind: 'logos.collect',
      group: null,
      all: true,
    });
    expect(() => parseAdminArgs(['logos', 'collect', '--group', 'GR25', '--all'])).toThrow(
      UsageError,
    );
    expect(parseAdminArgs(['logos', 'list'])).toEqual({ kind: 'logos.list' });
  });

  it('notify-testとnotify test、notify show', () => {
    expect(parseAdminArgs(['notify-test'])).toEqual({
      kind: 'notify.test',
      notificationKind: null,
    });
    expect(parseAdminArgs(['notify', 'test'])).toEqual({
      kind: 'notify.test',
      notificationKind: null,
    });
    expect(parseAdminArgs(['notify', 'show'])).toEqual({ kind: 'notify.show' });
  });

  it('notify-test --kindは試せる種類のみ', () => {
    expect(parseAdminArgs(['notify-test', '--kind', 'signal_errors'])).toEqual({
      kind: 'notify.test',
      notificationKind: 'signal_errors',
    });
    expect(parseAdminArgs(['notify', 'test', '--kind', 'host_down'])).toEqual({
      kind: 'notify.test',
      notificationKind: 'host_down',
    });
    expect(() => parseAdminArgs(['notify-test', '--kind', 'bogus'])).toThrow(UsageError);
    // 試せない種類（実際の出来事に結びつかないtest自身など）も断る
    expect(() => parseAdminArgs(['notify-test', '--kind', 'test'])).toThrow(UsageError);
  });

  it('notify set-webhookは --urlか --clearのどちらか1つ。URLはDiscordのものだけ', () => {
    const url = 'https://discord.com/api/webhooks/123456789/abc-DEF_123';
    expect(parseAdminArgs(['notify', 'set-webhook', '--url', url])).toEqual({
      kind: 'notify.set-webhook',
      url,
    });
    expect(parseAdminArgs(['notify', 'set-webhook', '--clear'])).toEqual({
      kind: 'notify.set-webhook',
      url: null,
    });
    expect(parseAdminArgs(['notify', 'set-webhook', '--url', '-'])).toEqual({
      kind: 'notify.set-webhook',
      url: '-',
    });
    expect(() => parseAdminArgs(['notify', 'set-webhook'])).toThrow(UsageError);
    expect(() => parseAdminArgs(['notify', 'set-webhook', '--url', url, '--clear'])).toThrow(
      UsageError,
    );
    expect(() =>
      parseAdminArgs(['notify', 'set-webhook', '--url', 'https://example.com/hook']),
    ).toThrow(/Discord/);
  });

  it('URLを間違えても、エラーにURLを出さない', () => {
    const secret = 'https://example.com/api/webhooks/1/very-secret-token';
    try {
      parseAdminArgs(['notify', 'set-webhook', '--url', secret]);
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain('very-secret-token');
    }
  });
});

describe('access', () => {
  it('status', () => {
    expect(parseAdminArgs(['access', 'status'])).toEqual({ kind: 'access.status' });
  });

  it('viewer list / pin-off / migrate-preview（ユーザー。docs/design/users.md §14）', () => {
    expect(parseAdminArgs(['viewer', 'list'])).toEqual({ kind: 'viewer.list' });
    expect(parseAdminArgs(['viewer', 'pin-off', 'はるか'])).toEqual({
      kind: 'viewer.pin-off',
      viewer: 'はるか',
    });
    expect(parseAdminArgs(['viewer', 'migrate-preview'])).toEqual({
      kind: 'viewer.migrate-preview',
    });
    expect(() => parseAdminArgs(['viewer', 'pin-off'])).toThrow();
  });

  it('custom-command-on / custom-command-off（受信コマンドの手入力を許す、許さない）', () => {
    expect(parseAdminArgs(['access', 'custom-command-on'])).toEqual({
      kind: 'access.custom-command',
      allow: true,
    });
    expect(parseAdminArgs(['access', 'custom-command-off'])).toEqual({
      kind: 'access.custom-command',
      allow: false,
    });
  });
});

describe('parseAdminArgsのbackup', () => {
  it('backup nowとbackup list', () => {
    expect(parseAdminArgs(['backup', 'now'])).toEqual({ kind: 'backup.now', label: null });
    expect(parseAdminArgs(['backup', 'list'])).toEqual({ kind: 'backup.list' });
  });

  it('update infoは --jsonを省ける', () => {
    expect(parseAdminArgs(['update', 'info'])).toEqual({ kind: 'update.info', json: false });
    expect(parseAdminArgs(['update', 'info', '--json'])).toEqual({
      kind: 'update.info',
      json: true,
    });
  });

  it('backup restoreは名前を1つ取り、--yesと --forceは省ける', () => {
    expect(parseAdminArgs(['backup', 'restore', 'mirune-20261108-033000.dump'])).toEqual({
      kind: 'backup.restore',
      name: 'mirune-20261108-033000.dump',
      yes: false,
      force: false,
    });
    expect(
      parseAdminArgs(['backup', 'restore', 'mirune-20261108-033000.dump', '--yes', '--force']),
    ).toMatchObject({ yes: true, force: true });
    // オプションが名前の前にあってもよい
    expect(
      parseAdminArgs(['backup', 'restore', '--yes', 'mirune-before-restore-20261108-033000.dump']),
    ).toMatchObject({ name: 'mirune-before-restore-20261108-033000.dump', yes: true });
  });

  it('名前がない、2つ以上、置き場の外を指せる形は断る', () => {
    expect(() => parseAdminArgs(['backup', 'restore'])).toThrow(UsageError);
    expect(() => parseAdminArgs(['backup', 'restore', 'a', 'b'])).toThrow(UsageError);
    expect(() => parseAdminArgs(['backup', 'restore', '../etc/passwd'])).toThrow(/名前の形/);
    expect(() => parseAdminArgs(['backup', 'restore', '/tmp/mirune-20261108-033000.dump'])).toThrow(
      /名前の形/,
    );
  });

  it('backup now --labelはbefore-resetだけ受け付ける（初期化の直前の控え）', () => {
    expect(parseAdminArgs(['backup', 'now', '--label', 'before-reset'])).toEqual({
      kind: 'backup.now',
      label: 'before-reset',
    });
    expect(() => parseAdminArgs(['backup', 'now', '--label', 'other'])).toThrow(/before-reset/);
    expect(() => parseAdminArgs(['backup', 'now', '--label'])).toThrow(UsageError);
  });

  it('backup nowに位置引数は付けられない', () => {
    expect(() => parseAdminArgs(['backup', 'now', 'x'])).toThrow(UsageError);
  });
});

describe('parseAdminArgsのreport recording', () => {
  it('既定は、期間なし（直近7日）、2秒、Markdown', () => {
    expect(parseAdminArgs(['report', 'recording'])).toEqual({
      kind: 'report.recording',
      from: null,
      to: null,
      gapSeconds: 2,
      json: false,
    });
  });

  it('日付は日本時間の0時、日時は日本時間の時刻。--gap-secondsと --json', () => {
    expect(
      parseAdminArgs([
        'report',
        'recording',
        '--from',
        '2026-11-10',
        '--to',
        '2026-11-17T10:30',
        '--gap-seconds',
        '5',
        '--json',
      ]),
    ).toEqual({
      kind: 'report.recording',
      from: new Date('2026-11-09T15:00:00Z'),
      to: new Date('2026-11-17T01:30:00Z'),
      gapSeconds: 5,
      json: true,
    });
  });

  it('日時の形が違う、存在しない日付、始まりが終わり以降、秒が範囲外は使い方の間違い', () => {
    for (const args of [
      ['--from', '2026/11/10'],
      ['--from', '2026-11-31'],
      ['--to', '2026-11-10T25:00'],
      ['--from', '2026-11-11', '--to', '2026-11-10'],
      ['--from', '2026-11-10', '--to', '2026-11-10'],
      ['--gap-seconds', '0'],
      ['--gap-seconds', 'abc'],
      ['--nope'],
    ]) {
      expect(() => parseAdminArgs(['report', 'recording', ...args])).toThrow(UsageError);
    }
  });

  it('parseJstInstant', () => {
    expect(parseJstInstant('2026-11-10')).toEqual(new Date('2026-11-09T15:00:00Z'));
    expect(parseJstInstant('2026-11-10 04:05')).toEqual(new Date('2026-11-09T19:05:00Z'));
    expect(parseJstInstant('2026-02-29')).toBeNull();
    expect(parseJstInstant('')).toBeNull();
  });
});

describe('parseAdminArgsのreset（全録の環境の初期化）', () => {
  const flag = '--yes-delete-all-recordings';

  it('planとverifyは読むだけなので、確認の印は要らない', () => {
    expect(parseAdminArgs(['reset', 'plan'])).toEqual({
      kind: 'reset.plan',
      json: false,
      purgeBackups: false,
    });
    expect(parseAdminArgs(['reset', 'plan', '--json', '--purge-backups'])).toEqual({
      kind: 'reset.plan',
      json: true,
      purgeBackups: true,
    });
    expect(parseAdminArgs(['reset', 'verify'])).toEqual({
      kind: 'reset.verify',
      json: false,
      expectUsers: null,
    });
    expect(parseAdminArgs(['reset', 'verify', '--json', '--expect-users', '3'])).toEqual({
      kind: 'reset.verify',
      json: true,
      expectUsers: 3,
    });
    expect(() => parseAdminArgs(['reset', 'verify', '--expect-users', 'x'])).toThrow(UsageError);
  });

  it('files、db、redisは --yes-delete-all-recordingsがなければ使い方の間違い（何もしない）', () => {
    for (const step of ['files', 'db', 'redis']) {
      expect(() => parseAdminArgs(['reset', step])).toThrow(UsageError);
      expect(() => parseAdminArgs(['reset', step])).toThrow(/yes-delete-all-recordings/);
    }
    expect(parseAdminArgs(['reset', 'files', flag])).toEqual({
      kind: 'reset.files',
      purgeBackups: false,
    });
    expect(parseAdminArgs(['reset', 'files', flag, '--purge-backups'])).toEqual({
      kind: 'reset.files',
      purgeBackups: true,
    });
    expect(parseAdminArgs(['reset', 'db', flag])).toEqual({ kind: 'reset.db' });
    expect(parseAdminArgs(['reset', 'redis', flag])).toEqual({ kind: 'reset.redis' });
  });

  it('知らない段、知らないオプション、位置引数は使い方の間違い', () => {
    expect(() => parseAdminArgs(['reset', 'all', flag])).toThrow(UsageError);
    expect(() => parseAdminArgs(['reset', 'db', flag, '--nope'])).toThrow(UsageError);
    expect(() => parseAdminArgs(['reset', 'db', flag, 'extra'])).toThrow(UsageError);
    expect(() => parseAdminArgs(['reset'])).toThrow(UsageError);
  });
});

describe('parseAdminArgsのtimeshift check', () => {
  it('引数なしで読める', () => {
    expect(parseAdminArgs(['timeshift', 'check'])).toEqual({ kind: 'timeshift.check' });
  });
});

describe('parseAdminArgsのtelops run', () => {
  it('実体のIDと--dry-runが要る。--asr-urlと--dumpは任意', () => {
    expect(parseAdminArgs(['telops', 'run', '12', '--dry-run'])).toEqual({
      kind: 'telops.run',
      mediaId: 12,
      asrUrl: null,
      dump: null,
    });
    expect(
      parseAdminArgs([
        'telops',
        'run',
        '12',
        '--dry-run',
        '--asr-url',
        'http://asr:9200',
        '--dump',
        'x.json',
      ]),
    ).toEqual({ kind: 'telops.run', mediaId: 12, asrUrl: 'http://asr:9200', dump: 'x.json' });
    for (const bad of [
      ['telops', 'run', '12'],
      ['telops', 'run', '--dry-run'],
      ['telops', 'run', '0', '--dry-run'],
      ['telops', 'run', '1', '2', '--dry-run'],
    ]) {
      expect(() => parseAdminArgs(bad)).toThrow(UsageError);
    }
  });
});

describe('parseAdminArgsのstoryboards', () => {
  it('build：既定は対象すべて・待ちなし。--media・--kind・--limit・--pause・--force・--dry-runで絞る', () => {
    expect(parseAdminArgs(['storyboards', 'build'])).toEqual({
      kind: 'storyboards.build',
      mediaId: null,
      mediaKind: null,
      limit: null,
      pauseSec: 0,
      force: false,
      dryRun: false,
    });
    expect(
      parseAdminArgs([
        ...['storyboards', 'build', '--media', '12', '--kind', 'broadcast'],
        ...['--limit', '5', '--pause', '2.5', '--force', '--dry-run'],
      ]),
    ).toEqual({
      kind: 'storyboards.build',
      mediaId: 12,
      mediaKind: 'broadcast',
      limit: 5,
      pauseSec: 2.5,
      force: true,
      dryRun: true,
    });
  });
  it('build：値が正しくなければ使い方の間違い', () => {
    for (const bad of [
      ['storyboards', 'build', '--kind', 'ring'],
      ['storyboards', 'build', '--limit', '0'],
      ['storyboards', 'build', '--media', 'x'],
      ['storyboards', 'build', '--pause', '-1'],
    ]) {
      expect(() => parseAdminArgs(bad)).toThrow(UsageError);
    }
  });
});

describe('export', () => {
  it('target addの既定と指定', () => {
    expect(parseAdminArgs(['export', 'target', 'add', '--name', 'NAS', '--dir', 'nas1'])).toEqual({
      kind: 'export.targetAdd',
      name: 'NAS',
      dir: 'nas1',
      scope: 'kept',
      content: 'converted',
      fallback: true,
      layout: 'series',
      existing: true,
      yes: false,
    });
    expect(
      parseAdminArgs(
        'export target add --name NAS --dir nas1 --scope all --no-fallback --no-existing'.split(
          ' ',
        ),
      ),
    ).toMatchObject({ scope: 'all', fallback: false, existing: false });
  });
  it('set、redo、間違い', () => {
    expect(parseAdminArgs('export target set 2 --enabled off'.split(' '))).toMatchObject({
      kind: 'export.targetSet',
      id: 2,
      enabled: false,
      scope: null,
    });
    expect(parseAdminArgs('export redo --target 2'.split(' '))).toEqual({
      kind: 'export.redo',
      targetId: 2,
      programId: null,
    });
    for (const bad of ['export target', 'export target set 2', 'export target remove']) {
      expect(() => parseAdminArgs(bad.split(' '))).toThrow(UsageError);
    }
  });
});

describe('export targetの名前とフォルダー名の検査（設定の画面と同じ）', () => {
  it('41文字の名前、ドットで始まる・区切りを含むフォルダー名は受け付けない', () => {
    const add = (name: string, dir: string) => () =>
      parseAdminArgs(['export', 'target', 'add', '--name', name, '--dir', dir]);
    expect(add('あ'.repeat(40), 'nas1')).not.toThrow();
    expect(add('あ'.repeat(41), 'nas1')).toThrow();
    expect(add('NAS', '.hidden')).toThrow();
    expect(add('NAS', 'a/b')).toThrow();
  });
});

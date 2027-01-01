import { describe, expect, it } from 'vitest';
import type { SignalDaySummary } from '@mirune/shared/domain';
import {
  type HomeStatusInput,
  applyDismissals,
  dismissibleKeys,
  signalAlertKey,
  summarizeHomeStatus,
} from './home-messages';

const channel = (
  name: string,
  over: Partial<HomeStatusInput['channels'][number]> = {},
): HomeStatusInput['channels'][number] => ({
  name,
  timeshiftEnabled: true,
  recording: true,
  signalToday: null,
  convertQueued: 0,
  convertActive: 0,
  convertFailed: 0,
  ...over,
});

/** 今日、基準を超えた番組があるときのまとめ */
const signal = (over: Partial<SignalDaySummary> = {}): SignalDaySummary => ({
  programs: 2,
  programIds: [11, 12],
  tei: 5000,
  ccErrors: 1800,
  scrambled: 0,
  cause: 'reception',
  worst: {
    programId: 1,
    programName: '番組',
    tei: 4000,
    ccErrors: 1000,
    durationMs: 3_600_000,
    perMinute: 83,
  },
  ...over,
});

const TB = 1_000_000_000_000;
const base: HomeStatusInput = {
  channels: [channel('NHK総合'), channel('日テレ'), channel('TBS', { timeshiftEnabled: false })],
  archive: [{ totalBytes: 8 * TB, usedBytes: 1.5 * TB }],
  hosts: [{ label: 'このマシン（録画サーバー）', status: 'online' }],
};

describe('summarizeHomeStatus', () => {
  it('更新中は、色や異常の文に影響せず、確認済みの取り除きでも残る', () => {
    expect(summarizeHomeStatus(base).updating).toBe(false);
    const status = summarizeHomeStatus({ ...base, updating: true, newVersion: '9999.0.0' });
    expect(status.updating).toBe(true);
    expect(status.alerts).toEqual([]);
    expect(status.tone).toBe('ok');
    expect(applyDismissals(status, ['release:9999.0.0']).updating).toBe(true);
  });

  it('終わった更新の結果を知らせにする。赤は失敗のときのみで、全録の色と異常の文には影響しない', () => {
    const outcome = (over: Partial<NonNullable<HomeStatusInput['updateOutcome']>>) =>
      summarizeHomeStatus({
        ...base,
        newVersion: '9999.0.0',
        updateOutcome: {
          taskId: 7,
          kind: 'update-apply',
          outcome: 'done',
          version: '0.12.0',
          warningCount: 0,
          autoRolledBackTo: null,
          ...over,
        },
      });
    const done = outcome({});
    expect(done.notices.map((n) => [n.key, n.tone, n.text])).toEqual([
      ['update:7', 'info', 'v0.12.0に更新しました。'],
      ['release:9999.0.0', 'info', '新しいバージョン（v9999.0.0）があります。'],
    ]);
    expect(done.tone).toBe('ok');
    expect(done.alerts).toEqual([]);
    expect(outcome({ outcome: 'warning', warningCount: 2 }).notices[0]).toMatchObject({
      tone: 'info',
      text: '更新は完了しましたが、確認が必要な項目が2件あります。',
    });
    expect(outcome({ outcome: 'failed' }).notices[0]).toMatchObject({
      tone: 'danger',
      text: '更新を完了できませんでした。',
    });
    expect(outcome({ outcome: 'failed', autoRolledBackTo: '0.11.0' }).notices[0]?.text).toBe(
      '更新を完了できなかったため、元のバージョン（v0.11.0）に復元しました。',
    );
    expect(outcome({ kind: 'update-rollback', version: '0.11.0' }).notices[0]?.text).toBe(
      'v0.11.0に復元しました。',
    );
    expect(outcome({ kind: 'update-rollback', outcome: 'failed' }).notices[0]).toMatchObject({
      tone: 'danger',
      text: '元のバージョンに復元できませんでした。',
    });
    // 「確認しました」で消える
    expect(applyDismissals(done, ['update:7']).notices.map((n) => n.key)).toEqual([
      'release:9999.0.0',
    ]);
  });

  it('異常がなければokで、全録・空き容量・変換待ちを短く出す', () => {
    const status = summarizeHomeStatus(base);
    expect(status.tone).toBe('ok');
    expect(status.alerts).toEqual([]);
    expect(status.noChannels).toBe(false);
    expect(status.items.map((item) => `${item.label}：${item.value}`)).toEqual([
      '全録：2チャンネルを録画中',
      '空き容量：6.5 TB（81 %）',
      '変換待ち：なし',
    ]);
  });

  it('DR（放送画質）のまま残す間は、変換待ちの代わりにDRを残す処理の待ちを数え、残せなかった番組をwarnで出す', () => {
    const status = summarizeHomeStatus({
      ...base,
      storeMode: 'dr',
      channels: [
        channel('NHK総合', { storeCopying: 1, storePending: 2, convertQueued: 5 }),
        channel('日テレ', { storeFailed: 3 }),
      ],
    });
    expect(status.tone).toBe('warn');
    expect(status.items.at(-1)).toEqual({ label: 'DR（放送画質）を残す処理の待ち', value: '3本' });
    expect(status.alerts).toEqual(['DR（放送画質）を残す処理に失敗した番組が3本あります。']);
    // 変換して残す間は、DRを残す処理の失敗を数えない
    expect(
      summarizeHomeStatus({ ...base, channels: [channel('日テレ', { storeFailed: 3 })] }).alerts,
    ).toEqual([]);
  });

  it('録画が止まっている局があればdangerで、局名を挙げる。録画中の数も分かる', () => {
    const status = summarizeHomeStatus({
      ...base,
      channels: [channel('NHK総合'), channel('日テレ', { recording: false })],
    });
    expect(status.tone).toBe('danger');
    expect(status.alerts).toEqual(['日テレの録画が止まっています。']);
    expect(status.items[0]?.value).toBe('1 / 2チャンネルを録画中');
  });

  it('マシンに接続できなければdanger', () => {
    const status = summarizeHomeStatus({
      ...base,
      hosts: [...base.hosts, { label: '2階のチューナー', status: 'offline' }],
    });
    expect(status.tone).toBe('danger');
    expect(status.alerts).toEqual(['2階のチューナーに接続できません。']);
  });

  it('空き容量が10 %を切る、変換の失敗、エラーやドロップはwarn。重いものから順に並ぶ', () => {
    const status = summarizeHomeStatus({
      ...base,
      channels: [
        channel('NHK総合', { signalToday: signal(), convertFailed: 1, convertQueued: 3 }),
        channel('日テレ', { convertActive: 1 }),
      ],
      archive: [{ totalBytes: 8 * TB, usedBytes: 7.5 * TB }],
    });
    expect(status.tone).toBe('warn');
    expect(status.alerts).toEqual([
      '変換済みの保存先の空き容量が残り6 %です。',
      '変換に失敗した番組が1本あります。',
      'NHK総合に今日、エラーが多い番組が2本あります。エラー5000、ドロップ1800です。',
    ]);
    expect(status.items[2]?.value).toBe('4本');
  });

  it('ドロップとエラーの文は、局ごとに1行で、どちらが多いかで言い分ける。ない局は出さない', () => {
    const status = summarizeHomeStatus({
      ...base,
      channels: [
        channel('日テレ１', { signalToday: signal() }),
        channel('ＢＳ１１', {
          signalToday: signal({ programs: 1, tei: 0, ccErrors: 398, cause: 'loss' }),
        }),
        channel('NHK総合'),
      ],
    });
    expect(status.tone).toBe('warn');
    expect(status.alerts).toEqual([
      '日テレ1に今日、エラーが多い番組が2本あります。エラー5000、ドロップ1800です。',
      'BS11に今日、ドロップが多い番組が1本あります。ドロップ398です。',
    ]);
    expect(status.alerts.join('')).not.toMatch(/乱れ/);
  });

  it('止まっている局と空き容量の警告が重なればdangerのまま、両方を挙げる', () => {
    const status = summarizeHomeStatus({
      ...base,
      channels: [channel('NHK総合', { recording: false })],
      archive: [{ totalBytes: 8 * TB, usedBytes: 7.9 * TB }],
    });
    expect(status.tone).toBe('danger');
    expect(status.alerts).toHaveLength(2);
    expect(status.alerts[0]).toContain('止まっています');
  });

  describe('録画用のディスクが見つからない', () => {
    const missing = (...kinds: ('ring' | 'archive' | 'backup')[]) =>
      kinds.map((kind) => ({ kind, since: 0 }));

    it('いちばん重い異常として先頭に出し、dangerにする。他の異常があっても先頭', () => {
      const status = summarizeHomeStatus({
        ...base,
        channels: [channel('NHK総合', { recording: false })],
        storageMarkerMissing: missing('ring'),
      });
      expect(status.tone).toBe('danger');
      expect(status.alerts).toHaveLength(2);
      expect(status.alerts[0]).toBe(
        '録画用のディスクが見つかりません（全録の録画先）。ディスクの接続とマウントを確認してください。',
      );
      expect(status.alerts[1]).toContain('止まっています');
    });

    it('複数の置き場所は呼び名を並べて1つの文にする', () => {
      const status = summarizeHomeStatus({
        ...base,
        storageMarkerMissing: missing('ring', 'archive', 'backup'),
      });
      expect(status.alerts).toEqual([
        '録画用のディスクが見つかりません（全録の録画先、変換済みの番組の保存先、バックアップの保存先）。ディスクの接続とマウントを確認してください。',
      ]);
    });

    it('見つかっていれば何も足さない。全録する局がなくても、見つからなければバナーを出す', () => {
      expect(summarizeHomeStatus({ ...base, storageMarkerMissing: [] }).alerts).toEqual([]);
      const empty = summarizeHomeStatus({
        ...base,
        channels: [channel('TBS', { timeshiftEnabled: false })],
        storageMarkerMissing: missing('archive'),
      });
      expect(empty.noChannels).toBe(false);
      expect(empty.tone).toBe('danger');
    });

    it('文はですます調で、内部用語を含まない', () => {
      const [text] = summarizeHomeStatus({
        ...base,
        storageMarkerMissing: missing('ring', 'archive', 'backup'),
      }).alerts;
      expect(text).toMatch(/ください。$/);
      expect(text).not.toMatch(/ring|archive|backup|TS|HEVC|mirakc|キュー|ジョブ|ワーカー|worker/i);
    });
  });

  it('全録する局がなければnoChannels（止まっているとは言わない）', () => {
    const status = summarizeHomeStatus({
      ...base,
      channels: [channel('TBS', { timeshiftEnabled: false, recording: false })],
    });
    expect(status.noChannels).toBe(true);
    expect(status.tone).toBe('ok');
    expect(status.items[0]?.value).toBe('なし');
  });

  it('保存先が未登録か未測定なら「未測定」', () => {
    expect(summarizeHomeStatus({ ...base, archive: [] }).items[1]?.value).toBe('未測定');
    expect(
      summarizeHomeStatus({ ...base, archive: [{ totalBytes: 0, usedBytes: 0 }] }).items[1]?.value,
    ).toBe('未測定');
  });

  it('文はですます調で閉じ、内部用語を含まない', () => {
    const status = summarizeHomeStatus({
      ...base,
      channels: [channel('NHK総合', { recording: false, signalToday: signal(), convertFailed: 2 })],
      archive: [{ totalBytes: 8 * TB, usedBytes: 7.9 * TB }],
      hosts: [{ label: '2階のチューナー', status: 'offline' }],
    });
    for (const text of status.alerts) {
      expect(text).toMatch(/(ます|です|ません|ました)。$/);
      expect(text).not.toMatch(/ring|TS|HEVC|mirakc|キュー|ジョブ|ワーカー/i);
    }
  });

  it('全録の状態への行き先は、異常のある種類を付ける。異常がなければ付けない', () => {
    expect(summarizeHomeStatus(base).href).toBe('/status');
    const typed = [
      channel('NHK総合', { type: 'GR' }),
      channel('BS11', { type: 'BS', recording: false }),
    ];
    expect(summarizeHomeStatus({ ...base, channels: typed }).href).toBe('/status?type=BS');
    const untyped = [channel('BS11', { recording: false })];
    expect(summarizeHomeStatus({ ...base, channels: untyped }).href).toBe('/status');
  });
});

describe('確認しました（消せるバナーと鍵）', () => {
  const signalHome = (over: Partial<SignalDaySummary> = {}, name = 'テレ東') =>
    summarizeHomeStatus({
      ...base,
      channels: [channel(name, { signalToday: signal(over) })],
    });

  it('鍵は局・原因・番組の集合で決まり、件数の増減では変わらない', () => {
    const a = signalAlertKey('テレ東', signal());
    expect(signalAlertKey('テレ東', signal({ tei: 9999, ccErrors: 1 }))).toBe(a);
    expect(signalAlertKey('テレ東', signal({ programIds: [11, 12, 13], programs: 3 }))).not.toBe(a);
    expect(signalAlertKey('テレ東', signal({ cause: 'loss' }))).not.toBe(a);
    expect(signalAlertKey('日テレ', signal())).not.toBe(a);
  });

  it('確認したバナーは消え、色も異常なしに戻る。別の番組が加われば、また出る', () => {
    const home = signalHome();
    const keys = dismissibleKeys(home);
    expect(keys).toHaveLength(1);
    const hidden = applyDismissals(home, keys);
    expect(hidden.alerts).toEqual([]);
    expect(hidden.tone).toBe('ok');
    expect(hidden.href).toBe('/status');
    expect(applyDismissals(signalHome({ tei: 5100, ccErrors: 1900 }), keys).alerts).toEqual([]);
    const more = applyDismissals(signalHome({ programIds: [11, 12, 13], programs: 3 }), keys);
    expect(more.alerts).toHaveLength(1);
    expect(more.tone).toBe('warn');
  });

  it('全録が止まっているバナーは消せない（確認済みの鍵を渡しても出る）', () => {
    const home = summarizeHomeStatus({
      ...base,
      channels: [channel('日テレ', { recording: false })],
    });
    expect(dismissibleKeys(home)).toEqual([]);
    const key = home.alertInfo[0]?.key ?? '';
    expect(applyDismissals(home, [key]).alerts).toHaveLength(1);
  });

  it('消せない異常が混じればバナーごと消せない。消せる方だけ確認済みなら、消せない方が残りdangerのまま', () => {
    const home = summarizeHomeStatus({
      ...base,
      channels: [
        channel('日テレ', { recording: false }),
        channel('テレ東', { signalToday: signal() }),
      ],
    });
    expect(dismissibleKeys(home)).toEqual([]);
    const signalKey = home.alertInfo.find((a) => a.dismissible)?.key ?? '';
    const rest = applyDismissals(home, [signalKey]);
    expect(rest.alerts).toHaveLength(1);
    expect(rest.alerts[0]).toContain('止まっています');
    expect(rest.tone).toBe('danger');
  });

  it('空き容量は5 %ずつの区切りで鍵が変わる。少しの増減では出し直さない', () => {
    const at = (usedPercent: number) =>
      summarizeHomeStatus({ ...base, archive: [{ totalBytes: 100, usedBytes: usedPercent }] });
    const key = (usedPercent: number) => at(usedPercent).alertInfo[0]?.key;
    expect(key(92)).toBe(key(91));
    expect(key(96)).not.toBe(key(92));
    expect(at(92).alertInfo[0]?.dismissible).toBe(true);
  });
});

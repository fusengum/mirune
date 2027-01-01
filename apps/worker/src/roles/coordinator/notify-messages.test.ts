import { describe, expect, it } from 'vitest';
import { formatPerMinute, notificationTitle } from '@mirune/shared/domain';
import {
  type SignalErrorsInput,
  convertFailedMessage,
  fallbackCopyFailedMessage,
  fallbackCopyMissedMessage,
  encoderUnavailableMessage,
  exportFailedMessage,
  exportFilesLostMessage,
  exportTargetFullMessage,
  exportTargetMissingMessage,
  exportTargetRecoveredMessage,
  gpuLostMessage,
  signalErrorsMessage,
  softwareFallbackMessage,
  pathRejectedMessage,
  ringSpaceShortMessage,
  undecodedRecordingMessage,
} from './notify-messages';

/** 内部用語と、使わない言葉（docs/design/ui-wording.md §3）。通知の本文にも出さない */
const FORBIDDEN =
  /TEI|\bCC|パケット|乱れ|受信の誤り|データの欠け|ring|mirakc|ストリーム|ジョブ|キュー/i;

const base: SignalErrorsInput = {
  channelName: '日テレ１',
  dateLabel: '11/10（火）',
  programs: 4,
  cause: 'reception',
  worst: { programName: 'ヒルナンデス！', tei: 10340, ccErrors: 2090, perMinute: 103.6 },
  remote: null,
};

describe('ドロップとエラーの通知の文', () => {
  it('エラーが多いとき：書き分けて、アンテナ・分配器・受信の設定を案内する', () => {
    expect(signalErrorsMessage(base)).toBe(
      '11/10（火）の日テレ1で、エラーが多い番組が4本ありました。' +
        'いちばん多かったのは「ヒルナンデス！」で、エラー（電波の弱さなど）10340、ドロップ2090でした（1分あたり104）。' +
        '再生すると、映像がブロック状に崩れたり、音が途切れたりする場合があります。' +
        'アンテナ、分配器、受信の設定を確認してください。',
    );
  });

  it('ドロップのみのとき：エラーは書かず、マシンの負荷を案内する', () => {
    const message = signalErrorsMessage({
      ...base,
      channelName: 'ＢＳ１１イレブン',
      programs: 1,
      cause: 'loss',
      worst: { programName: '[生]インサイドOUT', tei: 0, ccErrors: 398, perMinute: 6.63 },
    });
    expect(message).toContain('ドロップが多い番組が1本ありました。');
    expect(message).toContain('ドロップ398でした（1分あたり6.6）。');
    expect(message).not.toContain('エラー');
    expect(message).toContain(
      'チューナーのあるマシンの負荷が高くなっていないか、確認してください。',
    );
    expect(message).not.toContain('アンテナ');
  });

  it('ネットワーク越しのチューナーの局：ドロップならネットワークとそのマシンの負荷を案内する', () => {
    const message = signalErrorsMessage({
      ...base,
      cause: 'loss',
      worst: { programName: '番組', tei: 0, ccErrors: 398, perMinute: 6.6 },
      remote: 'リビングのPC',
    });
    expect(
      message.endsWith('「リビングのPC」とのネットワークと、そのマシンの負荷を確認してください。'),
    ).toBe(true);
  });

  it('ネットワーク越しのチューナーの局：エラーが多いなら、そのマシン側のアンテナを案内する', () => {
    const message = signalErrorsMessage({ ...base, remote: 'リビングのPC' });
    expect(
      message.endsWith('「リビングのPC」側のアンテナ、分配器、受信の設定を確認してください。'),
    ).toBe(true);
  });

  it('件数が0の方は書かない', () => {
    const message = signalErrorsMessage({
      ...base,
      worst: { programName: '番組', tei: 500, ccErrors: 0, perMinute: 8.3 },
    });
    expect(message).toContain('エラー（電波の弱さなど）500でした');
    expect(message).not.toContain('ドロップ0');
    expect(message).not.toContain('、ドロップ');
  });

  it.each([
    ['エラー・このマシン', base],
    ['エラー・ネットワーク越し', { ...base, remote: 'リビングのPC' }],
    ['ドロップ・このマシン', { ...base, cause: 'loss' as const }],
    ['ドロップ・ネットワーク越し', { ...base, cause: 'loss' as const, remote: 'リビングのPC' }],
  ])('%s：内部用語と使わない言い方が入らず、ですます調で閉じる', (_name, input) => {
    const message = signalErrorsMessage(input);
    expect(message).not.toMatch(FORBIDDEN);
    expect(message.endsWith('ください。')).toBe(true);
    expect(message).not.toMatch(/[ぁ-んァ-ヶ一-龠] [A-Za-z0-9]|[A-Za-z0-9] [ぁ-んァ-ヶ一-龠]/);
  });

  it('題名も、内部用語や「乱れ」を使用しない', () => {
    const title = notificationTitle('signal_errors');
    expect(title).toBe('受信の状態が悪い番組があります');
    expect(title).not.toMatch(FORBIDDEN);
  });
});

describe('1分あたりの件数の書き方', () => {
  it('10未満は小数1桁、10以上は整数', () => {
    expect(formatPerMinute(5)).toBe('5.0');
    expect(formatPerMinute(6.63)).toBe('6.6');
    expect(formatPerMinute(9.96)).toBe('10');
    expect(formatPerMinute(10.4)).toBe('10');
    expect(formatPerMinute(103.6)).toBe('104');
  });
});

describe('GPUを使えない状態が続いている通知の文', () => {
  const FORBIDDEN_GPU = /NVML|CUDA|コンテナ|docker|cgroup|daemon|worker|ワーカー|プロセス/i;

  it('何が起きたか、影響、確認してほしいことの順に、ですます調で書く', () => {
    expect(
      gpuLostMessage({ label: 'このマシン（録画サーバー）', restarts: 3, windowMinutes: 60 }),
    ).toBe(
      'このマシン（録画サーバー）でGPUを使用できなくなりました。1時間の間に自動で3回再起動しましたが、回復しませんでした。' +
        '番組の変換と、再生用の映像の変換が停止しています。変換待ちの番組は、GPUを使用できるようになると自動で再開します。' +
        'そのマシンを再起動するか、GPUのドライバーの状態を確認してください。',
    );
  });

  it('窓が時間で割り切れないときは分で書く', () => {
    expect(gpuLostMessage({ label: '書斎のPC', restarts: 2, windowMinutes: 45 })).toContain(
      '45分の間に自動で2回再起動しました',
    );
  });

  it('内部用語を出さず、日本語と英数字のあいだに空白を入れない', () => {
    const message = gpuLostMessage({ label: '変換マシン1', restarts: 3, windowMinutes: 60 });
    expect(message).not.toMatch(FORBIDDEN_GPU);
    expect(message.endsWith('ください。')).toBe(true);
    expect(message).not.toMatch(/[ぁ-んァ-ヶ一-龠] [A-Za-z0-9]|[A-Za-z0-9] [ぁ-んァ-ヶ一-龠]/);
  });

  it('題名も、内部用語を使用しない', () => {
    const title = notificationTitle('gpu_lost');
    expect(title).toBe('GPUを使用できなくなり、変換が停止しています');
    expect(title).not.toMatch(FORBIDDEN_GPU);
  });
});

describe('エンコーダーの通知', () => {
  const spaces = /[ぁ-んァ-ヶ一-龠] [A-Za-z0-9]|[A-Za-z0-9] [ぁ-んァ-ヶ一-龠]/;

  it.each(['no-hardware', 'unavailable'] as const)(
    '使えないとき（%s）：ですます調で、内部用語を使用しない',
    (reason) => {
      const message = encoderUnavailableMessage({ label: '変換マシン1', reason });
      expect(message.startsWith('変換マシン1で')).toBe(true);
      expect(message.endsWith('。')).toBe(true);
      expect(message).not.toMatch(FORBIDDEN);
      expect(message).not.toMatch(/NVENC|QSV|VA-API|libx265|tsreplace/);
      expect(message).not.toMatch(spaces);
    },
  );

  it('切り替えが続いた通知も同じ', () => {
    const message = softwareFallbackMessage({ count: 3 });
    expect(message).toContain('直近3件');
    expect(message).not.toMatch(FORBIDDEN);
    expect(message).not.toMatch(spaces);
    expect(notificationTitle('software_fallback')).toBe(
      'ハードウェアでの変換に失敗し、ソフトウェアでの変換が続いています',
    );
  });
});

describe('保存先の外にあるため削除しなかった知らせ', () => {
  it('番組は局と番組名で示し、内部の番号を出さない', () => {
    const text = pathRejectedMessage({
      channelName: 'みるね総合',
      programName: '朝のニュース',
      converted: true,
    });
    expect(text).toBe(
      'みるね総合「朝のニュース」の変換済みの映像は、保存先の外にあるため削除しませんでした。保存先の設定を確認してください。',
    );
    expect(
      pathRejectedMessage({
        channelName: 'みるね総合',
        programName: '朝のニュース',
        converted: false,
      }),
    ).toContain('「朝のニュース」の映像は');
  });
});

describe('局名と番組名の書き方', () => {
  it('全角の英数字は、画面と同じく半角にする', () => {
    const text = pathRejectedMessage({
      channelName: 'ＢＳ１１イレブン',
      programName: 'ニュース２３',
      converted: false,
    });
    expect(text).toContain('BS11イレブン「ニュース23」');
    expect(signalErrorsMessage(base)).toContain('日テレ1で');
  });
});

describe('変換に失敗した番組のDRを残す通知の文', () => {
  it('変換の失敗の本文に、DRをどうしたかを添える。対象にしない失敗は今のまま', () => {
    expect(convertFailedMessage('番組', 'keeping')).toBe(
      '「番組」の変換に失敗しました。DR（放送画質）を自動で残します。',
    );
    expect(convertFailedMessage('番組', 'kept')).toBe(
      '「番組」の変換に失敗しました。DR（放送画質）は残っています。',
    );
    expect(convertFailedMessage('番組', 'gone')).toBe(
      '「番組」の変換に失敗しました。DR（放送画質）の録画はすでに上書きされていたため、番組を残すことができませんでした。',
    );
    expect(convertFailedMessage('番組')).toBe('「番組」の変換に失敗しました。');
  });

  it('上書きされた通知と、残す処理に失敗した通知（上書きまでの時間つき）', () => {
    expect(fallbackCopyMissedMessage('番組')).toBe(
      '「番組」のDR（放送画質）は、残す前に上書きされました。番組を残すことができませんでした。',
    );
    expect(fallbackCopyFailedMessage('番組', 5)).toBe(
      '「番組」のDR（放送画質）を残すことができませんでした。DR（放送画質）の録画は約5時間後に上書きされます。保存先の空き容量と接続を確認してください。',
    );
    expect(fallbackCopyFailedMessage('番組', null)).toContain('まもなく上書きされます');
    for (const text of [fallbackCopyMissedMessage('番組'), fallbackCopyFailedMessage('番組', 2)]) {
      expect(text).not.toMatch(FORBIDDEN);
    }
  });
});

describe('全録の録画先の空き容量の通知の文', () => {
  it('ディスクごとに空きとこれから使う分を示し、止まることと対処を添える', () => {
    const message = ringSpaceShortMessage([
      { names: ['HDD1', 'HDD1の2'], freeBytes: 120e9, pendingBytes: 480e9 },
    ]);
    expect(message).toBe(
      '全録の録画先（HDD1、HDD1の2）の空き容量は120.0GBですが、全録の録画は、DR（放送画質）の上書きが始まるまでに、さらに480.0GBを使用します。' +
        'このままでは空き容量がなくなった時点で、そのディスクの全局の録画が止まります。' +
        '同じディスクにある変換済みの番組や不要なファイルを削除するか、全録の録画先を空き容量の多いディスクに変更してください。',
    );
    expect(message).not.toMatch(FORBIDDEN);
  });
});

describe('暗号を解けていない録画の通知（docs/design/tuner-pc-decode.md §3.5）', () => {
  it('復号する場所で、確認するカードを分ける', () => {
    expect(undecodedRecordingMessage()).toBe(
      '録画の暗号を解除できていません。カードリーダーとカードを確認してください。',
    );
    expect(undecodedRecordingMessage({ server: false, upstream: ['チューナーPC', '2階'] })).toBe(
      '録画の暗号を解除できていません。「チューナーPC」、「2階」のカードリーダーとカードを確認してください。',
    );
    expect(undecodedRecordingMessage({ server: true, upstream: ['チューナーPC'] })).toBe(
      '録画の暗号を解除できていません。このマシン（録画サーバー）と「チューナーPC」のカードリーダーとカードを確認してください。',
    );
  });
});

describe('録画のバックアップの通知の文', () => {
  /** 仕様の言葉と和語の動詞（docs/design/ui-wording.md 「録画のバックアップ」） */
  const EXPORT_WORDS = /書き出|エクスポート|転送|ダビング|録画バックアップ/;
  const check = (message: string) => {
    expect(message).not.toMatch(FORBIDDEN);
    expect(message).not.toMatch(EXPORT_WORDS);
    expect(message.endsWith('。')).toBe(true);
  };

  it('見つからない：どこか、止まっていること、確かめてほしいこと', () => {
    const message = exportTargetMissingMessage({ targetName: 'ＮＡＳ', hours: 24, waiting: 3 });
    expect(message).toBe(
      'バックアップ先「NAS」が24時間以上見つかりません。録画をコピーできていません（待ち3本）。' +
        'NASの電源、接続、マウントを確認してください。',
    );
    check(message);
    expect(exportTargetMissingMessage({ targetName: 'NAS', hours: 24, waiting: 0 })).toContain(
      '録画をコピーできていません。',
    );
  });

  it('戻った：コピーを再開すること', () => {
    const message = exportTargetRecoveredMessage({ targetName: 'NAS', waiting: 3 });
    expect(message).toBe(
      'バックアップ先「NAS」を再び認識しました。コピー待ちの番組（3本）のコピーを再開します。',
    );
    check(message);
  });

  it('空きの不足：空き、止まっていること、Miruneは削除しないこと', () => {
    const message = exportTargetFullMessage({ targetName: 'NAS', freeBytes: 0.5e9 });
    expect(message).toContain('空き容量が不足しています（空き0.5GB）。');
    expect(message).toContain('Miruneはバックアップ先のファイルを削除しません。');
    check(message);
  });

  it('ファイルが見つからない：コピーし直す本数と、し直せない本数。0本の文は省く', () => {
    const message = exportFilesLostMessage({
      targetName: 'NAS',
      missing: 3,
      recopy: 2,
      lost: 1,
      suspect: false,
    });
    expect(message).toBe(
      'バックアップ先「NAS」で、バックアップ済みのファイルが3本見つかりませんでした。' +
        '2本は、Miruneからコピーし直します。' +
        '1本は、Miruneにも残っていないため、コピーし直すことができません。' +
        'バックアップ先でファイルを削除・移動していないか確認してください。',
    );
    check(message);
    expect(
      exportFilesLostMessage({ targetName: 'NAS', missing: 2, recopy: 2, lost: 0, suspect: false }),
    ).not.toContain('残っていない');
  });

  it('多数が見つからない：コピーし直さず、マウントしているフォルダーの確認を促す', () => {
    const message = exportFilesLostMessage({
      targetName: 'NAS',
      missing: 120,
      recopy: 0,
      lost: 0,
      suspect: true,
    });
    expect(message).toContain('多くのファイルが見つからないため、コピーし直していません。');
    expect(message).toContain('マウントしているフォルダーが正しいか確認してください。');
    check(message);
  });

  it('失敗：本数といちばん新しい番組、自動で再実行すること', () => {
    const message = exportFailedMessage({
      targetName: 'NAS',
      count: 3,
      newestProgramName: 'ニュース',
    });
    expect(message).toContain('3本失敗しました（いちばん新しい番組は「ニュース」）');
    expect(message).toContain('自動で再実行します');
    check(message);
  });

  it('見出しがある', () => {
    for (const kind of [
      'export_target_missing',
      'export_target_recovered',
      'export_target_full',
      'export_files_lost',
      'export_failed',
    ]) {
      expect(notificationTitle(kind)).toMatch(/^録画のバックアップ/);
    }
  });
});

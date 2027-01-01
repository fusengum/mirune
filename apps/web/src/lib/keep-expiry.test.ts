import { describe, expect, it } from 'vitest';
import {
  NO_RETENTION,
  earliestExpiry,
  isPastRetention,
  nextMaintenanceLabel,
  pastRetentionConfirm,
  unkeepConfirm,
} from './keep-expiry';
import { BROADCAST_STOP_CONFIRM } from './keep-messages';

/** 日本時間の時刻をUTCのDateに（日本はUTC+9、夏時間なし） */
const jst = (text: string): Date => new Date(`${text}+09:00`);

const now = jst('2026-11-08T12:00:00');
const past = jst('2026-11-08T11:59:59');
const future = jst('2026-11-08T12:00:01');

describe('isPastRetention：保持期間を過ぎているか', () => {
  it('期限内：変換済みもDR（放送画質）のコピーも先なら過ぎていない', () => {
    expect(isPastRetention({ converted: future, broadcast: future }, now)).toBe(false);
  });

  it('期限切れ：どちらかが過ぎていれば過ぎている（ちょうどのときも）', () => {
    expect(isPastRetention({ converted: past, broadcast: future }, now)).toBe(true);
    expect(isPastRetention({ converted: future, broadcast: past }, now)).toBe(true);
    expect(isPastRetention({ converted: now, broadcast: null }, now)).toBe(true);
  });

  it('DR（放送画質）のみ：変換済みがなく、コピーの期限で判定する', () => {
    expect(isPastRetention({ converted: null, broadcast: past }, now)).toBe(true);
    expect(isPastRetention({ converted: null, broadcast: future }, now)).toBe(false);
  });

  it('変換済みのみ：コピーがなく、変換済みの期限で判定する', () => {
    expect(isPastRetention({ converted: past, broadcast: null }, now)).toBe(true);
    expect(isPastRetention({ converted: future, broadcast: null }, now)).toBe(false);
  });

  it('期限がどちらにもなければ（まだ消える実体がない）過ぎていない', () => {
    expect(isPastRetention(NO_RETENTION, now)).toBe(false);
  });
});

describe('earliestExpiry：録画が分かれた番組はいちばん早い期限', () => {
  it('nullとundefinedは数えない', () => {
    expect(earliestExpiry([null, future, undefined, past])).toEqual(past);
    expect(earliestExpiry([null, undefined])).toBeNull();
    expect(earliestExpiry([])).toBeNull();
  });
});

describe('nextMaintenanceLabel：次の自動削除の時期（日本時間）', () => {
  it('4:00の前なら今日、4:00ちょうどと過ぎたあとは明日', () => {
    expect(nextMaintenanceLabel('04:00', jst('2026-11-08T03:59:59'))).toBe('今日の4:00');
    expect(nextMaintenanceLabel('04:00', jst('2026-11-08T04:00:00'))).toBe('明日の4:00');
    expect(nextMaintenanceLabel('04:00', jst('2026-11-08T04:00:30'))).toBe('明日の4:00');
    expect(nextMaintenanceLabel('04:00', jst('2026-11-08T23:30:00'))).toBe('明日の4:00');
  });

  it('日本時間で判定する（UTCの日付が違っていても）', () => {
    // UTCでは11/7 18:30だが、日本時間では11/8 3:30なので「今日」
    expect(nextMaintenanceLabel('04:00', new Date('2026-11-07T18:30:00Z'))).toBe('今日の4:00');
  });

  it('時刻は設定から。0詰めは外し、分はそのまま', () => {
    expect(nextMaintenanceLabel('04:30', jst('2026-11-08T04:29:00'))).toBe('今日の4:30');
    expect(nextMaintenanceLabel('23:05', jst('2026-11-08T12:00:00'))).toBe('今日の23:05');
    expect(nextMaintenanceLabel('00:00', jst('2026-11-08T12:00:00'))).toBe('明日の0:00');
  });

  it('設定の形が読めなければnull', () => {
    expect(nextMaintenanceLabel('4am', now)).toBeNull();
    expect(nextMaintenanceLabel('', now)).toBeNull();
  });
});

describe('pastRetentionConfirm：確認の文', () => {
  it('次の自動削除の時期を添える。ですます調で「よろしいですか？」で終わる', () => {
    expect(pastRetentionConfirm('04:00', jst('2026-11-08T12:00:00'))).toBe(
      'この番組は保持期間を過ぎているため、残すのをやめると次の自動削除（明日の4:00）で削除されます。よろしいですか？',
    );
    expect(pastRetentionConfirm('04:00', jst('2026-11-08T01:00:00'))).toBe(
      'この番組は保持期間を過ぎているため、残すのをやめると次の自動削除（今日の4:00）で削除されます。よろしいですか？',
    );
  });

  it('時刻が読めなければ時期を省く', () => {
    expect(pastRetentionConfirm('bogus', now)).toBe(
      'この番組は保持期間を過ぎているため、残すのをやめると次の自動削除で削除されます。よろしいですか？',
    );
  });

  it('内部の言葉を出さない', () => {
    expect(pastRetentionConfirm('04:00', now)).not.toMatch(/ring|TS|HEVC|mirakc|keeps|expires/i);
  });
});

describe('unkeepConfirm：「残すのをやめる」の確認', () => {
  const expired = { converted: past, broadcast: null };
  const within = { converted: future, broadcast: future };

  it('期限内で、DR（放送画質）を残し終えている（または残していない）番組は確認なし', () => {
    expect(
      unkeepConfirm({ copyState: 'copied', retention: within, maintenanceTime: '04:00', now }),
    ).toBeNull();
    expect(
      unkeepConfirm({ copyState: null, retention: NO_RETENTION, maintenanceTime: '04:00', now }),
    ).toBeNull();
    expect(
      unkeepConfirm({ copyState: 'missed', retention: within, maintenanceTime: '04:00', now }),
    ).toBeNull();
  });

  it('期限内でも、DR（放送画質）を残している途中なら中止の確認', () => {
    expect(
      unkeepConfirm({ copyState: 'pending', retention: within, maintenanceTime: '04:00', now }),
    ).toBe(BROADCAST_STOP_CONFIRM);
    expect(
      unkeepConfirm({
        copyState: 'copying',
        retention: NO_RETENTION,
        maintenanceTime: '04:00',
        now,
      }),
    ).toBe(BROADCAST_STOP_CONFIRM);
  });

  it('保持期間を過ぎていれば、削除の確認', () => {
    expect(
      unkeepConfirm({ copyState: 'copied', retention: expired, maintenanceTime: '04:00', now }),
    ).toBe(
      'この番組は保持期間を過ぎているため、残すのをやめると次の自動削除（明日の4:00）で削除されます。よろしいですか？',
    );
  });

  it('途中の中止と期限切れが重なれば、1つの確認にまとめる', () => {
    expect(
      unkeepConfirm({ copyState: 'copying', retention: expired, maintenanceTime: '04:00', now }),
    ).toBe(
      'DR（放送画質）を残すのを中止します。この番組は保持期間を過ぎているため、残すのをやめると次の自動削除（明日の4:00）で削除されます。よろしいですか？',
    );
  });
});

import { describe, expect, it } from 'vitest';
import {
  conflictWarningText,
  guideReserveMark,
  reservationBadge,
  reservationMessageFor,
  reservationNote,
  reservationResultText,
  reservationStatusLabel,
  reservedNotice,
} from './reservation-messages';

const start = new Date('2026-11-12T12:00:00Z'); // 11/12（木）21:00 JST

describe('reservationStatusLabel / reservationBadge', () => {
  it('有効な予約は「予約」、チューナー不足はその印、番組情報の反映待ちは「登録待ち」', () => {
    expect(reservationBadge({ status: 'scheduled', conflict: false })).toBe('予約');
    expect(reservationBadge({ status: 'pending', conflict: true })).toBe('チューナー不足');
    expect(reservationBadge({ status: 'waiting_epg', conflict: false })).toBe('登録待ち');
    expect(reservationBadge({ status: 'recording', conflict: false })).toBe('録画中');
  });

  it('終わった予約には印を出さない（録画の有無で分かる）', () => {
    expect(reservationBadge({ status: 'finished', conflict: false })).toBeNull();
    expect(reservationBadge({ status: 'failed', conflict: false })).toBeNull();
    expect(reservationBadge({ status: 'cancelled', conflict: false })).toBeNull();
  });

  it('一覧の状態は名詞の形', () => {
    expect(reservationStatusLabel({ status: 'scheduled', conflict: false })).toBe('予約済み');
    expect(reservationStatusLabel({ status: 'finished', conflict: false })).toBe('録画しました');
    expect(reservationStatusLabel({ status: 'failed', conflict: false })).toBe(
      '録画できませんでした',
    );
  });
});

describe('reservationNote / reservedNotice', () => {
  it('全録の局の予約は「放送が終了したら自動で残します」', () => {
    expect(reservedNotice('timeshift', start)).toBe(
      'この番組は全録で録画されます。放送が終了したら自動で残します。',
    );
    expect(
      reservationNote({
        status: 'scheduled',
        conflict: false,
        mode: 'timeshift',
        startAt: start,
        failedReason: null,
      }),
    ).toContain('放送が終了したら自動で残します');
  });

  it('チューナーで録る予約は開始の時刻を出す', () => {
    expect(reservedNotice('tuner', start)).toBe('11/12（木）21:00から録画します。');
    expect(
      reservationNote({
        status: 'scheduled',
        conflict: false,
        mode: 'tuner',
        startAt: start,
        failedReason: null,
      }),
    ).toBe('予約しています。11/12（木）21:00から録画します。');
  });

  it('失敗は理由を利用者の言葉で添える', () => {
    expect(
      reservationNote({
        status: 'failed',
        conflict: false,
        mode: 'tuner',
        startAt: start,
        failedReason: 'start-recording-failed',
      }),
    ).toBe('予約した番組を録画できませんでした。チューナーを使用できなかったためです。');
  });
});

describe('reservationResultText', () => {
  const base = {
    failedReason: null,
    recordedMs: null,
    programDurationMs: 1_800_000,
    hasMedia: true,
  };

  it('成功、途中まで、失敗、取り消し', () => {
    expect(reservationResultText({ ...base, status: 'finished', isPartial: false })).toBe(
      '録画しました。',
    );
    expect(
      reservationResultText({
        ...base,
        status: 'finished',
        isPartial: true,
        recordedMs: 18 * 60_000,
      }),
    ).toBe('途中までしか録画できませんでした（18分／30分）。');
    expect(
      reservationResultText({
        ...base,
        status: 'failed',
        isPartial: false,
        hasMedia: false,
        failedReason: 'schedule-expired',
      }),
    ).toBe('録画できませんでした。番組情報が変わり、番組を特定できなかったためです。');
    expect(reservationResultText({ ...base, status: 'cancelled', isPartial: true })).toBe(
      '取り消しました。途中までの録画が残っています。',
    );
  });

  it('途中で途切れて続きを録った予約は、録画がない区間を添える', () => {
    for (const status of ['finished', 'failed']) {
      expect(reservationResultText({ ...base, status, isPartial: true, gapMs: 120_000 })).toBe(
        '録画が途切れました（録画がない区間：約2分）。',
      );
    }
    // 録れた長さの合計から求めるので、数秒の途切れは「1分未満」
    expect(
      reservationResultText({ ...base, status: 'finished', isPartial: true, gapMs: 4_000 }),
    ).toBe('録画が途切れました（録画がない区間：1分未満）。');
  });
});

describe('reservationMessageFor', () => {
  it('知らないコードは一般の文', () => {
    expect(reservationMessageFor('already_reserved')).toBe('この番組はすでに予約されています。');
    expect(reservationMessageFor('xyz')).toBe(
      '操作を完了できませんでした。しばらくしてから、もう一度お試しください。',
    );
  });
});

describe('guideReserveMark（番組表のマスの予約の枠と印）', () => {
  it('予約は青の枠と「予約」、毎回予約の規則から作った予約は「毎回予約」', () => {
    expect(guideReserveMark({ status: 'scheduled', conflict: false, fromRule: false })).toEqual({
      frame: 'reserved',
      badge: '予約',
    });
    expect(guideReserveMark({ status: 'rescheduling', conflict: false, fromRule: true })).toEqual({
      frame: 'reserved',
      badge: '毎回予約',
    });
  });

  it('チューナー不足は赤の枠、登録待ちは破線、録画中は枠のみ（印は状態の印に任せる）', () => {
    expect(guideReserveMark({ status: 'pending', conflict: true, fromRule: true })).toEqual({
      frame: 'conflict',
      badge: 'チューナー不足',
    });
    expect(guideReserveMark({ status: 'waiting_epg', conflict: false, fromRule: false })).toEqual({
      frame: 'waiting',
      badge: '登録待ち',
    });
    expect(guideReserveMark({ status: 'recording', conflict: false, fromRule: false })).toEqual({
      frame: 'reserved',
      badge: null,
    });
  });

  it('終わった予約には枠を付けない', () => {
    for (const status of ['finished', 'failed', 'cancelled', 'expired'])
      expect(guideReserveMark({ status, conflict: false, fromRule: false })).toBeNull();
  });
});

describe('conflictWarningText（予約する前の注意）', () => {
  it('重なる予約を3本まで名前で出し、残りは本数', () => {
    const at = new Date('2026-11-14T11:00:00Z');
    const items = ['A', 'B', 'C', 'D'].map((programName) => ({ programName, startAt: at }));
    const text = conflictWarningText(items);
    expect(text).toMatch(
      /^この時間帯はチューナーが足りません。重なる予約：A（.+）、B（.+）、C（.+）ほか1本。予約すると、どちらかが録画できません。$/,
    );
  });

  it('重なる予約が分からなければ、名前を省く', () => {
    expect(conflictWarningText([])).toBe(
      'この時間帯はチューナーが足りません。予約すると、どちらかが録画できません。',
    );
  });
});

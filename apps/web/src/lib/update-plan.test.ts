import { describe, expect, it } from 'vitest';
import {
  canStartUpdate,
  includeRecordingOf,
  needsRecordingChoice,
  planBlockers,
  planLines,
} from './update-plan';
import { planDiskText } from './release-messages';
import { planOf } from './testing/update-plan-fixture';

/*
 * 画面からの更新の確認（docs/design/release-update.md §7.2）。全録の更新が含まれるときは、「本体のみ」か「全録も」を
 * 選択するまで開始できず、「全録も」は確認のチェックがなければ開始できない。全録を含めるのは「全録も」を選択したときのみ。
 */

const none = { choice: null, confirmed: false, waitConvert: true } as const;

describe('canStartUpdate', () => {
  it('全録に変更がなければ、選択なしで開始でき、全録は含めない', () => {
    const plan = planOf({ recording: 'none' });
    expect(needsRecordingChoice(plan)).toBe(false);
    expect(canStartUpdate(plan, false, none)).toBe(true);
    expect(includeRecordingOf(plan, false, { ...none, choice: 'recording', confirmed: true })).toBe(
      false,
    );
  });

  it('全録に変更があれば、選択するまで開始できない', () => {
    const plan = planOf({ recording: 'needed' });
    expect(canStartUpdate(plan, false, none)).toBe(false);
    expect(canStartUpdate(plan, false, { ...none, choice: 'body' })).toBe(true);
    expect(includeRecordingOf(plan, false, { ...none, choice: 'body' })).toBe(false);
  });

  it('「全録も」は、確認のチェックがなければ開始できない', () => {
    const plan = planOf({ recording: 'needed' });
    expect(canStartUpdate(plan, false, { ...none, choice: 'recording' })).toBe(false);
    const ok = { ...none, choice: 'recording', confirmed: true } as const;
    expect(canStartUpdate(plan, false, ok)).toBe(true);
    expect(includeRecordingOf(plan, false, ok)).toBe(true);
  });

  it('判定できない項目があるときも、選択を求める', () => {
    const plan = planOf({ recording: 'unknown' });
    expect(canStartUpdate(plan, false, none)).toBe(false);
  });

  it('全録のコンテナがないときは、全録を含めない（作成しない）', () => {
    const plan = planOf({ recording: 'absent' });
    expect(canStartUpdate(plan, false, none)).toBe(true);
    expect(includeRecordingOf(plan, false, { ...none, choice: 'recording', confirmed: true })).toBe(
      false,
    );
    expect(canStartUpdate(plan, true, { ...none, confirmed: true })).toBe(false);
  });

  it('全録のみの更新は、確認のチェックがなければ開始できない。変更がなければ開始できない', () => {
    expect(canStartUpdate(planOf({ recording: 'needed' }), true, none)).toBe(false);
    expect(
      canStartUpdate(planOf({ recording: 'needed' }), true, { ...none, confirmed: true }),
    ).toBe(true);
    expect(canStartUpdate(planOf({ recording: 'none' }), true, { ...none, confirmed: true })).toBe(
      false,
    );
  });

  it('空き容量の不足、バックアップの保存先、ソースの変更があれば開始できない', () => {
    for (const plan of [
      planOf({ enough: false }),
      planOf({ backup: false }),
      planOf({ clean: false }),
    ]) {
      expect(planBlockers(plan)).toHaveLength(1);
      expect(canStartUpdate(plan, false, none)).toBe(false);
    }
  });
});

describe('planLines', () => {
  it('変換中、視聴中、予約録画中、イメージの作成、データベース、空き容量の行', () => {
    const lines = planLines(planOf({ convert: 2, playback: 1, reserve: true, pending: 1 }), true);
    expect(lines).toEqual([
      '変換中の番組が2本あります。完了まで待機します（残り約25分）。',
      '視聴中の再生が1件あります。更新の間、再生が停止します。',
      '予約録画中のため、予約録画の部分は次の更新で置き換えます。',
      'イメージの作成に約12分かかります。作成の間、Miruneはそのまま使用できます。',
      '更新の直前にデータベースのバックアップを作成し、データベースを更新します。',
      'イメージの保存場所の空き：約100 GB',
    ]);
  });

  it('作成するイメージがなければ、作成の行は出さない', () => {
    expect(planLines(planOf({ builds: [] }), true).some((l) => l.includes('イメージの作成'))).toBe(
      false,
    );
  });
});

describe('planDiskText', () => {
  const GB = 1024 * 1024;

  it('足りないが、ビルドキャッシュを整理すれば足りるときは、整理する旨を出す（開始できる）', () => {
    expect(
      planDiskText({ availableKb: 18 * GB, enough: true, cleanup: true, reclaimableKb: 12 * GB }),
    ).toBe(
      'イメージの保存場所の空きは約18 GBです。イメージを作成する前に、使用していないビルドキャッシュ（約12 GB）を整理します。',
    );
  });

  it('整理しても足りないときは、何が場所を取っているかを添える', () => {
    expect(
      planDiskText({
        availableKb: 5 * GB,
        enough: false,
        cleanup: false,
        imagesKb: 15 * GB,
        buildCacheKb: 512 * 1024,
      }),
    ).toBe(
      'イメージの保存場所の空きが不足しています（約5 GB。20 GB以上が必要です）。更新を開始できません。使用中の内訳は、イメージが約15 GB、ビルドキャッシュが約512 MBで、それ以外は録画などほかのデータです。',
    );
  });

  it('内訳のない古い見込みでも、これまでどおりの文を出す', () => {
    expect(planDiskText({ availableKb: 18 * GB, enough: false })).toBe(
      'イメージの保存場所の空きが不足しています（約18 GB。20 GB以上が必要です）。更新を開始できません。',
    );
    expect(planDiskText({ availableKb: null, enough: null })).toBeNull();
  });
});

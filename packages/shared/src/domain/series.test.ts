import { describe, expect, it } from 'vitest';
import {
  type SlotCandidate,
  describeSeriesBasis,
  describeSlot,
  describeWeekdays,
  eitSeriesKey,
  judgeSeries,
  normalizeSeriesName,
  planSeriesRegroup,
  readEitSeries,
  seriesDisplayName,
  slotOf,
  slotSeriesKey,
  weekdayBit,
} from './series';

const jst = (text: string): Date => new Date(`${text}:00+09:00`);

describe('seriesDisplayName（番組名から話数と記号を取り除く）', () => {
  it.each([
    ['連続ドラマ 第5話', '連続ドラマ'],
    ['連続ドラマ 第５話「別れの朝」', '連続ドラマ'],
    ['連続ドラマ　第十二話', '連続ドラマ'],
    ['連続ドラマ 第12回', '連続ドラマ'],
    ['深夜アニメA #6', '深夜アニメA'],
    ['深夜アニメA ＃６ 「旅立ち」', '深夜アニメA'],
    ['Detective Story Episode 12', 'Detective Story'],
    ['Detective Story Ep.3', 'Detective Story'],
    ['アンパンマン (123)', 'アンパンマン'],
    ['アンパンマン（123）', 'アンパンマン'],
    ['朝のドラマ 5話', '朝のドラマ'],
    ['朝のドラマ 全12話', '朝のドラマ'],
    ['朝のドラマ(終)', '朝のドラマ'],
    ['朝のドラマ 最終回', '朝のドラマ'],
    ['朝のドラマ【5】', '朝のドラマ'],
  ])('話数: %s → %s', (name, expected) => {
    expect(seriesDisplayName(name)).toBe(expected);
  });

  it.each([
    ['町中華めぐり[字]', '町中華めぐり'],
    ['[新]町中華めぐり', '町中華めぐり'],
    ['［字］［再］町中華めぐり', '町中華めぐり'],
    ['町中華めぐり【再】', '町中華めぐり'],
    ['町中華めぐり[字][解][デ]', '町中華めぐり'],
    ['[字]連続ドラマ #5[字]', '連続ドラマ'],
    ['町中華めぐり[SS]', '町中華めぐり'],
  ])('記号: %s → %s', (name, expected) => {
    expect(seriesDisplayName(name)).toBe(expected);
  });

  it.each([
    ['夕方ニュース▽台風情報◆スポーツ', '夕方ニュース'],
    ['夕方ニュース ▽ 今日の天気', '夕方ニュース'],
    ['◆夕方ニュース', '◆夕方ニュース'],
  ])('話題の区切り: %s → %s', (name, expected) => {
    expect(seriesDisplayName(name)).toBe(expected);
  });

  it('先頭の話数の印は、印だけを消して残りを名前にする', () => {
    expect(seriesDisplayName('#5 町中華めぐり')).toBe('町中華めぐり');
  });

  it('サブタイトルは、本題が数字を含まない3文字以上のときだけ捨てる', () => {
    expect(seriesDisplayName('名探偵コナン「謎の依頼人」')).toBe('名探偵コナン');
    expect(seriesDisplayName('名探偵コナン[字]「謎の依頼人」')).toBe('名探偵コナン');
    // 数字を含む枠の名前は、枠のまま残す
    expect(seriesDisplayName('ドラマ10「宙わたる教室」')).toBe('ドラマ10「宙わたる教室」');
    // 本題が短いときは捨てない
    expect(seriesDisplayName('旅「春の九州」')).toBe('旅「春の九州」');
    // 話数の印があれば、印から後ろを捨てるので、括弧の中身は残る
    expect(seriesDisplayName('ドラマ10「宙わたる教室」 #5')).toBe('ドラマ10「宙わたる教室」');
  });

  it('【】と〜の副題も、同じ決まりで捨てる（放送の番組名の例）', () => {
    const base = '昼めし旅';
    expect(seriesDisplayName('昼めし旅【埼玉県熊谷市…２代目店主自慢の絶品まかない！…】')).toBe(
      base,
    );
    expect(seriesDisplayName('昼めし旅【老舗豆腐店の絶品とうふ飯＆…】')).toBe(base);
    expect(seriesDisplayName('昼めし旅〜テク満載！アイデアキノコ料理＆…')).toBe(base);
    expect(seriesDisplayName('昼めし旅～テク満載！アイデアキノコ料理＆…～')).toBe(base);
    expect(seriesDisplayName('昼めし旅〜テク満載〜[字]')).toBe(base);
    expect(seriesDisplayName('ゆうがたサテライト【最新映像展示会バーチャル新技術】[字]')).toBe(
      'ゆうがたサテライト',
    );
    expect(normalizeSeriesName('ゆうがたサテライト【最新映像展示会バーチャル新技術】[字]')).toBe(
      normalizeSeriesName('ゆうがたサテライト[字]'),
    );
    // 数字を含む枠の名前と、短い本題は残す
    expect(seriesDisplayName('ドラマ10【宙わたる教室】')).toBe('ドラマ10【宙わたる教室】');
    expect(seriesDisplayName('旅【春の九州めぐり】')).toBe('旅【春の九州めぐり】');
    // 先頭の【】と〜は本題ではないので、そこで切らない
    expect(seriesDisplayName('【緊急特集】夕方ニュース')).toBe('【緊急特集】夕方ニュース');
  });

  it('頭の「韓◆」「韓国◇」は飾りとして捨て、記号のあとを番組名にする（放送の番組名の例）', () => {
    expect(seriesDisplayName('韓◆ヘチ 王座への道＃２🈑　▼キム・ユソク')).toBe('ヘチ 王座への道');
    expect(seriesDisplayName('韓◆ONE：ハイスクールヒーローズ')).toBe('ONE:ハイスクールヒーローズ');
    expect(seriesDisplayName('韓◆魔法のランプ―イケメン旅行記')).toBe('魔法のランプ―イケメン旅行記');
    expect(seriesDisplayName('華◆成何体統')).toBe('成何体統');
    expect(seriesDisplayName('[字]華◆輝く太陽のように')).toBe('輝く太陽のように');
    expect(seriesDisplayName('韓国◇白詰草 ＃５１（全１２９話）')).toBe('白詰草');
    expect(normalizeSeriesName('韓◆魔法のランプ')).not.toBe(normalizeSeriesName('韓◆成何体統'));
    // 手前が3文字以上の普通の番組名は、区切りから後ろを捨てる
    expect(seriesDisplayName('夕方ニュース◆台風情報')).toBe('夕方ニュース');
  });

  it('全角の英数字は半角にそろえる', () => {
    expect(seriesDisplayName('ＮＨＫニュース７')).toBe('NHKニュース7');
  });

  it('何も残らないときは空', () => {
    expect(seriesDisplayName('[字]')).toBe('');
    expect(seriesDisplayName('  ')).toBe('');
    expect(seriesDisplayName('第5話')).toBe('');
  });

  it('同じ文字列を2度かけても変わらない', () => {
    for (const name of ['連続ドラマ 第5話「別れ」', 'ＮＨＫニュース７', '[字]町中華めぐり']) {
      const once = seriesDisplayName(name);
      expect(seriesDisplayName(once)).toBe(once);
    }
  });
});

describe('normalizeSeriesName（突き合わせの正規化名）', () => {
  it('表記の揺れを同じにする', () => {
    const a = normalizeSeriesName('連続ドラマ 第5話');
    expect(a).toBe('連続ドラマ');
    expect(normalizeSeriesName('連続ドラマ　＃６「別れ」')).toBe(a);
    expect(normalizeSeriesName('[字]連続ドラマ(7)')).toBe(a);
    expect(normalizeSeriesName('連続ドラマ[再]')).toBe(a);
  });

  it('空白・記号・大文字小文字の違いを無視する', () => {
    expect(normalizeSeriesName('Mステ  SUPER LIVE')).toBe(normalizeSeriesName('mステ super live'));
    expect(normalizeSeriesName('サンデー・モーニング')).toBe('サンデーモーニング');
  });

  it('長音は残す（別の語と混ざらない）', () => {
    expect(normalizeSeriesName('ニュース')).not.toBe(normalizeSeriesName('ニュス'));
  });

  it('違う番組は別の名前になる', () => {
    expect(normalizeSeriesName('夕方ニュース')).not.toBe(normalizeSeriesName('朝のニュース'));
  });

  it('名前が残らなければ空', () => {
    expect(normalizeSeriesName('【再】')).toBe('');
  });
});

describe('slotOf（放送日の曜日と時刻）', () => {
  it('夜の番組は、その日の曜日と、午前5時からの分', () => {
    // 2026-11-05は木曜
    expect(slotOf(jst('2026-11-05 21:00'))).toEqual({ weekday: 4, minute: 16 * 60 });
  });

  it('午前5時の開始は0分', () => {
    expect(slotOf(jst('2026-11-05 05:00'))).toEqual({ weekday: 4, minute: 0 });
  });

  it('午前5時前の深夜は前の日の曜日で、24時以降として数える', () => {
    // 11/6（金）の1:30は、木曜の「25:30」
    expect(slotOf(jst('2026-11-06 01:30'))).toEqual({ weekday: 4, minute: 20 * 60 + 30 });
    expect(slotOf(jst('2026-11-06 04:59'))).toEqual({ weekday: 4, minute: 24 * 60 - 1 });
  });

  it('日本時間で決める（UTCの日付ではない）', () => {
    // UTCでは11/4だが、日本では11/5（木）の0:30。放送日は水曜
    expect(slotOf(new Date('2026-11-04T15:30:00Z'))).toEqual({ weekday: 3, minute: 19 * 60 + 30 });
  });
});

describe('judgeSeries（シリーズの判定）', () => {
  const base = { channelId: 1, startAt: jst('2026-11-05 21:00') };

  describe('放送の番組情報のシリーズがあるとき', () => {
    it('それを使う。根拠はeit_series', () => {
      const result = judgeSeries({
        ...base,
        name: '連続ドラマ 第5話',
        eitSeries: { id: 1234, name: '連続ドラマ', episode: 5 },
      });
      expect(result).toEqual({
        basis: 'eit_series',
        key: eitSeriesKey(1, 1234),
        name: '連続ドラマ',
        eitId: 1234,
      });
    });

    it('同じIDでも局が違えば別のシリーズ', () => {
      const a = judgeSeries({ ...base, name: 'A', eitSeries: { id: 7 } });
      const b = judgeSeries({ ...base, channelId: 2, name: 'A', eitSeries: { id: 7 } });
      expect(a).toMatchObject({ basis: 'eit_series' });
      expect(a.basis === 'eit_series' && b.basis === 'eit_series' && a.key !== b.key).toBe(true);
    });

    it('シリーズの名前が空なら、番組名から話数を取り除いたものを使う', () => {
      const result = judgeSeries({
        ...base,
        name: '連続ドラマ 第5話',
        eitSeries: { id: 9, name: '  ' },
      });
      expect(result).toMatchObject({ basis: 'eit_series', name: '連続ドラマ' });
    });

    it('番組名の突き合わせより優先する（候補があっても使わない）', () => {
      const candidates: SlotCandidate[] = [
        { id: 5, normName: '連続ドラマ', weekday: 4, slotMinute: 16 * 60 },
      ];
      const result = judgeSeries(
        { ...base, name: '連続ドラマ', eitSeries: { id: 1, name: '別の名前' } },
        candidates,
      );
      expect(result.basis).toBe('eit_series');
    });

    it('IDが読めない値は無いものとして、番組名で判定する', () => {
      for (const eitSeries of [null, undefined, 'x', { id: 'a' }, { id: -1 }, { id: 1.5 }, []]) {
        expect(judgeSeries({ ...base, name: '連続ドラマ', eitSeries }).basis).toBe('title_slot');
      }
    });
  });

  describe('番組名と枠で判定するとき', () => {
    it('候補がなければ新しいシリーズ（キーに局・曜日・時刻・正規化名）', () => {
      const result = judgeSeries({ ...base, name: '連続ドラマ 第5話[字]' });
      expect(result).toEqual({
        basis: 'title_slot',
        key: slotSeriesKey(1, 4, 16 * 60, '連続ドラマ'),
        name: '連続ドラマ',
        normName: '連続ドラマ',
        weekday: 4,
        slotMinute: 16 * 60,
        matchId: null,
      });
    });

    const candidates: SlotCandidate[] = [
      { id: 10, normName: '連続ドラマ', weekday: 4, slotMinute: 16 * 60 },
    ];

    it('次の週の回は、同じシリーズに突き合わさる', () => {
      const result = judgeSeries(
        { ...base, name: '連続ドラマ 第6話', startAt: jst('2026-11-12 21:00') },
        candidates,
      );
      expect(result).toMatchObject({ basis: 'title_slot', matchId: 10 });
    });

    it('開始が30分までずれても同じ。31分ずれたら別', () => {
      const near = judgeSeries(
        { ...base, name: '連続ドラマ', startAt: jst('2026-11-12 21:30') },
        candidates,
      );
      const far = judgeSeries(
        { ...base, name: '連続ドラマ', startAt: jst('2026-11-12 21:31') },
        candidates,
      );
      const early = judgeSeries(
        { ...base, name: '連続ドラマ', startAt: jst('2026-11-12 20:30') },
        candidates,
      );
      expect(near).toMatchObject({ matchId: 10 });
      expect(early).toMatchObject({ matchId: 10 });
      expect(far).toMatchObject({ matchId: null });
    });

    it('曜日が違っても、名前と時刻が合えば同じシリーズ（帯番組が曜日ごとに分かれない）', () => {
      const result = judgeSeries(
        { ...base, name: '連続ドラマ', startAt: jst('2026-11-06 21:00') },
        candidates,
      );
      expect(result).toMatchObject({ matchId: 10, weekday: 5 });
    });

    it('同じ曜日を持つ候補を先に選ぶ（時刻が少し遠くても）', () => {
      const both: SlotCandidate[] = [
        // 月曜21:00のシリーズ（金曜は見ていない）
        { id: 1, normName: '連続ドラマ', weekday: 1, slotMinute: 16 * 60 },
        // 金曜21:20のシリーズ
        { id: 2, normName: '連続ドラマ', weekday: 5, slotMinute: 16 * 60 + 20 },
      ];
      expect(
        judgeSeries({ ...base, name: '連続ドラマ', startAt: jst('2026-11-06 21:00') }, both),
      ).toMatchObject({ matchId: 2 });
      // 見た曜日の集まり（weekdays）があれば、それで比べる
      const widened: SlotCandidate[] = [
        {
          id: 1,
          normName: '連続ドラマ',
          weekday: 1,
          weekdays: weekdayBit(1) | weekdayBit(5),
          slotMinute: 16 * 60,
        },
        { id: 2, normName: '連続ドラマ', weekday: 5, slotMinute: 16 * 60 + 20 },
      ];
      expect(
        judgeSeries({ ...base, name: '連続ドラマ', startAt: jst('2026-11-06 21:00') }, widened),
      ).toMatchObject({ matchId: 1 });
    });

    it('名前が違えば別のシリーズ', () => {
      const result = judgeSeries({ ...base, name: '別のドラマ' }, candidates);
      expect(result).toMatchObject({ matchId: null });
    });

    it('候補が複数あるときは、時刻のもっとも近いもの。同じ近さならIDの小さいほう', () => {
      const many: SlotCandidate[] = [
        { id: 30, normName: '連続ドラマ', weekday: 4, slotMinute: 16 * 60 - 20 },
        { id: 20, normName: '連続ドラマ', weekday: 4, slotMinute: 16 * 60 + 5 },
        { id: 25, normName: '連続ドラマ', weekday: 4, slotMinute: 16 * 60 - 5 },
      ];
      expect(judgeSeries({ ...base, name: '連続ドラマ' }, many)).toMatchObject({ matchId: 20 });
      expect(
        judgeSeries({ ...base, name: '連続ドラマ', startAt: jst('2026-11-05 21:15') }, many),
      ).toMatchObject({ matchId: 20 });
      // 候補の並びが違っても結果は変わらない
      expect(judgeSeries({ ...base, name: '連続ドラマ' }, [...many].reverse())).toMatchObject({
        matchId: 20,
      });
    });

    it('深夜の番組は、前の日の曜日の「25:30」として突き合わさる', () => {
      const late: SlotCandidate[] = [
        { id: 1, normName: '深夜アニメa', weekday: 4, slotMinute: 20 * 60 + 30 },
      ];
      // 次の週の金曜1:30（= 木曜の25:30）
      const result = judgeSeries(
        { ...base, name: '深夜アニメA #7', startAt: jst('2026-11-13 01:30') },
        late,
      );
      expect(result).toMatchObject({ matchId: 1, weekday: 4 });
    });

    it('表記の揺れ（全角・記号・再放送の印）を越えて突き合わさる', () => {
      expect(
        judgeSeries({ ...base, name: '［再］連続ドラマ　＃７「別れ」' }, candidates),
      ).toMatchObject({ matchId: 10 });
    });

    it('番組名がない番組・記号だけの番組は、シリーズを持たない', () => {
      expect(judgeSeries({ ...base, name: '(番組名なし)' })).toEqual({ basis: 'none' });
      expect(judgeSeries({ ...base, name: '[字]' })).toEqual({ basis: 'none' });
      expect(judgeSeries({ ...base, name: '' })).toEqual({ basis: 'none' });
    });

    it('判定は副作用がなく、同じ入力なら同じ結果', () => {
      const input = { ...base, name: '連続ドラマ 第5話' };
      expect(judgeSeries(input, candidates)).toEqual(judgeSeries(input, candidates));
      expect(candidates).toHaveLength(1);
    });
  });
});

describe('readEitSeries', () => {
  it('IDと名前を読む', () => {
    expect(readEitSeries({ id: 3, name: ' 名前 ' })).toEqual({ id: 3, name: '名前' });
    expect(readEitSeries({ id: 0 })).toEqual({ id: 0, name: '' });
  });
});

describe('画面の言葉', () => {
  it('枠を曜日と時刻にする', () => {
    expect(describeSlot({ weekdays: weekdayBit(4), minute: 16 * 60 })).toBe('木曜21:00ごろ');
    expect(describeSlot({ weekdays: weekdayBit(4), minute: 20 * 60 + 30 })).toBe('木曜25:30ごろ');
    expect(describeSlot({ weekdays: 0b1111111, minute: 13 * 60 })).toBe('毎日18:00ごろ');
  });

  it('曜日の集まり：1日、切れ目のない3日以上、毎日、それ以外', () => {
    const mask = (...days: number[]) => days.reduce((sum, d) => sum | weekdayBit(d), 0);
    expect(describeWeekdays(mask(4))).toBe('木曜');
    expect(describeWeekdays(mask(1, 2, 3, 4, 5))).toBe('月〜金曜');
    expect(describeWeekdays(mask(0, 1, 2, 3, 4, 5, 6))).toBe('毎日');
    expect(describeWeekdays(mask(1, 3))).toBe('月・水曜');
    expect(describeWeekdays(mask(0, 6))).toBe('日・土曜');
    expect(describeWeekdays(0)).toBe('');
  });

  it('根拠を利用者の言葉にする。内部の名前を出さない', () => {
    expect(describeSeriesBasis('eit_series')).toBe('放送の情報から判定');
    expect(describeSeriesBasis('title_slot')).toBe('番組名と放送時刻から判定');
    expect(describeSeriesBasis('none')).toBeNull();
    for (const basis of ['eit_series', 'title_slot'] as const) {
      expect(describeSeriesBasis(basis)).not.toMatch(/eit|slot|EPG/iu);
    }
  });
});

describe('planSeriesRegroup（まとめ直しの計画）', () => {
  const row = (id: number, name: string, minute: number, channelId = 1) => ({
    id,
    channelId,
    name,
    normName: normalizeSeriesName(`${name}old`),
    weekday: 1,
    weekdays: 2,
    slotMinute: minute,
  });

  it('同じ局・同じ名前・時刻が近いものを、IDの小さいほうに寄せる。局や時刻が違えば寄せない', () => {
    const plans = planSeriesRegroup([
      row(1, '昼めし旅【埼玉県熊谷市の絶品まかない】', 400),
      row(2, '昼めし旅〜テク満載〜', 420),
      row(3, '昼めし旅【夜の特別編】', 900),
      row(4, '昼めし旅【別の局の回】', 400, 2),
    ]);
    expect(plans.map((p) => [p.survivorId, p.loserIds, p.name])).toEqual([
      [1, [2], '昼めし旅'],
      [3, [], '昼めし旅'],
      [4, [], '昼めし旅'],
    ]);
  });
});

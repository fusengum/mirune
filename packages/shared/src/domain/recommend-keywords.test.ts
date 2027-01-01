import { describe, expect, it } from 'vitest';
import {
  buildWordIndex,
  displayName,
  groupShows,
  programWords,
  showCore,
  wordIdf,
  wordUsable,
} from './recommend-keywords';

describe('番組名', () => {
  it('表示用の記号（[字]・【新】・🈟・(再)）を除き、全角を半角にして空白を詰める', () => {
    expect(displayName('[新][字]ＮＨＫスペシャル  「謎の湖」🈟')).toBe('NHKスペシャル 「謎の湖」');
    expect(displayName('【新】(再)ガイアの夜明け【最新技術に迫る】')).toBe(
      'ガイアの夜明け【最新技術に迫る】',
    );
    expect(displayName('[字]')).toBe('');
  });
  it('理由に書く名前は、副題や括弧の前まで', () => {
    expect(showCore('[新]ガイアの夜明け「新しい働き方」')).toBe('ガイアの夜明け');
    expect(showCore('[字]ゆうがたニュース(1)')).toBe('ゆうがたニュース');
  });
});

describe('言葉の取り出し', () => {
  const words = programWords({
    name: '[新]世界遺産めぐり「古代遺跡の謎」',
    description:
      '古代遺跡の発掘に密着する。プレゼント応募はこちら。遺跡から出土した黄金仮面の秘密を探る。黄金仮面は国宝。',
    extended: [
      { heading: '出演者', body: '山田太郎、鈴木花子（ナレーター）・研究家' },
      { heading: '番組内容', body: '考古学チームが砂漠の都市を調査する' },
    ],
  });
  it('題名：漢字・カタカナ・英数字の連なり（3文字以上）と「」の中', () => {
    expect(words.get('世界遺産')).toBe('title');
    expect(words.get('「古代遺跡の謎」')).toBe('title');
    expect(words.has('遺産')).toBe(false);
  });
  it('出演者：人名のみ。役割の語で終わるものは除く', () => {
    expect(words.get('人:山田太郎')).toBe('person');
    expect(words.get('人:鈴木花子')).toBe('person');
    expect([...words.keys()].filter((w) => w.startsWith('人:'))).toHaveLength(2);
  });
  it('題名：番組の形式の言葉（特別編・スペシャルなど）は使わない', () => {
    const w = programWords({ name: '古代遺跡の謎 特別編 スペシャル' });
    expect(w.get('古代遺跡')).toBe('title');
    expect(w.has('特別編')).toBe(false);
    expect(w.has('スペシャル')).toBe(false);
  });
  it('出演者：「ら」で終わる名前は残す', () => {
    const w = programWords({
      name: '旅の番組',
      extended: [{ heading: '出演者', body: '田中さくら、山田太郎ほか' }],
    });
    expect(w.get('人:田中さくら')).toBe('person');
    expect(w.has('人:山田太郎ほか')).toBe(false);
  });
  it('説明：案内の文を除き、2回以上出るか4文字以上の言葉', () => {
    expect(words.get('黄金仮面')).toBe('body');
    // 1回だけ出る3文字の言葉は使わない
    expect(words.has('考古学')).toBe(false);
    // 「応募」を含む文は読まない
    expect(words.has('プレゼント')).toBe(false);
    // 題名にある言葉は題名のまま
    expect(words.get('古代遺跡')).toBe('title');
  });
  it('番組情報がなければ空', () => {
    expect(programWords({ name: '' }).size).toBe(0);
    expect(programWords({ name: 'ab', description: null, extended: 'x' }).size).toBe(0);
  });
});

describe('同じ番組のまとめ', () => {
  let id = 0;
  const p = (
    name: string,
    over: { channelId?: number; seriesId?: number | null; showKey?: string | null } = {},
  ) => {
    id += 1;
    return {
      id,
      channelId: over.channelId ?? 1,
      seriesId: over.seriesId ?? null,
      showKey: over.showKey ?? null,
      name,
    };
  };
  it('名前の頭の共通部分が語の区切りまで4文字以上なら同じ番組（副題が替わる番組）', () => {
    const a = p('ガイアの夜明け 第1話「前編」');
    const b = p('ガイアの夜明け 第2話「後編」');
    const c = p('[字]ガイアの夜明け▽特別編');
    const other = p('別の番組');
    const g = groupShows([a, b, c, other]);
    expect(g.get(a.id)).toBe(g.get(b.id));
    expect(g.get(a.id)).toBe(g.get(c.id));
    expect(g.get(a.id)).not.toBe(g.get(other.id));
  });
  it('局が違えば同じ番組にしない。同じシリーズ・同じ正規化名は名前が違っても結ぶ', () => {
    const a = p('夜のニュース', { channelId: 1 });
    const b = p('夜のニュース', { channelId: 2 });
    const s1 = p('前半の名前', { seriesId: 9 });
    const s2 = p('まったく違う名前', { seriesId: 9 });
    const k1 = p('一つ目', { showKey: '1:same' });
    const k2 = p('二つ目', { showKey: '1:same' });
    const g = groupShows([a, b, s1, s2, k1, k2]);
    expect(g.get(a.id)).not.toBe(g.get(b.id));
    expect(g.get(s1.id)).toBe(g.get(s2.id));
    expect(g.get(k1.id)).toBe(g.get(k2.id));
  });
  it('共通部分が「・」「◆」「▼」「/」で終わるもの（枠の名前）では結ばない', () => {
    const a = p('アニメA・ワンピース');
    const b = p('アニメA・ナルト');
    const c = p('土曜◆映画の時間');
    const d = p('土曜◆ドラマの時間');
    const g = groupShows([a, b, c, d]);
    expect(g.get(a.id)).not.toBe(g.get(b.id));
    expect(g.get(c.id)).not.toBe(g.get(d.id));
  });
  it('3文字までの共通部分や、語の途中で切れる短い共通部分では結ばない。名前のない番組は自分だけ', () => {
    const a = p('朝のニュース');
    const b = p('朝の天気');
    const c = p('ニュースA');
    const d = p('ニュースB');
    const e = p('[字]');
    const f = p('[新]');
    const g = groupShows([a, b, c, d, e, f]);
    expect(g.get(a.id)).not.toBe(g.get(b.id));
    expect(g.get(c.id)).not.toBe(g.get(d.id));
    expect(g.get(e.id)).not.toBe(g.get(f.id));
  });
});

describe('文書頻度', () => {
  // 100のまとめ（局1が90、局2が10）。言葉Aは局1の3まとめ、言葉Bは全体の50まとめ、言葉Cは1まとめのみ
  const items = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1,
    channelId: i < 90 ? 1 : 2,
    groupKey: `g:${i}`,
    words: [
      ...(i < 3 ? ['A'] : []),
      ...(i < 50 ? ['B'] : []),
      ...(i === 99 ? ['C'] : []),
      ...(i >= 90 && i < 93 ? ['D'] : []),
    ],
  }));
  // 同じまとめの2番組（言葉は1つに数える）
  const index = buildWordIndex([
    ...items,
    { id: 1001, channelId: 1, groupKey: 'g:0', words: ['A'] },
  ]);
  it('同じまとめの番組は1文書。まとめの数と番組の数を数える', () => {
    expect(index.groups).toBe(100);
    expect(index.df.get('A')).toBe(3);
    expect(index.showSize.get(1)).toBe(2);
    expect(index.showSize.get(1001)).toBe(2);
    expect(index.showSize.get(2)).toBe(1);
  });
  it('2つ以上のまとめに出て、まとめの1%以下に出る言葉のみ使う（100のまとめでは1%は1つ。足切りを通る言葉はない）', () => {
    expect(wordUsable(index, 'A', 1)).toBe(false);
    expect(wordUsable(index, 'C', 2)).toBe(false);
  });
  it('1000のまとめなら、2〜10のまとめに出る言葉が使え、局の5%を超える言葉は使えない', () => {
    const big = buildWordIndex(
      Array.from({ length: 1000 }, (_, i) => ({
        id: i + 1,
        channelId: i < 900 ? 1 : 2,
        groupKey: `g:${i}`,
        words: [
          ...(i < 5 ? ['稀'] : []),
          ...(i === 0 ? ['一回'] : []),
          // 局2の100まとめのうち8つ（8%）に出る：全体の1%以下だが局の5%を超える定型文
          ...(i >= 900 && i < 908 ? ['定型'] : []),
        ],
      })),
    );
    expect(wordUsable(big, '稀', 1)).toBe(true);
    expect(wordUsable(big, '一回', 1)).toBe(false);
    expect(wordUsable(big, '定型', 2)).toBe(false);
    expect(wordUsable(big, '存在しない', 1)).toBe(false);
    expect(wordIdf(big, '稀')).toBeCloseTo(Math.log(1000 / 5), 9);
  });
});

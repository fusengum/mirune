import { describe, expect, it } from 'vitest';
import {
  joinContinued,
  programMarks,
  captionFromProbe,
  describeAudio,
  describeAudios,
  playbackAudioChannelsOf,
  describeGenres,
  describeProgramInfo,
  describeSeries,
  isProgramInfoEmpty,
  describeVideo,
  formatSamplingRate,
  genreLabel,
  genreMajorName,
  languageName,
  parseExtended,
  parseGenres,
  scanModeOf,
  toExtendedRows,
} from './program-info';

/** 画面に出す文字列に混ぜない語（docs/design/ui-wording.md §3） */
const FORBIDDEN = /ARIB|EIT|EPG|component|nibble|mirakc|JSON|HEVC|TS\b/i;

describe('ジャンル', () => {
  it('大分類0〜11と15は名前がある。予備（12・13）と拡張（14）は出さない', () => {
    const names = Array.from({ length: 16 }, (_, lv1) => genreMajorName(lv1));
    expect(names).toEqual([
      'ニュース・報道',
      'スポーツ',
      '情報・ワイドショー',
      'ドラマ',
      '音楽',
      'バラエティ',
      '映画',
      'アニメ・特撮',
      'ドキュメンタリー・教養',
      '劇場・公演',
      '趣味・教育',
      '福祉',
      null,
      null,
      null,
      'その他',
    ]);
  });

  it.each([
    [0, 0, 'ニュース・報道 / 定時・総合'],
    [0, 10, 'ニュース・報道 / 交通'],
    [1, 1, 'スポーツ / 野球'],
    [1, 10, 'スポーツ / 競馬・公営競技'],
    [2, 7, '情報・ワイドショー / 番組紹介・お知らせ'],
    [3, 2, 'ドラマ / 時代劇'],
    [4, 10, '音楽 / 民族音楽・ワールドミュージック'],
    [5, 3, 'バラエティ / お笑い・コメディ'],
    [6, 2, '映画 / アニメ'],
    [7, 0, 'アニメ・特撮 / 国内アニメ'],
    [7, 2, 'アニメ・特撮 / 特撮'],
    [8, 8, 'ドキュメンタリー・教養 / インタビュー・討論'],
    [9, 4, '劇場・公演 / 歌舞伎・古典'],
    [10, 6, '趣味・教育 / コンピュータ・TVゲーム'],
    [10, 12, '趣味・教育 / 教育問題'],
    [11, 6, '福祉 / 音声解説'],
  ])('lv1=%i lv2=%iは「%s」', (lv1, lv2, text) => {
    expect(genreLabel({ lv1, lv2 })?.text).toBe(text);
  });

  it('中分類15はどの大分類でも「その他」', () => {
    for (let lv1 = 0; lv1 <= 11; lv1 += 1) {
      const label = genreLabel({ lv1, lv2: 15 });
      expect(label?.minor).toBe('その他');
      expect(label?.text).toBe(`${genreMajorName(lv1)} / その他`);
    }
  });

  it('中分類の定義がない組は、大分類のみにする', () => {
    expect(genreLabel({ lv1: 3, lv2: 8 })).toMatchObject({
      major: 'ドラマ',
      minor: null,
      text: 'ドラマ',
    });
  });

  it('大分類が「その他」のときは、中分類の「その他」と重ねない', () => {
    expect(genreLabel({ lv1: 15, lv2: 15 })?.text).toBe('その他');
  });

  it('予備と拡張は名前にしない', () => {
    expect(genreLabel({ lv1: 14, lv2: 0 })).toBeNull();
    expect(genreLabel({ lv1: 12, lv2: 0 })).toBeNull();
  });

  it('複数あるときはすべて、放送の順に出す', () => {
    expect(
      describeGenres([
        { lv1: 7, lv2: 0 },
        { lv1: 6, lv2: 2 },
        { lv1: 14, lv2: 1 },
      ]).map((g) => g.text),
    ).toEqual(['アニメ・特撮 / 国内アニメ', '映画 / アニメ']);
  });

  it('読めない値は捨て、同じ組は1つにする', () => {
    expect(parseGenres('x')).toEqual([]);
    expect(parseGenres(null)).toEqual([]);
    expect(
      parseGenres([
        { lv1: 1, lv2: 1 },
        { lv1: 1, lv2: 1, un1: 3, un2: 4 },
        { lv1: 'a', lv2: 1 },
        { lv1: 99, lv2: 1 },
        null,
        { lv1: 2 },
      ]),
    ).toEqual([
      { lv1: 1, lv2: 1 },
      { lv1: 2, lv2: 15 },
    ]);
  });

  it('全部の名前に内部の言葉が入っていない', () => {
    for (let lv1 = 0; lv1 <= 15; lv1 += 1) {
      for (let lv2 = 0; lv2 <= 15; lv2 += 1) {
        const label = genreLabel({ lv1, lv2 });
        if (label !== null) expect(label.text).not.toMatch(FORBIDDEN);
      }
    }
  });
});

describe('映像', () => {
  it.each([
    [0x01, '480i', 'インターレース', '4:3'],
    [0x02, '480i', 'インターレース', '16:9'],
    [0x03, '480i', 'インターレース', '16:9'],
    [0x04, '480i', 'インターレース', '16:9より横長'],
    [0xa1, '480p', 'プログレッシブ', '4:3'],
    [0xa3, '480p', 'プログレッシブ', '16:9'],
    [0xb1, '1080i', 'インターレース', '4:3'],
    [0xb2, '1080i', 'インターレース', '16:9'],
    [0xb3, '1080i', 'インターレース', '16:9'],
    [0xb4, '1080i', 'インターレース', '16:9より横長'],
    [0xc3, '720p', 'プログレッシブ', '16:9'],
    [0xd3, '240p', 'プログレッシブ', '16:9'],
    [0xe3, '1080p', 'プログレッシブ', '16:9'],
    [0xf3, '180p', 'プログレッシブ', '16:9'],
  ])('component_type 0x%sは %s・%s・%s', (componentType, resolution, scan, aspect) => {
    expect(describeVideo({ componentType, streamContent: 5 })).toMatchObject({
      resolution,
      scan,
      aspect,
    });
  });

  it('文章にする', () => {
    expect(
      describeVideo({ type: 'mpeg2', resolution: '1080i', streamContent: 1, componentType: 0xb3 })
        ?.text,
    ).toBe('1080i（インターレース）、16:9');
    expect(describeVideo({ componentType: 0xc3 })?.text).toBe('720p（プログレッシブ）、16:9');
  });

  it('component_typeが定義にないときは、mirakcの解像度の文字列を使う（縦横比は出さない）', () => {
    expect(describeVideo({ resolution: '1080i', componentType: 0x7f })).toMatchObject({
      resolution: '1080i',
      aspect: null,
      text: '1080i（インターレース）',
    });
  });

  it('読めない値はnull', () => {
    expect(describeVideo(null)).toBeNull();
    expect(describeVideo('x')).toBeNull();
    expect(describeVideo({ componentType: 0x7f })).toBeNull();
    expect(describeVideo({ resolution: 'abc' })).toBeNull();
  });

  it('走査方式', () => {
    expect(scanModeOf('1080i')).toBe('interlaced');
    expect(scanModeOf('720p')).toBe('progressive');
    expect(scanModeOf('abc')).toBeNull();
  });
});

describe('音声', () => {
  it.each([
    [0x01, 'mono', 'モノラル'],
    [0x02, 'dual_mono', '二か国語'],
    [0x03, 'stereo', 'ステレオ'],
    [0x04, 'surround', 'サラウンド（2/1）'],
    [0x05, 'surround', 'サラウンド（3/0）'],
    [0x06, 'surround', 'サラウンド（2/2）'],
    [0x07, 'surround', 'サラウンド（3/1）'],
    [0x08, 'surround', 'サラウンド（3/2）'],
    [0x09, 'surround', '5.1ch'],
    [0x0a, 'surround', '6.1ch'],
    [0x0c, 'surround', '7.1ch'],
    [0x10, 'surround', '10.2ch'],
    [0x40, 'visual_commentary', '解説放送（視覚障害者向け）'],
    [0x41, 'hearing_support', '聴覚障害者向けの音声'],
  ])('component_type 0x%sは %sの「%s」', (componentType, kind, mode) => {
    expect(describeAudio({ componentType })).toMatchObject({ kind, mode });
  });

  it('定義にない・ないcomponent_typeは「音声」', () => {
    expect(describeAudio({ componentType: 0x7e })).toMatchObject({ kind: 'other', mode: '音声' });
    expect(describeAudio({})).toMatchObject({ kind: 'other', mode: '音声' });
  });

  it('ステレオ・日本語・48 kHz', () => {
    expect(
      describeAudio({ componentType: 3, isMain: true, samplingRate: 48000, langs: ['jpn'] })?.text,
    ).toBe('ステレオ（日本語）、48 kHz');
  });

  it('二か国語は主・副の言語を出す', () => {
    const audio = describeAudio({
      componentType: 2,
      isMain: true,
      samplingRate: 48000,
      langs: ['jpn', 'eng'],
    });
    expect(audio?.languages).toEqual(['日本語', '英語']);
    expect(audio?.text).toBe('二か国語（主：日本語／副：英語）、48 kHz');
  });

  it('二か国語で言語が1つだけなら、主・副とは書かない', () => {
    expect(describeAudio({ componentType: 2, langs: ['jpn'] })?.text).toBe('二か国語（日本語）');
  });

  it('標本化周波数が不明（-1）なら出さない', () => {
    const audio = describeAudio({ componentType: 3, samplingRate: -1, langs: ['jpn'] });
    expect(audio?.samplingRate).toBeNull();
    expect(audio?.text).toBe('ステレオ（日本語）');
  });

  it('知らない言語のコードは出さない', () => {
    expect(describeAudio({ componentType: 3, langs: ['xyz'] })?.text).toBe('ステレオ');
  });

  it('主音声か（既定は主）', () => {
    expect(describeAudio({ componentType: 3, isMain: false })?.main).toBe(false);
    expect(describeAudio({ componentType: 3 })?.main).toBe(true);
  });

  it('複数の音声をすべて読む。読めないものは捨てる', () => {
    const audios = describeAudios([
      { componentType: 3, isMain: true, samplingRate: 48000, langs: ['jpn'] },
      { componentType: 0x40, isMain: false, samplingRate: 48000, langs: ['jpn'] },
      'x',
    ]);
    expect(audios.map((a) => a.text)).toEqual([
      'ステレオ（日本語）、48 kHz',
      '解説放送（視覚障害者向け）、日本語、48 kHz',
    ]);
    expect(describeAudios(undefined)).toEqual([]);
  });

  it('標本化周波数の単位', () => {
    expect(formatSamplingRate(48000)).toBe('48 kHz');
    expect(formatSamplingRate(44100)).toBe('44.1 kHz');
    expect(formatSamplingRate(32000)).toBe('32 kHz');
    expect(formatSamplingRate(24000)).toBe('24 kHz');
    expect(formatSamplingRate(22050)).toBe('22.05 kHz');
    expect(formatSamplingRate(16000)).toBe('16 kHz');
    expect(formatSamplingRate(-1)).toBeNull();
    expect(formatSamplingRate(0)).toBeNull();
  });

  it('言語名', () => {
    expect(languageName('jpn')).toBe('日本語');
    expect(languageName('ENG')).toBe('英語');
    expect(languageName('etc')).toBe('その他の言語');
    expect(languageName('und')).toBeNull();
  });
});

describe('シリーズ', () => {
  it('話数と全話数', () => {
    expect(describeSeries({ id: 1, episode: 3, lastEpisode: 12, name: 'ドラマ名' })).toEqual({
      name: 'ドラマ名',
      episode: 3,
      lastEpisode: 12,
      isFinal: false,
      episodeText: '第3話／全12話',
    });
  });

  it('最終回', () => {
    const series = describeSeries({ id: 1, episode: 12, lastEpisode: 12, name: 'X' });
    expect(series?.isFinal).toBe(true);
    expect(series?.episodeText).toBe('第12話（最終回）');
  });

  it('全話数が不明（0）なら話数のみ', () => {
    expect(describeSeries({ id: 1, episode: 5, lastEpisode: 0, name: '' })).toMatchObject({
      name: null,
      isFinal: false,
      episodeText: '第5話',
    });
  });

  it('話数が不明で全話数のみ分かるとき', () => {
    expect(describeSeries({ id: 1, episode: 0, lastEpisode: 24, name: 'X' })?.episodeText).toBe(
      '全24話',
    );
  });

  it('名前も話数もなければnull', () => {
    expect(describeSeries({ id: 1, episode: 0, lastEpisode: 0, name: '' })).toBeNull();
    expect(describeSeries(null)).toBeNull();
    expect(describeSeries(undefined)).toBeNull();
  });
});

describe('詳しい内容（拡張形式）', () => {
  it('配列の形を、順を保って読む', () => {
    expect(
      parseExtended([
        { heading: '番組内容', body: '本文 1' },
        { heading: '出演者', body: '山田太郎\n佐藤花子' },
      ]),
    ).toEqual([
      { heading: '番組内容', body: '本文 1' },
      { heading: '出演者', body: '山田太郎\n佐藤花子' },
    ]);
  });

  it('古い行（見出しをキーにした連想配列）も読む', () => {
    expect(parseExtended({ 番組内容: '本文', 出演者: '山田' })).toEqual([
      { heading: '番組内容', body: '本文' },
      { heading: '出演者', body: '山田' },
    ]);
  });

  it('本文が空の組は捨て、前後の空白を落とす', () => {
    expect(
      parseExtended([
        { heading: ' 制作 ', body: '  局  ' },
        { heading: '空', body: ' ' },
        { heading: '数', body: 1 },
        null,
      ]),
    ).toEqual([{ heading: '制作', body: '局' }]);
  });

  it('見出しがない本文は、見出しを空にして残す', () => {
    expect(parseExtended([{ body: '本文のみ' }])).toEqual([{ heading: '', body: '本文のみ' }]);
  });

  it('なければ空', () => {
    expect(parseExtended(null)).toEqual([]);
    expect(parseExtended(undefined)).toEqual([]);
    expect(parseExtended('x')).toEqual([]);
  });

  it('mirakcの連想配列を保存の形にする（順を保つ）', () => {
    expect(toExtendedRows({ あらすじ: 'A', 出演者: 'B', 制作: 'C' })).toEqual([
      { heading: 'あらすじ', body: 'A' },
      { heading: '出演者', body: 'B' },
      { heading: '制作', body: 'C' },
    ]);
    expect(toExtendedRows({})).toBeNull();
    expect(toExtendedRows(undefined)).toBeNull();
    expect(toExtendedRows(null)).toBeNull();
  });
});

describe('字幕', () => {
  it('変換版の検証の要約から読む', () => {
    expect(captionFromProbe({ durationSec: 10, hasCaption: true })).toBe(true);
    expect(captionFromProbe({ hasCaption: false })).toBe(false);
  });

  it('印がなければ不明', () => {
    expect(captionFromProbe(null)).toBeNull();
    expect(captionFromProbe({ streams: 3 })).toBeNull();
    expect(captionFromProbe({ hasCaption: 'yes' })).toBeNull();
    expect(captionFromProbe('x')).toBeNull();
  });
});

describe('describeProgramInfo', () => {
  it('すべてをまとめる', () => {
    const view = describeProgramInfo({
      genres: [{ lv1: 7, lv2: 0 }],
      video: { componentType: 0xb3 },
      audios: [{ componentType: 3, isMain: true, samplingRate: 48000, langs: ['jpn'] }],
      series: { id: 9, episode: 1, lastEpisode: 13, name: 'S' },
      hasCaption: true,
      extended: [{ heading: '出演者', body: 'A' }],
    });
    expect(view.genres[0]?.major).toBe('アニメ・特撮');
    expect(view.video?.aspect).toBe('16:9');
    expect(view.audios).toHaveLength(1);
    expect(view.series?.episodeText).toBe('第1話／全13話');
    expect(view.caption).toBe(true);
    expect(view.sections).toHaveLength(1);
  });

  it('何もなければ空（字幕は不明）', () => {
    expect(describeProgramInfo({})).toEqual({
      genres: [],
      video: null,
      audios: [],
      series: null,
      caption: null,
      audioDescription: false,
      bilingual: false,
      sections: [],
    });
  });

  it('項目が1つでもあれば空ではない', () => {
    expect(isProgramInfoEmpty(describeProgramInfo({}))).toBe(true);
    expect(isProgramInfoEmpty(describeProgramInfo({ genres: 'x', audios: [null] }))).toBe(true);
    expect(isProgramInfoEmpty(describeProgramInfo({ hasCaption: false }))).toBe(false);
    expect(isProgramInfoEmpty(describeProgramInfo({ genres: [{ lv1: 1, lv2: 0 }] }))).toBe(false);
    expect(isProgramInfoEmpty(describeProgramInfo({ extended: { 出演者: 'A' } }))).toBe(false);
  });
});

describe('番組名の記号（[字]・[解]・[二]）', () => {
  it('記号を読む（全角の括弧も）', () => {
    expect(programMarks('ニュース[字]')).toEqual({
      caption: true,
      audioDescription: false,
      bilingual: false,
    });
    expect(programMarks('ドラマ［解］［字］')).toMatchObject({
      caption: true,
      audioDescription: true,
    });
    expect(programMarks('映画[二]')).toMatchObject({ bilingual: true });
  });

  it('字幕は変換した映像で確かめた値を優先し、なければ番組名の [字]', () => {
    expect(describeProgramInfo({ name: '番組[字]' }).caption).toBe(true);
    expect(describeProgramInfo({ name: '番組' }).caption).toBe(false);
    expect(describeProgramInfo({ name: '番組', hasCaption: true }).caption).toBe(true);
    expect(describeProgramInfo({ name: '番組[字]', hasCaption: false }).caption).toBe(false);
    expect(describeProgramInfo({}).caption).toBeNull();
  });

  it('[二] は、音声の情報ですでに二か国語と分かるときは重ねて出さない', () => {
    expect(describeProgramInfo({ name: '映画[二]' }).bilingual).toBe(true);
    const dual = [{ componentType: 2, isMain: true, langs: ['jpn', 'eng'], samplingRate: 48000 }];
    expect(describeProgramInfo({ name: '映画[二]', audios: dual }).bilingual).toBe(false);
  });

  it('[解] で解説放送あり', () => {
    expect(describeProgramInfo({ name: 'ドラマ[解]' }).audioDescription).toBe(true);
  });
});

describe('playbackAudioChannelsOf（放送画質の再生で送る音声のチャンネル数）', () => {
  it('主音声のcomponent_typeが0x09（5.1ch）なら6', () => {
    expect(playbackAudioChannelsOf([{ componentType: 0x09, isMain: true }])).toBe(6);
    // isMainがない古い行は主音声として扱う
    expect(playbackAudioChannelsOf([{ componentType: 9 }])).toBe(6);
  });

  it('ステレオ、モノラル、二か国語、5.1ch以外のサラウンドは2', () => {
    for (const componentType of [0x01, 0x02, 0x03, 0x07, 0x08, 0x0a, 0x0c]) {
      expect(playbackAudioChannelsOf([{ componentType, isMain: true }])).toBe(2);
    }
  });

  it('主音声で決める：副音声だけが5.1chなら2、主音声が5.1chなら副音声がステレオでも6', () => {
    expect(
      playbackAudioChannelsOf([
        { componentType: 0x03, isMain: true },
        { componentType: 0x09, isMain: false },
      ]),
    ).toBe(2);
    expect(
      playbackAudioChannelsOf([
        { componentType: 0x03, isMain: false },
        { componentType: 0x09, isMain: true },
      ]),
    ).toBe(6);
  });

  it('番組情報がない、読めないときは2', () => {
    expect(playbackAudioChannelsOf(null)).toBe(2);
    expect(playbackAudioChannelsOf([])).toBe(2);
    expect(playbackAudioChannelsOf('5.1')).toBe(2);
    expect(playbackAudioChannelsOf([{ componentType: '9' }, null])).toBe(2);
  });
});

describe('「続きN」の区切り', () => {
  it('直前の区切りの本文の続きとしてつなげる', () => {
    expect(
      joinContinued([
        { heading: '番組内容', body: '前半。' },
        { heading: '続き１', body: '中ほど。' },
        { heading: '続き 2', body: '後半。' },
        { heading: '出演者', body: '山田' },
      ]),
    ).toEqual([
      { heading: '番組内容', body: '前半。\n中ほど。\n後半。' },
      { heading: '出演者', body: '山田' },
    ]);
  });

  it('先頭が「続きN」なら見出しのない区切りにし、「続きから」などの見出しは変えない', () => {
    expect(
      joinContinued([
        { heading: '続き1', body: 'A' },
        { heading: '続きからの見どころ', body: 'B' },
      ]),
    ).toEqual([
      { heading: '', body: 'A' },
      { heading: '続きからの見どころ', body: 'B' },
    ]);
  });
});

/**
 * 放送の番組情報（EIT）のコードを、利用者の言葉に直す。副作用なし。
 *
 * 表はARIB STD-B10第2部の定義どおり（付録Hのジャンル、表6-5の映像、表6-6の音声）。
 * ここの戻り値は画面に出す文字列なので、ui-wording.mdに従う（内部の言葉を入れない）。
 *
 * 保存の形（programsの列）はmirakcの応答（Mirakurun互換）をそのままコピーしたもの：
 * - genres: `[{ lv1, lv2 }]`
 * - video: `{ type, resolution, streamContent, componentType }`
 * - audios: `[{ componentType, isMain, samplingRate, langs }]`
 * - series: `{ id, repeat, pattern, expireAt, episode, lastEpisode, name }`
 * - extended: `[{ heading, body }]`（見出しの順を保つため配列。古い行は`{ 見出し: 本文 }`の形で残っているので両方読む）
 * どれも外から来た値なので、読めない項目は捨てて、読める分だけ使う。
 *
 * @see docs/design/ui-wording.md
 * @module
 */

/* ---------- ジャンル ---------- */

/** 大分類（content_nibble_level_1）→ 名前。予備（12、13）と拡張（14）は画面に出さない */
const MAJOR_GENRES: Readonly<Record<number, string>> = {
  0: 'ニュース・報道',
  1: 'スポーツ',
  2: '情報・ワイドショー',
  3: 'ドラマ',
  4: '音楽',
  5: 'バラエティ',
  6: '映画',
  7: 'アニメ・特撮',
  8: 'ドキュメンタリー・教養',
  9: '劇場・公演',
  10: '趣味・教育',
  11: '福祉',
  15: 'その他',
};

/** 中分類（content_nibble_level_2）。15はどの大分類でも「その他」 */
const MINOR_GENRES: Readonly<Record<number, readonly (string | undefined)[]>> = {
  0: [
    '定時・総合',
    '天気',
    '特集・ドキュメント',
    '政治・国会',
    '経済・市況',
    '海外・国際',
    '解説',
    '討論・会談',
    '報道特番',
    'ローカル・地域',
    '交通',
  ],
  1: [
    'スポーツニュース',
    '野球',
    'サッカー',
    'ゴルフ',
    'その他の球技',
    '相撲・格闘技',
    'オリンピック・国際大会',
    'マラソン・陸上・水泳',
    'モータースポーツ',
    'マリン・ウィンタースポーツ',
    '競馬・公営競技',
  ],
  2: [
    '芸能・ワイドショー',
    'ファッション',
    '暮らし・住まい',
    '健康・医療',
    'ショッピング・通販',
    'グルメ・料理',
    'イベント',
    '番組紹介・お知らせ',
  ],
  3: ['国内ドラマ', '海外ドラマ', '時代劇'],
  4: [
    '国内ロック・ポップス',
    '海外ロック・ポップス',
    'クラシック・オペラ',
    'ジャズ・フュージョン',
    '歌謡曲・演歌',
    'ライブ・コンサート',
    'ランキング・リクエスト',
    'カラオケ・のど自慢',
    '民謡・邦楽',
    '童謡・キッズ',
    '民族音楽・ワールドミュージック',
  ],
  5: [
    'クイズ',
    'ゲーム',
    'トークバラエティ',
    'お笑い・コメディ',
    '音楽バラエティ',
    '旅バラエティ',
    '料理バラエティ',
  ],
  6: ['洋画', '邦画', 'アニメ'],
  7: ['国内アニメ', '海外アニメ', '特撮'],
  8: [
    '社会・時事',
    '歴史・紀行',
    '自然・動物・環境',
    '宇宙・科学・医学',
    'カルチャー・伝統文化',
    '文学・文芸',
    'スポーツ',
    'ドキュメンタリー全般',
    'インタビュー・討論',
  ],
  9: ['現代劇・新劇', 'ミュージカル', 'ダンス・バレエ', '落語・演芸', '歌舞伎・古典'],
  10: [
    '旅・釣り・アウトドア',
    '園芸・ペット・手芸',
    '音楽・美術・工芸',
    '囲碁・将棋',
    '麻雀・パチンコ',
    '車・オートバイ',
    'コンピュータ・TVゲーム',
    '会話・語学',
    '幼児・小学生',
    '中学生・高校生',
    '大学生・受験',
    '生涯教育・資格',
    '教育問題',
  ],
  11: ['高齢者', '障害者', '社会福祉', 'ボランティア', '手話', '文字（字幕）', '音声解説'],
};

/** 番組のジャンル（ARIBの分類） */
export interface Genre {
  /** 大分類（content_nibble_level_1。0〜15） */
  lv1: number;
  /** 中分類（content_nibble_level_2。0〜15） */
  lv2: number;
}

/** 画面に出すジャンルの名前 */
export interface GenreLabel extends Genre {
  /** 大分類の名前（`アニメ・特撮`） */
  major: string;
  /** 中分類の名前（`国内アニメ`）。ない・分類されていない（0xF以外の空き）ときはnull */
  minor: string | null;
  /** `アニメ・特撮 / 国内アニメ`。中分類がなければ大分類のみ */
  text: string;
}

/**
 * 値が配列でないオブジェクトか
 *
 * @param value 調べる値
 * @returns オブジェクトならtrue
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 整数ならそのまま返す
 *
 * @param value 調べる値
 * @returns 整数ならその値、そうでなければnull
 */
const intOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) ? value : null;

/**
 * 保存してあるジャンルを読む。読めない要素は捨て、同じ組は1つにまとめる（順は保つ）
 *
 * @param value 保存してあるジャンル
 * @returns ジャンルの並び
 */
export function parseGenres(value: unknown): Genre[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const genres: Genre[] = [];
  for (const item of value as unknown[]) {
    if (!isRecord(item)) continue;
    const lv1 = intOf(item.lv1);
    if (lv1 === null || lv1 < 0 || lv1 > 15) continue;
    const lv2 = intOf(item.lv2);
    const genre = { lv1, lv2: lv2 !== null && lv2 >= 0 && lv2 <= 15 ? lv2 : 15 };
    const key = `${genre.lv1}:${genre.lv2}`;
    if (seen.has(key)) continue;
    seen.add(key);
    genres.push(genre);
  }
  return genres;
}

/**
 * 大分類の名前
 *
 * @param lv1 大分類の番号
 * @returns 名前。画面に出さない分類（予備・拡張）はnull
 */
export function genreMajorName(lv1: number): string | null {
  return MAJOR_GENRES[lv1] ?? null;
}

/**
 * ジャンルを名前にする
 *
 * @param genre ジャンル
 * @returns 名前。予備・拡張（付属情報の種別で、番組の分類ではない）はnull
 */
export function genreLabel(genre: Genre): GenreLabel | null {
  const major = genreMajorName(genre.lv1);
  if (major === null) return null;
  // 大分類が「その他」のときは、中分類の「その他」と重ねない
  const minor =
    genre.lv1 === 15
      ? null
      : genre.lv2 === 15
        ? 'その他'
        : (MINOR_GENRES[genre.lv1]?.[genre.lv2] ?? null);
  return { ...genre, major, minor, text: minor === null ? major : `${major} / ${minor}` };
}

/**
 * 保存してあるジャンルを、画面に出す名前の並びにする（先頭が主なジャンル）
 *
 * @param value 保存してあるジャンル
 * @returns 名前の並び
 */
export function describeGenres(value: unknown): GenreLabel[] {
  return parseGenres(value).flatMap((genre) => {
    const label = genreLabel(genre);
    return label === null ? [] : [label];
  });
}

/* ---------- 映像 ---------- */

/** 走査の方式（インターレース、プログレッシブ） */
export type ScanMode = 'interlaced' | 'progressive';

/** 画面に出す映像の情報 */
export interface VideoLabel {
  /** `1080i`、`720p`。分からなければnull */
  resolution: string | null;
  /** `インターレース`／`プログレッシブ` */
  scan: string | null;
  /** `16:9`、`4:3`、`16:9 より横長` */
  aspect: string | null;
  /** `1080i（インターレース）、16:9`。分かる項目のみを並べる */
  text: string;
}

/** component_typeの上位4ビット（と0x01〜0x04）→ 解像度 */
const VIDEO_RESOLUTION: Readonly<Record<number, string>> = {
  0x0: '480i',
  0xa: '480p',
  0xb: '1080i',
  0xc: '720p',
  0xd: '240p',
  0xe: '1080p',
  0xf: '180p',
};

const SCAN_LABEL: Readonly<Record<ScanMode, string>> = {
  interlaced: 'インターレース',
  progressive: 'プログレッシブ',
};

/** 下位4ビット（1〜4）→ 縦横比。2はパンベクトルあり、3はなしで、どちらも16:9 */
const VIDEO_ASPECT: Readonly<Record<number, string>> = {
  1: '4:3',
  2: '16:9',
  3: '16:9',
  4: '16:9より横長',
};

/**
 * `1080i` → `interlaced`。末尾のi／pで決める
 *
 * @param resolution 解像度（`1080i`など）
 * @returns 走査の方式。決められなければnull
 */
export function scanModeOf(resolution: string): ScanMode | null {
  if (resolution.endsWith('i')) return 'interlaced';
  if (resolution.endsWith('p')) return 'progressive';
  return null;
}

/**
 * 映像の情報を画面の言葉にする。解像度はcomponent_typeから決め、なければmirakcが付けた文字列（`1080i`）を使う。
 * 読める項目がなければnull
 *
 * @param value 保存してある映像の情報
 * @returns 映像の情報。読める項目がなければnull
 */
export function describeVideo(value: unknown): VideoLabel | null {
  if (!isRecord(value)) return null;
  const componentType = intOf(value.componentType);
  let resolution: string | null = null;
  let aspect: string | null = null;
  if (componentType !== null) {
    const high = componentType >> 4;
    const low = componentType & 0xf;
    if (low >= 1 && low <= 4) {
      resolution = VIDEO_RESOLUTION[high] ?? null;
      aspect = VIDEO_ASPECT[low] ?? null;
    }
  }
  if (resolution === null && typeof value.resolution === 'string') {
    resolution = /^\d{3,4}[ip]$/.test(value.resolution) ? value.resolution : null;
  }
  if (resolution === null && aspect === null) return null;

  const mode = resolution === null ? null : scanModeOf(resolution);
  const scan = mode === null ? null : SCAN_LABEL[mode];
  const resolutionText =
    resolution === null ? null : scan === null ? resolution : `${resolution}（${scan}）`;
  const text = [resolutionText, aspect].filter((part): part is string => part !== null).join('、');
  return { resolution, scan, aspect, text };
}

/* ---------- 音声 ---------- */

/** 音声の方式の種類 */
export type AudioKind =
  'mono' | 'dual_mono' | 'stereo' | 'surround' | 'visual_commentary' | 'hearing_support' | 'other';

/** component_typeから決まる音声の方式 */
interface AudioMode {
  /** 方式の種類 */
  kind: AudioKind;
  /** 画面に出す名前 */
  label: string;
}

/** component_type → 音声の方式（表6-6）。0x40と0x41は付加音声 */
const AUDIO_MODES: Readonly<Record<number, AudioMode>> = {
  0x01: { kind: 'mono', label: 'モノラル' },
  0x02: { kind: 'dual_mono', label: '二か国語' },
  0x03: { kind: 'stereo', label: 'ステレオ' },
  0x04: { kind: 'surround', label: 'サラウンド（2/1）' },
  0x05: { kind: 'surround', label: 'サラウンド（3/0）' },
  0x06: { kind: 'surround', label: 'サラウンド（2/2）' },
  0x07: { kind: 'surround', label: 'サラウンド（3/1）' },
  0x08: { kind: 'surround', label: 'サラウンド（3/2）' },
  0x09: { kind: 'surround', label: '5.1ch' },
  0x0a: { kind: 'surround', label: '6.1ch' },
  0x0b: { kind: 'surround', label: '6.1ch' },
  0x0c: { kind: 'surround', label: '7.1ch' },
  0x0d: { kind: 'surround', label: '7.1ch' },
  0x0e: { kind: 'surround', label: '7.1ch' },
  0x0f: { kind: 'surround', label: '7.1ch' },
  0x10: { kind: 'surround', label: '10.2ch' },
  0x40: { kind: 'visual_commentary', label: '解説放送（視覚障害者向け）' },
  0x41: { kind: 'hearing_support', label: '聴覚障害者向けの音声' },
};

/** 言語コード（ISO 639-2）→ 名前。載っていないコードはnull（画面に出さない） */
const LANGUAGES: Readonly<Record<string, string>> = {
  jpn: '日本語',
  eng: '英語',
  deu: 'ドイツ語',
  ger: 'ドイツ語',
  fra: 'フランス語',
  fre: 'フランス語',
  ita: 'イタリア語',
  rus: 'ロシア語',
  zho: '中国語',
  chi: '中国語',
  kor: '韓国語',
  spa: 'スペイン語',
  por: 'ポルトガル語',
  ara: 'アラビア語',
  tha: 'タイ語',
  vie: 'ベトナム語',
  ind: 'インドネシア語',
  etc: 'その他の言語',
};

/**
 * 言語コードを名前にする
 *
 * @param code 言語コード（ISO 639-2）
 * @returns 名前。載っていないコードはnull
 */
export function languageName(code: string): string | null {
  return LANGUAGES[code.toLowerCase()] ?? null;
}

/**
 * 標本化周波数を`48 kHz`、`44.1 kHz`の形にする
 *
 * @param hz 標本化周波数（Hz）
 * @returns 文字列。mirakcが-1で返す不明な値はnull
 */
export function formatSamplingRate(hz: number): string | null {
  if (!Number.isFinite(hz) || hz <= 0) return null;
  const khz = hz / 1000;
  // 有効数字は4桁まで（22.05）。末尾の0は付けない
  return `${Number.parseFloat(khz.toFixed(2))} kHz`;
}

/** 画面に出す音声の情報 */
export interface AudioLabel {
  /** 方式の種類 */
  kind: AudioKind;
  /** 方式の名前（`ステレオ`、`二か国語`、`解説放送（視覚障害者向け）`）。分からなければ`音声` */
  mode: string;
  /** 主音声か。複数の音声があるとき、副音声と見分ける */
  main: boolean;
  /** 言語の名前。二か国語は`[主, 副]`の順 */
  languages: string[];
  /** 標本化周波数（`48 kHz`）。分からなければnull */
  samplingRate: string | null;
  /** `二か国語（主：日本語／副：英語）`、`ステレオ（日本語）`に標本化周波数を続けた1行 */
  text: string;
}

/**
 * 音声1つを読む
 *
 * @param value 保存してある音声の情報
 * @returns 音声の情報。読めなければnull
 */
export function describeAudio(value: unknown): AudioLabel | null {
  if (!isRecord(value)) return null;
  const componentType = intOf(value.componentType);
  const mode = componentType === null ? undefined : AUDIO_MODES[componentType];
  const kind: AudioKind = mode?.kind ?? 'other';
  const modeLabel = mode?.label ?? '音声';
  const main = value.isMain !== false;
  const languages = (Array.isArray(value.langs) ? (value.langs as unknown[]) : [])
    .filter((code): code is string => typeof code === 'string')
    .map(languageName)
    .filter((name): name is string => name !== null);
  const samplingRate =
    typeof value.samplingRate === 'number' ? formatSamplingRate(value.samplingRate) : null;

  let detail = '';
  if (kind === 'dual_mono') {
    const [first, second] = languages;
    if (first !== undefined && second !== undefined) detail = `（主：${first}／副：${second}）`;
    else if (first !== undefined) detail = `（${first}）`;
  } else if (languages[0] !== undefined) {
    // 方式の名前がすでに括弧で終わるとき（サラウンド（3/2））は、括弧を重ねず読点でつなぐ
    detail = modeLabel.endsWith('）') ? `、${languages[0]}` : `（${languages[0]}）`;
  }
  const text = [`${modeLabel}${detail}`, samplingRate]
    .filter((part): part is string => part !== null)
    .join('、');
  return { kind, mode: modeLabel, main, languages, samplingRate, text };
}

/** 放送画質の再生で送る音声のチャンネル数。2はステレオ、6は5.1ch */
export type PlaybackAudioChannels = 2 | 6;

/** 音声コンポーネント記述子のcomponent_typeで、5.1ch（3/2＋LFE）を表す値（表6-6） */
const COMPONENT_TYPE_5_1 = 0x09;

/**
 * 放送画質の再生で、主音声を何チャンネルで送るか。番組情報（EITの音声コンポーネント記述子を保存した`audios`）の
 * 主音声（`isMain`がfalseでない最初の1本）のcomponent_typeが0x09（5.1ch）なら6、それ以外は2。
 * 番組情報がない、読めない、5.1ch以外のサラウンド（3/1、3/2など）も2にする。
 * 番組の途中の形の変化（CMのステレオなど）は見ない：セッションの始めに決めた数のまま最後まで送る
 *
 * @param audios 保存してある音声の並び
 * @returns 送る音声のチャンネル数
 */
export function playbackAudioChannelsOf(audios: unknown): PlaybackAudioChannels {
  if (!Array.isArray(audios)) return 2;
  const main = (audios as unknown[]).find((item) => isRecord(item) && item.isMain !== false);
  return isRecord(main) && intOf(main.componentType) === COMPONENT_TYPE_5_1 ? 6 : 2;
}

/**
 * 保存してある音声の並びを読む。読めない音声は捨てる
 *
 * @param value 保存してある音声の並び
 * @returns 音声の情報の並び
 */
export function describeAudios(value: unknown): AudioLabel[] {
  if (!Array.isArray(value)) return [];
  return (value as unknown[]).flatMap((item) => {
    const audio = describeAudio(item);
    return audio === null ? [] : [audio];
  });
}

/* ---------- シリーズ ---------- */

/** 画面に出すシリーズの情報 */
export interface SeriesLabel {
  /** シリーズの名前。放送に付いていなければnull */
  name: string | null;
  /** 話数。放送が0（不明）ならnull */
  episode: number | null;
  /** 全話数。0（不明）ならnull */
  lastEpisode: number | null;
  /** 最終回（話数が全話数に届いた） */
  isFinal: boolean;
  /** `第 3 話／全 12 話`、`第 12 話（最終回）`。話数が分からなければnull */
  episodeText: string | null;
}

/**
 * 放送の番組情報のシリーズを読む
 *
 * @param value 保存してあるシリーズの情報
 * @returns シリーズの情報。読めなければnull
 */
export function describeSeries(value: unknown): SeriesLabel | null {
  if (!isRecord(value)) return null;
  const name =
    typeof value.name === 'string' && value.name.trim() !== '' ? value.name.trim() : null;
  const episodeRaw = intOf(value.episode);
  const lastRaw = intOf(value.lastEpisode);
  const episode = episodeRaw !== null && episodeRaw > 0 ? episodeRaw : null;
  const lastEpisode = lastRaw !== null && lastRaw > 0 ? lastRaw : null;
  const isFinal = episode !== null && lastEpisode !== null && episode >= lastEpisode;
  let episodeText: string | null = null;
  if (episode !== null) {
    if (isFinal) episodeText = `第${episode}話（最終回）`;
    else if (lastEpisode !== null) episodeText = `第${episode}話／全${lastEpisode}話`;
    else episodeText = `第${episode}話`;
  } else if (lastEpisode !== null) {
    episodeText = `全${lastEpisode}話`;
  }
  if (name === null && episodeText === null) return null;
  return { name, episode, lastEpisode, isFinal, episodeText };
}

/* ---------- 詳しい内容（拡張形式） ---------- */

/** 詳しい内容の1区切り */
export interface ExtendedSection {
  /** 見出し。ないときは空文字 */
  heading: string;
  /** 本文 */
  body: string;
}

/**
 * 拡張形式の番組情報（見出しと本文の組）を読む。見出しの順は放送のまま。
 * 本文が空の組は捨てる。見出しがなく本文だけのものは、見出しを空にして残す
 *
 * @param value 保存してある拡張形式の情報（配列、または古い`{ 見出し: 本文 }`の形）
 * @returns 区切りの並び
 */
export function parseExtended(value: unknown): ExtendedSection[] {
  const pairs: [unknown, unknown][] = Array.isArray(value)
    ? (value as unknown[]).flatMap((item): [unknown, unknown][] =>
        isRecord(item) ? [[item.heading, item.body]] : [],
      )
    : isRecord(value)
      ? Object.entries(value)
      : [];
  return pairs.flatMap(([heading, body]): ExtendedSection[] => {
    if (typeof body !== 'string' || body.trim() === '') return [];
    return [{ heading: typeof heading === 'string' ? heading.trim() : '', body: body.trim() }];
  });
}

/**
 * mirakcの`extended`（`{ 見出し: 本文 }`）を保存の形（配列）にする。JSONの順がそのまま残る
 *
 * @param value mirakcの`extended`
 * @returns 保存の形。なければnull
 */
export function toExtendedRows(
  value: Record<string, string> | undefined | null,
): ExtendedSection[] | null {
  if (value === undefined || value === null) return null;
  const rows = parseExtended(value);
  return rows.length === 0 ? null : rows;
}

/* ---------- 字幕 ---------- */

/**
 * 変換版の検証で残したffprobeの要約（`program_media.probe`）から、字幕があるかを決める。
 * 放送の番組情報には字幕の項目がないので、実際に録れた映像の字幕の流れで見る。
 * 要約にマーカーがなければnull（不明）
 *
 * @param probe 保存してあるffprobeの要約
 * @returns 字幕があるか。不明ならnull
 */
export function captionFromProbe(probe: unknown): boolean | null {
  return isRecord(probe) && typeof probe.hasCaption === 'boolean' ? probe.hasCaption : null;
}

/* ---------- 番組名の記号 ---------- */

/** 番組名に付く放送の記号 */
export interface ProgramMarks {
  /** 字幕放送（[字]） */
  caption: boolean;
  /** 解説放送（[解]） */
  audioDescription: boolean;
  /** 二か国語放送（[二]） */
  bilingual: boolean;
}

/**
 * 番組名に記号が付いているか
 *
 * @param name 番組名
 * @param mark 記号の中の文字（`字`など）
 * @returns 付いていればtrue
 */
const hasMark = (name: string, mark: string): boolean =>
  name.includes(`[${mark}]`) || name.includes(`［${mark}］`);

/**
 * 番組名に付く放送の記号（[字]、[解]、[二]）を読む。放送の番組情報には字幕の項目がないので、
 * 番組名の記号で字幕の有無を決める
 *
 * @param name 番組名
 * @returns 記号の有無
 */
export function programMarks(name: string): ProgramMarks {
  return {
    caption: hasMark(name, '字'),
    audioDescription: hasMark(name, '解'),
    bilingual: hasMark(name, '二'),
  };
}

/* ---------- まとめ ---------- */

/** {@link describeProgramInfo}に渡す、保存してある番組情報 */
export interface ProgramInfoInput {
  /** 詳しい内容 */
  extended?: unknown;
  /** ジャンル */
  genres?: unknown;
  /** 映像 */
  video?: unknown;
  /** 音声 */
  audios?: unknown;
  /** シリーズ */
  series?: unknown;
  /** 字幕があるか（取り出した字幕の行で確かめた値。`programs.has_caption`）。分からなければnull */
  hasCaption?: boolean | null;
  /** 番組名。[字]・[解]・[二] の記号を読む */
  name?: string;
}

/** 画面に出す番組情報 */
export interface ProgramInfoView {
  /** ジャンル */
  genres: GenreLabel[];
  /** 映像。読めなければnull */
  video: VideoLabel | null;
  /** 音声 */
  audios: AudioLabel[];
  /** シリーズ。読めなければnull */
  series: SeriesLabel | null;
  /** 字幕あり／なし。確かめた値を優先し、なければ番組名の [字]。分からなければnull（画面には出さない） */
  caption: boolean | null;
  /** 解説放送がある（番組名の [解]） */
  audioDescription: boolean;
  /** 二か国語放送（番組名の [二]）。音声の情報ですでに二か国語と分かるときはfalse */
  bilingual: boolean;
  /** 詳しい内容の区切り */
  sections: ExtendedSection[];
}

/**
 * 保存してある番組情報を、画面に出す形にする
 *
 * @param input 保存してある番組情報
 * @returns 画面に出す番組情報
 */
export function describeProgramInfo(input: ProgramInfoInput): ProgramInfoView {
  const audios = describeAudios(input.audios);
  const marks = input.name === undefined ? null : programMarks(input.name);
  return {
    genres: describeGenres(input.genres),
    video: describeVideo(input.video),
    audios,
    series: describeSeries(input.series),
    caption: input.hasCaption ?? marks?.caption ?? null,
    audioDescription: marks?.audioDescription ?? false,
    bilingual: (marks?.bilingual ?? false) && !audios.some((a) => a.kind === 'dual_mono'),
    sections: joinContinued(parseExtended(input.extended)),
  };
}

/** 放送局が長い本文を分けて送るときの見出し（「続き１」「続き2」など） */
const CONTINUED_HEADING = /^続き[\s0-9０-９]*$/;

/**
 * 見出しが「続きN」の区切りは、直前の区切りの本文の続きとしてつなげる（段落を分けて1つの区切りにする）。
 * 先頭が「続きN」のときは、見出しのない区切りにする
 *
 * @param sections 区切りの並び
 * @returns つなげた区切りの並び
 */
export function joinContinued(sections: readonly ExtendedSection[]): ExtendedSection[] {
  const joined: ExtendedSection[] = [];
  for (const section of sections) {
    const previous = joined.at(-1);
    if (!CONTINUED_HEADING.test(section.heading)) joined.push({ ...section });
    else if (previous === undefined) joined.push({ heading: '', body: section.body });
    else previous.body = `${previous.body}\n${section.body}`;
  }
  return joined;
}

/**
 * 画面に出す項目が1つもない（ジャンル・シリーズ・映像・音声・字幕・詳しい内容のどれもない）か
 *
 * @param view 画面に出す番組情報
 * @returns 1つもなければtrue
 */
export function isProgramInfoEmpty(view: ProgramInfoView): boolean {
  return (
    view.genres.length === 0 &&
    view.series === null &&
    view.video === null &&
    view.audios.length === 0 &&
    view.caption === null &&
    !view.audioDescription &&
    !view.bilingual &&
    view.sections.length === 0
  );
}

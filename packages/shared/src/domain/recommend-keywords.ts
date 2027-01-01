/**
 * おすすめのキーワード：番組情報からの言葉の取り出し、同じ番組のまとめ、文書頻度。
 *
 * 副作用なしの関数のみ。番組表の読み込みと保持は`db/recommend-words.ts`。字幕・音声・テロップは読まない。
 *
 * @see docs/design/recommendations.md §14.4
 * @module
 */

/** 言葉の種類（題名、人名、本文） */
export type WordKind = 'title' | 'person' | 'body';
/** 言葉と種類。人名は`人:`、題名の「」の中は`「」`を付けて、ほかの言葉と区別する */
export type ProgramWords = ReadonlyMap<string, WordKind>;

/** 種類ごとの強さ */
export const WORD_STRENGTH: Readonly<Record<WordKind, number>> = {
  title: 1.0,
  person: 1.0,
  body: 0.6,
};

/* ---------- 番組名 ---------- */

const ENCLOSED = /[\u{1F100}-\u{1F2FF}]/gu;
/** 表示用の記号：[字]・【新】・(再)など。囲み文字の🈟などは、NFKCで漢字になる前に取り除く */
const MARK = /\[[^\]]{1,2}\]|【[^】]{0,2}】|\((?:再|字|新|終)\)/gu;

/**
 * 表示用の記号を除いた番組名（NFKC、連続する空白を1つにしたもの）
 *
 * @param name 番組名
 * @returns 整えた番組名。空なら名前のない番組
 */
export function displayName(name: string): string {
  return name
    .replace(ENCLOSED, ' ')
    .normalize('NFKC')
    .replace(MARK, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * 理由に書く番組の名前：番組名の頭（副題や括弧の前まで）
 *
 * @param name 番組名
 * @returns 番組名の頭
 */
export function showCore(name: string): string {
  const clean = displayName(name);
  const head = clean.split(/[ 「【〜~(]/u)[0];
  return head === undefined || head === '' ? clean : head;
}

/**
 * 言葉を理由に書く形にする（`人:`と「」を外す）
 *
 * @param word 言葉
 * @returns 理由に書く形
 */
export function wordLabel(word: string): string {
  if (word.startsWith('人:')) return word.slice(2);
  return word.replace(/^「(.*)」$/u, '$1');
}

/* ---------- 言葉の取り出し ---------- */

const KATAKANA = /[ァ-ヺー]{3,}/gu;
const KANJI = /[一-龯々〆ヶ]{2,8}/gu;
const LATIN = /[A-Za-z][A-Za-z0-9]{2,}/gu;
const QUOTED = /[「『](.{2,15}?)[」』]/gu;
const BODY_HEAD = /番組内容|番組概要|あらすじ|出演|声|原作|脚本|監督|主題歌|今回|内容/u;
const PERSON_HEAD = /出演|声|原作|脚本|監督|主題歌|ゲスト|司会|MC|語り|ナレ/u;
const NOISE =
  /https?:\/\/|www\.|#|＃|プレゼント|応募|抽選|配信|見逃し|TVer|ホームページ|公式|HP|放送時間|変更|お知らせ|おしらせ|おことわり|字幕放送|データ放送/u;
const ROLE =
  /(研究家|案内人|ナレーター|ナレーション|司会|進行|アナウンサー|ゲスト|語り|リポーター|レポーター|MC|ライダー|ほか|他|など|声|出演|キャスト|スタッフ)$/u;
const PERSON_SPLIT = /[、,/／\n:：()（）「」【】[\]<>＜＞・]|\s+/u;

/** 番組の形式を表す言葉。中身を表さず、別の番組どうしを結んでしまうので、題名の言葉にしない */
const FORMAT_WORD =
  /^(?:特別編|特別版|スペシャル|SP|総集編|傑作選|特選集|セレクション|セレクション放送|一挙放送|全話|最終回|拡大版|完全版|ダイジェスト|再放送|生放送|放送|アンコール)$/u;

/**
 * 正規表現に当たる部分をすべて返す
 *
 * @param re 正規表現（gフラグ付き）
 * @param text 文字列
 * @returns 当たった部分の並び
 */
const matches = (re: RegExp, text: string): string[] => text.match(re) ?? [];

/** 拡張形式の1項目 */
interface ExtendedItem {
  /** 見出し */
  heading: string;
  /** 本文 */
  body: string;
}

/**
 * 拡張形式の番組情報を項目の並びにする（NFKC）
 *
 * @param extended 保存してある拡張形式の情報
 * @returns 項目の並び
 */
function extendedItems(extended: unknown): ExtendedItem[] {
  if (!Array.isArray(extended)) return [];
  return (extended as unknown[]).flatMap((item) => {
    if (typeof item !== 'object' || item === null) return [];
    const { heading, body } = item as { heading?: unknown; body?: unknown };
    return [
      {
        heading: typeof heading === 'string' ? heading.normalize('NFKC') : '',
        body: typeof body === 'string' ? body.normalize('NFKC') : '',
      },
    ];
  });
}

/**
 * 出演者（拡張形式の「出演」「声」などの項目の本文）。2〜8文字で日本語を含み、役割の語で終わらないもの
 *
 * @param items 拡張形式の項目
 * @returns 出演者の名前
 */
function personNames(items: readonly ExtendedItem[]): string[] {
  const out = new Set<string>();
  for (const item of items) {
    if (!PERSON_HEAD.test(item.heading)) continue;
    for (const piece of item.body.split(PERSON_SPLIT)) {
      const name = piece.trim().replace(/役+$/u, '');
      if (
        name.length >= 2 &&
        name.length <= 8 &&
        /[一-龯ぁ-んァ-ヺ]/u.test(name) &&
        !ROLE.test(name)
      ) {
        out.add(name);
      }
    }
  }
  return [...out];
}

/**
 * 説明と「番組内容」などの項目を文に分け、案内・応募・配信などの文を除いたもの
 *
 * @param description 番組の説明
 * @param items 拡張形式の項目
 * @returns 本文
 */
function bodyText(description: string, items: readonly ExtendedItem[]): string {
  const parts = [description.normalize('NFKC')];
  for (const item of items) {
    if (BODY_HEAD.test(item.heading) && !PERSON_HEAD.test(item.heading)) parts.push(item.body);
  }
  return parts
    .join(' ')
    .split(/[。!！?？\n▽▼◆◇■□…]/u)
    .filter((s) => !NOISE.test(s))
    .join(' ');
}

/**
 * 番組情報（番組名・説明・拡張形式）から言葉を取り出す。
 * 題名：カタカナ・漢字・英数字の連なり（3文字以上）と「」の中。出演者。説明：カタカナ3文字以上と漢字3〜8文字の連なりのうち、
 * 番組の中で2回以上出るか4文字以上のもの（題名と出演者にある言葉は除く）
 *
 * @param source 番組名・説明・拡張形式
 * @returns 言葉と種類
 */
export function programWords(source: {
  name: string;
  description?: string | null | undefined;
  extended?: unknown;
}): Map<string, WordKind> {
  const words = new Map<string, WordKind>();
  const title = displayName(source.name);
  for (const w of [
    ...matches(KATAKANA, title),
    ...matches(KANJI, title),
    ...matches(LATIN, title),
  ]) {
    if (w.length >= 3 && !FORMAT_WORD.test(w)) words.set(w, 'title');
  }
  for (const m of title.matchAll(QUOTED)) words.set(`「${m[1] ?? ''}」`, 'title');
  const items = extendedItems(source.extended);
  for (const name of personNames(items)) words.set(`人:${name}`, 'person');
  const body = bodyText(source.description ?? '', items);
  const counts = new Map<string, number>();
  for (const w of [
    ...matches(KATAKANA, body),
    ...matches(KANJI, body).filter((k) => k.length >= 3),
  ]) {
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  for (const [w, n] of counts) {
    if (!words.has(w) && (n >= 2 || w.length >= 4)) words.set(w, 'body');
  }
  return words;
}

/* ---------- 同じ番組のまとめ ---------- */

/** 同じ番組のまとめに渡す番組 */
export interface ShowProgram {
  /** 番組の番号 */
  id: number;
  /** 局 */
  channelId: number;
  /** シリーズ。なければnull */
  seriesId: number | null;
  /** 同じ局・同じ正規化名のキー（`showKeyOf`）。名前が空ならnull */
  showKey: string | null;
  /** 番組名 */
  name: string;
}

/** 共通部分の最小の長さ（文字） */
const MIN_HEAD = 4;
const DELIMITERS = [' ', '「', '【', '〜', '~', '(', '!', '?', '#', '＃', '・', '◆', '▼', '▽', '/'];
const TRIM_EDGES = /^[ 「【〜~(!?#＃・◆▼▽/]+|[ 「【〜~(!?#＃・◆▼▽/]+$/gu;
/** 共通部分がこれで終わるものは、枠の名前（「アニメA・」）で別の番組をまとめている */
const FRAME_END = /[・◆▼/]$/u;
const WORD_END = /[0-9A-Za-zァ-ヺ一-龯ぁ-ん]$/u;

/**
 * 隣り合う名前の頭の共通部分（語の区切りまで）
 *
 * @param a 名前
 * @param b 隣の名前
 * @returns 共通部分。結ばないならnull
 */
function sharedHead(a: string, b: string): string | null {
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) k += 1;
  let head = a.slice(0, k);
  if (FRAME_END.test(head)) return null;
  const next = [a[k], b[k]];
  if (
    k < a.length &&
    k < b.length &&
    !next.some((c) => c !== undefined && DELIMITERS.includes(c))
  ) {
    // 語の途中で切れた：区切りまで戻す。区切りがなければ、語の途中で短い（8文字未満）なら結ばない
    const cut = Math.max(...DELIMITERS.map((d) => head.lastIndexOf(d)));
    if (cut >= MIN_HEAD) head = head.slice(0, cut);
    else if (WORD_END.test(head) && k < 8) return null;
  }
  head = head.replace(TRIM_EDGES, '');
  return head.length >= MIN_HEAD ? head : null;
}

/**
 * 同じ番組のまとめ（union-find）。同じ局で、同じシリーズ、同じ正規化名、または名前（表示用の記号を除いたもの）を並べたとき
 * 隣どうしの頭の共通部分が語の区切りまで4文字以上のどれかで結ばれる番組を1つにする。
 * キーはこの呼び出しの中だけで通用する。名前のない番組は、まとめに入れず自分だけのキーになる
 *
 * @param programs 番組
 * @returns 番組の番号ごとの、まとめのキー
 */
export function groupShows(programs: readonly ShowProgram[]): Map<number, string> {
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let root = x;
    while ((parent.get(root) ?? root) !== root) root = parent.get(root) ?? root;
    let cur = x;
    while (cur !== root) {
      const next = parent.get(cur) ?? root;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb));
  };
  const bySeries = new Map<number, number>();
  const byShow = new Map<string, number>();
  const byChannel = new Map<number, { name: string; id: number }[]>();
  for (const p of programs) {
    parent.set(p.id, p.id);
    if (p.seriesId !== null) {
      const first = bySeries.get(p.seriesId);
      if (first === undefined) bySeries.set(p.seriesId, p.id);
      else union(first, p.id);
    }
    if (p.showKey !== null) {
      const first = byShow.get(p.showKey);
      if (first === undefined) byShow.set(p.showKey, p.id);
      else union(first, p.id);
    }
    const name = displayName(p.name);
    if (name !== '')
      byChannel.set(p.channelId, [...(byChannel.get(p.channelId) ?? []), { name, id: p.id }]);
  }
  for (const items of byChannel.values()) {
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id));
    for (let i = 1; i < items.length; i += 1) {
      const prev = items[i - 1];
      const cur = items[i];
      if (prev !== undefined && cur !== undefined && sharedHead(prev.name, cur.name) !== null) {
        union(prev.id, cur.id);
      }
    }
  }
  return new Map(programs.map((p) => [p.id, `g:${find(p.id)}`]));
}

/* ---------- 文書頻度 ---------- */

/** 言葉の文書頻度の索引 */
export interface WordIndex {
  /** 同じ番組のまとめの数（文書の数） */
  groups: number;
  /** 言葉を含むまとめの数 */
  df: ReadonlyMap<string, number>;
  /** 局ごとの、まとめの数と言葉を含むまとめの数（局の定型文を見分ける） */
  channels: ReadonlyMap<number, { groups: number; df: ReadonlyMap<string, number> }>;
  /** 番組の番号から、同じ番組のまとめの番組の数（回数1の特別番組の判定） */
  showSize: ReadonlyMap<number, number>;
}

/**
 * 番組表の全番組を、同じ番組のまとめごとに1文書として数える。まとめの局は、最初の番組の局
 *
 * @param items 番組と、その言葉・まとめのキー
 * @returns 索引
 */
export function buildWordIndex(
  items: readonly {
    id: number;
    channelId: number;
    groupKey: string;
    words: Iterable<string>;
  }[],
): WordIndex {
  const groups = new Map<string, { channelId: number; ids: number[]; words: Set<string> }>();
  for (const item of items) {
    const g = groups.get(item.groupKey) ?? {
      channelId: item.channelId,
      ids: [],
      words: new Set<string>(),
    };
    g.ids.push(item.id);
    for (const w of item.words) g.words.add(w);
    groups.set(item.groupKey, g);
  }
  const df = new Map<string, number>();
  const channels = new Map<number, { groups: number; df: Map<string, number> }>();
  const showSize = new Map<number, number>();
  for (const g of groups.values()) {
    const ch = channels.get(g.channelId) ?? { groups: 0, df: new Map<string, number>() };
    ch.groups += 1;
    channels.set(g.channelId, ch);
    for (const w of g.words) {
      df.set(w, (df.get(w) ?? 0) + 1);
      ch.df.set(w, (ch.df.get(w) ?? 0) + 1);
    }
    for (const id of g.ids) showSize.set(id, g.ids.length);
  }
  return { groups: groups.size, df, channels, showSize };
}

/**
 * 言葉の足切り：2つ以上のまとめに出て、まとめの1%以下で、その局のまとめの5%（最低2）を超えない（ありふれた言葉と局の定型文を除く）
 *
 * @param index 索引
 * @param word 言葉
 * @param channelId 局
 * @returns 使える言葉ならtrue
 */
export function wordUsable(index: WordIndex, word: string, channelId: number): boolean {
  const df = index.df.get(word) ?? 0;
  if (df < 2 || df > index.groups * 0.01) return false;
  const ch = index.channels.get(channelId);
  return (ch?.df.get(word) ?? 0) <= Math.max(2, 0.05 * (ch?.groups ?? 0));
}

/**
 * log(まとめの数 ÷ 文書頻度)
 *
 * @param index 索引
 * @param word 言葉
 * @returns IDF
 */
export function wordIdf(index: WordIndex, word: string): number {
  return Math.log(index.groups / Math.max(1, index.df.get(word) ?? 1));
}

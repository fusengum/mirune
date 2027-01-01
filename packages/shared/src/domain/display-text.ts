/**
 * 放送の番組情報の文字列（局名、番組名、説明）を、画面に出す形にそろえる。副作用なし（単体テストあり）。
 *
 * 放送の文字列は、英数字が全角（「ＢＳ１１イレブン」のような局名や、英語の番組名）で、字幕や4Kのマーカーが囲み文字
 * （🈑、🆞）のまま届くことがある。全角の英数字は字間が広く途中で折れ、囲み文字は書体にないと豆腐になる。
 * 地デジは「[字]」の形で届くので、BS・CSも同じ形にそろえる。
 *
 * DBの値は変えない（検索とシリーズの判定は、元の文字列をNFKCにして比べる）。出すときにのみ使う。
 *
 * @module
 */

/** NFKCで文字にならない囲み文字（ARIB STD-B62の追加の記号）の読み */
const ENCLOSED_NAMES: Readonly<Record<string, string>> = {
  '\u{1F191}': 'CL',
  '\u{1F192}': 'COOL',
  '\u{1F193}': 'FREE',
  '\u{1F194}': 'ID',
  '\u{1F195}': 'NEW',
  '\u{1F196}': 'NG',
  '\u{1F197}': 'OK',
  '\u{1F198}': 'SOS',
  '\u{1F199}': 'UP!',
  '\u{1F19A}': 'VS',
  '\u{1F19B}': '3D',
  '\u{1F19C}': '2ndScr',
  '\u{1F19D}': '2K',
  '\u{1F19E}': '4K',
  '\u{1F19F}': '8K',
  '\u{1F1A0}': '5.1',
  '\u{1F1A1}': '7.1',
  '\u{1F1A2}': '22.2',
  '\u{1F1A3}': '60P',
  '\u{1F1A4}': '120P',
  '\u{1F1A5}': 'd',
  '\u{1F1A6}': 'HC',
  '\u{1F1A7}': 'HDR',
  '\u{1F1A8}': 'Hi-Res',
  '\u{1F1A9}': 'Lossless',
  '\u{1F1AA}': 'SHV',
  '\u{1F1AB}': 'UHD',
  '\u{1F1AC}': 'VOD',
};

/**
 * 四角で囲んだ文字（🅊 HV、🈑 字、🈔 二、🈞 再、🈟 新、🈡 終、🆞 4K…）。番組名に付く放送の記号に使われる。
 * 丸で囲んだ数字（①）や「㈱」は、ふつうの書体にあり記号でもないので、そのままにする
 */
const ENCLOSED = /[\u{1F130}-\u{1F14F}\u{1F190}-\u{1F1AC}\u{1F200}-\u{1F202}\u{1F210}-\u{1F23B}]/gu;

/** 全角の英数字 */
const FULLWIDTH_ALNUM = /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g;

/** 半角の英数字にはさまれた、全角の記号と全角の空白（「ＢＳ－ＴＢＳ」の「－」、英語の語のあいだの空白） */
const FULLWIDTH_BETWEEN_ALNUM =
  /(?<=[0-9A-Za-z])[\uFF01-\uFF0F\uFF1A-\uFF20\u3000](?=[0-9A-Za-z])/g;

const toHalfWidth = (char: string): string =>
  char === '\u3000' ? ' ' : String.fromCharCode(char.charCodeAt(0) - 0xfee0);

/**
 * 画面に出す形にする：
 * - 囲み文字は「[字]」「[4K]」のように角かっこの文字にする
 * - 全角の英数字は半角にする。半角の英数字にはさまれた全角の記号と空白も半角にする
 * - 日本語の文字と、日本語にはさまれた全角の記号（！、？、・）は変えない
 *
 * @param text 放送の文字列
 * @returns 画面に出す文字列
 */
export function displayText(text: string): string {
  return text
    .replace(ENCLOSED, (char) => {
      const name = ENCLOSED_NAMES[char] ?? char.normalize('NFKC');
      // NFKCで変わらない文字（読みを持たない記号）は、そのまま残す
      return name === char ? char : `[${name}]`;
    })
    .replace(FULLWIDTH_ALNUM, toHalfWidth)
    .replace(FULLWIDTH_BETWEEN_ALNUM, toHalfWidth);
}

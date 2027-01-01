/**
 * データ放送（web-bml）を録画の再生に合わせて動かすための、副作用のない部品。
 *
 *  - workerが書いたdata.jsonl（1行 = `{ t: 秒, msg }`）を、届いた分ずつ読む（行の途中で切れていてもよい）
 *  - 再生位置までの行を順に取り出す（後ろへ飛んだら、頭から流し直す）
 *  - BMLの画面（960×540など）の中の映像の矩形を、プレーヤーの面に重ねる割合に直す
 * @see docs/design/playback.md §11.2
 * @module
 */

/** data.jsonlの1行 */
export interface DataLine {
  /** 再生位置と比べる時刻（秒） */
  t: number;
  /** web-bmlに渡すメッセージ */
  msg: unknown;
}

/** バイト列を文字へ直す。チャンクの切れ目の文字を持ち越す（`stream: true`） */
const decoder = new TextDecoder();

/** 伸びていくJSON Linesを、届いた分ずつ行にする。最後の行が途中なら次まで持つ */
export class DataLineReader {
  private partial = '';

  /**
   * 届いた分を足して、できた行を取り出す
   *
   * @param chunk 届いた分（バイト列、または文字列）
   * @returns 完成した行。壊れた行と、`t`か`msg`の欠けた行は含めない
   */
  push(chunk: Uint8Array | string): DataLine[] {
    const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    const joined = this.partial + text;
    const parts = joined.split('\n');
    this.partial = parts.pop() ?? '';
    const out: DataLine[] = [];
    for (const part of parts) {
      if (part === '') continue;
      try {
        const parsed = JSON.parse(part) as { t?: unknown; msg?: unknown };
        if (typeof parsed.t === 'number' && Number.isFinite(parsed.t) && parsed.msg !== undefined) {
          out.push({ t: parsed.t, msg: parsed.msg });
        }
      } catch {
        // 壊れた行は飛ばす（書きかけで切れた行はpartialに残るのでここには来ない）
      }
    }
    return out;
  }
}

/**
 * 時刻順の行を、再生位置まで順に出す。行は書かれた順（ほぼ時刻順）に届く。
 * 後ろへ飛んだとき（いまの位置が、出した最後の行より手前）は、呼び出し側がBMLを作り直してresetしてから
 * 流し直す（モジュールは何度流しても害がないが、画面の状態は巻き戻せないため）。
 */
export class DataCursor {
  private readonly lines: DataLine[] = [];
  private next = 0;
  private lastT: number | null = null;

  /**
   * 行を末尾に足す
   *
   * @param line 足す行
   */
  add(line: DataLine): void {
    this.lines.push(line);
  }

  /**
   * 持っている行の数
   *
   * @returns 行の数
   */
  get size(): number {
    return this.lines.length;
  }

  /**
   * 出した最後の行の時刻
   *
   * @returns 時刻（秒）。まだ出していなければnull
   */
  get emittedUpTo(): number | null {
    return this.lastT;
  }

  /**
   * 位置tまでの、まだ出していない行を取り出す
   *
   * @param t 再生位置（秒）
   * @returns まだ出していない行（書かれた順）。出した行は次から出さない
   */
  take(t: number): DataLine[] {
    const out: DataLine[] = [];
    while (this.next < this.lines.length) {
      const line = this.lines[this.next];
      if (line === undefined || line.t > t) break;
      out.push(line);
      this.lastT = line.t;
      this.next += 1;
    }
    return out;
  }

  /** 頭から出し直す（持っている行はそのまま） */
  reset(): void {
    this.next = 0;
    this.lastT = null;
  }

  /**
   * いまの位置が、出した最後の行より手前（後ろへ飛んだ）か判定する
   *
   * @param t 再生位置（秒）
   * @param toleranceSec この許容（秒）より小さい戻りは無視する
   * @returns 後ろへ飛んだならtrue。まだ1行も出していなければfalse
   */
  rewound(t: number, toleranceSec = 1): boolean {
    return this.lastT !== null && t < this.lastT - toleranceSec;
  }
}

/** BMLの画面の中の映像の矩形（BMLの画面のpx） */
export interface VideoRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** BMLの画面を面に収める置き方：倍率と、面の左上からのずれ（px） */
export interface BmlFit {
  /** 倍率 */
  scale: number;
  /** 面の左端からのずれ（px） */
  x: number;
  /** 面の上端からのずれ（px） */
  y: number;
}

/**
 * BMLの画面（960×540）を、面に収まる大きさに縮めて中央に置く（映像のobject-fit: containと同じ収め方）。
 * ふだんの面は16:9なのでずれは0。全画面では面が画面の形（スマホの横向きは20:9など）になるので、
 * 幅だけで縮めると縦にはみ出す
 *
 * @param stageWidth 面の幅（px）
 * @param stageHeight 面の高さ（px）
 * @param screen BMLの画面の大きさ（px）
 * @returns 倍率とずれ。大きさが0以下なら、倍率1・ずれ0
 */
export function bmlFit(
  stageWidth: number,
  stageHeight: number,
  screen: { width: number; height: number },
): BmlFit {
  if (stageWidth <= 0 || stageHeight <= 0 || screen.width <= 0 || screen.height <= 0) {
    return { scale: 1, x: 0, y: 0 };
  }
  const scale = Math.min(stageWidth / screen.width, stageHeight / screen.height);
  return {
    scale,
    x: (stageWidth - screen.width * scale) / 2,
    y: (stageHeight - screen.height * scale) / 2,
  };
}

/**
 * BMLの画面の中の映像の矩形（画面のpx）を、面に重ねるstyle（面のpx）にする。BMLの画面と同じbmlFitで置くので、
 * 面の形に関わらずBMLが指す枠に重なる。矩形が画面全体ならnull（映像をふだんの置き方に戻す）
 *
 * @param rect BMLの画面の中の映像の矩形
 * @param screen BMLの画面の大きさ（px）
 * @param fit {@link bmlFit}の結果
 * @returns 面の上に置くstyle（px）。大きさが0以下、または矩形が画面全体ならnull
 */
export function videoRectStyle(
  rect: VideoRect,
  screen: { width: number; height: number },
  fit: BmlFit,
): { left: string; top: string; width: string; height: string } | null {
  if (screen.width <= 0 || screen.height <= 0) return null;
  const width = rect.right - rect.left;
  const height = rect.bottom - rect.top;
  if (width <= 0 || height <= 0) return null;
  if (rect.left <= 0 && rect.top <= 0 && width >= screen.width && height >= screen.height) {
    return null;
  }
  const px = (value: number) => `${value.toFixed(2)}px`;
  return {
    left: px(fit.x + rect.left * fit.scale),
    top: px(fit.y + rect.top * fit.scale),
    width: px(width * fit.scale),
    height: px(height * fit.scale),
  };
}

/** BMLの画面の要素1つの、映像の上に何かを描いているかを判断する材料（`getComputedStyle`と矩形から取る） */
export interface BmlElementFacts {
  /** 要素名（小文字） */
  tag: string;
  /** `type`属性（小文字）。`object`が映像・音声かを見分ける */
  type: string;
  /** `data`属性（`object`の画像の参照） */
  data: string;
  visibility: string;
  display: string;
  opacity: number;
  /** 描かれた大きさ（px） */
  width: number;
  height: number;
  backgroundColor: string;
  backgroundImage: string;
  /** 空白でない字を直に持つ */
  hasText: boolean;
}

/**
 * 描くものとして数えない要素。`arib-bg`は画面の地の色で、videoPlaneModeでは映像の矩形を切り抜いて置かれるので、
 * 不透明でも映像を隠さない（映像を縮めたときは、縮んだことで開いたと分かる）
 */
const NOT_DRAWING_TAGS = new Set([
  'html',
  'head',
  'body',
  'title',
  'meta',
  'arib-bg',
  'arib-script',
  'arib-style',
  'arib-link',
  'script',
  'style',
  'bevent',
  'beitem',
]);

/**
 * 透明の色か（`transparent`か、アルファが0の`rgba(...)`）。
 *
 * @param color `getComputedStyle`の色
 * @returns 透明ならtrue
 */
const isTransparentColor = (color: string): boolean => {
  const value = color.trim().toLowerCase();
  if (value === '' || value === 'transparent') return true;
  return /^rgba\(.*,\s*0(?:\.0+)?\s*\)$/.test(value);
};

/**
 * 要素が画面に何かを描いているか。見えていて大きさがあり、字・画像・不透明の背景のいずれかを持つもの。
 * 映像・音声の`object`は数えない（映像はBMLの外の`<video>`が出す）。
 *
 * @param facts 要素の材料
 * @returns 描いていればtrue
 */
export function elementDraws(facts: BmlElementFacts): boolean {
  if (NOT_DRAWING_TAGS.has(facts.tag)) return false;
  if (
    facts.tag === 'object' &&
    (facts.type.startsWith('video/') || facts.type.startsWith('audio/'))
  ) {
    return false;
  }
  if (facts.visibility !== 'visible' || facts.display === 'none' || facts.opacity <= 0)
    return false;
  if (facts.width < 1 || facts.height < 1) return false;
  if (facts.hasText) return true;
  if (facts.tag === 'img' || facts.tag === 'canvas') return true;
  if (facts.tag === 'object' && facts.data !== '') return true;
  if (facts.backgroundImage !== '' && facts.backgroundImage !== 'none') return true;
  return !isTransparentColor(facts.backgroundColor);
}

/**
 * BMLの文書が映像の上に何かを描いているか。映像を縮めずに全面の映像の上へ重ねる文書（紅白の参加の案内など）を、
 * 開いたと見なすために使う。始まった直後の文書は見えていても何も描かないので、開いたとは見なさない。
 *
 * @param elements 文書の要素の材料
 * @returns 1つでも描いていればtrue
 */
export function drawsOverVideo(elements: Iterable<BmlElementFacts>): boolean {
  for (const facts of elements) {
    if (elementDraws(facts)) return true;
  }
  return false;
}

/** データ放送が開いているかを決める材料 */
export interface BmlOpenInput {
  /** 文書が見えている（invisibleでない） */
  visible: boolean;
  /** 映像を画面の一部に縮めている（`videoRectStyle`がnullでない） */
  shrunk: boolean;
  /** 映像の上に何かを描いている（{@link drawsOverVideo}） */
  drawn: boolean;
  /** 押されていたdをまだ渡している途中 */
  opening: boolean;
  /** プレーヤーの側で閉じた */
  dismissed: boolean;
}

/**
 * データ放送が開いているか。見えていて、映像を縮めているか、映像の上に何かを描いているもの。
 * dを渡している途中は、描いているだけでは開いたと見なさない（起動の文書の小さな案内で、dの渡し直しを止めないため）。
 *
 * @param input 文書の状態
 * @returns 開いていればtrue
 */
export function isBmlOpen(input: BmlOpenInput): boolean {
  if (!input.visible || input.dismissed) return false;
  return input.shrunk || (input.drawn && !input.opening);
}

/**
 * キーボードのキーのうち、データ放送が開いている間にBMLへ渡すもの（ブラウザの既定やプレーヤーの操作を止める）。
 * dは入れない：開閉はプレーヤーのtoggleを通す（文書がdで閉じないときに、プレーヤーの側で閉じるため）
 */
export const BML_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Enter',
  'Backspace',
  'Escape',
  'b',
  'B',
  'r',
  'R',
  'g',
  'G',
  'y',
  'Y',
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
]);

/** 画面のリモコンのボタン。labelは画面に出す字、keyはweb-bmlのkeyCodeToAribKeyに渡すキー */
export const REMOTE_BUTTONS: readonly {
  key: string;
  label: string;
  aria: string;
  tone?: 'blue' | 'red' | 'green' | 'yellow';
}[] = [
  { key: 'b', label: '青', aria: '青ボタン', tone: 'blue' },
  { key: 'r', label: '赤', aria: '赤ボタン', tone: 'red' },
  { key: 'g', label: '緑', aria: '緑ボタン', tone: 'green' },
  { key: 'y', label: '黄', aria: '黄ボタン', tone: 'yellow' },
  { key: 'ArrowUp', label: '↑', aria: '上' },
  { key: 'ArrowDown', label: '↓', aria: '下' },
  { key: 'ArrowLeft', label: '←', aria: '左' },
  { key: 'ArrowRight', label: '→', aria: '右' },
  { key: 'Enter', label: '決定', aria: '決定' },
  { key: 'Backspace', label: '戻る', aria: '戻る' },
];

/** 再生画面の右の列に置く、データ放送のリモコンの置き場所のid（Playerがここへリモコンを出す） */
export const REMOTE_SLOT_ID = 'data-broadcast-remote-slot';

/**
 * 字幕の字体の読み込み（ブラウザ側）。
 *
 * ARIBの記号（天気・番組の記号など）を持つRounded M+ 1m for ARIBを同梱して、どの端末でも同じに出す。
 * 利用者がこのMiruneに入れたWindows TVの字体を選んだ人は、ふつうの字をそちらで描く
 * （見る端末に同じ字体が入っていれば、端末のものを先に使う）。Windows TVの字体はARIBの記号を私用領域に置くので、
 * 記号はいつも同梱の字体で描く。字体の出所とライセンスは`src/fonts/rounded-mplus-1m-arib.txt`。
 *
 * @see docs/design/playback.md §11.7
 * @module
 */
import localFont from 'next/font/local';
import { CAPTION_FONT_INFO, type CaptionFontKind } from '@mirune/shared/domain';

/** 同梱のRounded M+ 1m for ARIB */
const roundedMplusArib = localFont({
  src: '../fonts/rounded-mplus-1m-arib.woff2',
  display: 'swap',
  // 字幕を出すときだけ読む（1.9MB）
  preload: false,
  adjustFontFallback: false,
});

/** aribb24.jsのCanvasの描き手に渡す字体（normalはふつうの字、aribはARIBの記号） */
export interface CaptionFontFamilies {
  /** ふつうの字に使う`font-family`の値 */
  normal: string;
  /** ARIBの記号に使う`font-family`の値 */
  arib: string;
}

/** 選んだ字体（サーバーが決めた、入っているもの）。同梱の字体で描くときはnull */
export interface CaptionFontSource {
  /** 字体の種類 */
  kind: CaptionFontKind;
  /** 字体のデータを配るURL（読み直しのバージョン付き） */
  url: string;
}

/**
 * 同梱の字体だけで描くときの字体
 *
 * @returns 同梱の字体の`font-family`
 */
const bundled = (): CaptionFontFamilies => ({
  normal: `${roundedMplusArib.style.fontFamily}, sans-serif`,
  arib: roundedMplusArib.style.fontFamily,
});

/** 同梱の字体の読み込み（1度だけ行う） */
const bundledLoading: { current: Promise<unknown> | null } = { current: null };
/** サーバーの字体の読み込み（URLごと） */
const sourceLoading = new Map<string, Promise<boolean>>();

/**
 * 同梱の字体を読み込む。読めなくても例外にせず、次の呼び出しで読み直す
 *
 * @returns 読み込みの完了を待つPromise
 */
function loadBundled(): Promise<unknown> {
  bundledLoading.current ??= document.fonts
    .load(`36px ${roundedMplusArib.style.fontFamily}`)
    .catch((error: unknown) => {
      console.warn('字幕の字体を読み込めなかった', error);
      bundledLoading.current = null;
    });
  return bundledLoading.current;
}

/**
 * サーバーの字体を、端末にあればそれを先に使う形で登録して読む
 *
 * @param source サーバーの字体
 * @returns 読めればtrue、読めなければfalse
 */
function loadSource(source: CaptionFontSource): Promise<boolean> {
  const cached = sourceLoading.get(source.url);
  if (cached !== undefined) return cached;
  const family = CAPTION_FONT_INFO[source.kind].family;
  const loading = new FontFace(family, `local("${family}"), url("${source.url}")`)
    .load()
    .then((face) => {
      document.fonts.add(face);
      return true;
    })
    .catch((error: unknown) => {
      console.warn('字幕の字体を読み込めなかった', error);
      sourceLoading.delete(source.url);
      return false;
    });
  sourceLoading.set(source.url, loading);
  return loading;
}

/**
 * 選んだ字体と同梱の字体を読み終えるまで待ち、描く字体を返す。Canvasは読み終える前に描いた字を描き直さないので、
 * 字幕を描く前に呼ぶ。選んだ字体を読めなければ、同梱の字体で描く
 *
 * @param source 選んだ字体。同梱の字体で描くときはnull
 * @returns 描く字体
 */
export async function loadCaptionFont(
  source: CaptionFontSource | null,
): Promise<CaptionFontFamilies> {
  const [, ok] = await Promise.all([loadBundled(), source === null ? false : loadSource(source)]);
  if (source === null || !ok) return bundled();
  return {
    normal: `"${CAPTION_FONT_INFO[source.kind].family}", ${bundled().normal}`,
    arib: roundedMplusArib.style.fontFamily,
  };
}

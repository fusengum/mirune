/**
 * 映像の形式（解像度・縦横比）が途中で変わる変換済みの番組の、区間の一覧の読みと、区間ごとのプレイリストのつなぎ。
 *
 * マルチ編成の切り替えのある番組をHLS（fMP4）で再生するために使う。
 * fMP4の初期化セグメント（init）は1つの形式しか持てないので、形式が変わる所で区間を分け、
 * 区間ごとにffmpegを動かし（入力は、つないだファイルの中の区間のバイト範囲）、
 * プレイリストに`EXT-X-DISCONTINUITY`と区間ごとの`EXT-X-MAP`を入れる（hls.jsが、切り替えのあとの縦横比を正しく読む）。
 * 区間のバイト範囲は、変換のときに実体の隣の`.sections.json`へ記録する（再生のときにキーフレームから割り出すと、
 * 区間の頭とずれて頭の1GOPを落とす）。外部コマンドは呼び出さない。
 *
 * @see docs/design/convert-direct.md §7
 * @module
 */
import { readFile, stat } from 'node:fs/promises';
import {
  type MediaSection,
  mediaSectionsSchema,
  sectionsMatchFile,
  sectionsMetaPath,
} from '@mirune/shared/playback';

/**
 * 実体の隣の区間の一覧を読む。なければ、ファイルの大きさと合わなければ（置き換えられた実体）、区間が2つ未満ならnull
 * （区間に分けず、1つのffmpegで作る）
 *
 * @param mediaPath 変換済みの実体のパス
 * @returns 区間の一覧。区間に分けないときはnull
 */
export async function readSections(mediaPath: string): Promise<MediaSection[] | null> {
  try {
    const [text, info] = await Promise.all([
      readFile(sectionsMetaPath(mediaPath), 'utf8'),
      stat(mediaPath),
    ]);
    const parsed = mediaSectionsSchema.safeParse(JSON.parse(text));
    if (!parsed.success || !sectionsMatchFile(parsed.data.sections, info.size)) return null;
    return parsed.data.sections;
  } catch {
    return null;
  }
}

/**
 * 区間のプレイリストのうち、セグメントの行（EXTINFとURI）だけを取り出す。ヘッダーと終わりのマーカーは除く
 *
 * @param playlist 区間のプレイリスト
 * @returns セグメントの行
 */
function segmentLines(playlist: string): string[] {
  return playlist
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line !== '' &&
        !/^#EXT(M3U|-X-(VERSION|TARGETDURATION|MEDIA-SEQUENCE|PLAYLIST-TYPE|INDEPENDENT-SEGMENTS|MAP|ENDLIST|DISCONTINUITY-SEQUENCE))/.test(
          line,
        ),
    );
}

/**
 * 区間のプレイリストにあるセグメントの数を数える（次の区間のstart_numberになる）
 *
 * @param playlist 区間のプレイリスト
 * @returns セグメントの数
 */
export function countSegments(playlist: string): number {
  return segmentLines(playlist).filter((line) => !line.startsWith('#')).length;
}

/**
 * 区間ごとのプレイリストを1つにつなぐ。先頭の区間のプレイリスト（ヘッダーとMAPを持つ）に、
 * 次の区間ごとに`EXT-X-DISCONTINUITY`、その区間の`EXT-X-MAP`（init）、セグメントの行を足す。
 * endedなら`EXT-X-ENDLIST`を付ける（それまでは、伸びるプレイリストのまま）
 *
 * @param first 先頭の区間のプレイリスト
 * @param rest 2つ目以降の区間。`init`は初期化ファイルの名前、`playlist`はプレイリスト
 * @param ended 書き出しが終わったか
 * @returns つないだプレイリスト
 */
export function mergePlaylists(
  first: string,
  rest: { init: string; playlist: string }[],
  ended: boolean,
): string {
  const targets = [first, ...rest.map((r) => r.playlist)].map((text) =>
    Number(/^#EXT-X-TARGETDURATION:(\d+)/m.exec(text)?.[1] ?? 0),
  );
  const target = Math.max(...targets);
  const head = first
    .split('\n')
    .filter((line) => !line.startsWith('#EXT-X-ENDLIST'))
    .join('\n')
    .replace(/^#EXT-X-TARGETDURATION:\d+/m, `#EXT-X-TARGETDURATION:${target}`)
    .trimEnd();
  const lines = [head];
  for (const part of rest) {
    lines.push(
      '#EXT-X-DISCONTINUITY',
      `#EXT-X-MAP:URI="${part.init}"`,
      ...segmentLines(part.playlist),
    );
  }
  if (ended) lines.push('#EXT-X-ENDLIST');
  return `${lines.join('\n')}\n`;
}

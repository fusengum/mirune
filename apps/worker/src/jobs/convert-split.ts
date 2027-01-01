/**
 * 映像の解像度が途中で変わる録画（マルチ編成のHD⇔SD、1440x1080⇔1920x1080など）の変換のうち、外部コマンドを呼ばない部分
 * （分け方、出力の大きさ、進み具合、ファイルの切り出し）。
 *
 * tsreplace＋NVEncCは切り替えの位置で止まるので、位置で分けて部分ごとに変換し、出来上がりをつなぐ。
 * 変換のジョブ（`convert-stages.ts`）が呼ぶ。
 *
 * @see docs/design/convert-direct.md §7
 * @module
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { ProgressEstimate } from '../adapters/encoders/progress';
import type { TsInspection, VideoStream } from '../adapters/tsinspect';

/** 分ける1区間：元ファイルのバイト範囲 [start, end) と、その区間の解像度 */
export interface SplitSegment extends VideoStream {
  /** 区間の始まりのバイト位置（含む） */
  start: number;
  /** 区間の終わりのバイト位置（含まない） */
  end: number;
  /** この区間の終わりで閉じるPID（PMTの差し替えで、次の区間にないPES系のPID。同じPIDの中の変化では空） */
  closePids: number[];
}

const stream = (f: VideoStream): VideoStream => ({
  pid: f.pid,
  width: f.width,
  height: f.height,
  dar: f.dar,
});

/**
 * 解像度の変化の位置で分ける区間。変化がなければnull（分けない）。
 * 対象はMPEG-2の映像のみ（シーケンスヘッダで見つけるため。HEVC・H.264は読まないので、変化は見つからない）。
 *
 * @param inspection 元のTSの検査の結果
 * @param totalBytes 元のファイルの大きさ（バイト）。最後の区間の終わりになる
 * @returns 区間の配列。分けないときはnull
 */
export function planSegments(inspection: TsInspection, totalBytes: number): SplitSegment[] | null {
  const first = inspection.initialResolution;
  if (first === null || inspection.resolutionChanges.length === 0) return null;
  if (inspection.videoPid === null || inspection.streamTypes.get(inspection.videoPid) !== 0x02) {
    return null;
  }
  const segments: SplitSegment[] = [];
  let start = 0;
  let current: VideoStream = first;
  for (const change of inspection.resolutionChanges) {
    segments.push({
      ...stream(current),
      start,
      end: change.byteOffset,
      closePids: change.closePids,
    });
    start = change.byteOffset;
    current = change;
  }
  segments.push({ ...stream(current), start, end: totalBytes, closePids: [] });
  return segments;
}

/** いま変換している部分の位置づけ（進み具合を全体の割合に直すため） */
export interface PartProgress {
  /** 前の部分までに変換した元のバイト数 */
  doneBytes: number;
  /** この部分の元のバイト数 */
  partBytes: number;
  /** 変換する部分の元のバイト数の合計 */
  totalBytes: number;
}

/**
 * 部分の進み具合（その部分の0〜99 %）を、全体の割合に直す。元のバイト数で重みをつける。
 * 残り時間は、この部分の残りと同じ速さで、あとの部分も進むとして求める。
 *
 * @param estimate その部分の進み具合（0〜99 %と、残りの秒数）
 * @param part その部分の位置づけ
 * @returns 全体の進み具合
 */
export function splitProgress(estimate: ProgressEstimate, part: PartProgress): ProgressEstimate {
  const percent =
    ((part.doneBytes + (part.partBytes * estimate.percent) / 100) / part.totalBytes) * 100;
  const later = part.totalBytes - part.doneBytes - part.partBytes;
  const left = part.partBytes * (1 - estimate.percent / 100);
  const etaSec =
    estimate.etaSec === null || left <= 0
      ? estimate.etaSec
      : Math.round((estimate.etaSec * (left + later)) / left);
  return { percent: Math.min(99, percent), etaSec };
}

/**
 * 元のファイルの [start, end) を別のファイルへコピーする。
 *
 * @param src 元のファイル
 * @param start 範囲の始まりのバイト位置（含む）
 * @param end 範囲の終わりのバイト位置（含まない）
 * @param dest コピー先のファイル
 * @param signal 中断のシグナル
 */
export async function copyRange(
  src: string,
  start: number,
  end: number,
  dest: string,
  signal?: AbortSignal,
): Promise<void> {
  await pipeline(
    createReadStream(src, { start, end: end - 1 }),
    createWriteStream(dest),
    ...(signal === undefined ? [] : [{ signal }]),
  );
}

/**
 * partの中身をdestの末尾へ足す（なければ作る）。つなぐだけで、PTSやCCは直さない。
 *
 * @param dest 足される側のファイル
 * @param part 足すファイル
 * @param signal 中断のシグナル
 */
export async function appendFileTo(
  dest: string,
  part: string,
  signal?: AbortSignal,
): Promise<void> {
  await pipeline(
    createReadStream(part),
    createWriteStream(dest, { flags: 'a' }),
    ...(signal === undefined ? [] : [{ signal }]),
  );
}

/**
 * PIDを閉じるパケット（188バイト）：PUSI、discontinuity_indicator、padding_streamのPES（長さ176）。
 * 映像のPESは長さを持たず、同じPIDの次のPUSIが来て初めて終わったと分かる。PMTの差し替えで、前の区間のPIDは
 * 二度と現れないので、ffmpegは最後のPESをファイルの終わりで吐き出し、映像のデコードエラーが出る。
 * 区間の出力のあとに、このパケットをPIDごとに1つ足して閉じる（元のパケットは落とさない）。
 * CCは0のまま（受け手は不連続のマーカーで合わせ直す）。
 *
 * @param pid 閉じるPID
 * @returns 188バイトのパケット
 */
export function closingPacket(pid: number): Buffer {
  const packet = Buffer.alloc(188, 0xff);
  Buffer.from([0x47, 0x40 | ((pid >> 8) & 0x1f), pid & 0xff, 0x30, 0x01, 0x80]).copy(packet, 0);
  Buffer.from([0x00, 0x00, 0x01, 0xbe, 0x00, 0xb0]).copy(packet, 6);
  return packet;
}

/**
 * 放送TSの先頭からPATとPMTを読み、その番組のESの構成を知る。
 *
 * PATとPMTの読み取り（同期、セクションの組み立てとCRCの確かめ、記述子）はarib-mmt-tlv-tsのTSReaderに任せ、
 * ここはESの分け方（映像・音声・字幕・データ放送）だけを決める。
 * 再生の開始で、字幕のESがあるか（字幕のTSを書くか）、データ放送のESがあるか、音声のESが何本か
 * （副音声を選べるか）を決めるのに使う。PMTは100ミリ秒ごとに来るので、先頭の1MBほどで読める。
 *
 * PMTは番組の切れ目でバージョンが変わり、ESが増減する（録画の先頭は前の番組の余白なので、解説放送の音声のESが
 * 1秒ほどあとのバージョンから現れることがある）。
 * そこで、読んだ範囲に出てきたすべてのバージョンを集め、ESをPIDで合わせて1つにまとめる（{@link mergeProgramMaps}）。
 *
 * @see docs/design/playback.md §11.3
 * @module
 */
import type { Descriptor } from 'arib-mmt-tlv-ts/ts/si-descriptor.js';
import { TSReader } from '@mirune/shared/playback';

/**
 * component_tagが字幕（0x30〜0x37）か。文字スーパー（0x38〜0x3F）は字幕として数えない
 *
 * @param tag component_tag
 * @returns 字幕ならtrue
 */
const isCaptionTag = (tag: number): boolean => tag >= 0x30 && tag <= 0x37;

/** 映像のstream_type（MPEG-2、H.264、HEVC） */
/** 映像のstream_type（MPEG-2、H.264、HEVC） */
const VIDEO_TYPES = new Set([0x01, 0x02, 0x1b, 0x24]);
/** 音声のstream_type（MPEG-1/2 Audio、AAC） */
const AUDIO_TYPES = new Set([0x03, 0x04, 0x0f, 0x11]);
/**
 * 放送の音声のAAC（0x0f：ADTS、0x11：LATM）。AACのESが1本でもあれば、それ以外の型（MPEG-1/2 Audioの0x03・0x04）は
 * 音声に数えない。変換済みの番組のPMTには、放送にないES（PID 0x5、stream_type 0x04）が1つのバージョンだけ載ることがあり、
 * PIDの順で主音声に選ばれて再生を始められなくなるため
 */
const AAC_TYPES = new Set([0x0f, 0x11]);
/** ISO/IEC 13818-6 type D（データカルーセル。データ放送） */
const DATA_CAROUSEL = 0x0d;
/** 私的PES（ARIB字幕・文字スーパー・独立PESはこれ） */
const PRIVATE_PES = 0x06;

/** PMTに載っている1本のES */
export interface ElementaryStream {
  /** ESのPID */
  pid: number;
  /** PMTのstream_type */
  streamType: number;
  /** stream_identifier_descriptorのcomponent_tag。なければnull */
  componentTag: number | null;
}

/** 1つの番組のES構成（PMTを分類したもの） */
export interface ProgramMap {
  programNumber: number;
  pmtPid: number;
  /** PMTのバージョン（まとめたものは最後に見たバージョン） */
  version: number;
  pcrPid: number;
  /** 映像のES。なければnull */
  video: ElementaryStream | null;
  /** 音声のES（PMTに並ぶ順。先頭が主音声） */
  audios: ElementaryStream[];
  /** 字幕のES（stream_type 0x06でcomponent_tag 0x30〜0x37） */
  captions: ElementaryStream[];
  /** データ放送（データカルーセル）のESがあるか */
  dataBroadcast: boolean;
  /** すべてのES */
  streams: ElementaryStream[];
}

/**
 * 記述子の列から、stream_identifier_descriptorのcomponent_tagを取る
 *
 * @param descriptors ESの記述子
 * @returns component_tag。なければnull
 */
function componentTagOf(descriptors: readonly Descriptor[]): number | null {
  for (const descriptor of descriptors) {
    if (descriptor.tag === 'streamIdentifier') return descriptor.componentTag;
  }
  return null;
}

/**
 * ESの一覧から、番組のES構成を分類する
 *
 * @param programNumber 番組の番号
 * @param pmtPid PMTのPID
 * @param version PMTのバージョン
 * @param pcrPid PCRのPID
 * @param streams PMTに載っているES
 * @returns 映像・音声・字幕・データ放送に分けたES構成
 */
function describe(
  programNumber: number,
  pmtPid: number,
  version: number,
  pcrPid: number,
  streams: ElementaryStream[],
): ProgramMap {
  const audios = streams.filter((s) => AUDIO_TYPES.has(s.streamType));
  const aac = audios.filter((s) => AAC_TYPES.has(s.streamType));
  return {
    programNumber,
    pmtPid,
    version,
    pcrPid,
    video: streams.find((s) => VIDEO_TYPES.has(s.streamType)) ?? null,
    audios: aac.length > 0 ? aac : audios,
    captions: streams.filter(
      (s) =>
        s.streamType === PRIVATE_PES && s.componentTag !== null && isCaptionTag(s.componentTag),
    ),
    dataBroadcast: streams.some((s) => s.streamType === DATA_CAROUSEL),
    streams,
  };
}

/**
 * バッファの中のPATと、最初にPMTが見つかった番組の、すべてのバージョンのPMTを読む（出てきた順。同じバージョンは1つ）。
 * 途中から切ったTSでも読める（最初の同期から数える）。PATかPMTが範囲内になければ空。
 *
 * @param buf 放送TSの先頭のバイト列
 * @returns PMTのバージョンごとのES構成
 */
export function readProgramMaps(buf: Uint8Array): ProgramMap[] {
  /** PATに載っている番組のPMTのPID（mirakcは1つの番組だけ残すが、PATは複数の番組を載せることがある） */
  const pmtPids = new Set<number>();
  let chosen: number | null = null;
  const maps: ProgramMap[] = [];
  const seen = new Set<number>();
  const reader = new TSReader();
  reader.addEventListener('pat', ({ section }) => {
    for (const program of section.programs) {
      if (program.type === 'program' && program.programNumber !== 0) {
        pmtPids.add(program.programMapPID);
      }
    }
  });
  reader.addEventListener('pmt', ({ pid, section }) => {
    if (!pmtPids.has(pid) || (chosen !== null && pid !== chosen)) return;
    chosen = pid;
    if (seen.has(section.versionNumber)) return;
    seen.add(section.versionNumber);
    const streams = section.streams.map((stream) => ({
      pid: stream.elementaryPID,
      streamType: stream.streamType,
      componentTag: componentTagOf(stream.esInfo),
    }));
    maps.push(describe(section.programNumber, pid, section.versionNumber, section.pcrPID, streams));
  });
  reader.push(buf);
  return maps;
}

/**
 * 複数のバージョンのPMTを1つにまとめる。ESはPIDで合わせ（同じPIDは最後のバージョンのもの）、PIDの昇順に並べる
 * （ARIBでは主音声0x110台のtag 0x10が先に来る）。音声の本数は、バージョンの中で最も多いものではなく、全部のバージョンに出てきた
 * PIDの数になる（途中から現れる副音声も数える）。空ならnull
 *
 * @param maps {@link readProgramMaps}の結果
 * @returns まとめたES構成。mapsが空ならnull
 */
export function mergeProgramMaps(maps: readonly ProgramMap[]): ProgramMap | null {
  const last = maps.at(-1);
  if (last === undefined) return null;
  const byPid = new Map<number, ElementaryStream>();
  for (const map of maps) for (const stream of map.streams) byPid.set(stream.pid, stream);
  const streams = [...byPid.values()].sort((a, b) => a.pid - b.pid);
  return describe(last.programNumber, last.pmtPid, last.version, last.pcrPid, streams);
}

/**
 * 先頭からPATとPMTを読み、見つかったバージョンをまとめて返す。
 *
 * @param buf 放送TSの先頭のバイト列
 * @returns まとめたES構成。PATかPMTが範囲内になければnull
 */
export function readProgramMap(buf: Uint8Array): ProgramMap | null {
  return mergeProgramMaps(readProgramMaps(buf));
}

/**
 * バッファに、データ放送（データカルーセル）のESのパケットが1つでもあるか。PMTにESが載っていても、変換のときに
 * データ放送のパケットを除いた番組（設定「データ放送を残す」がオフ。PMTは書き換わらない）はパケットがない。
 * そのときは、再生の画面にデータ放送のボタンを出さない（docs/design/data-broadcast-setting.md）
 *
 * @param buf 放送TSのバイト列
 * @param map 番組のES構成
 * @returns データ放送のパケットが1つでもあればtrue
 */
export function hasDataBroadcastPackets(buf: Uint8Array, map: ProgramMap): boolean {
  const pids = new Set(map.streams.filter((s) => s.streamType === DATA_CAROUSEL).map((s) => s.pid));
  if (pids.size === 0) return false;
  // 最初の同期（0x47が188バイトごとに並ぶ位置）から数える
  let start = 0;
  while (
    start < 188 &&
    start + 376 < buf.length &&
    !(buf[start] === 0x47 && buf[start + 188] === 0x47)
  ) {
    start += 1;
  }
  for (let i = start; i + 188 <= buf.length; i += 188) {
    if (buf[i] === 0x47 && pids.has(((buf[i + 1] ?? 0) & 0x1f) * 256 + (buf[i + 2] ?? 0)))
      return true;
  }
  return false;
}

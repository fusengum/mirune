import { calculateCRC32 } from 'arib-mmt-tlv-ts/crc-32.js';
/*
 * 検査器・変換のテスト用に、放送TSの形をした小さなTSを作る。
 * 本物の放送TSは著作物なのでfixtureに入れない（docs/design/skeleton.md §1.2）。
 * PAT・PMT・映像・音声・字幕・データのPIDを持ち、TEIやCCの不連続を人工的に入れられる。
 */
const PACKET = 188;

export interface TsFixtureOptions {
  videoPid?: number;
  /** PMTの映像のstream_type（MPEG-2は0x02、HEVCは0x24） */
  videoType?: number;
  audioPid?: number;
  captionPid?: number;
  dataPid?: number;
  /** 映像・音声・データのパケット数 */
  videoPackets: number;
  audioPackets: number;
  dataPackets?: number;
  /** TEIを立てる、メディア部分の何番目のパケットか */
  teiAt?: number[];
  /** 映像のCCを1つ飛ばす位置（メディア部分の何番目か） */
  videoCcSkipAt?: number[];
  /** 映像のPUSIの先頭をPESの開始符号にしない（復号されていない） */
  scrambledVideo?: boolean;
  /** PAT・PMTを入れない（壊れた録画） */
  withoutPsi?: boolean;
  /**
   * データのESを足す個数（PIDは0x171から、stream_type 0x0d）。放送のPMTはNHK総合で
   * section_length 207、日テレで241あり、1パケット（183バイト）に収まらない。45個で241になる
   */
  extraStreams?: number;
  /** PAT・PMTをメディアのパケット何個ごとに入れ直すか（既定は最初の1回だけ） */
  psiEvery?: number;
  /**
   * 最初のPMTだけ壊す。`cc`：続きのパケットのCCを1つ飛ばす、`cut`：続きのパケットを抜く
   * （セクションが途中で切れる）
   */
  breakFirstPmt?: 'cc' | 'cut';
  /**
   * 映像のPESの先頭にMPEG-2のシーケンスヘッダ（解像度）を入れる。atは映像のパケットの番号（PUSIの位置、8の倍数）。
   * pictureがあれば、そのあとにピクチャヘッダを置く（1がIピクチャ＝キーフレーム、2がP）
   */
  /**
   * マルチ編成の切り替え：メディアのパケットがatMedia個に達したところでPMTを出し直し、映像と音声のPIDを差し替える
   * （BSの放送と同じ。PMTのPIDとPCRのPIDは変えない。切り替えのあとの映像・音声は新しいPIDで出る）
   */
  pidSwitch?: { atMedia: number; videoPid: number; audioPid: number };
  sequences?: {
    at: number;
    width: number;
    height: number;
    /** aspect_ratio_information（2が4:3、3が16:9。既定3） */
    aspect?: number;
    picture?: 1 | 2 | 3;
  }[];
}

function header(pid: number, pusi: boolean, cc: number, payloadOnly = true): Buffer {
  const b = Buffer.alloc(PACKET, 0xff);
  b[0] = 0x47;
  b[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
  b[2] = pid & 0xff;
  b[3] = (payloadOnly ? 0x10 : 0x30) | (cc & 0x0f);
  return b;
}

/**
 * PSIのセクションの末尾4バイトに、正しいCRC_32（MPEG-2）を入れる。読み手（arib-mmt-tlv-tsのTSReader）は
 * CRCの合わないセクションを捨てるので、試験のセクションにも本物と同じCRCを付ける
 */
export function withCrc(section: number[]): number[] {
  const body = Uint8Array.from(section.slice(0, -4));
  const crc = calculateCRC32(body, -1) >>> 0;
  return [...section.slice(0, -4), crc >>> 24, (crc >> 16) & 0xff, (crc >> 8) & 0xff, crc & 0xff];
}

function psiPacket(pid: number, cc: number, section: number[]): Buffer {
  const b = header(pid, true, cc);
  b[4] = 0; // pointer_field
  Buffer.from(section).copy(b, 5);
  return b;
}

const SERVICE = 0x0410;
export const PMT_PID = 0x1000;

export function patPacket(cc = 0): Buffer {
  // section_length = 5（tsid〜last）+ 4（番組1つ）+ 4（CRC）
  return psiPacket(
    0,
    cc,
    withCrc([
      0x00,
      0xb0,
      13,
      0x00,
      0x01,
      0xc1,
      0x00,
      0x00,
      SERVICE >> 8,
      SERVICE & 0xff,
      0xe0 | (PMT_PID >> 8),
      PMT_PID & 0xff,
      0,
      0,
      0,
      0,
    ]),
  );
}

/** PMTのセクション（pointer_fieldは含まない。CRCつき） */
export function pmtSection(pcrPid: number, streams: { type: number; pid: number }[]): number[] {
  const entries = streams.flatMap((s) => [s.type, 0xe0 | (s.pid >> 8), s.pid & 0xff, 0xf0, 0x00]);
  const length = 9 + entries.length + 4;
  return withCrc([
    0x02,
    0xb0 | (length >> 8),
    length & 0xff,
    SERVICE >> 8,
    SERVICE & 0xff,
    0xc1,
    0x00,
    0x00,
    0xe0 | (pcrPid >> 8),
    pcrPid & 0xff,
    0xf0,
    0x00,
    ...entries,
    0,
    0,
    0,
    0,
  ]);
}

/**
 * セクションをPIDのパケットに分ける。最初のパケットはPUSIでpointer_fieldが0、
 * 続きはPUSIなしで、余りは0xFFで埋める。CCはstartCcから1ずつ。
 */
export function psiPackets(pid: number, startCc: number, section: number[]): Buffer[] {
  const packets: Buffer[] = [];
  let rest = Buffer.from(section);
  let cc = startCc;
  for (let first = true; rest.length > 0; first = false) {
    const b = header(pid, first, cc);
    cc += 1;
    const room = first ? PACKET - 5 : PACKET - 4;
    const take = rest.subarray(0, room);
    if (first) b[4] = 0;
    take.copy(b, first ? 5 : 4);
    packets.push(b);
    rest = rest.subarray(take.length);
  }
  return packets;
}

export function pmtPacket(
  cc: number,
  pcrPid: number,
  streams: { type: number; pid: number }[],
): Buffer {
  const [packet] = psiPackets(PMT_PID, cc, pmtSection(pcrPid, streams));
  if (packet === undefined) throw new Error('PMTが空');
  return packet;
}

export function buildTs(options: TsFixtureOptions): Buffer {
  const videoPid = options.videoPid ?? 0x111;
  const audioPid = options.audioPid ?? 0x112;
  const captionPid = options.captionPid ?? 0x116;
  const dataPid = options.dataPid ?? 0x511;
  let streams = [
    { type: options.videoType ?? 0x02, pid: videoPid },
    { type: 0x0f, pid: audioPid },
    { type: 0x06, pid: captionPid },
    { type: 0x0d, pid: dataPid },
    ...Array.from({ length: options.extraStreams ?? 0 }, (_, i) => ({
      type: 0x0d,
      pid: 0x171 + i,
    })),
  ];

  const packets: Buffer[] = [];
  let patCc = 0;
  let pmtCc = 0;
  let firstPmt = true;
  const psi = () => {
    packets.push(patPacket(patCc++ & 0x0f));
    const pmt = psiPackets(PMT_PID, pmtCc & 0x0f, pmtSection(videoPid, streams));
    pmtCc += pmt.length;
    if (firstPmt && options.breakFirstPmt !== undefined && pmt.length > 1) {
      if (options.breakFirstPmt === 'cut') pmt.splice(1, 1);
      else {
        const next = pmt[1];
        if (next !== undefined) next[3] = ((next[3] ?? 0) & 0xf0) | (((next[3] ?? 0) + 1) & 0x0f);
      }
    }
    firstPmt = false;
    packets.push(...pmt);
  };
  if (options.withoutPsi !== true) psi();

  const counters = new Map<number, number>();
  const nextCc = (pid: number, extra = 0) => {
    const cc = ((counters.get(pid) ?? -1) + 1 + extra) & 0x0f;
    counters.set(pid, cc);
    return cc;
  };
  const media = (pid: number, index: number, kind: 'video' | 'audio' | 'data'): Buffer => {
    const skip = kind === 'video' && options.videoCcSkipAt?.includes(index) === true ? 1 : 0;
    const pusi = index % 8 === 0 || kind === 'data';
    const b = header(pid, pusi, nextCc(pid, skip));
    if (pusi && kind !== 'data') {
      const start =
        kind === 'video' && options.scrambledVideo === true ? [0x9a, 0x3c, 0x77] : [0, 0, 1];
      Buffer.from([...start, kind === 'video' ? 0xe0 : 0xc0]).copy(b, 4);
      const seq = kind === 'video' ? options.sequences?.find((q) => q.at === index) : undefined;
      if (seq !== undefined) {
        // PES長0、フラグ2バイト、ヘッダ長0のあとに、シーケンスヘッダ（横12ビット・縦12ビット）と、あればピクチャヘッダ
        const es = [0, 0, 1, 0xb3, seq.width >> 4, ((seq.width & 0xf) << 4) | (seq.height >> 8)];
        es.push(seq.height & 0xff, ((seq.aspect ?? 3) << 4) | 3);
        if (seq.picture !== undefined) es.push(0, 0, 1, 0, 0, seq.picture << 3);
        Buffer.from([0, 0, 0x80, 0, 0, ...es]).copy(b, 8);
      }
    }
    return b;
  };

  let curVideoPid = videoPid;
  let curAudioPid = audioPid;
  let mediaIndex = 0;
  const total = options.videoPackets + options.audioPackets + (options.dataPackets ?? 0);
  let v = 0;
  let a = 0;
  let d = 0;
  while (mediaIndex < total) {
    const sw = options.pidSwitch;
    if (sw?.atMedia === mediaIndex && curVideoPid !== sw.videoPid) {
      curVideoPid = sw.videoPid;
      curAudioPid = sw.audioPid;
      streams = streams.map((st) =>
        st.pid === videoPid
          ? { ...st, pid: sw.videoPid }
          : st.pid === audioPid
            ? { ...st, pid: sw.audioPid }
            : st,
      );
      psi();
    }
    // 映像4 : 音声1 : データ1の比で交互に
    const pick =
      v < options.videoPackets &&
      (mediaIndex % 6 < 4 || (a >= options.audioPackets && d >= (options.dataPackets ?? 0)))
        ? 'video'
        : a < options.audioPackets && (mediaIndex % 6 === 4 || d >= (options.dataPackets ?? 0))
          ? 'audio'
          : d < (options.dataPackets ?? 0)
            ? 'data'
            : v < options.videoPackets
              ? 'video'
              : 'audio';
    const packet =
      pick === 'video'
        ? media(curVideoPid, v++, 'video')
        : pick === 'audio'
          ? media(curAudioPid, a++, 'audio')
          : media(dataPid, d++, 'data');
    if (options.teiAt?.includes(mediaIndex) === true) packet[1] = (packet[1] ?? 0) | 0x80;
    packets.push(packet);
    mediaIndex += 1;
    if (
      options.withoutPsi !== true &&
      options.psiEvery !== undefined &&
      mediaIndex % options.psiEvery === 0
    ) {
      psi();
    }
  }
  return Buffer.concat(packets);
}

/**
 * 字幕だけのTS（captions.ts。workerがffmpegの第2出力で書く）を読んで、aribb24.jsに渡す単位（PESのペイロードと
 * 時刻）にする。副作用のない部品。
 *
 * - PAT → PMTからstream_type 0x06のPIDを字幕とみなす（ffmpegのmpegtsは字幕を1本だけ、PID 0x100で書く）
 * - PESはprivate_stream_1（0xBD）。PTS/90000がそのままセグメントの時間軸の秒
 * - 字幕管理データ（data_group_id 0x00・0x20）と字幕文を見分けておき、シークのあとに直前の字幕文を出し直す
 *
 * @see docs/design/playback.md §11
 * @module
 */
import { PESReader } from 'arib-mmt-tlv-ts/ts/pes-reader.js';
import { PTS_HZ, TSReader, readPesHeader } from './ts-reader';

/** aribb24.jsに渡す字幕の1単位（PES1つ分） */
export interface CaptionUnit {
  /** セグメントの時間軸の秒 */
  pts: number;
  /** PESのペイロード（data_identifier 0x80から）。aribb24.jsのfeedB24に渡す形 */
  payload: Uint8Array;
  /** 字幕管理データ（言語の一覧。0.5秒ごとに繰り返し送られる）か。falseなら字幕文 */
  management: boolean;
}

const PRIVATE_PES = 0x06;
const PRIVATE_STREAM_1 = 0xbd;

/**
 * 字幕管理データか（data_group_idの下位4ビットが0。グループAの0x00とグループBの0x20）。
 *
 * @param payload PESのペイロード（data_identifier 0x80から）
 * @returns 字幕管理データならtrue、字幕文ならfalse
 */
export function isManagementPayload(payload: Uint8Array): boolean {
  const headerLength = (payload[2] ?? 0) & 0x0f;
  const groupId = (payload[3 + headerLength] ?? 0) >> 2;
  return (groupId & 0x0f) === 0;
}

/**
 * 伸びていく字幕のTSを、届いた分ずつ読む。pushのたびに、組み立て終わった字幕の単位を返す。
 * TSの同期・PAT・PMT・PESの組み立てはarib-mmt-tlv-ts（TSReaderとPESReader）に任せる。

 * PESはPES_packet_lengthの分が届いた時点で出る（ffmpegのmpegtsは字幕のPESに長さを書く）。
 */
export class CaptionTsParser {
  private readonly reader = new TSReader();
  private readonly pes = new PESReader();
  private readonly pmtPids = new Set<number>();
  private captionPid: number | null = null;
  private out: CaptionUnit[] = [];

  constructor() {
    this.reader.addEventListener('pat', ({ section }) => {
      for (const program of section.programs) {
        if (program.type === 'program') this.pmtPids.add(program.programMapPID);
      }
    });
    this.reader.addEventListener('pmt', ({ pid, section }) => {
      if (!this.pmtPids.has(pid) || this.captionPid !== null) return;
      const stream = section.streams.find((s) => s.streamType === PRIVATE_PES);
      if (stream !== undefined) this.captionPid = stream.elementaryPID;
    });
    this.reader.addEventListener('packet', ({ packet }) => {
      if (packet.pid !== this.captionPid) return;
      for (const pes of this.pes.pushPacket(packet)) this.complete(pes);
    });
  }

  /**
   * TSの続きを渡す。チャンクはどこで区切ってもよい。
   *
   * @param chunk TSのバイト列
   * @returns このチャンクで組み立て終わった字幕の単位（なければ空）
   */
  push(chunk: Uint8Array): CaptionUnit[] {
    this.reader.push(chunk);
    const out = this.out;
    this.out = [];
    return out;
  }

  /**
   * ファイルの終わりを知らせる（長さの分が届いたPESはpushで出ているので、ここで出すものはない）。
   *
   * @returns 残りの字幕の単位
   */
  flush(): CaptionUnit[] {
    const out = this.out;
    this.out = [];
    return out;
  }

  /**
   * 組み立て終わったPESから字幕の単位を作る。字幕のPESでなければ捨てる。
   *
   * @param pes 組み立てたPES
   */
  private complete(pes: Uint8Array): void {
    const header = readPesHeader(pes);
    const pts = header?.pts ?? null;
    if (header === null || pts === null || header.streamId !== PRIVATE_STREAM_1) return;
    const payload = pes.subarray(header.payloadStart);
    if (payload.length < 4) return;
    this.out.push({
      pts: pts / PTS_HZ,
      payload: Uint8Array.from(payload),
      management: isManagementPayload(payload),
    });
  }
}

/**
 * 届いた字幕の単位を時刻順に持ち、「この時刻の直前の字幕管理データと字幕文」を返す。
 * aribb24.jsはシークのあと、飛んだ先の直前の1単位（たいてい管理データ）から再生を始めるので、
 * 直前の字幕文は出ない。シークのあとに、この2つを現在時刻のすぐあとの時刻で入れ直すと、字幕文が戻る
 */
export class CaptionTimeline {
  private readonly units: CaptionUnit[] = [];
  private statementCount = 0;

  /**
   * 字幕の単位を時刻の位置に入れる。
   *
   * @param unit 入れる単位
   */
  add(unit: CaptionUnit): void {
    // ほぼ時刻順に届くので、末尾から探して入れる
    let i = this.units.length;
    while (i > 0 && (this.units[i - 1]?.pts ?? 0) > unit.pts) i -= 1;
    this.units.splice(i, 0, unit);
    if (!unit.management) this.statementCount += 1;
  }

  /**
   * 持っている単位の数。
   *
   * @returns 単位の数
   */
  get size(): number {
    return this.units.length;
  }

  /**
   * 時刻順のすべての単位（部品を作り直すときに入れ直す）。
   *
   * @returns 持っているすべての単位
   */
  all(): readonly CaptionUnit[] {
    return this.units;
  }

  /**
   * 字幕文が1つでもあるか（「字幕」のボタンを出すかの目安）。
   *
   * @returns 字幕文があればtrue
   */
  get hasStatements(): boolean {
    return this.statementCount > 0;
  }

  /**
   * 時刻t以前の、最後の管理データと最後の字幕文（ないものはnull）。
   *
   * @param t セグメントの時間軸の秒
   * @returns 直前の管理データと字幕文
   */
  latestBefore(t: number): { management: CaptionUnit | null; statement: CaptionUnit | null } {
    let management: CaptionUnit | null = null;
    let statement: CaptionUnit | null = null;
    for (
      let i = this.units.length - 1;
      i >= 0 && (management === null || statement === null);
      i -= 1
    ) {
      const unit = this.units[i];
      if (unit === undefined || unit.pts > t) continue;
      if (unit.management) management ??= unit;
      else statement ??= unit;
    }
    return { management, statement };
  }
}

/**
 * シークのあとに入れ直す単位と時刻。管理データを先に、字幕文をそのあとに、いまの時刻のすぐ先に置く
 * （aribb24.jsは飛んだ先の直前の単位より後のものから再生するので、すぐ先に置くと数十ミリ秒後に出る）
 *
 * @param timeline 届いた字幕の単位を持つタイムライン
 * @param nowSec シークした先の時刻（セグメントの時間軸の秒）
 * @returns 入れ直す単位と、入れる時刻（字幕文がなければ空）
 */
export function refeedAfterSeek(
  timeline: Pick<CaptionTimeline, 'latestBefore'>,
  nowSec: number,
): { unit: CaptionUnit; at: number }[] {
  const { management, statement } = timeline.latestBefore(nowSec);
  if (statement === null) return [];
  const out: { unit: CaptionUnit; at: number }[] = [];
  if (management !== null) out.push({ unit: management, at: nowSec + 0.05 });
  out.push({ unit: statement, at: nowSec + 0.06 });
  return out;
}

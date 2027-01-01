/**
 * 放送TSの検査（純TypeScript）。
 *
 * 188バイト境界、PAT→PMT、PIDごとのパケット数、TEI、CCエラー、スクランブル、
 * PUSIの先頭がPESの開始符号（00 00 01）か（復号漏れの検出）を数える。
 * 外部のプロセスを使わず、ストリームで読む（5.6GBを数十秒で数えるため、パケットごとに割り当てない）。
 *
 * @module
 */
import { createReadStream } from 'node:fs';

const PACKET = 188;
const SYNC = 0x47;
const PID_COUNT = 0x2000;
const NULL_PID = 0x1fff;
/** PCRの基準クロック（90kHz）と、33ビットで一周する長さ */
const PCR_HZ = 90_000;
const PCR_WRAP = 2 ** 33;

/** PESの開始符号を確かめる対象：映像と音声（字幕・データ放送は除く） */
const MEDIA_STREAM_TYPES = new Set([0x01, 0x02, 0x03, 0x04, 0x0f, 0x11, 0x1b, 0x24]);
/** 映像のstream_type（MPEG-2、H.264、HEVC） */
const VIDEO_STREAM_TYPES = new Set([0x01, 0x02, 0x1b, 0x24]);

/** 映像の縦横（MPEG-2のシーケンスヘッダ。横12ビット・縦12ビット） */
export interface VideoResolution {
  /** 横（ピクセル） */
  width: number;
  /** 縦（ピクセル） */
  height: number;
}

/** 映像の縦横比（シーケンスヘッダのaspect_ratio_information。2が4:3、それ以外は16:9として扱う） */
export type AspectRatio = '4:3' | '16:9';

/** 映像の縦横と縦横比 */
export interface VideoFormat extends VideoResolution {
  /** 縦横比 */
  dar: AspectRatio;
}

/** 映像のPIDと形式 */
export interface VideoStream extends VideoFormat {
  /** 映像のPID */
  pid: number;
}

/**
 * 映像の形式が変わった位置の、ファイルの先頭からのバイト位置。次のどちらか：
 * - PMTが映像のPIDを差し替えた（マルチ編成の切り替え。PMTのパケットの位置。形式は新しいPIDの最初のシーケンスヘッダで決まる）
 * - 同じPIDの中で、シーケンスヘッダの解像度か縦横比が変わった（新しい形式の最初のシーケンスヘッダを持つ映像のパケットの位置）
 * pidはそこから先の映像のPID。closePidsは、PMTの差し替えで前のPMTにあって新しいPMTにないPES系のPID（映像・音声・字幕。
 * 区切りの前の範囲を閉じるために使う。同じPIDの中の変化では空）
 */
export interface ResolutionChange extends VideoStream {
  closePids: number[];
  /** 変化した位置の、ファイルの先頭からのバイト位置 */
  byteOffset: number;
}

/** 本物の放送の範囲（ARIB。最大1920x1080）。外の値は、壊れたヘッダとして読まない */
const MIN_WIDTH = 160;
const MAX_WIDTH = 1920;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 1088;

/** PIDごとの統計 */
export interface PidStats {
  /** パケット数 */
  packets: number;
  /** transport_error_indicatorが立ったパケット */
  tei: number;
  /** continuity_counterが連続しなかった回数 */
  ccErrors: number;
  /** スクランブルされたパケット */
  scrambled: number;
  /** payload_unit_startが立ったパケット */
  pusi: number;
  /** そのうち、先頭が00 00 01のもの（映像と音声のみ数える） */
  pusiWithStartCode: number;
}

/** 1秒ごとの乱れ。時刻は最初のPCRからの経過（PCRの時計。壊れた区間では進みが正確でない） */
export interface ErrorSecond {
  /** TEIのパケット数 */
  tei: number;
  /** CCエラーの数 */
  ccErrors: number;
}

/** {@link TsInspector}の検査結果 */
export interface TsInspection {
  /** 読んだパケットの総数 */
  packets: number;
  /** 同期（0x47）を見失った回数 */
  syncLosses: number;
  /** TEIのパケットの総数 */
  tei: number;
  /** CCエラーの総数 */
  ccErrors: number;
  /** スクランブルされたパケットの総数 */
  scrambledPackets: number;
  /** ヌルパケットの総数 */
  nullPackets: number;
  /** PIDごとの統計 */
  pids: Map<number, PidStats>;
  /** PMTから読んだPID → stream_type */
  streamTypes: Map<number, number>;
  /** PATのプログラム。pcrPidはPMTを読むまでnull */
  programs: { programNumber: number; pmtPid: number; pcrPid: number | null }[];
  /** 最初の映像のPID。PAT・PMTが読めなければnull */
  videoPid: number | null;
  /** 映像と音声のうち、PUSIの先頭がPESの開始符号でなかったパケット（復号漏れ） */
  undecodedPusi: number;
  /** 映像と音声のPUSIの総数（undecodedPusiの分母。暗号を解けていない録画かの判定に使う） */
  mediaPusi: number;
  /**
   * 乱れ（TEIとCCエラー）が起きた時刻。キーは最初のPCRからの経過秒（切り捨て）、乱れのない秒は持たない。
   * PCRが1つも読めなければnull（時刻が分からない）。番組の放送時間の中の乱れだけを数えるのに使う（errorsWithin）
   */
  errorTimeline: Map<number, ErrorSecond> | null;
  /**
   * MPEG-2の映像（stream_type 0x02）の最初のシーケンスヘッダの解像度。なければ（HEVC・H.264、ヘッダのない録画）null。
   * 番組の途中でHD⇔SDや1440x1080⇔1920x1080に変わる録画は、tsreplace＋NVEncCが切り替えの位置で止まる（docs/design/convert-direct.md §7）
   */
  initialResolution: VideoStream | null;
  /** 縦横のどちらかが前と変わった位置（先頭から順に）。変わらなければ空 */
  resolutionChanges: ResolutionChange[];
}

/**
 * 経過秒 [fromSec, toSec) の中の乱れを数える。範囲が負や全体の外でもよい（外の分は無いものとして数える）
 *
 * @param inspection 検査結果
 * @param fromSec 範囲の始まり（最初のPCRからの経過秒。含む）
 * @param toSec 範囲の終わり（含まない）
 * @returns 範囲の中の乱れ。時刻が分からない（PCRが読めなかった）ときはnull
 */
export function errorsWithin(
  inspection: Pick<TsInspection, 'errorTimeline'>,
  fromSec: number,
  toSec: number,
): ErrorSecond | null {
  if (inspection.errorTimeline === null) return null;
  const result: ErrorSecond = { tei: 0, ccErrors: 0 };
  for (const [second, errors] of inspection.errorTimeline) {
    if (second < fromSec || second >= toSec) continue;
    result.tei += errors.tei;
    result.ccErrors += errors.ccErrors;
  }
  return result;
}

/** 組み立て中のPSIセクション */
interface SectionAssembly {
  data: Buffer;
  /** セクションの最初のパケットの、ファイルの先頭からのバイト位置 */
  pos: number;
  /** 最後に取り込んだパケットのCC */
  cc: number;
}

/**
 * TSのバイト列を流し込んで検査する。{@link TsInspector.push}で渡し、最後に{@link TsInspector.finish}で結果を受け取る。
 * 1回の検査につき1つ作る
 */
export class TsInspector {
  private readonly packets = new Uint32Array(PID_COUNT);
  private readonly tei = new Uint32Array(PID_COUNT);
  private readonly ccErrors = new Uint32Array(PID_COUNT);
  private readonly scrambled = new Uint32Array(PID_COUNT);
  private readonly pusi = new Uint32Array(PID_COUNT);
  private readonly pusiStart = new Uint32Array(PID_COUNT);
  private readonly lastCc = new Int8Array(PID_COUNT).fill(-1);
  private readonly duplicated = new Uint8Array(PID_COUNT);
  /** PMTのPID（PATで見つけたもの） */
  private readonly pmtPids = new Map<number, number>();
  private readonly mediaPids = new Set<number>();
  private readonly assemblies = new Map<number, SectionAssembly>();
  private readonly streamTypes = new Map<number, number>();
  private readonly programs = new Map<
    number,
    { programNumber: number; pmtPid: number; pcrPid: number | null }
  >();

  /** 映像の同期に使うPCRのPID。PMTを読むまでは -1 */
  private pcrPid = -1;
  private firstPcr = -1;
  private lastPcr = -1;
  private pcrWraps = 0;
  /** いまのパケットの経過秒（最後に読んだPCRによる。最初のPCRの前は0） */
  private second = 0;
  private readonly errorSeconds = new Map<number, ErrorSecond>();

  /** 解像度を調べる映像のPID（最初のMPEG-2の映像）。PMTを読むまでは -1 */
  private seqPid = -1;
  /** 追っているプログラムの、直前のPMTのPES系のPID */
  private programEs = new Set<number>();
  /** 映像のPIDを追うプログラム（最初にMPEG-2の映像を載せたPMTのもの。ほかのサービスのPMTで付け替えない）。なければ -1 */
  private seqProgram = -1;
  /** PMTでPIDが差し替わり、新しいPIDの最初のシーケンスヘッダを待っている変化の番号。なければ -1 */
  private pendingChange = -1;
  /** いま処理しているパケットの、ファイルの先頭からのバイト位置 */
  private curPos = 0;
  private initialResolution: VideoStream | null = null;
  private lastResolution: VideoFormat | null = null;
  private readonly resolutionChanges: ResolutionChange[] = [];
  /** いま処理しているバッファの先頭（buf[0]）の、ファイルの先頭からのバイト位置 */
  private bufPos = 0;
  /** これまでに渡されたバイト数 */
  private consumed = 0;

  private total = 0;
  private syncLosses = 0;
  private nulls = 0;
  private leftover = Buffer.alloc(0);
  private inSync = true;

  /**
   * チャンクを渡す（どこで区切ってもよい）
   *
   * @param chunk TSのバイト列
   */
  push(chunk: Uint8Array): void {
    let buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const chunkStart = this.consumed;
    this.consumed += buf.length;
    this.bufPos = chunkStart;
    if (this.leftover.length > 0) {
      // 前のチャンクの端数を1パケットに完成させる
      const need = PACKET - this.leftover.length;
      if (buf.length < need) {
        this.leftover = Buffer.concat([this.leftover, buf]);
        return;
      }
      const first = Buffer.concat([this.leftover, buf.subarray(0, need)]);
      this.bufPos = chunkStart - this.leftover.length;
      this.leftover = Buffer.alloc(0);
      if (first[0] === SYNC) this.packet(first, 0);
      else this.lose();
      buf = buf.subarray(need);
      this.bufPos = chunkStart + need;
      if (first[0] !== SYNC) {
        // 同期がずれた：端数ごと捨てて、先へ進みながら合わせ直す
        this.inSync = false;
      }
    }

    let offset = 0;
    const len = buf.length;
    while (offset + PACKET <= len) {
      if (buf[offset] !== SYNC) {
        if (this.inSync) this.lose();
        this.inSync = false;
        offset = this.resync(buf, offset + 1);
        continue;
      }
      this.inSync = true;
      this.packet(buf, offset);
      offset += PACKET;
    }
    if (offset < len) this.leftover = Buffer.from(buf.subarray(offset));
  }

  /**
   * いまの経過秒の乱れを1つ増やす
   *
   * @param kind 乱れの種類
   */
  private noteError(kind: keyof ErrorSecond): void {
    const found = this.errorSeconds.get(this.second);
    if (found !== undefined) found[kind] += 1;
    else this.errorSeconds.set(this.second, { tei: 0, ccErrors: 0, [kind]: 1 });
  }

  /**
   * 適応フィールドのPCR（33ビット、90kHz）を読み、いまの経過秒を進める。前に戻る値（不連続）は無視する
   *
   * @param buf パケットを含むバッファ
   * @param off パケットの先頭の位置
   */
  private readPcr(buf: Buffer, off: number): void {
    if ((buf[off + 4] ?? 0) < 7 || ((buf[off + 5] ?? 0) & 0x10) === 0) return;
    const base =
      (buf[off + 6] ?? 0) * 2 ** 25 +
      (buf[off + 7] ?? 0) * 2 ** 17 +
      (buf[off + 8] ?? 0) * 2 ** 9 +
      (buf[off + 9] ?? 0) * 2 +
      ((buf[off + 10] ?? 0) >> 7);
    if (this.firstPcr < 0) {
      this.firstPcr = base;
      this.lastPcr = base;
      return;
    }
    // 一周した（大きく減った）ときは、周回を数える。小さな後戻りは不連続として無視する
    if (base < this.lastPcr) {
      if (this.lastPcr - base < PCR_WRAP / 2) return;
      this.pcrWraps += 1;
    }
    this.lastPcr = base;
    const elapsed = (base + this.pcrWraps * PCR_WRAP - this.firstPcr) / PCR_HZ;
    this.second = Math.max(0, Math.floor(elapsed));
  }

  /** 同期を見失った回数を数える */
  private lose(): void {
    this.syncLosses += 1;
  }

  /**
   * 0x47が188バイトおきに続く位置まで進む
   *
   * @param buf バッファ
   * @param from 探し始める位置
   * @returns 見つかった位置。見つからなければ末尾
   */
  private resync(buf: Buffer, from: number): number {
    for (let j = from; j + PACKET <= buf.length; j += 1) {
      if (buf[j] === SYNC && (j + PACKET >= buf.length || buf[j + PACKET] === SYNC)) return j;
    }
    return buf.length;
  }

  /**
   * 1パケットを数える
   *
   * @param buf パケットを含むバッファ
   * @param off パケットの先頭の位置
   */
  private packet(buf: Buffer, off: number): void {
    const b1 = buf[off + 1] ?? 0;
    const b2 = buf[off + 2] ?? 0;
    const b3 = buf[off + 3] ?? 0;
    const pid = ((b1 & 0x1f) << 8) | b2;
    this.total += 1;
    this.curPos = this.bufPos + off;
    this.packets[pid] = (this.packets[pid] ?? 0) + 1;

    if ((b1 & 0x80) !== 0) {
      // 壊れたパケットは中身を信用しない（tsreplaceも落とす）
      this.tei[pid] = (this.tei[pid] ?? 0) + 1;
      this.noteError('tei');
      return;
    }
    if (pid === NULL_PID) {
      this.nulls += 1;
      return;
    }
    if (((b3 >> 6) & 3) !== 0) this.scrambled[pid] = (this.scrambled[pid] ?? 0) + 1;

    const afc = (b3 >> 4) & 3;
    if (pid === this.pcrPid && (afc & 2) !== 0) this.readPcr(buf, off);
    if ((afc & 1) === 0) return; // 適応フィールドだけ。CCは進まない

    // CCの連続（同じ値の重複は1回まで許す。不連続のフラグがあれば合わせ直す）
    const cc = b3 & 0x0f;
    let discontinuity = false;
    if ((afc & 2) !== 0 && (buf[off + 4] ?? 0) > 0)
      discontinuity = ((buf[off + 5] ?? 0) & 0x80) !== 0;
    const last = this.lastCc[pid] ?? -1;
    if (last >= 0 && !discontinuity) {
      if (cc === last && this.duplicated[pid] === 0) {
        this.duplicated[pid] = 1;
      } else if (cc !== ((last + 1) & 0x0f)) {
        this.ccErrors[pid] = (this.ccErrors[pid] ?? 0) + 1;
        this.noteError('ccErrors');
        this.duplicated[pid] = 0;
      } else {
        this.duplicated[pid] = 0;
      }
    } else {
      this.duplicated[pid] = 0;
    }
    this.lastCc[pid] = cc;

    const pusi = (b1 & 0x40) !== 0;
    const payload = off + 4 + ((afc & 2) !== 0 ? 1 + (buf[off + 4] ?? 0) : 0);
    if (payload >= off + PACKET) return;

    if (pusi) this.pusi[pid] = (this.pusi[pid] ?? 0) + 1;
    if (pusi && pid === this.seqPid) this.readResolution(buf, off, payload);
    if (pid === 0 || this.pmtPids.has(pid)) {
      this.psi(pid, buf, payload, off + PACKET, pusi, cc);
    } else if (pusi && this.mediaPids.has(pid)) {
      if (buf[payload] === 0 && buf[payload + 1] === 0 && buf[payload + 2] === 1) {
        this.pusiStart[pid] = (this.pusiStart[pid] ?? 0) + 1;
      }
    }
  }

  /**
   * 映像のPESの先頭（PES内のヘッダの直後）が00 00 01 B3（シーケンスヘッダ）なら、横12ビット・縦12ビットを前と比べる。
   * 放送（地デジ・BS）では、シーケンスヘッダはPESの先頭にある。
   *
   * @param buf パケットを含むバッファ
   * @param off パケットの先頭の位置
   * @param payload ペイロードの先頭の位置
   */
  private readResolution(buf: Buffer, off: number, payload: number): void {
    if (buf[payload] !== 0 || buf[payload + 1] !== 0 || buf[payload + 2] !== 1) return;
    const es = payload + 9 + (buf[payload + 8] ?? 0);
    if (es + 7 > off + PACKET) return;
    if (buf[es] !== 0 || buf[es + 1] !== 0 || buf[es + 2] !== 1 || buf[es + 3] !== 0xb3) return;
    const width = ((buf[es + 4] ?? 0) << 4) | ((buf[es + 5] ?? 0) >> 4);
    const height = (((buf[es + 5] ?? 0) & 0x0f) << 8) | (buf[es + 6] ?? 0);
    if (width < MIN_WIDTH || width > MAX_WIDTH || height < MIN_HEIGHT || height > MAX_HEIGHT)
      return;
    // 縦横比だけが変わる（16:9⇔4:3、解像度は同じ）ときも分ける。Chromeは最初の区間のSARを使い続けるため、つないだあとに狂う
    const dar: AspectRatio = (buf[es + 7] ?? 0) >> 4 === 2 ? '4:3' : '16:9';
    const last = this.lastResolution;
    this.lastResolution = { width, height, dar };
    const pending = this.resolutionChanges[this.pendingChange];
    if (last === null && pending !== undefined) {
      Object.assign(pending, { width, height, dar });
      this.pendingChange = -1;
    } else if (last === null) {
      this.initialResolution = { pid: this.seqPid, width, height, dar };
    } else if (last.width !== width || last.height !== height || last.dar !== dar) {
      this.resolutionChanges.push({
        pid: this.seqPid,
        closePids: [],
        width,
        height,
        dar,
        byteOffset: this.bufPos + off,
      });
    }
  }

  /**
   * ここまでに見つけた解像度の変化の数（流しながら、変わったら早めに止めるのに使う）
   *
   * @returns 解像度の変化の数
   */
  get resolutionChangeCount(): number {
    return this.resolutionChanges.length;
  }

  /**
   * PSI（PAT・PMT）のセクションを、複数のパケットにまたがっても組み立てる。
   * 放送のPMTは200バイトを超え（NHK総合210、日テレ244）、1パケットの183バイトに収まらない。
   * - PUSIのパケットはpointer_fieldの分だけ前のセクションの続きがあり、そのあとから新しいセクションが始まる
   * - 続きのパケットはCCが連続していなければ（飛んだ・欠けた）、組み立て中のセクションを捨てる
   *   （途中までのESの一覧は使わない。次の繰り返しを待つ）
   * - セクションが1パケットに複数入っていても、0xFF（詰め物）までを順に読む
   *
   * @param pid PATまたはPMTのPID
   * @param buf パケットを含むバッファ
   * @param payload ペイロードの先頭の位置
   * @param end パケットの終わりの位置
   * @param pusi payload_unit_startが立っているか
   * @param cc continuity_counter
   */
  private psi(
    pid: number,
    buf: Buffer,
    payload: number,
    end: number,
    pusi: boolean,
    cc: number,
  ): void {
    let assembly = this.assemblies.get(pid);
    if (pusi) {
      const pointer = buf[payload] ?? 0;
      const start = payload + 1;
      if (assembly !== undefined && pointer > 0) {
        assembly.cc = cc;
        this.feed(pid, assembly, buf.subarray(start, Math.min(start + pointer, end)));
      }
      this.assemblies.delete(pid);
      const first = start + pointer;
      if (first >= end) return;
      assembly = { data: Buffer.alloc(0), cc, pos: this.curPos };
      this.assemblies.set(pid, assembly);
      this.feed(pid, assembly, buf.subarray(first, end));
      return;
    }
    if (assembly === undefined) return;
    if (cc === assembly.cc) return; // 重複したパケット
    if (cc !== ((assembly.cc + 1) & 0x0f)) {
      this.assemblies.delete(pid);
      return;
    }
    assembly.cc = cc;
    this.feed(pid, assembly, buf.subarray(payload, end));
  }

  /**
   * 組み立て中のセクションにデータを足し、できあがったものを読む
   *
   * @param pid セクションのPID
   * @param assembly 組み立て中のセクション
   * @param data 足すデータ
   */
  private feed(pid: number, assembly: SectionAssembly, data: Buffer): void {
    assembly.data = Buffer.concat([assembly.data, data]);
    while (assembly.data.length >= 3) {
      if (assembly.data[0] === 0xff) {
        this.assemblies.delete(pid);
        return;
      }
      const total = 3 + ((((assembly.data[1] ?? 0) & 0x0f) << 8) | (assembly.data[2] ?? 0));
      if (assembly.data.length < total) return;
      this.section(pid, assembly.data.subarray(0, total), assembly.pos);
      assembly.data = assembly.data.subarray(total);
    }
    if (assembly.data.length === 0) this.assemblies.delete(pid);
  }

  /**
   * できあがったセクションをテーブルIDで振り分ける
   *
   * @param pid セクションのPID
   * @param sec セクション全体
   * @param pos セクションの最初のパケットの、ファイルの先頭からのバイト位置
   */
  private section(pid: number, sec: Buffer, pos: number): void {
    const tableId = sec[0];
    // 先頭8バイト（PAT）・12バイト（PMTのprogram_infoまで）とCRCの4バイトは必要
    if (pid === 0 && tableId === 0x00 && sec.length >= 12) this.readPat(sec);
    else if (tableId === 0x02 && sec.length >= 16) this.readPmt(sec, pos);
  }

  /**
   * PATを読み、PMTのPIDとプログラムを登録する
   *
   * @param sec PATのセクション
   */
  private readPat(sec: Buffer): void {
    for (let p = 8; p + 4 <= sec.length - 4; p += 4) {
      const programNumber = ((sec[p] ?? 0) << 8) | (sec[p + 1] ?? 0);
      const pmtPid = (((sec[p + 2] ?? 0) & 0x1f) << 8) | (sec[p + 3] ?? 0);
      if (programNumber === 0) continue; // network PID
      this.pmtPids.set(pmtPid, programNumber);
      if (!this.programs.has(programNumber)) {
        this.programs.set(programNumber, { programNumber, pmtPid, pcrPid: null });
      }
    }
  }

  /**
   * PMTを読み、PCRのPID・stream_type・映像のPIDを登録する
   *
   * @param sec PMTのセクション
   * @param pos セクションの最初のパケットの、ファイルの先頭からのバイト位置
   */
  private readPmt(sec: Buffer, pos: number): void {
    const programNumber = ((sec[3] ?? 0) << 8) | (sec[4] ?? 0);
    const program = this.programs.get(programNumber);
    if (program !== undefined) {
      program.pcrPid = (((sec[8] ?? 0) & 0x1f) << 8) | (sec[9] ?? 0);
      if (this.pcrPid < 0) this.pcrPid = program.pcrPid;
    }
    const infoLength = (((sec[10] ?? 0) & 0x0f) << 8) | (sec[11] ?? 0);
    const stop = sec.length - 4; // CRCの手前まで
    let firstMpeg2 = -1;
    const es = new Set<number>();
    for (let p = 12 + infoLength; p + 5 <= stop;) {
      const streamType = sec[p] ?? 0;
      const pid = (((sec[p + 1] ?? 0) & 0x1f) << 8) | (sec[p + 2] ?? 0);
      const esInfo = (((sec[p + 3] ?? 0) & 0x0f) << 8) | (sec[p + 4] ?? 0);
      this.streamTypes.set(pid, streamType);
      if (streamType === 0x02 && firstMpeg2 < 0) firstMpeg2 = pid;
      if (CLOSE_STREAM_TYPES.has(streamType)) es.add(pid);
      if (MEDIA_STREAM_TYPES.has(streamType)) this.mediaPids.add(pid);
      p += 5 + esInfo;
    }
    this.followVideoPid(programNumber, firstMpeg2, pos, es);
  }

  /**
   * PMTの映像のPIDを追う。PIDが差し替わったら、PMTのパケットの位置を区切りにする
   * （BSのマルチ編成の切り替えは、PMTが映像・音声・字幕のPIDを丸ごと差し替える。各PIDの中では解像度は変わらない）。
   * 区切りの形式は、新しいPIDの最初のシーケンスヘッダで決める
   *
   * @param programNumber PMTのプログラム番号
   * @param pid PMTの最初のMPEG-2の映像のPID。なければ負
   * @param pos PMTの最初のパケットの、ファイルの先頭からのバイト位置
   * @param es PMTのPES系のPID
   */
  private followVideoPid(programNumber: number, pid: number, pos: number, es: Set<number>): void {
    if (pid < 0) return;
    if (this.seqProgram < 0) {
      this.seqProgram = programNumber;
      this.seqPid = pid;
      this.programEs = es;
      return;
    }
    if (programNumber !== this.seqProgram) return;
    const closePids = pid === this.seqPid ? [] : [...this.programEs].filter((p) => !es.has(p));
    this.programEs = es;
    if (pid === this.seqPid) return;
    this.seqPid = pid;
    this.lastResolution = null;
    this.pendingChange = this.resolutionChanges.length;
    this.resolutionChanges.push({
      pid,
      closePids,
      width: 0,
      height: 0,
      dar: '16:9',
      byteOffset: pos,
    });
  }

  /**
   * 検査を終えて結果をまとめる
   *
   * @returns 検査結果
   */
  finish(): TsInspection {
    const pids = new Map<number, PidStats>();
    let tei = 0;
    let ccErrors = 0;
    let scrambledPackets = 0;
    let undecodedPusi = 0;
    let mediaPusi = 0;
    for (let pid = 0; pid < PID_COUNT; pid += 1) {
      const packets = this.packets[pid] ?? 0;
      if (packets === 0) continue;
      const stats: PidStats = {
        packets,
        tei: this.tei[pid] ?? 0,
        ccErrors: this.ccErrors[pid] ?? 0,
        scrambled: this.scrambled[pid] ?? 0,
        pusi: this.pusi[pid] ?? 0,
        pusiWithStartCode: this.pusiStart[pid] ?? 0,
      };
      pids.set(pid, stats);
      tei += stats.tei;
      ccErrors += stats.ccErrors;
      scrambledPackets += stats.scrambled;
      if (this.mediaPids.has(pid)) {
        undecodedPusi += stats.pusi - stats.pusiWithStartCode;
        mediaPusi += stats.pusi;
      }
    }
    const videoPid =
      [...this.streamTypes].find(([, type]) => VIDEO_STREAM_TYPES.has(type))?.[0] ?? null;
    return {
      packets: this.total,
      syncLosses: this.syncLosses,
      tei,
      ccErrors,
      scrambledPackets,
      nullPackets: this.nulls,
      pids,
      streamTypes: this.streamTypes,
      programs: [...this.programs.values()],
      videoPid,
      undecodedPusi,
      mediaPusi,
      errorTimeline: this.firstPcr < 0 ? null : this.errorSeconds,
      initialResolution: this.initialResolution,
      resolutionChanges: this.resolutionChanges,
    };
  }
}

/**
 * ファイルを最後まで読んで検査する
 *
 * @param path TSファイルのパス
 * @returns 検査結果
 */
export async function inspectFile(path: string): Promise<TsInspection> {
  const inspector = new TsInspector();
  const stream = createReadStream(path, { highWaterMark: 8 * 1024 * 1024 });
  for await (const chunk of stream) inspector.push(chunk as Buffer);
  return inspector.finish();
}

/** 区切りで閉じる対象のstream_type：映像（MPEG-2・H.264・HEVC）、音声（AAC）、字幕・データ（PESのprivate） */
const CLOSE_STREAM_TYPES = new Set([0x02, 0x1b, 0x24, 0x0f, 0x06]);

/** MPEG-2のピクチャの開始符号 */
const PICTURE_START = Buffer.from([0, 0, 1, 0]);

/**
 * ファイルの範囲 [start, end) に、MPEG-2のキーフレーム（picture_coding_typeが1のIピクチャ）が1つでもあるか。
 * 映像のPIDのペイロードから、ピクチャの開始符号（00 00 01 00）を探す。
 * 見つかった時点で読むのをやめる（普通の範囲は先頭近くで見つかる）。
 * キーフレームのない切れ端はtsreplaceが異常終了する（Segmentation fault）ので、変換に渡す前に確かめる
 *
 * @param path TSファイルのパス
 * @param start 範囲の始まり（バイト。188バイトのパケットの先頭）
 * @param end 範囲の終わり（バイト。含まない）
 * @param videoPid 映像のPID
 * @returns キーフレームが1つでもあれば真
 */
export async function hasKeyframe(
  path: string,
  start: number,
  end: number,
  videoPid: number,
): Promise<boolean> {
  if (end <= start) return false;
  const stream = createReadStream(path, { start, end: end - 1, highWaterMark: PACKET * 4096 });
  let rest: Buffer = Buffer.alloc(0);
  // ピクチャの開始符号がパケットをまたぐので、映像のペイロードの末尾を持ち越す
  let carry: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of stream) {
      const buf = rest.length === 0 ? (chunk as Buffer) : Buffer.concat([rest, chunk as Buffer]);
      const whole = buf.length - (buf.length % PACKET);
      rest = buf.subarray(whole);
      const payloads: Buffer[] = [carry];
      for (let off = 0; off < whole; off += PACKET) {
        if (
          buf[off] !== SYNC ||
          (((buf[off + 1] ?? 0) & 0x1f) << 8) + (buf[off + 2] ?? 0) !== videoPid
        )
          continue;
        const b3 = buf[off + 3] ?? 0;
        if ((buf[off + 1] ?? 0) & 0x80 || (b3 & 0x10) === 0) continue;
        const from = off + 4 + ((b3 & 0x20) !== 0 ? 1 + (buf[off + 4] ?? 0) : 0);
        if (from < off + PACKET) payloads.push(buf.subarray(from, off + PACKET));
      }
      const es = Buffer.concat(payloads);
      for (let at = es.indexOf(PICTURE_START); at >= 0; at = es.indexOf(PICTURE_START, at + 1)) {
        if (at + 6 > es.length) break; // 型のビットが次のチャンクにある。持ち越して続きで見る
        if ((((es[at + 5] ?? 0) >> 3) & 7) === 1) return true;
      }
      carry = es.subarray(Math.max(0, es.length - 6));
    }
  } finally {
    stream.destroy();
  }
  return false;
}

/**
 * 映像以外のPIDとstream_typeの集合を求める（変換前後で同じでなければならない）
 *
 * @param inspection 検査結果
 * @returns `pid:type`（16進）の並び（昇順）
 */
export function nonVideoStreams(inspection: TsInspection): string[] {
  return [...inspection.streamTypes]
    .filter(([, type]) => !VIDEO_STREAM_TYPES.has(type))
    .map(([pid, type]) => `${pid.toString(16)}:${type.toString(16)}`)
    .sort();
}

/**
 * {@link nonVideoStreams}のうち、PMTに載っているだけでパケットが1つもないものを求める
 *
 * @param inspection 検査結果
 * @returns `pid:type`（16進）の集合
 */
export function phantomStreams(inspection: TsInspection): Set<string> {
  return new Set(
    [...inspection.streamTypes]
      .filter(([pid, type]) => !VIDEO_STREAM_TYPES.has(type) && !inspection.pids.has(pid))
      .map(([pid, type]) => `${pid.toString(16)}:${type.toString(16)}`),
  );
}

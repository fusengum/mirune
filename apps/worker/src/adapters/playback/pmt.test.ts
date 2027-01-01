import { describe, expect, it } from 'vitest';
import { PMT_PID, patPacket, pmtSection, psiPackets, withCrc } from '../../testing/ts-fixture';
import { withNulls } from '../../testing/ts-time-fixture';
import { hasDataBroadcastPackets, mergeProgramMaps, readProgramMap, readProgramMaps } from './pmt';

/*
 * 地デジの実放送（日テレの変換済み）から取ったPAT 1パケットと、2パケットにまたがるPMT。
 * 映像0x111（HEVC）、音声0x112・0x113、字幕0x116（tag 0x30）、文字スーパー0x117（tag 0x38）、
 * データ放送0x511〜0x51f・0x611〜0x61f・0x711（stream_type 0x0d）。
 */
const PAT = '474000150000b0117fe2dd00000000e0100410e1101563207e' + 'ff'.repeat(188 - 25);
const PMT0 =
  '4741101e0002b0f60410d50000e100f01309040005e101f604000ee102c102a442de01ef24e111f0035201000fe112f0035201100fe113f00352011106e116f008520130fd0300083d06e117f01452013809040005fffff604000efffffd0300083c0de511f00f520140fd0a000c333f00030000ffbf0de512f00a520150fd05000c1fffbf0de513f00a520151fd05000c1fffbf0de51ff00a52015efd05000c1fffbf0de711f01652015f09040005fffff604000efffffd05000c1f';
const PMT1 =
  '4701101fffbf0de611f00a520160fd05000c1fffbf0de612f00a520161fd05000c1fffbf0de613f00a520162fd05000c1fffbf0de61ff00a52016efd05000c1fffbf70854bc5' +
  'ff'.repeat(188 - 70);

/** パケットをつなぐ（後ろにヌルパケットを足す。TSReaderは同期バイトが6つ続いて初めて読み始めるため） */
const packets = (...hex: string[]): Uint8Array =>
  withNulls(...hex.map((h) => Buffer.from(h, 'hex')));

/** 中身のない映像のパケット（PID 0x111）。同期の検出と、PMTの前後にほかのパケットがある状況のため */
const FILLER = '470111' + '10' + '00'.repeat(184);

describe('readProgramMap', () => {
  it('PATからPMTを見つけ、ESの構成を読む（PMTは2パケットにまたがる）', () => {
    const map = readProgramMap(packets(FILLER, PAT, FILLER, PMT0, FILLER, PMT1, FILLER));
    expect(map).not.toBeNull();
    expect(map!.programNumber).toBe(0x0410);
    expect(map!.pmtPid).toBe(0x110);
    // PCRは映像とは別のPID（0x100）で送られている
    expect(map!.pcrPid).toBe(0x100);
    expect(map!.video).toEqual({ pid: 0x111, streamType: 0x24, componentTag: 0x00 });
    expect(map!.audios).toEqual([
      { pid: 0x112, streamType: 0x0f, componentTag: 0x10 },
      { pid: 0x113, streamType: 0x0f, componentTag: 0x11 },
    ]);
    expect(map!.captions).toEqual([{ pid: 0x116, streamType: 0x06, componentTag: 0x30 }]);
    expect(map!.dataBroadcast).toBe(true);
    // 文字スーパー（0x38）は字幕に数えない
    expect(map!.streams.find((s) => s.pid === 0x117)).toEqual({
      pid: 0x117,
      streamType: 0x06,
      componentTag: 0x38,
    });
    expect(map!.streams.filter((s) => s.streamType === 0x0d)).toHaveLength(9);
    expect(map!.version).toBe(0x0a);
  });

  it('版の違うPMTが続けて出てきたら、ESをPIDで合わせてまとめる（途中から現れる副音声を数える）', () => {
    // 先頭の版（音声0x112のみ、ES 3本）：PMTを1パケットで作る
    const older =
      '4741101000' +
      '02b02a0410d90000e100f000' + // table_id〜program_info_length 0（version 12）
      '24e111f0035201000fe112f0035201100' +
      '6e116f008520130fd0300083d' +
      '00000000'; // CRC（下で入れる）
    const header = older.slice(0, 10);
    const section = [...Buffer.from(older.slice(10), 'hex')];
    const padded = header + Buffer.from(withCrc(section)).toString('hex');
    const padded188 = padded + 'ff'.repeat(188 - padded.length / 2);
    const maps = readProgramMaps(packets(PAT, padded188, PMT0, PMT1));
    expect(maps.map((m) => [m.version, m.audios.length])).toEqual([
      [12, 1],
      [10, 2],
    ]);
    const merged = mergeProgramMaps(maps);
    expect(merged!.audios.map((a) => a.pid)).toEqual([0x112, 0x113]);
    expect(merged!.captions).toHaveLength(1);
    expect(merged!.dataBroadcast).toBe(true);
    // 同じことをreadProgramMapが1回でする
    expect(readProgramMap(packets(PAT, padded188, PMT0, PMT1))!.audios).toHaveLength(2);
    // 1本の版だけなら音声は1本
    expect(readProgramMap(packets(PAT, padded188))!.audios).toHaveLength(1);
    expect(mergeProgramMaps([])).toBeNull();
  });

  it('途中から切ったTS（先頭が同期でない）でも、最初の同期から読む', () => {
    const buf = packets(PAT, PMT0, PMT1);
    const cut = buf.subarray(50);
    // 先頭のPATは欠けているのでPMTは見つからない。同期を探して落ちないことを確かめる
    expect(readProgramMap(cut)).toBeNull();
    const withPat = Buffer.concat([Buffer.from('00112233', 'hex'), packets(PAT, PMT0, PMT1)]);
    expect(readProgramMap(withPat)?.pmtPid).toBe(0x110);
  });

  it('PATもPMTもなければnull', () => {
    expect(readProgramMap(packets(FILLER, FILLER, FILLER))).toBeNull();
    expect(readProgramMap(new Uint8Array(0))).toBeNull();
    expect(readProgramMap(packets(PAT, FILLER))).toBeNull();
  });
});

describe('音声のES（AACでないESが紛れたPMT）', () => {
  /** 版を変えたPMTのパケット（pmtSectionの版は0） */
  const pmtOf = (
    version: number,
    cc: number,
    streams: { type: number; pid: number }[],
  ): Buffer[] => {
    const section = pmtSection(0x100, streams);
    section[5] = 0xc1 | (version << 1);
    return psiPackets(PMT_PID, cc, withCrc(section));
  };
  const VIDEO = { type: 0x24, pid: 0x100 };
  const MAIN = { type: 0x0f, pid: 0x110 };
  const SUB = { type: 0x0f, pid: 0x111 };

  it('AACのESがあれば、MPEG Audioの型のESは音声に数えない（PIDが若くても主音声にしない）', () => {
    // 実際にあった形：1つの版だけ、PID 0x5・stream_type 0x04のESが載っている
    const ts = withNulls(
      ...[
        patPacket(0),
        ...pmtOf(16, 0, [VIDEO, MAIN, SUB]),
        ...pmtOf(17, 1, [VIDEO, MAIN, { type: 0x04, pid: 0x005 }]),
      ],
    );
    const maps = readProgramMaps(ts);
    expect(maps).toHaveLength(2);
    expect(maps[1]?.audios.map((a) => a.pid)).toEqual([0x110]);
    const merged = mergeProgramMaps(maps);
    expect(merged?.audios.map((a) => a.pid)).toEqual([0x110, 0x111]);
    // ESそのものは残す（音声に数えないだけ）
    expect(merged?.streams.some((s) => s.pid === 0x005)).toBe(true);
  });

  it('AACのESが1本もなければ、MPEG Audioの型のESを音声として数える', () => {
    const ts = withNulls(patPacket(0), ...pmtOf(1, 0, [VIDEO, { type: 0x04, pid: 0x110 }]));
    expect(readProgramMap(ts)?.audios.map((a) => a.pid)).toEqual([0x110]);
  });
});

describe('hasDataBroadcastPackets', () => {
  const map = readProgramMap(packets(FILLER, PAT, FILLER, PMT0, FILLER, PMT1, FILLER))!;
  /** データ放送のES（PID 0x511）のパケット */
  const DATA = '470511' + '10' + '00'.repeat(184);

  it('データ放送のPIDのパケットがあればtrue', () => {
    expect(hasDataBroadcastPackets(packets(FILLER, FILLER, DATA, FILLER), map)).toBe(true);
  });

  it('PMTにESがあっても、パケットがなければfalse（変換でデータ放送を除いた番組）', () => {
    expect(hasDataBroadcastPackets(packets(FILLER, PAT, PMT0, PMT1, FILLER), map)).toBe(false);
  });
});

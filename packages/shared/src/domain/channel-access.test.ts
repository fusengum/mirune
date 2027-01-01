import { calculateCRC32 } from 'arib-mmt-tlv-ts/crc-32.js';
import { describe, expect, it } from 'vitest';
import {
  ACCESS_PROBE_MIN_PACKETS,
  ServiceTableReader,
  judgeArrival,
  judgeContract,
  cardFingerprint,
  nextAccess,
  readServiceTables,
  serviceKey,
} from './channel-access';

/** セクションに正しいCRC_32を付けて、1つ以上のTSパケットにする（読み手はCRCの合わないセクションを捨てる） */
function psiPackets(pid: number, section: number[]): Uint8Array[] {
  const crc = calculateCRC32(Uint8Array.from(section), -1) >>> 0;
  const payload = [0, ...section, crc >>> 24, (crc >> 16) & 0xff, (crc >> 8) & 0xff, crc & 0xff];
  const packets: Uint8Array[] = [];
  for (let i = 0, cc = 0; i < payload.length; i += 184, cc += 1) {
    const packet = new Uint8Array(188).fill(0xff);
    packet[0] = 0x47;
    packet[1] = (i === 0 ? 0x40 : 0) | (pid >> 8);
    packet[2] = pid & 0xff;
    packet[3] = 0x10 | (cc & 0x0f);
    packet.set(payload.slice(i, i + 184), 4);
    packets.push(packet);
  }
  return packets;
}

/** section_lengthを入れる（後ろのCRCの4バイトを含める） */
function withLength(table: number, body: number[]): number[] {
  const length = body.length + 4;
  return [table, 0xb0 | (length >> 8), length & 0xff, ...body];
}

function pat(programs: [number, number][]): number[] {
  return withLength(0x00, [
    0x7f,
    0xe8,
    0xc1,
    0,
    0,
    ...programs.flatMap(([program, pid]) => [
      program >> 8,
      program & 0xff,
      0xe0 | (pid >> 8),
      pid & 0xff,
    ]),
  ]);
}

function pmt(program: number, esPids: number[]): number[] {
  return withLength(0x02, [
    program >> 8,
    program & 0xff,
    0xc1,
    0,
    0,
    0xe1,
    0x00,
    0xf0,
    0x00,
    ...esPids.flatMap((pid) => [0x02, 0xe0 | (pid >> 8), pid & 0xff, 0xf0, 0x00]),
  ]);
}

function sdt(table: number, networkId: number, services: [number, boolean][]): number[] {
  return withLength(table, [
    0x40,
    0x10,
    0xc1,
    0,
    0,
    networkId >> 8,
    networkId & 0xff,
    0xff,
    ...services.flatMap(([sid, paid]) => [sid >> 8, sid & 0xff, 0xfc, paid ? 0x10 : 0x00, 0x00]),
  ]);
}

function esPacket(pid: number, scrambled: boolean): Uint8Array {
  const packet = new Uint8Array(188);
  packet[0] = 0x47;
  packet[1] = pid >> 8;
  packet[2] = pid & 0xff;
  packet[3] = (scrambled ? 0x80 : 0) | 0x10;
  return packet;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

const N = ACCESS_PROBE_MIN_PACKETS;

function sample(): Uint8Array {
  const parts: Uint8Array[] = [
    ...psiPackets(
      0x0000,
      pat([
        [55, 0x1f0],
        [218, 0x1f1],
      ]),
    ),
    ...psiPackets(0x1f0, pmt(55, [0x100])),
    ...psiPackets(0x1f1, pmt(218, [0x110])),
    ...psiPackets(
      0x0011,
      sdt(0x42, 6, [
        [55, false],
        [218, true],
      ]),
    ),
    // 他局のSDT（ほかの中継器の局）
    ...psiPackets(
      0x0011,
      sdt(0x46, 6, [
        [296, true],
        [101, false],
      ]),
    ),
  ];
  for (let i = 0; i < N; i += 1) {
    parts.push(esPacket(0x100, false), esPacket(0x110, i % 100 !== 0));
  }
  return concat(parts);
}

describe('readServiceTables', () => {
  it('SDTの有料と、局ごとの暗号のままのパケットを数える', () => {
    const { paid, scramble } = readServiceTables(sample());
    expect(paid.get(serviceKey(6, 55))).toBe(false);
    expect(paid.get(serviceKey(6, 218))).toBe(true);
    expect(paid.get(serviceKey(6, 296))).toBe(true);
    expect(paid.get(serviceKey(6, 101))).toBe(false);
    expect(scramble.get(55)).toEqual({ packets: N, scrambled: 0 });
    expect(scramble.get(218)).toEqual({ packets: N, scrambled: N - N / 100 });
  });

  it('同期の前のごみと、細かく分けて届いても同じに読む', () => {
    const data = concat([new Uint8Array([1, 2, 3]), sample()]);
    const reader = new ServiceTableReader();
    for (let i = 0; i < data.length; i += 1000) reader.push(data.subarray(i, i + 1000));
    const { paid, scramble } = reader.result();
    expect(paid.get(serviceKey(6, 218))).toBe(true);
    expect(scramble.get(55)?.packets).toBe(N);
  });

  it('TSでなければ何も返さない', () => {
    const { paid, scramble } = readServiceTables(new Uint8Array(1000));
    expect(paid.size).toBe(0);
    expect(scramble.size).toBe(0);
  });
});

describe('判定', () => {
  it('届いた時点の暗号の割合', () => {
    expect(judgeArrival({ packets: N, scrambled: 0 })).toBe('ok');
    expect(judgeArrival({ packets: N, scrambled: N })).toBe('scrambled');
    expect(judgeArrival({ packets: N, scrambled: N / 4 })).toBeUndefined();
    expect(judgeArrival({ packets: N - 1, scrambled: 0 })).toBeUndefined();
    expect(judgeArrival(undefined)).toBeUndefined();
  });

  it('カードの結果', () => {
    expect(judgeContract(8, { packets: N, scrambled: N })).toBe('none');
    expect(judgeContract(0, { packets: N, scrambled: 0 })).toBe('card');
    expect(judgeContract(0, { packets: N, scrambled: N })).toBeNull();
    expect(judgeContract(0, undefined)).toBeNull();
  });

  it('記録する値（カードを通している中継器はcardのまま、分からなければ前のまま）', () => {
    expect(nextAccess('card', 'ok')).toBe('card');
    // 無料の放送の時間帯に暗号なしで届いても、見られるとは決めない
    expect(nextAccess(null, 'ok')).toBeNull();
    expect(nextAccess('none', 'ok')).toBe('none');
    expect(nextAccess('none', 'ok', true)).toBeNull();
    expect(nextAccess('ok', 'ok')).toBe('ok');
    expect(nextAccess('card', 'none')).toBe('none');
    expect(nextAccess('none', null)).toBe('none');
    expect(nextAccess(null, 'card')).toBe('card');
  });

  it('カードかカードリーダーが変わったあとは、前のカードの「見られない」を引き継がない（cardは引き継ぐ）', () => {
    expect(nextAccess('none', null, true)).toBeNull();
    expect(nextAccess('none', undefined, true)).toBeNull();
    expect(nextAccess('none', undefined)).toBe('none');
    expect(nextAccess('card', null, true)).toBe('card');
    expect(nextAccess('none', 'card', true)).toBe('card');
    expect(nextAccess('card', 'ok', true)).toBe('card');
  });

  it('カードの印は、カードが応答したときのみ。リーダーの並びによらない。前の版と同じ形（remoteはnull）', () => {
    const local = { card: 'present', readerNames: ['B', 'A'] };
    expect(cardFingerprint(local)).toBe(cardFingerprint({ ...local, readerNames: ['A', 'B'] }));
    expect(cardFingerprint(local)).toBe(JSON.stringify({ remote: null, readers: ['A', 'B'] }));
    expect(cardFingerprint({ ...local, readerNames: ['C'] })).not.toBe(cardFingerprint(local));
    expect(cardFingerprint({ ...local, card: 'absent' })).toBeNull();
  });
});

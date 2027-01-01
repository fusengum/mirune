import { describe, expect, it } from 'vitest';
import {
  DECODE_PROBE_MIN_PACKETS,
  countScrambledPackets,
  decodePlaces,
  hostDecodesUpstream,
  judgeDecodeFromCount,
  switchesToAutoWithoutDetection,
} from './host-decode';

function packet(pid: number, flags: { scrambled?: boolean; payload?: boolean; tei?: boolean }) {
  const p = new Uint8Array(188);
  p[0] = 0x47;
  p[1] = (flags.tei === true ? 0x80 : 0) | ((pid >> 8) & 0x1f);
  p[2] = pid & 0xff;
  p[3] = (flags.scrambled === true ? 0xc0 : 0) | (flags.payload === false ? 0x20 : 0x10);
  return p;
}

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

describe('hostDecodesUpstream', () => {
  it('設定が先、自動なら判定の結果。録画サーバー自身はいつも録画サーバーで復号する', () => {
    const remote = { kind: 'mirakurun' as const };
    expect(
      hostDecodesUpstream({ ...remote, decodeSetting: 'upstream', decodeDetected: null }),
    ).toBe(true);
    expect(
      hostDecodesUpstream({ ...remote, decodeSetting: 'server', decodeDetected: 'upstream' }),
    ).toBe(false);
    expect(
      hostDecodesUpstream({ ...remote, decodeSetting: 'auto', decodeDetected: 'upstream' }),
    ).toBe(true);
    expect(hostDecodesUpstream({ ...remote, decodeSetting: 'auto', decodeDetected: null })).toBe(
      false,
    );
    expect(
      hostDecodesUpstream({ kind: 'local', decodeSetting: 'upstream', decodeDetected: 'upstream' }),
    ).toBe(false);
  });
});

describe('hostDecodesUpstream：判定の結果がないときの自動', () => {
  it('新しく追加したマシン（自動・判定の結果なし）は、録画サーバーで復号する', () => {
    expect(
      hostDecodesUpstream({ kind: 'mirakc', decodeSetting: 'auto', decodeDetected: null }),
    ).toBe(false);
  });

  it('判定の結果がserverなら録画サーバー、upstreamならチューナーのあるマシンで復号する', () => {
    expect(
      hostDecodesUpstream({ kind: 'mirakc', decodeSetting: 'auto', decodeDetected: 'server' }),
    ).toBe(false);
    expect(
      hostDecodesUpstream({ kind: 'mirakc', decodeSetting: 'auto', decodeDetected: 'upstream' }),
    ).toBe(true);
  });
});

describe('switchesToAutoWithoutDetection', () => {
  const remote = { kind: 'mirakc' as const };

  it('チューナーのあるマシンで復号している設定から、判定の結果がないまま自動へ変える保存を断る', () => {
    const host = { ...remote, decodeSetting: 'upstream' as const, decodeDetected: null };
    // 断らずに保存すると、録画サーバーで復号する設定に変わる
    expect(hostDecodesUpstream(host)).toBe(true);
    expect(hostDecodesUpstream({ ...host, decodeSetting: 'auto' })).toBe(false);
    expect(switchesToAutoWithoutDetection(host, 'auto')).toBe(true);
  });

  it('録画サーバーで復号する設定から、判定の結果がないまま自動へ変える保存も断る', () => {
    expect(
      switchesToAutoWithoutDetection(
        { ...remote, decodeSetting: 'server', decodeDetected: null },
        'auto',
      ),
    ).toBe(true);
  });

  it('判定の結果があれば、自動へ変えられる', () => {
    for (const detected of ['upstream', 'server'] as const) {
      expect(
        switchesToAutoWithoutDetection(
          { ...remote, decodeSetting: 'upstream', decodeDetected: detected },
          'auto',
        ),
      ).toBe(false);
    }
  });

  it('もとから自動のマシン、自動以外への変更、録画サーバー自身は対象にしない', () => {
    expect(
      switchesToAutoWithoutDetection(
        { ...remote, decodeSetting: 'auto', decodeDetected: null },
        'auto',
      ),
    ).toBe(false);
    expect(
      switchesToAutoWithoutDetection(
        { ...remote, decodeSetting: 'auto', decodeDetected: null },
        'upstream',
      ),
    ).toBe(false);
    expect(
      switchesToAutoWithoutDetection(
        { kind: 'local', decodeSetting: 'server', decodeDetected: null },
        'auto',
      ),
    ).toBe(false);
  });
});

describe('countScrambledPackets', () => {
  it('表・ヌル・ペイロードなし・TEIを除き、暗号のままのパケットを数える', () => {
    const data = concat(
      packet(0x0000, { scrambled: false }), // PAT
      packet(0x1fff, { scrambled: false }), // ヌル
      packet(0x0100, { scrambled: true }),
      packet(0x0100, { scrambled: true, payload: false }),
      packet(0x0110, { scrambled: false }),
      packet(0x0110, { scrambled: true, tei: true }),
    );
    expect(countScrambledPackets(data)).toEqual({ packets: 2, scrambled: 1 });
  });

  it('先頭が同期していなければ、同期の位置から数える（同期バイトが6つ続くところから）', () => {
    const packets = Array.from({ length: 6 }, () => packet(0x0100, {}));
    const data = concat(new Uint8Array([1, 2, 3]), ...packets);
    expect(countScrambledPackets(data).packets).toBe(6);
  });
});

describe('judgeDecodeFromCount', () => {
  const n = DECODE_PROBE_MIN_PACKETS;
  it('ほぼ暗号なしならupstream、半分以上暗号ならserver、少ない・中間なら判定しない', () => {
    expect(judgeDecodeFromCount({ packets: n, scrambled: Math.floor(n * 0.001) })).toBe('upstream');
    expect(judgeDecodeFromCount({ packets: n, scrambled: Math.floor(n * 0.96) })).toBe('server');
    expect(judgeDecodeFromCount({ packets: n, scrambled: Math.floor(n * 0.2) })).toBeNull();
    expect(judgeDecodeFromCount({ packets: n - 1, scrambled: 0 })).toBeNull();
  });
});

describe('decodePlaces', () => {
  const hosts = [
    { id: 1, kind: 'local' as const, decodeSetting: 'auto' as const, decodeDetected: null },
    {
      id: 2,
      kind: 'mirakc' as const,
      decodeSetting: 'auto' as const,
      decodeDetected: 'upstream' as const,
    },
    {
      id: 3,
      kind: 'mirakurun' as const,
      decodeSetting: 'server' as const,
      decodeDetected: 'upstream' as const,
    },
  ];

  it('このマシンと録画サーバーで復号するマシンはserver、マシン側で復号するマシンはIDに数える', () => {
    expect(
      decodePlaces(hosts, [
        { hostId: 2, band: 'bs_cs', role: 'timeshift' },
        { hostId: 1, band: 'gr', role: 'reserve' },
      ]),
    ).toEqual({ server: true, upstreamHostIds: [2] });
    expect(decodePlaces(hosts, [{ hostId: 3, band: 'gr', role: 'timeshift' }])).toEqual({
      server: true,
      upstreamHostIds: [],
    });
  });

  it('使わないチューナーと、ほかの種類の放送のチューナーは数えない', () => {
    const list = [
      { hostId: 1, band: 'gr' as const, role: 'unused' as const },
      { hostId: 1, band: 'gr' as const, role: 'timeshift' as const },
      { hostId: 2, band: 'bs_cs' as const, role: 'timeshift' as const },
    ];
    expect(decodePlaces(hosts, list)).toEqual({ server: true, upstreamHostIds: [2] });
    expect(decodePlaces(hosts, list, 'BS')).toEqual({ server: false, upstreamHostIds: [2] });
    expect(decodePlaces(hosts, [], 'GR')).toEqual({ server: false, upstreamHostIds: [] });
  });
});

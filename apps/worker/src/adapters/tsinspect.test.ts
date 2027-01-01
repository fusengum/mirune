import { describe, expect, it } from 'vitest';
import { buildTs, patPacket, pmtSection, psiPackets } from '../testing/ts-fixture';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TsInspector, errorsWithin, hasKeyframe, nonVideoStreams } from './tsinspect';

function inspect(data: Buffer, chunkSize = data.length) {
  const inspector = new TsInspector();
  for (let i = 0; i < data.length; i += chunkSize) inspector.push(data.subarray(i, i + chunkSize));
  return inspector.finish();
}

describe('TsInspector', () => {
  const base = { videoPackets: 400, audioPackets: 100, dataPackets: 60 };

  it('PAT・PMTからPIDとstream_type、映像のPIDを読む', () => {
    const result = inspect(buildTs(base));
    expect(result.videoPid).toBe(0x111);
    expect(result.streamTypes.get(0x111)).toBe(0x02);
    expect(result.streamTypes.get(0x112)).toBe(0x0f);
    expect(result.streamTypes.get(0x511)).toBe(0x0d);
    expect(result.programs[0]).toMatchObject({ pmtPid: 0x1000, pcrPid: 0x111 });
    expect(nonVideoStreams(result)).toEqual(['112:f', '116:6', '511:d']);
  });

  it('PIDごとのパケット数を数え、乱れがなければTEIもCCエラーも0', () => {
    const result = inspect(buildTs(base));
    expect(result.packets).toBe(2 + 400 + 100 + 60);
    expect(result.pids.get(0x111)?.packets).toBe(400);
    expect(result.pids.get(0x112)?.packets).toBe(100);
    expect(result.tei).toBe(0);
    expect(result.ccErrors).toBe(0);
    expect(result.syncLosses).toBe(0);
    expect(result.undecodedPusi).toBe(0);
  });

  it('TEIとCCの不連続を数える', () => {
    const result = inspect(buildTs({ ...base, teiAt: [10, 11, 200], videoCcSkipAt: [50, 120] }));
    expect(result.tei).toBe(3);
    expect(result.ccErrors).toBeGreaterThanOrEqual(2);
    expect(result.pids.get(0x111)?.ccErrors).toBeGreaterThanOrEqual(2);
  });

  it('どこで区切って渡しても同じ結果になる（188の倍数でない塊も）', () => {
    const data = buildTs({ ...base, teiAt: [30], videoCcSkipAt: [70] });
    const whole = inspect(data);
    for (const size of [1, 7, 187, 188, 189, 1000, 4097]) {
      const split = inspect(data, size);
      expect(split.packets).toBe(whole.packets);
      expect(split.tei).toBe(whole.tei);
      expect(split.ccErrors).toBe(whole.ccErrors);
      expect(split.videoPid).toBe(whole.videoPid);
    }
  });

  it('映像のPUSIがPESの開始符号でなければ復号漏れとして数える', () => {
    const result = inspect(buildTs({ ...base, scrambledVideo: true }));
    expect(result.undecodedPusi).toBeGreaterThan(0);
  });

  it('復号漏れの割合の分母として、映像と音声のPUSIの総数を数える（データ放送は含めない）', () => {
    const clean = inspect(buildTs(base));
    // 映像400パケット中50個、音声100パケット中13個がPUSI（8パケットに1個）。データのPUSIは数えない
    expect(clean.mediaPusi).toBe(50 + 13);
    expect(clean.undecodedPusi).toBe(0);
    // 映像だけが暗号のまま：音声の分は復号漏れにならない
    const scrambled = inspect(buildTs({ ...base, scrambledVideo: true }));
    expect(scrambled.mediaPusi).toBe(clean.mediaPusi);
    expect(scrambled.undecodedPusi).toBe(50);
  });

  it('PAT・PMTがなければ映像のPIDはnull（壊れた録画）', () => {
    expect(inspect(buildTs({ ...base, withoutPsi: true })).videoPid).toBeNull();
  });

  it('先頭のごみと途中の欠けで同期を見失っても合わせ直す', () => {
    const data = buildTs(base);
    const garbage = Buffer.concat([
      Buffer.from([1, 2, 3, 4, 5]),
      data.subarray(0, 188 * 100),
      Buffer.from([9, 9, 9]),
      data.subarray(188 * 100),
    ]);
    const result = inspect(garbage);
    expect(result.syncLosses).toBeGreaterThanOrEqual(1);
    expect(result.videoPid).toBe(0x111);
    expect(result.pids.get(0x111)?.packets).toBeGreaterThan(300);
  });

  it('速度：50万パケット（約94MB）を1秒以内で数える', () => {
    const data = buildTs({ videoPackets: 400_000, audioPackets: 80_000, dataPackets: 20_000 });
    // 混んだ計算機で1回だけ遅くなっても外れないよう、最短の回で比べる
    let seconds = Infinity;
    for (let run = 0; run < 3; run += 1) {
      const t0 = performance.now();
      const result = inspect(data, 8 * 1024 * 1024);
      seconds = Math.min(seconds, (performance.now() - t0) / 1000);
      expect(result.packets).toBe(500_002);
    }
    expect(seconds).toBeLessThan(1);
  });
});

describe('PSIが複数のパケットにまたがるとき', () => {
  // 放送のPMTはNHK総合section_length 207、日テレ241で、1パケット（183バイト）に収まらない。
  // 42個足すとsection_length 243で、2パケットになる
  const long = { videoPackets: 300, audioPackets: 60, dataPackets: 40, extraStreams: 42 };
  const lastExtra = 0x171 + 41;

  it('PMTが2パケットに分かれていても、ESの一覧を最後まで読む', () => {
    const result = inspect(buildTs(long));
    expect(result.streamTypes.size).toBe(4 + 42);
    expect(result.streamTypes.get(lastExtra)).toBe(0x0d);
    expect(result.streamTypes.get(0x171)).toBe(0x0d);
    expect(result.videoPid).toBe(0x111);
    // 先頭のパケットに収まらない分（PMTの後ろのES）も、映像以外の一覧に入る
    expect(nonVideoStreams(result)).toContain(`${lastExtra.toString(16)}:d`);
    expect(result.packets).toBe(1 + 2 + 400);
  });

  it('どこで区切って渡しても同じ', () => {
    const data = buildTs(long);
    const whole = nonVideoStreams(inspect(data));
    for (const size of [1, 100, 188, 190, 500]) {
      expect(nonVideoStreams(inspect(data, size))).toEqual(whole);
    }
  });

  it('変換前後で同じPMTなら、映像以外の一覧が一致する（切れる位置が変わらない）', () => {
    const before = nonVideoStreams(inspect(buildTs(long)));
    const after = nonVideoStreams(inspect(buildTs({ ...long, videoType: 0x24 })));
    expect(after).toEqual(before);
  });

  it.each(['cc', 'cut'] as const)(
    '続きのパケットのCCが飛ぶ・欠ける（%s）と、途中までの一覧は使わず、次の繰り返しを待つ',
    (breakFirstPmt) => {
      // 繰り返しがなければ、壊れたPMTは読めない。途中までのESを拾わない
      const alone = inspect(buildTs({ ...long, breakFirstPmt }));
      expect(alone.streamTypes.size).toBe(0);
      expect(alone.videoPid).toBeNull();

      // 繰り返しがあれば、次のPMTで全部読める
      const repeated = inspect(buildTs({ ...long, breakFirstPmt, psiEvery: 60 }));
      expect(repeated.streamTypes.size).toBe(4 + 42);
      expect(repeated.streamTypes.get(lastExtra)).toBe(0x0d);
    },
  );

  it('セクションが途中で切れて、ストリームが終わっても落ちない', () => {
    const packets = psiPackets(
      0x1000,
      0,
      pmtSection(0x111, [
        { type: 0x02, pid: 0x111 },
        ...Array.from({ length: 42 }, (_, i) => ({ type: 0x0d, pid: 0x171 + i })),
      ]),
    );
    const result = inspect(Buffer.concat([patPacket(0), packets[0]!]));
    expect(result.streamTypes.size).toBe(0);
  });

  it('pointer_field：次のセクションのPUSIのパケットが、前のセクションの続きから始まる', () => {
    const streamsA = [
      { type: 0x02, pid: 0x111 },
      ...Array.from({ length: 42 }, (_, i) => ({ type: 0x0d, pid: 0x171 + i })),
    ];
    const a = pmtSection(0x111, streamsA);
    const b = pmtSection(0x111, [{ type: 0x0f, pid: 0x700 }]);
    const [first] = psiPackets(0x1000, 0, a);
    // 2つ目：PUSI。pointer_field = Aの残りの長さ。その後ろにBが続く
    const tail = Buffer.from(a).subarray(183);
    const second = Buffer.alloc(188, 0xff);
    second[0] = 0x47;
    second[1] = 0x40 | 0x10;
    second[2] = 0x00;
    second[3] = 0x10 | 1;
    second[4] = tail.length;
    tail.copy(second, 5);
    Buffer.from(b).copy(second, 5 + tail.length);

    const result = inspect(Buffer.concat([patPacket(0), first!, second]));
    expect(result.streamTypes.get(0x171 + 41)).toBe(0x0d);
    expect(result.streamTypes.get(0x111)).toBe(0x02);
    expect(result.streamTypes.get(0x700)).toBe(0x0f);
  });

  it('PATも複数のパケットにまたがれる（番組が多いPAT）', () => {
    // 番組50個のPAT：section_length = 5 + 4 × 50 + 4 = 209
    const programs = Array.from({ length: 50 }, (_, i) => [
      0x00,
      i + 1,
      0xe0 | ((0x1000 + i) >> 8),
      (0x1000 + i) & 0xff,
    ]).flat();
    const length = 5 + programs.length + 4;
    const section = [
      0x00,
      0xb0 | (length >> 8),
      length & 0xff,
      0,
      1,
      0xc1,
      0,
      0,
      ...programs,
      0,
      0,
      0,
      0,
    ];
    const result = inspect(Buffer.concat(psiPackets(0, 0, section)));
    expect(result.programs).toHaveLength(50);
    expect(result.programs[49]?.pmtPid).toBe(0x1000 + 49);
  });
});

describe('乱れが起きた時刻（PCRの時計）', () => {
  const VIDEO = 0x111;
  const HZ = 90_000;

  /** PCRを持つ映像のパケット（適応フィールドにPCR、続けて詰め物の本体） */
  function pcrPacket(cc: number, pcr: number): Buffer {
    const b = Buffer.alloc(188, 0xff);
    b[0] = 0x47;
    b[1] = (VIDEO >> 8) & 0x1f;
    b[2] = VIDEO & 0xff;
    b[3] = 0x30 | (cc & 0x0f);
    b[4] = 7; // 適応フィールドの長さ
    b[5] = 0x10; // PCRあり
    b[6] = Math.floor(pcr / 2 ** 25) & 0xff;
    b[7] = Math.floor(pcr / 2 ** 17) & 0xff;
    b[8] = Math.floor(pcr / 2 ** 9) & 0xff;
    b[9] = Math.floor(pcr / 2) & 0xff;
    b[10] = ((pcr & 1) << 7) | 0x7e;
    b[11] = 0;
    return b;
  }

  function plainPacket(cc: number, tei = false): Buffer {
    const b = Buffer.alloc(188, 0xff);
    b[0] = 0x47;
    b[1] = ((tei ? 0x80 : 0) | ((VIDEO >> 8) & 0x1f)) & 0xff;
    b[2] = VIDEO & 0xff;
    b[3] = 0x10 | (cc & 0x0f);
    return b;
  }

  /** seconds秒ぶん。毎秒4パケット（先頭がPCR）。teiAtの秒にはTEIのパケットを2つ足す */
  function stream(options: { startPcr?: number; seconds: number; teiAt?: number[] }): Buffer {
    const packets: Buffer[] = [
      patPacket(0),
      ...psiPackets(0x1000, 0, pmtSection(VIDEO, [{ type: 0x02, pid: VIDEO }])),
    ];
    let cc = 0;
    for (let sec = 0; sec < options.seconds; sec += 1) {
      const pcr = ((options.startPcr ?? 0) + sec * HZ) % 2 ** 33;
      packets.push(pcrPacket(cc++, pcr));
      for (let i = 0; i < 3; i += 1) packets.push(plainPacket(cc++));
      if (options.teiAt?.includes(sec) === true) {
        packets.push(plainPacket(cc, true), plainPacket(cc, true));
      }
    }
    return Buffer.concat(packets);
  }

  it('乱れを、最初のPCRからの経過秒ごとに数える', () => {
    const result = inspect(stream({ seconds: 60, teiAt: [5, 50] }));
    expect(result.tei).toBe(4);
    expect(errorsWithin(result, 0, 60)).toEqual({ tei: 4, ccErrors: 0 });
    expect(errorsWithin(result, 0, 10)).toEqual({ tei: 2, ccErrors: 0 });
    expect(errorsWithin(result, 10, 40)).toEqual({ tei: 0, ccErrors: 0 });
    expect(errorsWithin(result, 40, 100)).toEqual({ tei: 2, ccErrors: 0 });
    // 範囲が全体の外なら0件（負の始まりでもよい）
    expect(errorsWithin(result, -100, -1)).toEqual({ tei: 0, ccErrors: 0 });
    expect(errorsWithin(result, 100, 200)).toEqual({ tei: 0, ccErrors: 0 });
  });

  it('PCRが33ビットで一周しても、時刻が進み続ける', () => {
    const result = inspect(stream({ startPcr: 2 ** 33 - 30 * HZ, seconds: 60, teiAt: [45] }));
    expect(errorsWithin(result, 40, 50)).toEqual({ tei: 2, ccErrors: 0 });
    expect(errorsWithin(result, 0, 40)).toEqual({ tei: 0, ccErrors: 0 });
  });

  it('どこで区切って渡しても同じ', () => {
    const data = stream({ seconds: 30, teiAt: [3, 20] });
    for (const size of [1, 187, 188, 1000]) {
      expect(errorsWithin(inspect(data, size), 0, 10)).toEqual({ tei: 2, ccErrors: 0 });
    }
  });

  it('PCRが読めなければ時刻は分からない（null）', () => {
    const result = inspect(buildTs({ videoPackets: 100, audioPackets: 20, teiAt: [10] }));
    expect(result.tei).toBe(1);
    expect(result.errorTimeline).toBeNull();
    expect(errorsWithin(result, 0, 1000)).toBeNull();
  });
});

describe('解像度の変化とキーフレーム（MPEG-2のシーケンスヘッダ）', () => {
  const base = { videoPackets: 400, audioPackets: 100, dataPackets: 60 };
  /** 映像のn番目のパケットの、ファイルの先頭からのバイト位置 */
  const videoOffset = (data: Buffer, n: number): number => {
    let seen = 0;
    for (let off = 0; off + 188 <= data.length; off += 188) {
      if ((((data[off + 1] ?? 0) & 0x1f) << 8) + (data[off + 2] ?? 0) !== 0x111) continue;
      if (seen === n) return off;
      seen += 1;
    }
    throw new Error('映像のパケットが足りない');
  };
  const sequences = [
    { at: 0, width: 1440, height: 1080, picture: 1 as const },
    { at: 80, width: 720, height: 480, picture: 1 as const },
    { at: 160, width: 720, height: 480, picture: 1 as const },
    { at: 240, width: 1440, height: 1080, picture: 1 as const },
  ];

  it('縦横のどちらかが変わった位置（新しい解像度の最初のシーケンスヘッダのパケット）を見つける', () => {
    const data = buildTs({ ...base, sequences });
    const result = inspect(data);
    expect(result.initialResolution).toEqual({
      pid: 0x111,
      width: 1440,
      height: 1080,
      dar: '16:9',
    });
    expect(result.resolutionChanges).toEqual([
      {
        pid: 0x111,
        closePids: [],
        width: 720,
        height: 480,
        dar: '16:9',
        byteOffset: videoOffset(data, 80),
      },
      {
        pid: 0x111,
        closePids: [],
        width: 1440,
        height: 1080,
        dar: '16:9',
        byteOffset: videoOffset(data, 240),
      },
    ]);
  });

  it('縦だけ、横だけの変化も見つける。変わらない繰り返しは変化にしない', () => {
    const data = buildTs({
      ...base,
      sequences: [
        { at: 0, width: 1920, height: 1080 },
        { at: 40, width: 1920, height: 1080 },
        { at: 80, width: 1440, height: 1080 },
        { at: 120, width: 1440, height: 540 },
      ],
    });
    expect(inspect(data).resolutionChanges.map((c) => [c.width, c.height])).toEqual([
      [1440, 1080],
      [1440, 540],
    ]);
  });

  it('PMTが映像のPIDを差し替えたら、PMTのパケットの位置を区切りにし、形式は新しいPIDの最初のシーケンスヘッダで決める', () => {
    const data = buildTs({
      ...base,
      psiEvery: 50,
      pidSwitch: { atMedia: 360, videoPid: 0x211, audioPid: 0x212 },
      sequences: [
        { at: 0, width: 1440, height: 1080 },
        { at: 248, width: 720, height: 480, aspect: 2 },
      ],
    });
    const result = inspect(data);
    expect(result.initialResolution).toEqual({
      pid: 0x111,
      width: 1440,
      height: 1080,
      dar: '16:9',
    });
    expect(result.resolutionChanges).toHaveLength(1);
    const change = result.resolutionChanges[0];
    expect(change).toMatchObject({ pid: 0x211, width: 720, height: 480, dar: '4:3' });
    // 前のPMTにあって新しいPMTにないPES系のPID（映像・音声。字幕・データは差し替えていない）
    expect([...(change?.closePids ?? [])].sort()).toEqual([0x111, 0x112]);
    // 区切りはPMTのパケット（PID 0x1000）の先頭
    const at = change?.byteOffset ?? 0;
    expect((((data[at + 1] ?? 0) & 0x1f) << 8) + (data[at + 2] ?? 0)).toBe(0x1000);
    expect(data[at + 5]).toBe(0x02);
    // どこで区切って渡しても同じ
    for (const size of [1, 187, 4097]) {
      expect(inspect(data, size).resolutionChanges).toEqual(result.resolutionChanges);
    }
  });

  it('同じPIDのままのPMTの繰り返しは、区切りにしない', () => {
    const result = inspect(
      buildTs({ ...base, psiEvery: 30, sequences: [{ at: 0, width: 1440, height: 1080 }] }),
    );
    expect(result.resolutionChanges).toEqual([]);
  });

  it('縦横比（aspect_ratio_information）も読み、解像度が同じで縦横比だけが変わる位置も変化にする', () => {
    const data = buildTs({
      ...base,
      sequences: [
        { at: 0, width: 720, height: 480, aspect: 3 },
        { at: 80, width: 720, height: 480, aspect: 2 },
        { at: 160, width: 720, height: 480, aspect: 2 },
        { at: 240, width: 720, height: 480, aspect: 3 },
      ],
    });
    const result = inspect(data);
    expect(result.initialResolution).toEqual({ pid: 0x111, width: 720, height: 480, dar: '16:9' });
    expect(result.resolutionChanges.map((c) => c.dar)).toEqual(['4:3', '16:9']);
  });

  it('どこで区切って渡しても同じ位置になる（188の倍数でない塊も）', () => {
    const data = buildTs({ ...base, sequences });
    const whole = inspect(data).resolutionChanges;
    for (const size of [1, 7, 187, 189, 1000, 4097]) {
      expect(inspect(data, size).resolutionChanges).toEqual(whole);
    }
  });

  it('解像度が変わらない録画・シーケンスヘッダのない録画は、変化なし', () => {
    const same = inspect(
      buildTs({
        ...base,
        sequences: [
          { at: 0, width: 1440, height: 1080 },
          { at: 80, width: 1440, height: 1080 },
        ],
      }),
    );
    expect(same.resolutionChanges).toEqual([]);
    expect(same.initialResolution).toEqual({ pid: 0x111, width: 1440, height: 1080, dar: '16:9' });
    const none = inspect(buildTs(base));
    expect(none.initialResolution).toBeNull();
    expect(none.resolutionChanges).toEqual([]);
  });

  it('壊れたヘッダ（放送の範囲の外の値）は読まない。HEVCの映像も読まない', () => {
    const broken = inspect(
      buildTs({
        ...base,
        sequences: [
          { at: 0, width: 1440, height: 1080 },
          { at: 80, width: 4000, height: 3 },
        ],
      }),
    );
    expect(broken.resolutionChanges).toEqual([]);
    const hevc = inspect(
      buildTs({
        ...base,
        videoType: 0x24,
        sequences: [
          { at: 0, width: 1440, height: 1080 },
          { at: 80, width: 720, height: 480 },
        ],
      }),
    );
    expect(hevc.initialResolution).toBeNull();
  });

  describe('hasKeyframe', () => {
    const withFile = async (data: Buffer, body: (path: string) => Promise<void>) => {
      const dir = await mkdtemp(join(tmpdir(), 'mirune-tsinspect-'));
      try {
        const path = join(dir, 'x.ts');
        await writeFile(path, data);
        await body(path);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    };

    it('区間にIピクチャがあればtrue、P・Bだけ・ピクチャがなければfalse', async () => {
      const data = buildTs({
        ...base,
        sequences: [
          { at: 0, width: 1440, height: 1080, picture: 2 },
          { at: 80, width: 720, height: 480, picture: 1 },
          { at: 160, width: 720, height: 480 },
        ],
      });
      const cut = videoOffset(data, 80);
      const cut2 = videoOffset(data, 160);
      await withFile(data, async (path) => {
        expect(await hasKeyframe(path, 0, cut, 0x111)).toBe(false);
        expect(await hasKeyframe(path, cut, cut2, 0x111)).toBe(true);
        expect(await hasKeyframe(path, cut2, data.length, 0x111)).toBe(false);
        expect(await hasKeyframe(path, 0, 0, 0x111)).toBe(false);
      });
    });
  });
});

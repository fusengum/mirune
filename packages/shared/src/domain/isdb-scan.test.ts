import { describe, expect, it } from 'vitest';
import {
  countTvServices,
  isdbModelLabel,
  parseIsdbResult,
  parseTunerList,
  physicalChannelOf,
  servicesFromIsdbScan,
} from './isdb-scan';

// PT3（DVB版ドライバー）で `COLUMNS=500 NO_COLOR=1 TERM=dumb isdb-scanner --list-tuners` の出力（衛星の行は末尾に空白が残る）
const DVB = `==== ISDBScanner version 1.3.3 ====
Available ISDB-T tuners:
  [V4L-DVB] Earthsoft PT3 (Terrestrial) #1 (/dev/dvb/adapter1/frontend0) (Busy)
  [V4L-DVB] Earthsoft PT3 (Terrestrial) #2 (/dev/dvb/adapter3/frontend0) (Busy)
========
Available ISDB-S tuners:
  [V4L-DVB] Earthsoft PT3 (Satellite) #1 (/dev/dvb/adapter0/frontend0) 
  [V4L-DVB] Earthsoft PT3 (Satellite) #2 (/dev/dvb/adapter2/frontend0) 
========
Available ISDB-T/ISDB-S multi tuners:
========
`;

describe('parseTunerList', () => {
  it('--list-tunersの出力：機種名・放送・デバイス・使用中を読む', () => {
    expect(parseTunerList(DVB)).toEqual([
      {
        driver: 'dvb',
        model: 'Earthsoft PT3 (Terrestrial)',
        band: 'gr',
        device: '/dev/dvb/adapter1/frontend0',
        busy: true,
      },
      {
        driver: 'dvb',
        model: 'Earthsoft PT3 (Terrestrial)',
        band: 'gr',
        device: '/dev/dvb/adapter3/frontend0',
        busy: true,
      },
      {
        driver: 'dvb',
        model: 'Earthsoft PT3 (Satellite)',
        band: 'bs_cs',
        device: '/dev/dvb/adapter0/frontend0',
        busy: false,
      },
      {
        driver: 'dvb',
        model: 'Earthsoft PT3 (Satellite)',
        band: 'bs_cs',
        device: '/dev/dvb/adapter2/frontend0',
        busy: false,
      },
    ]);
  });

  it('専用ドライバー（Chardev）と共用チューナー。機種名の括弧と#番号を落とす', () => {
    const text = `Available ISDB-T tuners:
========
Available ISDB-S tuners:
========
Available ISDB-T/ISDB-S multi tuners:
  [Chardev] PLEX PX-MLT8PE #3 (/dev/pxmlt8video2) 
  [Chardev] PLEX PX-M1UR #1 (/dev/pxm1urvideo0) (Busy)
========
`;
    expect(parseTunerList(text)).toEqual([
      {
        driver: 'chardev',
        model: 'PLEX PX-MLT8PE',
        band: 'any',
        device: '/dev/pxmlt8video2',
        busy: false,
      },
      {
        driver: 'chardev',
        model: 'PLEX PX-M1UR',
        band: 'any',
        device: '/dev/pxm1urvideo0',
        busy: true,
      },
    ]);
  });

  it('見出しがあって1本もなければ空の一覧（見つからない）。見出しがなければnull（確認できない）', () => {
    expect(
      parseTunerList(
        'Available ISDB-T tuners:\n========\nAvailable ISDB-S tuners:\n========\nAvailable ISDB-T/ISDB-S multi tuners:\n========\n',
      ),
    ).toEqual([]);
    expect(parseTunerList('Traceback (most recent call last):\n')).toBeNull();
    expect(parseTunerList('')).toBeNull();
  });

  it('デバイスのパスが決まった形でない行は飛ばす（受信コマンドに入れられない）', () => {
    const text = `Available ISDB-T tuners:
  [Chardev] X #1 (/dev/../etc/shadow) 
  [Chardev] Y #1 (/tmp/pt3video0) 
  [Chardev] Z #1 (/dev/pt3video0) 
`;
    expect(parseTunerList(text)?.map((t) => t.device)).toEqual(['/dev/pt3video0']);
  });
});

describe('parseIsdbResult', () => {
  it('スキャンの結果は局の数を持ち、一覧の結果は持たない', () => {
    expect(
      parseIsdbResult(
        'id=abc-1\nat=1790000000\nmode=scan\nstatus=done\nby=installer\ngr=9\nbs=33\ncs=0\n',
      ),
    ).toEqual({
      id: 'abc-1',
      at: 1790000000,
      mode: 'scan',
      status: 'done',
      by: 'installer',
      counts: { gr: 9, bs: 33, cs: 0 },
    });
    expect(parseIsdbResult('id=x\nat=1\nmode=list\nstatus=done\nby=web\n')?.counts).toBeNull();
    expect(parseIsdbResult('id=x\nat=1\nmode=scan\nstatus=failed\nby=web\n')?.counts).toBeNull();
  });

  it('読めなければnull', () => {
    expect(parseIsdbResult('')).toBeNull();
    expect(parseIsdbResult('id=x\nat=1\nmode=other\nstatus=done\n')).toBeNull();
    expect(parseIsdbResult('id=x\nat=1\nmode=scan\nstatus=weird\n')).toBeNull();
  });
});

// ISDBScannerのChannels.json（constants.pyのTransportStreamInfo・ServiceInfoのmodel_dump）の形。知らない欄は読み捨てる
const ts = (extra: object) => ({
  transport_stream_id: 1,
  network_name: 'テスト',
  satellite_frequency: null,
  satellite_transponder: null,
  satellite_slot_number: null,
  broadcast_type: 'Terrestrial',
  ...extra,
});
const svc = (service_id: number, service_type: number, service_name: string, is_free = true) => ({
  channel_number: '011',
  service_id,
  service_type,
  service_name,
  is_free,
  is_oneseg: false,
});
const CHANNELS = {
  Terrestrial: [
    ts({
      physical_channel: 'T27',
      network_id: 32736,
      remote_control_key_id: 1,
      services: [
        svc(1024, 1, 'テスト総合１'),
        svc(1025, 1, 'テスト総合２'),
        svc(1031, 192, 'データ'),
      ],
    }),
  ],
  BS: [
    ts({
      physical_channel: 'BS15/TS0',
      network_id: 4,
      remote_control_key_id: null,
      services: [svc(101, 1, 'ＢＳテスト')],
    }),
    // 同じ局が別の電波にも出る（BSの中継）
    ts({
      physical_channel: 'BS01/TS1',
      network_id: 4,
      remote_control_key_id: null,
      services: [svc(101, 1, 'ＢＳテスト'), svc(191, 1, '有料', false)],
    }),
  ],
  CS: [
    ts({
      physical_channel: 'ND02',
      network_id: 6,
      remote_control_key_id: null,
      services: [svc(55, 1, 'ＣＳテスト')],
    }),
  ],
};

describe('servicesFromIsdbScan', () => {
  it('局の表の形にする：サービスID、物理チャンネルの書き方、リモコンキー', () => {
    const services = servicesFromIsdbScan(CHANNELS);
    expect(services.map((s) => [s.id, s.channel])).toEqual([
      [3273601024, { type: 'GR', channel: '27' }],
      [3273601025, { type: 'GR', channel: '27' }],
      [3273601031, { type: 'GR', channel: '27' }],
      [400101, { type: 'BS', channel: 'BS15_0' }],
      [400191, { type: 'BS', channel: 'BS01_1' }],
      [600055, { type: 'CS', channel: 'CS2' }],
    ]);
    expect(services[0]).toMatchObject({
      networkId: 32736,
      serviceId: 1024,
      name: 'テスト総合１',
      type: 1,
      remoteControlKeyId: 1,
    });
    expect(services[3]?.remoteControlKeyId).toBeUndefined();
  });

  it('テレビの局（種類1）だけを数える。ない放送は空とみなす。形が違えば例外', () => {
    expect(countTvServices(servicesFromIsdbScan(CHANNELS))).toEqual({ GR: 2, BS: 2, CS: 1 });
    expect(servicesFromIsdbScan({ Terrestrial: [] })).toEqual([]);
    expect(() => servicesFromIsdbScan({ Terrestrial: [{ network_id: 'x' }] })).toThrow();
    expect(() => servicesFromIsdbScan(null)).toThrow();
  });

  it('物理チャンネルの書き方（ISDBScannerのphysical_channel_recpt1と同じ）', () => {
    expect(physicalChannelOf('GR', 'T13')).toBe('13');
    expect(physicalChannelOf('BS', 'BS23/TS3')).toBe('BS23_3');
    expect(physicalChannelOf('CS', 'ND04')).toBe('CS4');
    expect(physicalChannelOf('CS', 'ND10')).toBe('CS10');
  });
});

describe('isdbModelLabel', () => {
  it('ベンダーの名前と放送の括弧を除く', () => {
    expect(isdbModelLabel('Earthsoft PT3 (Terrestrial)')).toBe('PT3');
    expect(isdbModelLabel('Earthsoft PT3 (Satellite)')).toBe('PT3');
    expect(isdbModelLabel('PLEX PX-MLT8PE')).toBe('PX-MLT8PE');
    expect(isdbModelLabel('PLEX PX-W3U4 / PX-Q3U4 (Terrestrial)')).toBe('PX-W3U4 / PX-Q3U4');
    expect(isdbModelLabel('Earthsoft PT1 / PT2 (Satellite)')).toBe('PT1 / PT2');
    expect(isdbModelLabel('Unknown Tuner')).toBe('Unknown Tuner');
  });
});

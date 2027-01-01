import { describe, expect, it } from 'vitest';
import {
  bsMainServiceId,
  channelNumberLabel,
  distinctChannelNames,
  terrestrialChannelNumber,
} from './channel-number';

describe('terrestrialChannelNumber', () => {
  it('テレビ朝日（キー5）：1064 → 051、1065 → 052、1066 → 053', () => {
    expect(terrestrialChannelNumber(5, 1064)).toEqual({ label: '051', isSub: false });
    expect(terrestrialChannelNumber(5, 1065)).toEqual({ label: '052', isSub: true });
    expect(terrestrialChannelNumber(5, 1066)).toEqual({ label: '053', isSub: true });
  });

  it('フジテレビ（キー8）：1056 → 081、1057 → 082、1058 → 083', () => {
    expect(terrestrialChannelNumber(8, 1056)?.label).toBe('081');
    expect(terrestrialChannelNumber(8, 1057)?.label).toBe('082');
    expect(terrestrialChannelNumber(8, 1058)?.label).toBe('083');
  });

  it('テレ玉（キー3）：29752 → 031、29753 → 032', () => {
    expect(terrestrialChannelNumber(3, 29752)).toEqual({ label: '031', isSub: false });
    expect(terrestrialChannelNumber(3, 29753)).toEqual({ label: '032', isSub: true });
  });

  it('NHK総合（キー1）：1024 → 011、日テレ（キー4）：1040 → 041', () => {
    expect(terrestrialChannelNumber(1, 1024)?.label).toBe('011');
    expect(terrestrialChannelNumber(4, 1040)?.label).toBe('041');
  });

  it('キー10〜12は3桁のまま（101、111、121）', () => {
    expect(terrestrialChannelNumber(10, 1024)?.label).toBe('101');
    expect(terrestrialChannelNumber(12, 1040)?.label).toBe('121');
  });

  it('service_idの下位3ビットだけを見る（8の倍数のservice_idは主チャンネル）', () => {
    expect(terrestrialChannelNumber(5, 1072)?.isSub).toBe(false);
    expect(terrestrialChannelNumber(5, 1079)).toEqual({ label: '058', isSub: true });
  });

  it('キーが分からない、地デジの範囲の外ならnull', () => {
    expect(terrestrialChannelNumber(null, 1064)).toBeNull();
    expect(terrestrialChannelNumber(undefined, 1064)).toBeNull();
    expect(terrestrialChannelNumber(0, 1064)).toBeNull();
    expect(terrestrialChannelNumber(13, 1064)).toBeNull();
    expect(terrestrialChannelNumber(5.5, 1064)).toBeNull();
  });
});

describe('bsMainServiceId', () => {
  it('末尾が2・3のBSの局は、末尾が1の局を主チャンネルとする', () => {
    expect(bsMainServiceId(102)).toBe(101);
    expect(bsMainServiceId(142)).toBe(141);
    expect(bsMainServiceId(143)).toBe(141);
    expect(bsMainServiceId(232)).toBe(231);
  });

  it('末尾が2・3でなければnull（主チャンネルと、ほかの番号の局）', () => {
    expect(bsMainServiceId(141)).toBeNull();
    expect(bsMainServiceId(200)).toBeNull();
    expect(bsMainServiceId(236)).toBeNull();
  });
});

describe('channelNumberLabel（画面に出す3桁の番号）', () => {
  it('地デジはリモコンキーから、BS・CSはservice_idそのもの', () => {
    expect(channelNumberLabel('GR', 5, 1064)).toBe('051');
    expect(channelNumberLabel('GR', null, 1064)).toBeNull();
    expect(channelNumberLabel('BS', null, 101)).toBe('101');
    expect(channelNumberLabel('BS', null, 142)).toBe('142');
    expect(channelNumberLabel('CS', null, 55)).toBe('055');
  });

  it('3桁に収まらない番号はnull', () => {
    expect(channelNumberLabel('BS', null, 1024)).toBeNull();
    expect(channelNumberLabel('CS', null, 0)).toBeNull();
  });
});

describe('distinctChannelNames（同じ名前の局の見分け）', () => {
  it('同じ名前が並ぶときのみ番号を添える。番号がなければ名前のまま', () => {
    const names = distinctChannelNames(
      [
        { id: 1, name: 'NHK BS', no: '101' },
        { id: 2, name: 'NHK BS', no: '102' },
        { id: 3, name: 'BS朝日', no: '151' },
        { id: 4, name: 'テレビ朝日', no: null },
        { id: 5, name: 'テレビ朝日', no: null },
      ],
      (c) => c.no,
    );
    expect([...names.values()]).toEqual([
      'NHK BS（101）',
      'NHK BS（102）',
      'BS朝日',
      'テレビ朝日',
      'テレビ朝日',
    ]);
  });
});

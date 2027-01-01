import { describe, expect, it } from 'vitest';
import { availableEncoders, selectEncoder } from './select';

const none = {
  tsreplace: null,
  ffmpeg: null,
  nvencc: null,
  qsvencc: null,
  vceencc: null,
  renderNode: null,
};
const all = {
  tsreplace: '/t',
  ffmpeg: '/f',
  nvencc: '/n',
  qsvencc: '/q',
  vceencc: '/v',
  renderNode: '/dev/dri/renderD128',
};

describe('availableEncoders', () => {
  it('NVENCはtsreplaceとnvencc、ソフトウェアはtsreplaceとffmpegで使える', () => {
    expect(availableEncoders({ ...none, tsreplace: '/t', nvencc: '/n' })).toEqual(['nvenc']);
    expect(availableEncoders({ ...none, tsreplace: '/t', ffmpeg: '/f' })).toEqual(['software']);
    expect(availableEncoders({ ...all })).toEqual(['nvenc', 'qsv', 'amf', 'software']);
    expect(availableEncoders({ ...none, ffmpeg: '/f', nvencc: '/n' })).toEqual([]);
  });

  it('QSVとAMDは、tsreplaceと道具とレンダーノードがそろったときに使える', () => {
    const gpu = { ...none, tsreplace: '/t', renderNode: '/dev/dri/renderD128' };
    expect(availableEncoders({ ...gpu, qsvencc: '/q' })).toEqual(['qsv']);
    expect(availableEncoders({ ...gpu, vceencc: '/v' })).toEqual(['amf']);
    expect(availableEncoders({ ...gpu })).toEqual([]);
  });

  it('レンダーノードがなければ、道具があってもQSVとAMDは使えない', () => {
    expect(availableEncoders({ ...none, tsreplace: '/t', qsvencc: '/q', vceencc: '/v' })).toEqual(
      [],
    );
  });
});

describe('selectEncoder', () => {
  it('自動：NVENC、QSV、AMDの順で、使えるもの', () => {
    expect(selectEncoder('auto', ['software', 'nvenc'])).toEqual({ ok: true, encoder: 'nvenc' });
    expect(selectEncoder('auto', ['amf', 'qsv'])).toEqual({ ok: true, encoder: 'qsv' });
    expect(selectEncoder('auto', ['amf'])).toEqual({ ok: true, encoder: 'amf' });
  });

  it('自動：使えるハードウェアがなければ、ソフトウェアがあっても始めない', () => {
    expect(selectEncoder('auto', ['software'])).toEqual({ ok: false, reason: 'no-hardware' });
    expect(selectEncoder('auto', [])).toEqual({ ok: false, reason: 'no-hardware' });
  });

  it('名前で選んだとき：使えればそれ、使えなければ理由つきで断る', () => {
    expect(selectEncoder('software', ['software'])).toEqual({ ok: true, encoder: 'software' });
    expect(selectEncoder('nvenc', ['software'])).toEqual({ ok: false, reason: 'unavailable' });
    expect(selectEncoder('qsv', ['nvenc'])).toEqual({ ok: false, reason: 'unavailable' });
  });
});

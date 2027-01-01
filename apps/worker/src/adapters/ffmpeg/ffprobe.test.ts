import { describe, expect, it } from 'vitest';
import { hasCaptionStream, parseProbe } from './ffprobe';

const probe = (streams: object[]) => parseProbe({ streams, format: { duration: '10' } });

describe('hasCaptionStream', () => {
  it('arib_captionの流れがあればtrue', () => {
    expect(
      hasCaptionStream(
        probe([
          { index: 0, id: '0x111', codec_type: 'video', codec_name: 'hevc' },
          { index: 3, id: '0x116', codec_type: 'subtitle', codec_name: 'arib_caption' },
        ]),
      ),
    ).toBe(true);
  });

  it('種類が字幕の流れでもtrue', () => {
    expect(
      hasCaptionStream(probe([{ index: 1, codec_type: 'subtitle', codec_name: 'other' }])),
    ).toBe(true);
  });

  it('映像と音声だけならfalse', () => {
    expect(
      hasCaptionStream(
        probe([
          { index: 0, codec_type: 'video', codec_name: 'hevc' },
          { index: 1, codec_type: 'audio', codec_name: 'aac' },
        ]),
      ),
    ).toBe(false);
  });
});

describe('parseProbeのフレームレート', () => {
  it('映像のフレームレートを分数のまま残す（平均を先に、なければr_frame_rate）', () => {
    const p = probe([
      {
        index: 0,
        codec_type: 'video',
        codec_name: 'mpeg2video',
        avg_frame_rate: '30000/1001',
        r_frame_rate: '30000/1001',
      },
    ]);
    expect(p.video?.frameRate).toBe('30000/1001');
    expect(p.video?.fps).toBeCloseTo(29.97, 2);
    expect(
      probe([{ index: 0, codec_type: 'video', avg_frame_rate: '0/0', r_frame_rate: '60000/1001' }])
        .video?.frameRate,
    ).toBe('60000/1001');
  });

  it('読めないフレームレートはnull', () => {
    expect(
      probe([{ index: 0, codec_type: 'video', avg_frame_rate: '0/0', r_frame_rate: '0/0' }]).video
        ?.frameRate,
    ).toBeNull();
  });
});

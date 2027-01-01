import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isHlsFileName, sectionsMetaPath } from '@mirune/shared/playback';
import { hlsInvocation } from './hls';
import { countSegments, mergePlaylists, readSections } from './sections';

const section = (startByte: number, endByte: number, startSec: number, durationSec: number) => ({
  startByte,
  endByte,
  startSec,
  durationSec,
  width: 1440,
  height: 1080,
  dar: '16:9' as const,
});

describe('readSections', () => {
  const withMedia = async (
    meta: unknown,
    body: (media: string) => Promise<void>,
    size = 3760,
  ): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), 'mirune-sections-'));
    try {
      const media = join(dir, 'x.ts');
      await writeFile(media, Buffer.alloc(size));
      if (meta !== undefined) await writeFile(sectionsMetaPath(media), JSON.stringify(meta));
      await body(media);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  const two = { sections: [section(0, 1880, 0, 60), section(1880, 3760, 60, 30)] };

  it('実体の隣の一覧を読む', async () => {
    await withMedia(two, async (media) => {
      expect(await readSections(media)).toEqual(two.sections);
    });
  });

  it('一覧がない・ファイルの大きさと合わない・区間が2つ未満・壊れているときはnull', async () => {
    await withMedia(undefined, async (media) => {
      expect(await readSections(media)).toBeNull();
    });
    await withMedia(
      two,
      async (media) => {
        expect(await readSections(media)).toBeNull();
      },
      3000,
    );
    await withMedia({ sections: [section(0, 3760, 0, 90)] }, async (media) => {
      expect(await readSections(media)).toBeNull();
    });
    await withMedia({ nope: 1 }, async (media) => {
      expect(await readSections(media)).toBeNull();
    });
  });
});

describe('プレイリストのつなぎ', () => {
  const header = (target: number) =>
    `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:${target}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-MAP:URI="init.mp4"\n`;
  const first = `${header(3)}#EXTINF:3.0,\nseg_00000.m4s\n#EXTINF:2.0,\nseg_00001.m4s\n`;
  const second = `${header(4)}#EXTINF:4.0,\nseg_00002.m4s\n#EXT-X-ENDLIST\n`;

  it('セグメントの数を数える', () => {
    expect(countSegments(first)).toBe(2);
    expect(countSegments(second)).toBe(1);
  });

  it('区間の境にDISCONTINUITYと区間ごとのMAPを入れ、TARGETDURATIONは最大にする。最後だけENDLIST', () => {
    const merged = mergePlaylists(first, [{ init: 'init_1.mp4', playlist: second }], true);
    expect(merged).toBe(
      `${header(4)}#EXTINF:3.0,\nseg_00000.m4s\n#EXTINF:2.0,\nseg_00001.m4s\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="init_1.mp4"\n#EXTINF:4.0,\nseg_00002.m4s\n#EXT-X-ENDLIST\n`,
    );
    expect(mergePlaylists(first, [], false)).not.toContain('ENDLIST');
  });
});

describe('区間ごとのffmpeg', () => {
  const base = { ffmpeg: 'ffmpeg', input: '/a/b.ts', outDir: '/o' };
  const args = (index: number, last: boolean, seekSec = 0) =>
    hlsInvocation({
      ...base,
      seekSec,
      section: { index, last, startNumber: 7, startByte: 1880, endByte: 3760 },
    }).args;

  it('入力は区間のバイト範囲（subfile）。区間の中の位置は、区間の頭からの-ss。-tは付けない', () => {
    const second = args(1, false, 10);
    expect(second.join(' ')).toContain(
      '-ss 10.000 -noaccurate_seek -merge_pmt_versions 1 -i subfile,,start,1880,end,3760,,:/a/b.ts',
    );
    expect(second).not.toContain('-t');
    expect(args(1, false)).not.toContain('-ss');
  });

  it('断片の番号、2つ目以降の区間のファイル名、終わりの印', () => {
    const second = args(1, false);
    expect(second).toContain('independent_segments+temp_file+omit_endlist');
    expect(second.join(' ')).toContain('-hls_fmp4_init_filename init_1.mp4');
    expect(second.join(' ')).toContain('-start_number 7');
    expect(second.at(-1)).toBe('part_1.m3u8');
    expect(second).not.toContain('-master_pl_name');
    expect(args(2, true)).toContain('independent_segments+temp_file');
  });

  it('最初の区間は、index.m3u8・master.m3u8・init.mp4を書く', () => {
    const first = args(0, false);
    expect(first.at(-1)).toBe('index.m3u8');
    expect(first).toContain('-master_pl_name');
    expect(first.join(' ')).toContain('-hls_fmp4_init_filename init.mp4');
  });

  it('音声はPIDでなく順番で選ぶ（区間2の音声は別のPIDなので、PID指定の?付きだと黙って外れる）', () => {
    const second = hlsInvocation({
      ...base,
      audio: { index: 0 },
      section: { index: 1, last: true, startNumber: 0, startByte: 0, endByte: 188 },
    }).args;
    expect(second.join(' ')).toContain('-map 0:a:0?');
    expect(second.join(' ')).not.toContain('0:i:');
  });

  it('区間のinitのファイル名は配ってよいファイル名', () => {
    expect(isHlsFileName('init_1.mp4')).toBe(true);
    expect(isHlsFileName('init_x.mp4')).toBe(false);
  });
});

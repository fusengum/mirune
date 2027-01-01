import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { describePlaylist, serveHlsFile, startAtHead } from './hls-files';

const ID = '3f2c9a2e-8a6e-4b7e-9a58-0d6c6b7f2a11';
let dir: string;

/** 待ち時間の長さを実時間で測ると混んだ計算機で外れるので、待つ間隔（このミリ秒のsetTimeout）の回数で確かめる */
const POLL = 13;
const sleepsDuring = async (run: () => Promise<unknown>): Promise<number> => {
  const spy = vi.spyOn(globalThis, 'setTimeout');
  try {
    await run();
    return spy.mock.calls.filter((call) => call[1] === POLL).length;
  } finally {
    spy.mockRestore();
  }
};
/** 読む側が書きかけ（空）のファイルを見ないよう、別名で書いてから差し替える */
const replaceFile = async (path: string, text: string): Promise<void> => {
  await writeFile(`${path}.next`, text);
  await rename(`${path}.next`, path);
};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mirune-hls-web-'));
  await mkdir(join(dir, ID));
  await writeFile(join(dir, ID, 'index.m3u8'), '#EXTM3U\n');
  await writeFile(join(dir, ID, 'seg_00000.m4s'), 'seg');
  await writeFile(join(dir, ID, 'seg_00000.m4s.tmp'), 'partial');
  await writeFile(join(dir, 'secret.txt'), 'secret');
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('serveHlsFile', () => {
  it('プレイリストは取り直させ、断片は少し使い回させる', async () => {
    const playlist = await serveHlsFile(dir, ID, 'index.m3u8', null);
    expect(playlist.status).toBe(200);
    expect(playlist.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
    expect(playlist.headers.get('cache-control')).toBe('no-store');
    const segment = await serveHlsFile(dir, ID, 'seg_00000.m4s', null);
    expect(segment.headers.get('content-type')).toBe('video/mp4');
    expect(segment.headers.get('cache-control')).toContain('max-age');
  });

  it('許可した名前以外と、UUIDでないセッションIDは404', async () => {
    for (const [session, file] of [
      [ID, '../secret.txt'],
      [ID, 'seg_00000.m4s.tmp'],
      [ID, 'secret.txt'],
      ['..', 'index.m3u8'],
      [`${ID}/..`, 'index.m3u8'],
      ['', 'index.m3u8'],
    ] as const) {
      expect((await serveHlsFile(dir, session, file, null)).status).toBe(404);
    }
  });

  it('まだできていないファイルは404（待たない設定のとき）', async () => {
    expect((await serveHlsFile(dir, ID, 'init.mp4', null, { waitMs: 0 })).status).toBe(404);
  });

  it('プレイリストに載った直後の断片が、書き終わりより早く要求されても、できるまで待って返す', async () => {
    const pending = serveHlsFile(dir, ID, 'seg_00007.m4s', null, { waitMs: 2000, pollMs: 10 });
    // streamer（ffmpegのtemp_file）と同じく、別名で書いてから名前を変える。writeFileで直に書くと、作った直後の
    // 空のファイルを読んで返すことがある
    setTimeout(() => {
      void replaceFile(join(dir, ID, 'seg_00007.m4s'), 'late');
    }, 80);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('late');
  });

  it('待っても来なければ404。セッションのディレクトリがなければ（終わった・知らない）待たずに404', async () => {
    const startedAt = Date.now();
    expect(
      (await serveHlsFile(dir, ID, 'seg_00099.m4s', null, { waitMs: 150, pollMs: POLL })).status,
    ).toBe(404);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(140);
    const other = '3f2c9a2e-8a6e-4b7e-9a58-0d6c6b7f2a99';
    const sleeps = await sleepsDuring(async () => {
      expect((await serveHlsFile(dir, other, 'seg_00000.m4s', null, { pollMs: POLL })).status).toBe(
        404,
      );
    });
    expect(sleeps).toBe(0);
  });

  it('プレイリストは待たない（毎回いまの中身を返す）', async () => {
    const sleeps = await sleepsDuring(async () => {
      const response = await serveHlsFile(dir, ID, 'index.m3u8', null, {
        waitMs: 2000,
        pollMs: POLL,
      });
      expect(response.status).toBe(200);
    });
    expect(sleeps).toBe(0);
  });
});

const header = (type: 'EVENT' | 'VOD') =>
  `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:${type}\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-MAP:URI="init.mp4"\n`;
const withSegments = (type: 'EVENT' | 'VOD', count: number, endlist = false) =>
  header(type) +
  Array.from(
    { length: count },
    (_, i) => `#EXTINF:2.002000,\nseg_${String(i).padStart(5, '0')}.m4s\n`,
  ).join('') +
  (endlist ? '#EXT-X-ENDLIST\n' : '');

describe('describePlaylist', () => {
  it('断片の数と、伸びる途中か（eventでENDLISTがない）を読む', () => {
    expect(describePlaylist(withSegments('EVENT', 1))).toEqual({ segments: 1, growing: true });
    expect(describePlaylist(withSegments('EVENT', 4))).toEqual({ segments: 4, growing: true });
    expect(describePlaylist(withSegments('EVENT', 2, true))).toEqual({
      segments: 2,
      growing: false,
    });
    expect(describePlaylist(withSegments('VOD', 1))).toEqual({ segments: 1, growing: false });
    expect(describePlaylist('#EXTM3U\n')).toEqual({ segments: 0, growing: false });
  });
});

describe('serveHlsFile：伸びる途中のプレイリストが短い間は、断片が増えるのを待つ（playback.md §12.4）', () => {
  const S = '3f2c9a2e-8a6e-4b7e-9a58-0d6c6b7f2a22';
  let live: string;
  beforeAll(async () => {
    live = await mkdtemp(join(tmpdir(), 'mirune-hls-live-'));
    await mkdir(join(live, S));
  });
  afterAll(async () => {
    await rm(live, { recursive: true, force: true });
  });

  it('断片が1つのeventのプレイリストは、3つになるまで待ってから返す', async () => {
    const path = join(live, S, 'index.m3u8');
    await writeFile(path, withSegments('EVENT', 1));
    const pending = serveHlsFile(live, S, 'index.m3u8', null, { playlistWaitMs: 2000, pollMs: 10 });
    // 差し替えは順に行う（別々のタイマーだと、混んだときに同じ一時ファイルを奪い合って、順も入れ替わる）
    setTimeout(() => {
      void (async () => {
        await replaceFile(path, withSegments('EVENT', 2));
        await new Promise((resolve) => setTimeout(resolve, 80));
        await replaceFile(path, withSegments('EVENT', 3));
      })();
    }, 60);
    const response = await pending;
    expect(response.status).toBe(200);
    // 最初は断片が1つ。3つで返ったことが、増えるのを待った証拠になる
    expect(describePlaylist(await response.text()).segments).toBe(3);
  });

  it('増えなければ上限まで待って、そのときの中身を返す', async () => {
    await writeFile(join(live, S, 'index.m3u8'), withSegments('EVENT', 1));
    const startedAt = Date.now();
    const response = await serveHlsFile(live, S, 'index.m3u8', null, {
      playlistWaitMs: 150,
      pollMs: 10,
    });
    expect(response.status).toBe(200);
    expect(describePlaylist(await response.text()).segments).toBe(1);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(140);
  });

  it('3つ以上あるとき、ENDLISTが付いたとき、VODのときは待たない', async () => {
    for (const text of [
      withSegments('EVENT', 3),
      withSegments('EVENT', 1, true),
      withSegments('VOD', 1),
    ]) {
      await writeFile(join(live, S, 'index.m3u8'), text);
      const sleeps = await sleepsDuring(async () => {
        const response = await serveHlsFile(live, S, 'index.m3u8', null, {
          playlistWaitMs: 2000,
          pollMs: POLL,
        });
        expect(response.status).toBe(200);
      });
      expect(sleeps).toBe(0);
    }
  });

  it('待っている間にセッションが終わったら（ディレクトリが消えた）、待つのをやめる', async () => {
    const gone = '3f2c9a2e-8a6e-4b7e-9a58-0d6c6b7f2a33';
    await mkdir(join(live, gone));
    await writeFile(join(live, gone, 'index.m3u8'), withSegments('EVENT', 1));
    // 上限（2000ミリ秒）まで待ったときだけ「待った」とログに出る。ディレクトリが消えて早く抜けたなら出ない
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const pending = serveHlsFile(live, gone, 'index.m3u8', null, {
        playlistWaitMs: 2000,
        pollMs: 10,
      });
      setTimeout(() => void rm(join(live, gone), { recursive: true, force: true }), 50);
      const response = await pending;
      expect([200, 404]).toContain(response.status);
      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
    }
  });

  it('playlistWaitMsが0なら待たない', async () => {
    await writeFile(join(live, S, 'index.m3u8'), withSegments('EVENT', 1));
    const sleeps = await sleepsDuring(async () => {
      await serveHlsFile(live, S, 'index.m3u8', null, { playlistWaitMs: 0, pollMs: POLL });
    });
    expect(sleeps).toBe(0);
  });
});

describe('startAtHead：プレイリストに「頭から始める」を足す', () => {
  it('EXTM3Uの次の行にEXT-X-STARTを足し、ほかの行は変えない', () => {
    const text = withSegments('EVENT', 16);
    const out = startAtHead(text);
    expect(out.split('\n').slice(0, 2)).toEqual(['#EXTM3U', '#EXT-X-START:TIME-OFFSET=0']);
    expect(out.replace('#EXT-X-START:TIME-OFFSET=0\n', '')).toBe(text);
  });

  it('すでにあるとき、プレイリストでないときは変えない', () => {
    const once = startAtHead(withSegments('EVENT', 3));
    expect(startAtHead(once)).toBe(once);
    expect(startAtHead('')).toBe('');
  });

  it('配るプレイリストに入り、長さ（Content-Length）も足したあとの長さになる', async () => {
    const id = '7d0a4c1e-2b3f-4a5d-8e6f-112233445566';
    await mkdir(join(dir, id));
    await writeFile(join(dir, id, 'index.m3u8'), withSegments('EVENT', 16));
    const response = await serveHlsFile(dir, id, 'index.m3u8', null);
    const body = await response.text();
    expect(body.startsWith('#EXTM3U\n#EXT-X-START:TIME-OFFSET=0\n')).toBe(true);
    expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(body)));
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
  });
});

describe('serveHlsFile：マスターのプレイリスト', () => {
  it('そのまま返す（断片の数待ちも「頭から始める」も、メディアのプレイリストのみ）', async () => {
    const id = '9a1b2c3d-4e5f-4a6b-8c7d-0123456789ab';
    const master =
      '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-STREAM-INF:BANDWIDTH=6800000,RESOLUTION=1440x1080,CODECS="hvc1.1.4.L120.B01,mp4a.40.2"\nindex.m3u8\n';
    await mkdir(join(dir, id));
    await writeFile(join(dir, id, 'master.m3u8'), master);
    await writeFile(join(dir, id, 'index.m3u8'), withSegments('EVENT', 1));
    const sleeps = await sleepsDuring(async () => {
      const response = await serveHlsFile(dir, id, 'master.m3u8', null, {
        playlistWaitMs: 500,
        pollMs: POLL,
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(master);
      expect(response.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(master)));
    });
    expect(sleeps).toBe(0);
  });

  it('まだなければ404', async () => {
    const response = await serveHlsFile(dir, ID, 'master.m3u8', null);
    expect(response.status).toBe(404);
  });
});

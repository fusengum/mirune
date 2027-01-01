import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { decodeTS } from 'web-bml/ts';
import { basePtsForSeek, createDataBroadcastWriter } from './decode';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mirune-bml-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const log = pino({ level: 'silent' });

/** 映像（PID 0x111）のPESの先頭パケット。PTSを持つ */
function videoPacket(pts: number): Buffer {
  const p = Buffer.alloc(188, 0xff);
  p[0] = 0x47;
  p[1] = 0x41;
  p[2] = 0x11;
  p[3] = 0x10;
  // PESヘッダー：00 00 01 E0、長さ0、フラグ（PTSのみ）、ヘッダー長5
  p.set([0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x80, 0x05], 4);
  p[13] = 0x21 | ((Math.floor(pts / 2 ** 30) & 0x07) << 1);
  p[14] = Math.floor(pts / 2 ** 22) & 0xff;
  p[15] = 0x01 | ((Math.floor(pts / 2 ** 15) & 0x7f) << 1);
  p[16] = Math.floor(pts / 2 ** 7) & 0xff;
  p[17] = 0x01 | ((pts & 0x7f) << 1);
  return p;
}

/** ヌルパケット（PID 0x1FFF） */
function nullPacket(): Buffer {
  const p = Buffer.alloc(188, 0xff);
  p.set([0x47, 0x1f, 0xff, 0x10], 0);
  return p;
}

/** 中身のないパケット（PID 0x511） */
function dataPacket(): Buffer {
  const p = Buffer.alloc(188, 0x00);
  p[0] = 0x47;
  p[1] = 0x05;
  p[2] = 0x11;
  p[3] = 0x10;
  return p;
}

/**
 * web-bmlのdecodeTSの代わり。188バイトごとに、PID 0x511のパケットを「モジュール」のメッセージにし、
 * 映像のパケットのPTSをPCRとして出す（本物はPCRのパケットから出す）
 */
function fakeDecode(sent: unknown[] = []): typeof decodeTS {
  const fake = (options: { sendCallback: (msg: never) => void }) => {
    let n = 0;
    return {
      push(buf: Uint8Array) {
        for (let at = 0; at + 188 <= buf.length; at += 188) {
          const pid = ((buf[at + 1]! & 0x1f) << 8) | buf[at + 2]!;
          if (pid === 0x111) {
            const pts =
              ((buf[at + 13]! >> 1) & 0x07) * 2 ** 30 +
              buf[at + 14]! * 2 ** 22 +
              (buf[at + 15]! >> 1) * 2 ** 15 +
              buf[at + 16]! * 2 ** 7 +
              (buf[at + 17]! >> 1);
            console.log('PAT changed（web-bmlが出す行の代わり）');
            options.sendCallback({ type: 'pcr', pcrBase: pts, pcrExtension: 0 } as never);
          } else if (pid === 0x511) {
            n += 1;
            const msg = { type: 'moduleDownloaded', componentId: 0x40, moduleId: n } as never;
            sent.push(msg);
            options.sendCallback(msg);
          }
        }
      },
    };
  };
  return fake as unknown as typeof decodeTS;
}

const readLines = async (file: string) =>
  (await readFile(file, 'utf8'))
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as { t: number; msg: { type: string; moduleId?: number } });

describe('createDataBroadcastWriter', () => {
  it('基準のPTSを渡せば、PCRとの差をtにして書く。pcrの行は書かない', async () => {
    const file = join(dir, 'data.jsonl');
    const writer = createDataBroadcastWriter({
      outFile: file,
      basePts: 90_000,
      log,
      decode: fakeDecode(),
    });
    writer.push(
      Buffer.concat([
        videoPacket(90_000 + 45_000),
        dataPacket(),
        videoPacket(90_000 + 180_000),
        dataPacket(),
      ]),
    );
    await writer.end();
    const lines = await readLines(file);
    expect(lines.map((l) => [l.t, l.msg.type, l.msg.moduleId])).toEqual([
      [0.5, 'moduleDownloaded', 1],
      [2, 'moduleDownloaded', 2],
    ]);
    expect(writer.lines).toBe(2);
  });

  it('基準を渡さなければ、流れてきた最初の映像のPTSを0秒とする。それより前のメッセージは0秒で出す', async () => {
    const file = join(dir, 'data.jsonl');
    const writer = createDataBroadcastWriter({
      outFile: file,
      basePts: null,
      log,
      decode: fakeDecode(),
    });
    // 先に来たデータ放送のパケットは、基準が決まるまで溜める（映像のPTSはTSReaderで探すので、同期の取れる6パケット以上）
    writer.push(
      Buffer.concat([
        dataPacket(),
        videoPacket(1_000_000),
        dataPacket(),
        videoPacket(1_000_000 + 90_000),
        nullPacket(),
        nullPacket(),
      ]),
    );
    writer.push(dataPacket());
    await writer.end();
    const lines = await readLines(file);
    expect(lines.map((l) => [l.t, l.msg.moduleId])).toEqual([
      [0, 1],
      [0, 2],
      [1, 3],
    ]);
  });

  it('途中から切ったバイト列（同期がずれている、188の倍数でない）も、区切りを変えずにdecodeTSへ渡す（同期はweb-bmlのTSReaderが取る）', async () => {
    const file = join(dir, 'data.jsonl');
    const pushed: Uint8Array[] = [];
    const recording = (() => ({
      push(buf: Uint8Array) {
        pushed.push(Uint8Array.from(buf));
      },
    })) as unknown as typeof decodeTS;
    const writer = createDataBroadcastWriter({ outFile: file, basePts: 0, log, decode: recording });
    const cut = Buffer.concat([videoPacket(9000), dataPacket(), dataPacket()]).subarray(30);
    for (let at = 0; at < cut.length; at += 100) writer.push(cut.subarray(at, at + 100));
    await writer.end();
    expect(pushed.map((b) => b.length)).toEqual([100, 100, 100, 100, 100, cut.length - 500]);
    expect(Buffer.concat(pushed).equals(cut)).toBe(true);
  });

  it('web-bmlのconsole.logをworkerのログに混ぜない', async () => {
    const file = join(dir, 'data.jsonl');
    const original = console.log;
    const calls: unknown[] = [];
    console.log = (...args: unknown[]) => {
      calls.push(args);
    };
    try {
      const writer = createDataBroadcastWriter({
        outFile: file,
        basePts: 0,
        log,
        decode: fakeDecode(),
      });
      writer.push(videoPacket(9000));
      await writer.end();
    } finally {
      console.log = original;
    }
    expect(calls).toEqual([]);
  });

  it('変換済みの -ssの基準：先頭のPTSに位置の秒を足し、33ビットで折り返す', () => {
    expect(basePtsForSeek(90_000, 10)).toBe(90_000 + 900_000);
    expect(basePtsForSeek(2 ** 33 - 45_000, 1)).toBe(45_000);
  });
});

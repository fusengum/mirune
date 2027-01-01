import { crc32, deflateSync } from 'node:zlib';

/*
 * テスト用の局ロゴ。実物のPNGはリポジトリに入れない（合成した小さなPNGを使う）。
 * collect-logosの出力（JSONLの1行）の形は、本物の出力と同じ。
 */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}

/** 指定の大きさの、8ビットのグレースケールのPNG（中身は無地。色の違うPNGを作るためseedで値を変える） */
export function tinyPng(width: number, height: number, seed = 0): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // ビット深度
  ihdr[9] = 0; // グレースケール
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width, seed & 0xff)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** ARIB STD-B21の種類ごとの大きさ */
export const LOGO_SIZES: Record<number, [number, number]> = {
  0: [48, 24],
  1: [36, 24],
  2: [48, 27],
  3: [72, 36],
  4: [54, 36],
  5: [64, 36],
};

export interface LogoLineInput {
  nid: number;
  id: number;
  type: number;
  version?: number;
  /** 指定しなければ、種類の大きさのPNGを作る */
  png?: Buffer;
  seed?: number;
}

export function logoLine({ nid, id, type, version = 1, png, seed = 0 }: LogoLineInput): string {
  const [w, h] = LOGO_SIZES[type] ?? [8, 8];
  const data = (png ?? tinyPng(w, h, seed)).toString('base64');
  return JSON.stringify({ type, id, version, data: `data:image/png;base64,${data}`, nid });
}

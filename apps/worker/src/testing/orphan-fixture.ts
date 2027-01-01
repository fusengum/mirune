import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { orphanFileNames } from '@mirune/shared/domain';

/*
 * 全録から外した局のリングの合成データ：mirakc Aのentrypointが`orphan/`に移すファイルと同じ名前・同じ形
 * （ts-file、data-file、バックアップ）。ts-fileの中身は188バイトのパケットが並ぶだけの合成。
 */

export interface OrphanFixture {
  dir: string;
  tsFile: string;
  dataFile: string;
  backups: string[];
  files: string[];
  /** 記録の番号 → 記録の先頭の位置 */
  starts: Record<number, number>;
}

/**
 * storagePath/orphanに、serviceIdの局のリングを外した時刻stampSecに移したように置く。
 * recordsは記録の番号。各記録は188 × 1000バイトで、ts-fileに順に並べる
 */
export async function writeOrphanRing(
  storagePath: string,
  serviceId: number,
  stampSec: number,
  records: readonly number[],
): Promise<OrphanFixture> {
  const dir = join(storagePath, 'orphan');
  await mkdir(dir, { recursive: true });
  const names = orphanFileNames(serviceId, stampSec);
  const recordBytes = 188 * 1000;
  const packet = Buffer.alloc(188, 0);
  packet[0] = 0x47;
  const body = Buffer.concat(Array.from({ length: records.length * 1000 }, () => packet));
  const starts: Record<number, number> = {};
  const recordsJson: Record<string, unknown> = {};
  records.forEach((id, index) => {
    starts[id] = index * recordBytes;
    recordsJson[String(id)] = { start: { timestamp: id * 1000, pos: index * recordBytes } };
  });
  const tsFile = join(dir, names.ts);
  const dataFile = join(dir, names.data);
  await writeFile(tsFile, body);
  await writeFile(
    dataFile,
    JSON.stringify({
      chunk_size: recordBytes,
      max_chunks: records.length,
      records: recordsJson,
      points: [],
    }),
  );
  const backups = names.backups.map((name) => join(dir, name));
  for (const backup of backups) await writeFile(backup, '{}');
  return { dir, tsFile, dataFile, backups, files: [tsFile, dataFile, ...backups], starts };
}

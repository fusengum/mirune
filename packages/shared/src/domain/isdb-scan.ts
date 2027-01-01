/**
 * ISDBScannerの出力を読む。副作用なし。
 *
 * - parseTunerList：`--list-tuners`の出力（tuners.txt）
 * - parseIsdbResult：状態ディレクトリの`isdb-scan.d/result`（key=value）
 * - servicesFromIsdbScan：`Channels.json`を今の局の表の形（MirakcService）にする
 *
 * @see docs/design/isdb-scanner.md §2
 * @see docs/design/isdb-scanner.md §5
 * @module
 */
import { z } from 'zod';
import type { MirakcService } from '../mirakc/schema';
import type { TunerBand } from './assign-tuners';
import { isDetectedDevicePath } from './tuner-command';

/** スキャンの見込み（ISDBScannerの目安。画面の進み具合の分母） */
export const ISDB_SCAN_ESTIMATED_SECONDS = 360;
/** スキャンの上限（scan.shの上限900秒と同じ） */
export const ISDB_SCAN_TIMEOUT_SECONDS = 900;

/** ISDBScannerが検出したチューナー1台 */
export interface IsdbTuner {
  /** Chardev（専用ドライバー）か V4L-DVB（DVBドライバー） */
  driver: 'chardev' | 'dvb';
  /** 機種名（`#1`などの番号を除いたもの）。同じ機種のチューナーは同じ名前になる */
  model: string;
  /** 受信できる放送。ISDB-T → gr、ISDB-S → bs_cs、共用 → any */
  band: TunerBand;
  /** デバイスのパス（`mirune-tune`の第1引数） */
  device: string;
  /** 使用中（全録などが選局している） */
  busy: boolean;
}

const bandOfHeading = (line: string): TunerBand | null => {
  if (!line.startsWith('Available ISDB-')) return null;
  if (line.includes('ISDB-T/ISDB-S')) return 'any';
  if (line.includes('ISDB-T ')) return 'gr';
  if (line.includes('ISDB-S ')) return 'bs_cs';
  return null;
};

const TUNER_LINE = /^\s+\[(Chardev|V4L-DVB)\]\s+(.+?)\s+\((\/dev\/[^\s()]+)\)\s*(\(Busy\))?\s*$/;

/**
 * `isdb-scanner --list-tuners`の出力を読む。3つの見出し（ISDB-T／ISDB-S／マルチ）のどれも読めなければnull
 * （ツールが動かなかった。「見つからない」ではなく「確認できない」）。デバイスのパスが決まった形でない行は飛ばす。
 *
 * @param text `--list-tuners`の出力
 * @returns 検出したチューナー。出力を読めなければnull
 */
export function parseTunerList(text: string): IsdbTuner[] | null {
  let band: TunerBand | null = null;
  let sawHeading = false;
  const tuners: IsdbTuner[] = [];
  for (const line of text.split('\n')) {
    const heading = bandOfHeading(line.trim());
    if (heading !== null) {
      band = heading;
      sawHeading = true;
      continue;
    }
    if (band === null) continue;
    const m = TUNER_LINE.exec(line);
    if (m === null) continue;
    const [, driver, name, device, busy] = m;
    if (driver === undefined || name === undefined || device === undefined) continue;
    if (!isDetectedDevicePath(device)) continue;
    tuners.push({
      driver: driver === 'Chardev' ? 'chardev' : 'dvb',
      model: name.replace(/\s*#\d+$/, ''),
      band,
      device,
      busy: busy !== undefined,
    });
  }
  return sawHeading ? tuners : null;
}

/**
 * 画面に出す機種名。ISDBScannerの名前から、ベンダーの名前と放送の括弧を除く
 * （「Earthsoft PT3 (Terrestrial)」→「PT3」、「PLEX PX-MLT8PE」→「PX-MLT8PE」）。除くと空になるときは元の名前にする。
 *
 * @param name ISDBScannerの機種名
 * @returns 画面に出す機種名
 */
export function isdbModelLabel(name: string): string {
  const label = name
    .replace(/\s*\((?:Terrestrial|Satellite)\)\s*$/, '')
    .replace(/^(?:Earthsoft|PLEX)\s+/i, '')
    .trim();
  return label === '' ? name : label;
}

/** ISDBScannerの実行結果（状態ディレクトリのresultファイル） */
export interface IsdbResult {
  /** 実行のid */
  id: string;
  /** 終わった時刻（epoch秒） */
  at: number;
  /** 実行の種類。list：チューナーの一覧、scan：チャンネルのスキャン */
  mode: 'list' | 'scan';
  /** 終わり方。done：完了、failed：失敗、timeout：上限の時間を超えた */
  status: 'done' | 'failed' | 'timeout';
  /** 実行した画面。web：Miruneの画面、installer：インストーラー */
  by: 'web' | 'installer';
  /** スキャンのときの局の数（全サービスの数。テレビの局に絞った数は`countTvServices`） */
  counts: { gr: number; bs: number; cs: number } | null;
}

/**
 * 結果のファイル（key=valueの行）を読む。
 *
 * @param text 結果のファイルの中身
 * @returns 結果。読めなければnull
 */
export function parseIsdbResult(text: string): IsdbResult | null {
  const lines = text.split('\n');
  const get = (key: string): string | undefined => {
    const prefix = `${key}=`;
    return lines.find((l) => l.startsWith(prefix))?.slice(prefix.length);
  };
  const id = get('id');
  const mode = get('mode');
  const status = get('status');
  const by = get('by');
  const at = Number(get('at'));
  if (id === undefined || id === '' || !Number.isFinite(at)) return null;
  if (mode !== 'list' && mode !== 'scan') return null;
  if (status !== 'done' && status !== 'failed' && status !== 'timeout') return null;
  const count = (key: string) => {
    const n = Number(get(key));
    return Number.isInteger(n) && n >= 0 ? n : 0;
  };
  return {
    id,
    at,
    mode,
    status,
    by: by === 'installer' ? 'installer' : 'web',
    counts:
      mode === 'scan' && status === 'done'
        ? { gr: count('gr'), bs: count('bs'), cs: count('cs') }
        : null,
  };
}

/* ---------- Channels.json ---------- */

const serviceInfoSchema = z.object({
  service_id: z.number().int(),
  service_type: z.number().int(),
  service_name: z.string(),
});
const transportStreamSchema = z.object({
  physical_channel: z.string(),
  transport_stream_id: z.number().int().optional(),
  network_id: z.number().int(),
  remote_control_key_id: z.number().int().nullish(),
  services: z.array(serviceInfoSchema).default([]),
});
/** `Channels.json`：Terrestrial・BS・CSの3つの配列（電波ごと。知らない欄は読み捨てる）。ない放送は空とみなす */
export const isdbChannelsSchema = z.object({
  Terrestrial: z.array(transportStreamSchema).default([]),
  BS: z.array(transportStreamSchema).default([]),
  CS: z.array(transportStreamSchema).default([]),
});

/**
 * 物理チャンネルを、局の表の書き方（Mirakurunの慣習）にする。ISDBScannerのphysical_channel_recpt1と同じ：
 * 地デジ`T27` → `27`、BS`BS15/TS0` → `BS15_0`、CS`ND02` → `CS2`。
 *
 * @param type 局の種類
 * @param physical `Channels.json`のphysical_channel
 * @returns 局の表の書き方の物理チャンネル
 */
export function physicalChannelOf(type: 'GR' | 'BS' | 'CS', physical: string): string {
  if (type === 'GR') return physical.replace('T', '');
  if (type === 'BS') return physical.replace('/TS', '_');
  return physical.replace('ND', 'CS').replace('CS0', 'CS');
}

/**
 * `Channels.json`を今のMirakcServiceの形にする（`importServices`に通す）。形が違えば例外（zod）。
 * 同じ局が複数の電波に出ても（BSの中継）、最初の1つだけ。mirakcのサービスIDは network_id × 100000 + service_id。
 *
 * @param json `Channels.json`の中身
 * @returns 局の一覧
 * @throws ZodError `Channels.json`の形が違うとき
 */
export function servicesFromIsdbScan(json: unknown): MirakcService[] {
  const parsed = isdbChannelsSchema.parse(json);
  const out: MirakcService[] = [];
  const seen = new Set<number>();
  const groups = [
    ['GR', parsed.Terrestrial],
    ['BS', parsed.BS],
    ['CS', parsed.CS],
  ] as const;
  for (const [type, list] of groups) {
    for (const ts of list) {
      for (const s of ts.services) {
        const id = ts.network_id * 100000 + s.service_id;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          networkId: ts.network_id,
          serviceId: s.service_id,
          ...(ts.transport_stream_id === undefined
            ? {}
            : { transportStreamId: ts.transport_stream_id }),
          name: s.service_name,
          type: s.service_type,
          ...(ts.remote_control_key_id == null
            ? {}
            : { remoteControlKeyId: ts.remote_control_key_id }),
          channel: { type, channel: physicalChannelOf(type, ts.physical_channel) },
        });
      }
    }
  }
  return out;
}

/** 前の結果の要約のスキーマ（画面の「インストールのときに検出した結果（地デジ9局、12月5日）」） */
export const scanSummarySchema = z.object({
  /** 検出した時刻（ISO） */
  at: z.string(),
  /** 放送ごとのテレビの局の数 */
  counts: z.object({ GR: z.number().int(), BS: z.number().int(), CS: z.number().int() }),
  /** インストーラーの結果か（画面から検出したものはweb） */
  by: z.enum(['web', 'installer']),
});
/** 前の結果の要約 */
export type ScanSummary = z.infer<typeof scanSummarySchema>;

/**
 * テレビの局（サービスの種類1）の数を放送ごとに数える。`importServices`が取り込むものを数える。
 *
 * @param services 局の一覧
 * @returns 放送ごとのテレビの局の数
 */
export function countTvServices(services: readonly MirakcService[]): ScanSummary['counts'] {
  const counts = { GR: 0, BS: 0, CS: 0 };
  for (const s of services) {
    const type = s.channel?.type;
    if (s.type === 1 && (type === 'GR' || type === 'BS' || type === 'CS')) counts[type] += 1;
  }
  return counts;
}

/**
 * このマシンのチューナーの検出の結果（detect-tuners）を、画面の行にする。
 *
 * 名前は t1・s1・m1…（地デジ・BS・CS・共用）。すでに登録した行は、デバイスが同じなら名前を保つ。
 * 副作用なし。初期設定の手順2と、設定画面「マシンとチューナー」が使う。
 *
 * @see docs/design/isdb-scanner.md §4.1
 * @see docs/design/isdb-scanner-ui.md §2
 * @module
 */

import {
  type DetectedTuner,
  isDetectedTunerCommand,
  isdbModelLabel,
  localTunerCommand,
} from '@mirune/shared/domain';
import { type BandCounts, type TunerBandId, countBands } from './setup-plan';

/**
 * 受信コマンド（`mirune-tune <デバイス> …`）のデバイスを取り出す。
 *
 * @param command 受信コマンド
 * @returns デバイス。検出した形のコマンドでなければnull
 */
export function deviceOfCommand(command: string | null): string | null {
  if (command === null || !isDetectedTunerCommand(command)) return null;
  return /^mirune-tune (\S+) /.exec(command)?.[1] ?? null;
}

/** 検出したチューナーの画面の行 */
export interface LocalRow {
  /** チューナーの名前（t1・s1・m1…） */
  name: string;
  /** 受けられる放送の種類 */
  band: TunerBandId;
  /** 受信コマンド */
  command: string;
  /** デバイスのパス */
  device: string;
  /** 使用中か */
  busy: boolean;
  /** 画面に出す機種名（「PT3」） */
  model: string;
}

const PREFIX: Record<TunerBandId, string> = { gr: 't', bs_cs: 's', any: 'm' };

/**
 * 使われていない最初の番号の名前（t1、t2…）を作る。
 *
 * @param band 放送の種類（名前の接頭辞が決まる）
 * @param used すでに使われている名前
 * @returns 新しい名前
 */
function freeName(band: TunerBandId, used: Set<string>): string {
  for (let n = 1; ; n += 1) {
    const name = `${PREFIX[band]}${n}`;
    if (!used.has(name)) return name;
  }
}

/**
 * 検出したチューナーの行を作る。登録済みの行とデバイスが同じなら、その名前を保つ。
 *
 * @param detected 検出したチューナー
 * @param existing 登録済みの行
 * @param used ほかの行（手入力など）がすでに使っている名前
 * @returns 画面の行
 */
export function localRowsFrom(
  detected: readonly DetectedTuner[],
  existing: readonly { name: string; command: string | null }[] = [],
  used: ReadonlySet<string> = new Set(),
): LocalRow[] {
  const byDevice = new Map<string, string>();
  for (const e of existing) {
    const device = deviceOfCommand(e.command);
    if (device !== null) byDevice.set(device, e.name);
  }
  const taken = new Set([...used, ...byDevice.values()]);
  return detected.flatMap((t) => {
    if (t.device === undefined) return [];
    const band: TunerBandId = t.band ?? 'gr';
    const name = byDevice.get(t.device) ?? freeName(band, taken);
    taken.add(name);
    return [
      {
        name,
        band,
        command: localTunerCommand(t.device),
        device: t.device,
        busy: t.busy === true,
        model: isdbModelLabel(t.name),
      },
    ];
  });
}

/** 検出したチューナーの本数のまとめ */
export interface LocalSummary {
  /** 機種名（重ならない。見つかった順） */
  models: string[];
  /** 機種ごとの本数 */
  perModel: { model: string; counts: BandCounts }[];
  /** 全体の本数 */
  total: BandCounts;
  /** 使用中の本数 */
  busy: BandCounts;
  /** 使用中のチューナーの数 */
  busyCount: number;
}

/**
 * 検出したチューナーの本数を、機種ごと・放送の種類ごとにまとめる。
 *
 * @param rows 画面の行
 * @returns 本数のまとめ
 */
export function summarizeLocal(
  rows: readonly { band: TunerBandId; busy: boolean; model: string }[],
): LocalSummary {
  const models = [...new Set(rows.map((r) => r.model))];
  return {
    models,
    perModel: models.map((model) => ({
      model,
      counts: countBands(rows.filter((r) => r.model === model)),
    })),
    total: countBands(rows),
    busy: countBands(rows.filter((r) => r.busy)),
    busyCount: rows.filter((r) => r.busy).length,
  };
}

/**
 * 「このマシンのチューナー」の機種の欄（`tuners.preset`。40文字まで）の値を作る。
 *
 * @param models 機種名
 * @returns 機種の欄の値。機種がなければnull
 */
export const modelFieldOf = (models: readonly string[]): string | null =>
  models.length === 0 ? null : models.join('、').slice(0, 40);

/** 設定画面で足すチューナーの行 */
export interface MergedRow {
  /** チューナーの名前 */
  name: string;
  /** 受けられる放送の種類 */
  band: TunerBandId;
  /** 受信コマンド */
  command: string;
  /** 新しく見つかった行 */
  isNew: boolean;
}

/**
 * 設定画面で、登録済みの行に検出の結果を合わせる。
 *
 * 登録済みの行は用途などをそのまま保ち（呼び出し側が持つ）、新しく見つかったデバイスは行を足す。
 * 見つからなかった登録済みの行（検出した形の受信コマンドで、デバイスがない）は、残して名前を返す
 * （取り外しか一時の不具合かは見分けられない）。手入力の行は見つからなかったことにしない。
 *
 * @param existing 登録済みの行
 * @param detected 検出したチューナー
 * @returns 足す行、見つからなかった登録済みの行の名前、検出した本数
 */
export function mergeDetected(
  existing: readonly { name: string; command: string }[],
  detected: readonly DetectedTuner[],
): { added: LocalRow[]; missing: string[]; found: number } {
  const known = new Set(
    existing.map((e) => deviceOfCommand(e.command)).filter((d): d is string => d !== null),
  );
  const rows = localRowsFrom(detected, existing, new Set(existing.map((e) => e.name)));
  const present = new Set(rows.map((r) => r.device));
  return {
    added: rows.filter((r) => !known.has(r.device)),
    missing: existing
      .filter((e) => {
        const device = deviceOfCommand(e.command);
        return device !== null && !present.has(device);
      })
      .map((e) => e.name),
    found: rows.length,
  };
}

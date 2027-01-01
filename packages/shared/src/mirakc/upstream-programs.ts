/**
 * ネットワーク越しのマシン（Mirakurun・mirakc）が持つ番組情報を読む。
 *
 * Mirakurunは自分が流している電波からも番組情報を集めるので、読むのにチューナーを使わない。
 * 番組の形と番組IDの式はmirakcと同じ（mirakcがMirakurunのAPIに合わせている）。相手の設定は変えない（読むだけ）。
 *
 * @see docs/design/epg-sources.md §2.1
 * @module
 */
import { z } from 'zod';
import { type MirakcProgram, programSchema } from './schema';

/** 全局分（約2万番組、15MB）を1回で読むので、局の一覧などより長く待つ */
export const UPSTREAM_PROGRAMS_TIMEOUT_MS = 60_000;

/** マシンから読んだ番組情報 */
export interface UpstreamPrograms {
  /** 番組（局のID＝ネットワークID×100000＋サービスID → 番組）。形の合わない番組は除いてある */
  byService: Map<number, MirakcProgram[]>;
  /** 形が合わずに除いた番組の数 */
  invalid: number;
}

/** {@link fetchUpstreamPrograms}の引数 */
export interface UpstreamProgramsOptions {
  /** 要求に使うfetch。省略すると標準のfetch（テストで差し替える） */
  fetch?: typeof fetch;
  /** 待つ時間（ミリ秒）。省略すると{@link UPSTREAM_PROGRAMS_TIMEOUT_MS} */
  timeoutMs?: number;
}

/**
 * 局のID（局の行のmirakc_service_idと同じ式）を番組から求める
 *
 * @param program 番組（ネットワークIDとサービスIDだけを使う）
 * @returns 局のID
 */
export const serviceKeyOf = (program: Pick<MirakcProgram, 'networkId' | 'serviceId'>) =>
  program.networkId * 100_000 + program.serviceId;

/**
 * マシンの`/api/programs`を読み、局ごとに分ける。つながらない・HTTPのエラー・一覧でない応えは例外にする。
 * 1本の番組の形が合わなくても、ほかの番組は使う（相手の版の違いで、全局の番組表が空にならないように）
 *
 * @param baseUrl マシンのURL
 * @param options fetchと待つ時間
 * @returns 局ごとの番組と、除いた番組の数
 * @throws つながらない、HTTPのエラー、一覧でない応えのとき
 */
export async function fetchUpstreamPrograms(
  baseUrl: string,
  {
    fetch: doFetch = fetch,
    timeoutMs = UPSTREAM_PROGRAMS_TIMEOUT_MS,
  }: UpstreamProgramsOptions = {},
): Promise<UpstreamPrograms> {
  const response = await doFetch(new URL('/api/programs', baseUrl), {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`番組情報を読めなかった（HTTP ${response.status}）`);
  const list = z.array(z.unknown()).safeParse(await response.json());
  if (!list.success) throw new Error('番組情報の形が違う（一覧ではない）');

  const byService = new Map<number, MirakcProgram[]>();
  let invalid = 0;
  for (const raw of list.data) {
    const parsed = programSchema.safeParse(raw);
    if (!parsed.success) {
      invalid += 1;
      continue;
    }
    const key = serviceKeyOf(parsed.data);
    const programs = byService.get(key);
    if (programs === undefined) byService.set(key, [parsed.data]);
    else programs.push(parsed.data);
  }
  return { byService, invalid };
}

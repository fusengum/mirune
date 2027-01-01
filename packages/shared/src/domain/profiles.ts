/**
 * 変換のプロファイル（ジャンル別の画質・フレームレート・インターレース解除の設定）の型、同梱の設定、入力の検証。
 *
 * ブラウザとサーバーで同じものを使う（DBにはつながない）。
 *
 * @see docs/design/convert-rules.md
 * @module
 */
import { z } from 'zod';
import { genreMajorName } from './program-info';

/** 画質の階層（高画質・標準・長時間） */
export const qualityTiers = ['high', 'standard', 'long'] as const;
/** 画質の階層 */
export type QualityTier = (typeof qualityTiers)[number];

/** フレームレートの扱い（cfr60は59.94fpsの固定、film24は24fps、vfrは可変フレームレート） */
export const fpsModes = ['cfr60', 'film24', 'vfr'] as const;
/** フレームレートの扱い */
export type FpsMode = (typeof fpsModes)[number];

/** インターレース解除の方式（noneは解除しない） */
export const deinterlaceModes = ['bwdif', 'bob', 'none'] as const;
/** インターレース解除の方式 */
export type DeinterlaceMode = (typeof deinterlaceModes)[number];

const tierParams = z.object({
  qvbr: z.number().int().min(0).max(51),
  /** 出力の解像度。未指定なら元のまま */
  scale: z
    .object({ width: z.number().int().positive(), height: z.number().int().positive() })
    .optional(),
});

/** 画質の階層ごとの変換の値（DBに保存する形） */
export const qualityParamsSchema = z.object({
  high: tierParams,
  standard: tierParams,
  long: tierParams,
});

/** 画質の階層ごとの変換の値 */
export type QualityParams = z.infer<typeof qualityParamsSchema>;

/** 同梱の変換の設定（初期データ）の形 */
export interface EncodeProfileSeed {
  /** 設定の名前 */
  name: string;
  /** ARIBのジャンル大分類。空なら他のプロファイルに当たらなかった番組すべて */
  genreLv1: number[];
  /** フレームレートの扱い */
  fpsMode: FpsMode;
  /** インターレース解除の方式 */
  deinterlace: DeinterlaceMode;
  /** 画質の階層ごとの値 */
  qualityParams: QualityParams;
  /** エンコーダーへ追加で渡す引数 */
  extraArgs: string[];
  /** 並び順。同じジャンルを複数の設定が持つとき、小さいほうを使う */
  sortOrder: number;
}

/**
 * 標準qvbr 36だけが実測で決まった値。高画質32と長時間40は仮。
 * 同梱の5つの設定の違いはフレームレートの扱いとジャンルだけにしてあり、ジャンル別の品質値は検証で決める。
 * film24とvfrは未検証で、workerは当面cfr60の引数で変換する。
 */
export const defaultQualityParams: QualityParams = {
  high: { qvbr: 32 },
  standard: { qvbr: 36 },
  long: { qvbr: 40 },
};

/**
 * 同梱の設定を1つ作る
 *
 * @param sortOrder 並び順
 * @param name 設定の名前
 * @param genreLv1 対象のジャンルの大分類
 * @param fpsMode フレームレートの扱い
 * @returns 同梱の設定
 */
const profile = (
  sortOrder: number,
  name: string,
  genreLv1: number[],
  fpsMode: FpsMode,
): EncodeProfileSeed => ({
  name,
  genreLv1,
  fpsMode,
  deinterlace: 'bwdif',
  qualityParams: defaultQualityParams,
  extraArgs: [],
  sortOrder,
});

/** 同梱の変換の設定（アニメ・スポーツ・映画・ニュース・トーク・その他） */
export const builtinEncodeProfiles: readonly EncodeProfileSeed[] = [
  profile(1, 'アニメ', [7], 'vfr'),
  profile(2, 'スポーツ', [1], 'cfr60'),
  profile(3, '映画', [6], 'film24'),
  profile(4, 'ニュース・トーク', [0, 2], 'cfr60'),
  profile(5, 'その他', [], 'cfr60'),
];

/* ---------- 編集（変換の設定の追加・編集） ---------- */

/** 変換の設定の名前の最大の長さ（文字数） */
export const MAX_PROFILE_NAME_LENGTH = 40;
/** 出力の大きさの上限（8K）。偶数のみ（4:2:0の映像は奇数の幅・高さにできない） */
const MAX_WIDTH = 7680;
const MAX_HEIGHT = 4320;

/**
 * 偶数か
 *
 * @param n 判定する数
 * @returns 偶数ならtrue
 */
const even = (n: number) => n % 2 === 0;
const tierInput = z.object({
  qvbr: z.number().int().min(0).max(51),
  scale: z
    .object({
      width: z.number().int().positive().max(MAX_WIDTH).refine(even, '偶数にしてください'),
      height: z.number().int().positive().max(MAX_HEIGHT).refine(even, '偶数にしてください'),
    })
    .optional(),
});

/** 画質の階層ごとの変換の値の入力（画面から送る形） */
export const qualityParamsInputSchema = z.object({
  high: tierInput,
  standard: tierInput,
  long: tierInput,
});

/**
 * 変換の設定の入力（画面から送る形）。`extra_args`は受け付けない（外部コマンドの生の引数なので、画面からは編集しない）。
 * 対象のジャンルはARIBの大分類（番組情報にある番号）。空なら「ほかに当てはまらない番組すべて」
 */
export const encodeProfileInputSchema = z.object({
  name: z.string().trim().min(1).max(MAX_PROFILE_NAME_LENGTH),
  genreLv1: z
    .array(
      z
        .number()
        .int()
        .refine((n) => genreMajorName(n) !== null, 'ジャンルの番号が正しくありません'),
    )
    .max(16)
    .transform((list) => [...new Set(list)].sort((a, b) => a - b)),
  fpsMode: z.enum(fpsModes),
  deinterlace: z.enum(deinterlaceModes),
  qualityParams: qualityParamsInputSchema,
  /** 並び順。同じジャンルを複数の設定が持つとき、小さいほうを使う。省けば変えない（追加のときは最後） */
  sortOrder: z.number().int().min(0).max(10_000).optional(),
});
/** 変換の設定の入力 */
export type EncodeProfileInput = z.infer<typeof encodeProfileInputSchema>;

/**
 * 画質の値と解像度を、比べられる形（階層ごと、解像度は指定があるときのみ）にそろえる
 *
 * @param params 画質の階層ごとの値
 * @returns 比較用の配列
 */
function comparableQuality(params: QualityParams): unknown {
  return qualityTiers.map((tier) => {
    const t = params[tier];
    return [tier, t.qvbr, t.scale === undefined ? null : [t.scale.width, t.scale.height]];
  });
}

/**
 * 同梱の設定から変えてあるか（画面の「変更済み」）。同梱の設定は名前で見分ける（名前は変えられない）。
 * 並び順は値ではなく並べ方なので、比べない。同梱でない設定は常にfalse
 *
 * @param profile 調べる設定
 * @returns 同梱の設定から変えてあればtrue
 */
export function isChangedFromBuiltin(profile: {
  name: string;
  genreLv1: readonly number[];
  fpsMode: FpsMode;
  deinterlace: DeinterlaceMode;
  qualityParams: QualityParams;
  /** 追加の指定の数 */
  extraArgsCount?: number;
}): boolean {
  const seed = builtinEncodeProfiles.find((builtin) => builtin.name === profile.name);
  if (seed === undefined) return false;
  const genres = (list: readonly number[]) => [...list].sort((a, b) => a - b).join(',');
  return (
    genres(profile.genreLv1) !== genres(seed.genreLv1) ||
    profile.fpsMode !== seed.fpsMode ||
    profile.deinterlace !== seed.deinterlace ||
    JSON.stringify(comparableQuality(profile.qualityParams)) !==
      JSON.stringify(comparableQuality(seed.qualityParams)) ||
    (profile.extraArgsCount ?? 0) !== seed.extraArgs.length
  );
}

/**
 * 「ほかに当てはまらない番組すべて」を受ける設定（対象のジャンルが空）が1つはあるか。なければジャンルの合わない番組を変換できない
 *
 * @param profiles 変換の設定
 * @returns あればtrue
 */
export function hasCatchAllProfile(profiles: readonly { genreLv1: readonly number[] }[]): boolean {
  return profiles.some((profile) => profile.genreLv1.length === 0);
}

/**
 * 同じジャンルを持つ設定を、使われる順（並び順の小さい順）に並べて返す（ジャンルの番号 → 設定の名前）。
 * 2つ以上あるジャンルのみ。画面が「上にある設定を使います」と添えるのに使う
 *
 * @param profiles 変換の設定
 * @returns ジャンルの番号ごとの、設定の名前（使われる順）
 */
export function overlappingGenres(
  profiles: readonly { id: number; name: string; genreLv1: readonly number[]; sortOrder: number }[],
): Map<number, string[]> {
  const ordered = [...profiles].sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
  const holders = new Map<number, string[]>();
  for (const profile of ordered) {
    for (const genre of profile.genreLv1)
      holders.set(genre, [...(holders.get(genre) ?? []), profile.name]);
  }
  for (const [genre, names] of holders) if (names.length < 2) holders.delete(genre);
  return holders;
}

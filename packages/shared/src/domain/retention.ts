/**
 * 自動削除の判定。
 *
 * 削除は取り消せないので、判定はこのファイルの副作用のない関数に閉じ込め、実行（ファイルとDBの更新）は
 * workerのcoordinatorが別に行う。管理コマンド`retention-plan`も同じ関数で「何が消えるか」を見せる。
 *
 * @see docs/design/retention.md
 * @module
 */
import type { QualityTier } from './profiles';

/** 上書きまでこれを切った未変換の番組は、変換が間に合わないものとして通知する（ミリ秒。2時間） */
export const OVERWRITE_WARN_WITHIN_MS = 2 * 3_600_000;

/** 消す理由。保持期間の超過（expired）か、空き容量の不足（low_space） */
export type RetentionReason = 'expired' | 'low_space';

/**
 * 消す候補になりうる実体：変換版（`ready`、削除されていない、ファイルのある`converted`）と、
 * archiveにコピーした放送画質（`copied`、`broadcast`）。コピーは、残すのをやめたあとに、変換版と同じ保持期間で削除される
 */
export interface RetentionMedia {
  /** 実体（program_media）のID */
  mediaId: number;
  /** 番組のID */
  programId: number;
  /** archiveにコピーした放送画質 */
  broadcast?: boolean;
  /** 同じ番組に変換済み（`ready`）がある。コピーした放送画質は、これがあれば要らないので、空き容量のための削除で先に消す */
  hasConverted?: boolean;
  /** 放送画質で、同じ録画の変換が待ち・実行中。変換の元なので、空き容量のための削除でほかの候補より後に回す */
  converting?: boolean;
  /** 画質の種類。分からなければnull */
  quality: QualityTier | null;
  /** ファイルの大きさ（バイト）。分からなければnull */
  sizeBytes: number | null;
  /** 録画の開始時刻。分からなければnull */
  recordedFrom: Date | null;
  /** 保持期間の終わり。未設定ならnull（期限切れにしない） */
  expiresAt: Date | null;
  /** 保存した番組（keepsにある）。絶対に消さない */
  kept: boolean;
}

/** {@link planRetention}への入力 */
export interface RetentionInput {
  /** 消す候補になりうる実体 */
  media: readonly RetentionMedia[];
  /** 判定の時刻 */
  now: Date;
  /** 保持期間を過ぎたものを消す */
  expire: boolean;
  /** 変換版の保存先（archive）の空きと全体の合計（バイト）。測れなかったらnullで、容量の判定をしない */
  capacity: { freeBytes: number; totalBytes: number } | null;
  /** 空き容量のしきい値（全体に対する %） */
  thresholdPercent: number;
  /** 1回の実行で消す番組数の上限 */
  maxDeletes: number;
  /** 消せなかったなどで、今回の判定から外す番組 */
  excludeMediaIds?: ReadonlySet<number>;
}

/** 消すと決めた実体1つ */
export interface RetentionAction {
  /** 実体（program_media）のID */
  mediaId: number;
  /** 番組のID */
  programId: number;
  /** 消す理由 */
  reason: RetentionReason;
  /** archiveにコピーした放送画質 */
  broadcast: boolean;
  /** 画質の種類。分からなければnull */
  quality: QualityTier | null;
  /** ファイルの大きさ（バイト）。分からなければ0 */
  sizeBytes: number;
  /** 録画の開始時刻。分からなければnull */
  recordedFrom: Date | null;
  /** 保持期間の終わり。未設定ならnull */
  expiresAt: Date | null;
}

/** {@link planRetention}の結果 */
export interface RetentionPlan {
  /** 消す順。期限切れが先で、そのあとが空き容量のため */
  actions: RetentionAction[];
  expiredCount: number;
  lowSpaceCount: number;
  /** actionsの大きさの合計 */
  totalBytes: number;
  /** 判定の時点で、空きがしきい値を下回っていたか */
  belowThreshold: boolean;
  /** しきい値まで戻すのに、期限切れを消したあとでも足りなかった分（保存済みしか残っていないなど） */
  shortfallBytes: number;
  /** 上限で切ったか。trueなら、残りは次の実行で消す */
  limitReached: boolean;
  /** 上限がなければ消していた番組のうち、今回は消さないもの */
  skippedByLimit: number;
}

/**
 * 空き容量のための削除の順を決める。同じ番組に変換済みがあるコピーした放送画質を先に、そのあとは画質・種類によらず古い順。
 * 変換を待っている・変換中の放送画質は最後（変換の元を消すと番組が失われる。ほかに消せるものがなければ消す）。
 * 画質の順では消さない（新しい番組が古い番組より先に消えて分かりにくいため）。
 *
 * @param media 消す候補の実体
 * @returns 順位。小さいほど先に消す（0：変換済みがあるコピー、1：そのほか、2：変換の元）
 */
const rankOf = (media: Pick<RetentionMedia, 'broadcast' | 'hasConverted' | 'converting'>) =>
  media.converting === true ? 2 : media.broadcast === true && media.hasConverted === true ? 0 : 1;
/**
 * 古い順に並べるための値を求める。録画の開始が分からないものは最後（確かでないものは後回し）。
 *
 * @param date 録画の開始時刻。分からなければnull
 * @returns ミリ秒。nullなら無限大
 */
const timeOf = (date: Date | null) => (date === null ? Number.POSITIVE_INFINITY : date.getTime());

const toAction = (media: RetentionMedia, reason: RetentionReason): RetentionAction => ({
  mediaId: media.mediaId,
  programId: media.programId,
  reason,
  broadcast: media.broadcast === true,
  quality: media.quality,
  sizeBytes: media.sizeBytes ?? 0,
  recordedFrom: media.recordedFrom,
  expiresAt: media.expiresAt,
});

/**
 * 何を、どの理由で消すかを決める。
 * 1. 保存した番組は、どの理由でも対象にしない。
 * 2. `expire`なら、保持期間（expires_at）を過ぎたものを消す。expires_atが未設定のものは期限切れにしない。
 * 3. 空きがしきい値を下回っていれば、1を消した分を空きに足したうえで、まだ足りない分だけ、
 *    コピーした放送画質を先に、そのあとは画質によらず、録画の古いものから消す。変換を待っている・変換中の
 *    放送画質は、ほかの候補をすべて消したあとに回す。しきい値まで戻ったら止める。
 * 4. 合計がmaxDeletesを超えるなら、期限切れ → 空き容量の順に上限で切る。
 *
 * @param input 判定の入力
 * @returns 消す実体の一覧と集計
 */
export function planRetention(input: RetentionInput): RetentionPlan {
  const excluded = input.excludeMediaIds ?? new Set<number>();
  const live = input.media.filter((m) => !m.kept && !excluded.has(m.mediaId));
  const nowMs = input.now.getTime();

  const expired = input.expire
    ? live
        .filter((m) => m.expiresAt !== null && m.expiresAt.getTime() < nowMs)
        .sort(
          (a, b) =>
            timeOf(a.recordedFrom) - timeOf(b.recordedFrom) ||
            timeOf(a.expiresAt) - timeOf(b.expiresAt) ||
            a.mediaId - b.mediaId,
        )
    : [];
  const expiredIds = new Set(expired.map((m) => m.mediaId));
  const expiredBytes = expired.reduce((sum, m) => sum + (m.sizeBytes ?? 0), 0);

  const lowSpace: RetentionMedia[] = [];
  let belowThreshold = false;
  let shortfallBytes = 0;
  const { capacity } = input;
  if (capacity !== null && capacity.totalBytes > 0) {
    const targetFree = (capacity.totalBytes * input.thresholdPercent) / 100;
    belowThreshold = capacity.freeBytes < targetFree;
    if (belowThreshold) {
      const needed = Math.ceil(targetFree - (capacity.freeBytes + expiredBytes));
      let freed = 0;
      const candidates = live
        .filter((m) => !expiredIds.has(m.mediaId) && (m.sizeBytes ?? 0) > 0)
        .sort(
          (a, b) =>
            rankOf(a) - rankOf(b) ||
            timeOf(a.recordedFrom) - timeOf(b.recordedFrom) ||
            a.mediaId - b.mediaId,
        );
      for (const candidate of candidates) {
        if (freed >= needed) break;
        lowSpace.push(candidate);
        freed += candidate.sizeBytes ?? 0;
      }
      shortfallBytes = Math.max(0, needed - freed);
    }
  }

  const all = [
    ...expired.map((m) => toAction(m, 'expired')),
    ...lowSpace.map((m) => toAction(m, 'low_space')),
  ];
  const limit = Math.max(0, input.maxDeletes);
  const actions = all.slice(0, limit);
  return {
    actions,
    expiredCount: actions.filter((a) => a.reason === 'expired').length,
    lowSpaceCount: actions.filter((a) => a.reason === 'low_space').length,
    totalBytes: actions.reduce((sum, a) => sum + a.sizeBytes, 0),
    belowThreshold,
    shortfallBytes,
    limitReached: all.length > limit,
    skippedByLimit: Math.max(0, all.length - limit),
  };
}

/**
 * 放送画質が、上書きまで{@link OVERWRITE_WARN_WITHIN_MS}を切った（すでに過ぎた見込みも含む）か判定する。
 *
 * @param estimatedOverwriteAt 上書きされる見込みの時刻。見込みがなければnull
 * @param now 現在時刻
 * @param withinMs 上書きまでの時間のしきい値（ミリ秒）
 * @returns 上書きまでの時間がしきい値以下ならtrue
 */
export function isOverwriteRisk(
  estimatedOverwriteAt: Date | null,
  now: Date,
  withinMs: number = OVERWRITE_WARN_WITHIN_MS,
): boolean {
  return (
    estimatedOverwriteAt !== null && estimatedOverwriteAt.getTime() - now.getTime() <= withinMs
  );
}

/**
 * 空き容量の割合を求める。
 *
 * @param capacity 空きと全体の合計（バイト）
 * @returns 空き容量の割合（%）。全体が0ならnull
 */
export function freePercent(capacity: { freeBytes: number; totalBytes: number }): number | null {
  return capacity.totalBytes > 0 ? (capacity.freeBytes / capacity.totalBytes) * 100 : null;
}

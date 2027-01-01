/**
 * 全録の環境の初期化のうち、副作用のない部分。消す表の一覧、確認の前に見せる一覧の型と文を持つ。
 *
 * 実際の削除（DB、ファイル、キュー）は、workerの管理コマンド（`apps/worker/src/cli/reset-commands.ts`）が行う。
 *
 * @see docs/design/reset.md
 * @module
 */
import { z } from 'zod';
import { formatBytes } from './bytes';

/**
 * 初期化で残す表（利用者）。このMiruneでひとつの行（再生の既定など）と、人ごとの登録キーワード。
 * 「設定」ではないため残す。
 *
 * @see docs/design/plain-server.md §4
 */
export const RESET_KEEP_TABLES = ['users', 'user_keywords'] as const;

/**
 * 初期化でTRUNCATEする表（39表）。スキーマの全表からRESET_KEEP_TABLESを引いたものと一致することを、
 * 単体テストで守る（表を足したときに、ここへの追加を忘れると失敗する）。
 * encode_profilesとsettingsは、空にしたあとseedで既定値を入れ直す
 */
export const RESET_TRUNCATE_TABLES = [
  'captures',
  'cm_analyses',
  'caption_lines',
  'recording_captions',
  'recording_transcripts',
  'recording_telops',
  'cm_logos',
  'reservations',
  'reservation_rules',
  'export_files',
  'export_targets',
  'program_media',
  'recordings',
  'programs',
  'series',
  'keeps',
  'keep_owners',
  'series_rules',
  'watch_states',
  'watch_events',
  'recommendation_logs',
  'recommendation_snapshots',
  'recommendation_hidden',
  'program_likes',
  'user_saved_searches',
  'jobs',
  'notifications',
  'channel_health',
  'recording_events',
  'setup_tasks',
  'config_revisions',
  'channels',
  'station_logos',
  'caption_fonts',
  'tuners',
  'tuner_hosts',
  'storages',
  'workers',
  'quality_rules',
  'encode_profiles',
  'settings',
] as const;

/** 確認の一覧に出す、残した番組の名前の最大数 */
export const RESET_KEPT_NAMES_MAX = 10;

const count = z.number().int().nonnegative();
const bytes = z.number().nonnegative();

/** 消さずに残すファイルの理由（名前の形が合わない、シンボリックリンク、保存先の外、通常のファイルではない） */
export const resetUnmatchedReasons = ['name', 'symlink', 'outside', 'kind'] as const;
/** 消さずに残すファイルの理由 */
export type ResetUnmatchedReason = (typeof resetUnmatchedReasons)[number];

/** 初期化の前に見せる、消すものと残すものの集計のスキーマ。大きさはバイト */
export const resetPlanSchema = z.object({
  /** 番組の記録（programs）の件数と、そのうち録画のある番組の数 */
  programs: count,
  programsWithRecording: count,
  /** DR（放送画質）：リングのファイルの数（＝局の数）と大きさ（見かけの大きさ）。録画中の番組の数 */
  ringStations: count,
  ringBytes: bytes,
  recordingNow: count,
  /** 変換済みの番組のファイルの数と大きさ */
  convertedFiles: count,
  convertedBytes: bytes,
  /** 残した番組と、DRのコピーのファイル */
  keptPrograms: count,
  keptCopyFiles: count,
  keptCopyBytes: bytes,
  keptNames: z.array(z.string()),
  keptMore: count,
  timeshiftChannels: count,
  timeshiftNames: z.array(z.string()),
  channels: count,
  tunerHosts: count,
  tuners: count,
  storages: count,
  workers: count,
  qualityRules: count,
  webhookConfigured: z.boolean(),
  users: count,
  backups: count,
  /** 保存先の空き。測れなければnull */
  places: z.array(
    z.object({
      label: z.enum(['ring', 'archive']),
      path: z.string(),
      freeBytes: z.number().nonnegative().nullable(),
    }),
  ),
  /** 消さずに残すファイル（形が合わない、シンボリックリンク、保存先の外など）。先頭から最大50件 */
  unmatched: z.array(z.object({ path: z.string(), reason: z.enum(resetUnmatchedReasons) })),
  unmatchedCount: count,
  /** 確認の前に見せる、ですます調の一覧（formatResetPlanLines） */
  lines: z.array(z.string()),
});
/** 初期化の前に見せる、消すものと残すものの集計 */
export type ResetPlan = z.infer<typeof resetPlanSchema>;

/**
 * 文字の表示幅を数える。全角の文字は2桁として数える。
 *
 * @param text 数える文字列
 * @returns 表示幅（桁数）
 */
export function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) w += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
  return w;
}

/**
 * 3桁ごとに区切った整数にする（12345 → 12,345）。
 *
 * @param value 整数にする数。小数は四捨五入する
 * @returns 3桁ごとにカンマで区切った文字列
 */
export function formatCount(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

/**
 * 一覧の1行に出す名前から、改行などの制御文字を落とす。
 *
 * @param text 名前
 * @returns 制御文字を空白に置き換えて、前後の空白を除いた文字列
 */
export function sanitizeLabel(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

const LABEL_WIDTH = 22;

function row(label: string, body: string): string {
  return `  ${label}${' '.repeat(Math.max(1, LABEL_WIDTH - displayWidth(label)))}${body}`;
}

const REASON_TEXT: Record<ResetUnmatchedReason, string> = {
  name: '名前の形が合わない',
  symlink: 'シンボリックリンク',
  outside: '録画先と保存先の外',
  kind: '通常のファイルではない',
};

/** {@link formatResetPlanLines}の指定 */
export interface PlanLinesOptions {
  /** バックアップの保存先も削除する（直前の1本を除く） */
  purgeBackups?: boolean;
}

/**
 * 確認の前に見せる一覧（ですます調）を作る。reset.shが見出しとホスト名の入力の前に出す。
 * 内部の名前（ring、TS、mirakcなど）は出さない。
 *
 * @param plan 消すものと残すものの集計（`lines`を除く）
 * @param options 一覧の指定
 * @returns 一覧の行
 */
export function formatResetPlanLines(
  plan: Omit<ResetPlan, 'lines'>,
  options: PlanLinesOptions = {},
): string[] {
  const lines: string[] = [];
  lines.push(
    row(
      '番組の記録',
      `${formatCount(plan.programs)}件（録画のある番組${formatCount(plan.programsWithRecording)}件）`,
    ),
  );
  lines.push(
    row(
      'DR（放送画質）',
      plan.ringStations === 0
        ? '録画データはありません'
        : `${formatCount(plan.ringStations)}局分${formatBytes(plan.ringBytes)}${
            plan.recordingNow > 0 ? `（録画中の番組${formatCount(plan.recordingNow)}件を含む）` : ''
          }`,
    ),
  );
  lines.push(
    row(
      '変換済みの番組',
      plan.convertedFiles === 0
        ? 'ありません'
        : `${formatCount(plan.convertedFiles)}本${formatBytes(plan.convertedBytes)}`,
    ),
  );
  if (plan.keptPrograms === 0) {
    lines.push(row('残した番組', 'ありません'));
  } else {
    lines.push(
      row(
        '残した番組',
        `${formatCount(plan.keptPrograms)}件（DRのコピー${formatCount(plan.keptCopyFiles)}本${formatBytes(plan.keptCopyBytes)}）`,
      ),
    );
    for (const name of plan.keptNames) lines.push(`    ・${name}`);
    if (plan.keptMore > 0) lines.push(`    ・ほか${formatCount(plan.keptMore)}件`);
  }
  const shownStations = plan.timeshiftNames.slice(0, 5);
  const moreStations = plan.timeshiftChannels - shownStations.length;
  lines.push(
    row(
      '全録する局',
      plan.timeshiftChannels === 0
        ? `なし／登録した局${formatCount(plan.channels)}局`
        : `${formatCount(plan.timeshiftChannels)}局（${shownStations.join('、')}${
            moreStations > 0 ? `、ほか${formatCount(moreStations)}局` : ''
          }）／登録した局${formatCount(plan.channels)}局`,
    ),
  );
  lines.push(
    row(
      'マシンとチューナー',
      `${formatCount(plan.tunerHosts)}台${formatCount(plan.tuners)}本、保存先${formatCount(plan.storages)}か所、変換ワーカー${formatCount(plan.workers)}台、番組ごとのルール${formatCount(plan.qualityRules)}件`,
    ),
  );
  lines.push(
    row(
      '通知の設定',
      plan.webhookConfigured ? 'DiscordのWebhookあり（削除されます）' : '設定されていません',
    ),
  );
  lines.push(row('利用者', `${formatCount(plan.users)}人（残ります）`));
  lines.push(
    row(
      'バックアップ',
      options.purgeBackups === true
        ? `${formatCount(plan.backups)}本（直前に作成する1本を除いて削除されます）`
        : `${formatCount(plan.backups)}本（残ります）`,
    ),
  );
  const place = (label: 'ring' | 'archive', title: string): string | null => {
    const found = plan.places.find((p) => p.label === label);
    if (found === undefined) return null;
    return `${title} ${found.path} 空き${found.freeBytes === null ? '不明' : formatBytes(found.freeBytes)}`;
  };
  const places = [place('ring', 'DR（放送画質）'), place('archive', '変換済み')].filter(
    (p): p is string => p !== null,
  );
  if (places.length > 0) lines.push(row('録画先と保存先', places.join('、')));
  if (plan.unmatchedCount > 0) {
    lines.push(
      row(
        '削除しないファイル',
        `${formatCount(plan.unmatchedCount)}件（Miruneが作成したファイルの名前の形に合わないため、削除せずに残します）`,
      ),
    );
    for (const item of plan.unmatched.slice(0, 5)) {
      lines.push(`    ・${item.path}（${REASON_TEXT[item.reason]}）`);
    }
    if (plan.unmatchedCount > 5) lines.push(`    ・ほか${formatCount(plan.unmatchedCount - 5)}件`);
  }
  return lines;
}

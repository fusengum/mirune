/**
 * このMirune共通の設定（settingsテーブルの行）の一覧。キーごとにZodのスキーマと既定値を持つ。
 *
 * webとworkerが、設定の読み書きと検証、初期値の投入に同じ定義を使う。
 *
 * @see docs/design/settings.md
 * @module
 */
import { z } from 'zod';
import { DEFAULT_CAPTION_GENRES } from './caption-genres';
import { CM_GENRE_CHOICES, DEFAULT_CM_GENRES } from './cm-genres';
import { DEFAULT_TELOP_ENABLED, DEFAULT_TELOP_GENRES } from './telop-genres';
import { DEFAULT_TRANSCRIPT_ENABLED, DEFAULT_TRANSCRIPT_GENRES } from './transcript-genres';
import { releaseLatestSchema, releaseSourceStateSchema } from '../release/latest';
import { DEFAULT_SETUP_STATE, setupStateSchema } from './setup';
import { updateRollbackStateSchema } from './update-task';
import { DEFAULT_SIGNAL_ERRORS_PER_MINUTE } from './signal-errors';
import { TUNER_ROLE_MODES } from './tuner-roles';

const positiveInt = z.number().int().positive();

/**
 * 設定のキーごとの値のスキーマと既定値。
 *
 * `default`は、行がまだないときの値で、{@link defaultSettings}がシードに使う。
 */
export const settingDefinitions = {
  'storage.free_threshold_percent': { schema: z.number().min(0).max(100), default: 5 },
  'maintenance.time': { schema: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), default: '04:00' },
  'epg.import_interval_minutes': { schema: positiveInt, default: 10 },
  // 番組情報を取り込む局の範囲。timeshiftは全録の局だけ（全録のmirakc Aから）。
  // allは、それ以外の局も、予約・視聴用のmirakc Bが集めた番組情報から取り込む
  'epg.import_scope': { schema: z.enum(['timeshift', 'all']), default: 'all' },
  'reconcile.interval_minutes': { schema: positiveInt, default: 5 },
  'notify.discord_webhook_url': { schema: z.url().nullable(), default: null },
  // ドロップとエラー（変換の元のTEIとCCエラー）の合計が、1分あたりこの件数以上の番組を「基準を超えた番組」とし、
  // 局ごとに1日1回、翌朝にまとめて通知する（signal-errors.ts）。実測は docs/design/retention.md §3
  'notify.signal_error_per_minute': {
    schema: z.number().positive(),
    default: DEFAULT_SIGNAL_ERRORS_PER_MINUTE,
  },
  // falseなら、削除の判定とログだけで消さない（`mirune admin retention-plan`と同じ判定）
  'retention.enabled': { schema: z.boolean(), default: true },
  // 1回の実行で消す番組数の上限（暴走の防止）。上限に当たったら通知し、続きは次の実行が消す
  'retention.max_deletes_per_run': { schema: positiveInt, default: 500 },
  // 設定と番組情報（DB）の毎日のバックアップ。時刻は日本時間。自動削除（maintenance.time、既定04:00）の
  // 直前に取り、削除で何かがおかしくなったときに、削除の前の状態へ戻せるようにする
  'backup.enabled': { schema: z.boolean(), default: true },
  'backup.time': { schema: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), default: '03:30' },
  // 残す世代：日ごとは直近の日数、週ごとは今週より前の週の数
  'backup.keep_daily': { schema: z.number().int().min(1).max(60), default: 7 },
  'backup.keep_weekly': { schema: z.number().int().min(0).max(52), default: 4 },
  // 残した番組の放送画質のコピーを、残してから始めるまで待つ分数。待つ間に「残すのをやめる」と、コピーは始めない
  // （コピーは時間がかかるため）。上書きまで6時間を切った放送画質は待たずに始める
  'keep_copy.start_delay_minutes': { schema: z.number().int().min(0).max(1440), default: 5 },
  // 変換済みの番組にデータ放送を残すか。オフにすると、これから変換する番組の出力からデータ放送を除く（DRには影響しない）
  'convert.keep_data_broadcast': { schema: z.boolean(), default: true },
  // 番組の残し方：convert＝変換して残す、dr＝DR（放送画質）のまま残す（docs/design/dr-store.md）
  'store.mode': { schema: z.enum(['convert', 'dr']), default: 'convert' },
  // 録画の書き出しの速さの上限（MB/秒。0は上限なし。docs/design/export.md §6.2）
  'export.max_mb_per_sec': { schema: z.number().int().min(0).max(1000), default: 20 },
  // 書き出し先が見つからない状態がこの時間続いたら通知する
  'export.missing_notify_hours': { schema: positiveInt, default: 24 },
  // 書き出し済みのファイルが書き出し先にあるかを確かめる間隔（docs/design/export.md §7.4）
  'export.check_interval_hours': { schema: positiveInt, default: 24 },
  // 全録の録画が止まった状態がこの分数続いたら通知する（healthジョブ。docs/design/skeleton.md §4.5）。
  // 設定の反映やmirakcの再起動で数十秒〜1分半ほど録画が途切れるので、それより長くする
  'health.recording_down_minutes': { schema: positiveInt, default: 3 },
  // チューナーのあるマシンが応答しない状態がこの分数続いたら「停止」とし、通知する。マシンの再起動（数分）を
  // 停止と見なさないよう、全録の停止（3分）より長くする。全録の停止の通知は、原因のマシンが分かるあいだは待つ
  'health.host_down_minutes': { schema: positiveInt, default: 5 },
  // 初回設定で選ぶまではnull
  'deployment.pattern': { schema: z.number().int().min(1).max(6).nullable(), default: null },
  'deployment.manage_mirakc_b': { schema: z.boolean(), default: true },
  // 全録（mirakc A）の形（docs/design/timeshift-hot-change.md §4.10）。shardsは全録用のチューナーごとにmirakcを分け、
  // 設定を変えても変えたチューナーの局だけが途切れる。singleは1つのmirakc。既定はshardsで、
  // すでに使っている環境にはマイグレーション0026がsingleを入れる。singleからshardsへは更新のコマンドの移行で変える
  'mirakc.timeshift_layout': { schema: z.enum(['single', 'shards']), default: 'shards' },
  // 予約・視聴用に最低限残すチューナーの台数（地デジ／BS・CS）。0なら求めない。設定画面の台数の検証が使う
  'tuners.min_reserve_gr': { schema: z.number().int().min(0).max(16), default: 0 },
  'tuners.min_reserve_bs_cs': { schema: z.number().int().min(0).max(16), default: 0 },
  // チューナーの用途の決め方（docs/design/settings-rethink.md §6）。autoはMiruneが決める（保存のたびに決め直し、
  // 画面から来た用途は使わない）。manualは利用者が1台ずつ決める。新しく入れる環境はauto。すでに使っている環境は
  // マイグレーション0030がmanualを入れ、設定の「チューナー」で切り替える
  'tuners.role_mode': { schema: z.enum(TUNER_ROLE_MODES), default: 'auto' },
  // CM解析する番組のジャンル（ARIBの大分類。cm-genres.ts、docs/design/cm-detection.md §4.23）。既定は
  // 「よく見るジャンル」（ドラマ、アニメ・特撮、バラエティ、映画）。通販の番組は、この設定によらず解析しない。
  // 空なら、どの番組もCM解析しない。webが整えてから書く（normalizeCmGenres）
  'cm.genres': {
    schema: z
      .array(
        z
          .number()
          .int()
          .refine((lv1) => (CM_GENRE_CHOICES as readonly number[]).includes(lv1)),
      )
      .max(CM_GENRE_CHOICES.length),
    default: [...DEFAULT_CM_GENRES],
  },
  // 字幕を取り出す番組のジャンル（ARIBの大分類。caption-genres.ts、docs/design/caption-search.md §2.6）。既定はすべて。
  // 空なら、どの番組の字幕も取り出さない。webが整えてから書く（normalizeCaptionGenres）
  'captions.genres': {
    schema: z
      .array(
        z
          .number()
          .int()
          .refine((lv1) => (CM_GENRE_CHOICES as readonly number[]).includes(lv1)),
      )
      .max(CM_GENRE_CHOICES.length),
    default: [...DEFAULT_CAPTION_GENRES],
  },
  // 音声の文字起こし（docs/design/transcript-search.md §7.5）。enabledは、asrを入れた環境でのみ効く（既定はオン）。
  // genresは文字起こしする番組のジャンル（ARIBの大分類）で、既定はすべて。空なら、どの番組も起こさない。
  // webが整えてから書く（normalizeTranscriptGenres）。通販は、この設定によらず起こさない
  'transcripts.enabled': { schema: z.boolean(), default: DEFAULT_TRANSCRIPT_ENABLED },
  'transcripts.genres': {
    schema: z
      .array(
        z
          .number()
          .int()
          .refine((lv1) => (CM_GENRE_CHOICES as readonly number[]).includes(lv1)),
      )
      .max(CM_GENRE_CHOICES.length),
    default: [...DEFAULT_TRANSCRIPT_GENRES],
  },
  // テロップの読み取り（docs/design/transcript-search.md §8.6）。enabledは、asrを入れた環境でのみ効く（既定はオン）。
  // genresは読み取る番組のジャンル（ARIBの大分類）で、既定は情報・ワイドショー、バラエティ、ドキュメンタリー・教養。
  // 空なら、どの番組も読まない。通販は、この設定によらず読まない
  'telops.enabled': { schema: z.boolean(), default: DEFAULT_TELOP_ENABLED },
  'telops.genres': {
    schema: z
      .array(
        z
          .number()
          .int()
          .refine((lv1) => (CM_GENRE_CHOICES as readonly number[]).includes(lv1)),
      )
      .max(CM_GENRE_CHOICES.length),
    default: [...DEFAULT_TELOP_GENRES],
  },
  // 初期設定ウィザードの進み具合と下書き。完了のマーカー（completedAt）が付くまで、ほかの画面の代わりに
  // ウィザードを出す。管理コマンドで全録を始めた環境は、最初に開いたときにマーカーを付ける（decideSetupGate）
  'setup.wizard': { schema: setupStateSchema, default: DEFAULT_SETUP_STATE },
  // ユーザーを覚える端末のCookie（`mirune-viewer`）に署名する鍵（base64の32バイト。docs/design/users.md §3）。
  // nullは未作成で、はじめてCookieを出すときにwebが作る。画面とAPIの応答には出さない
  'viewers.cookie_key': { schema: z.string().min(40).nullable(), default: null },
  // 受信コマンドの手入力を許すか（既定は許さない＝機種の一覧から選ぶ形のコマンドだけ。docs/design/tuner-command.md）。
  // 管理コマンドの`access custom-command-on / custom-command-off`で変える。インストーラーが許したとき
  // （.envのMIRUNE_ALLOW_CUSTOM_TUNER_COMMAND）も許す
  'tuner.custom_command': { schema: z.boolean(), default: false },
  // 番組のシリーズをまとめ直した決まりのバージョン（SERIES_RULES_VERSION）。nullは、まだ流していない。
  // coordinatorが起動のときに、定数と違えば1回流して書く（docs/design/search.md §2.4.1）
  'series.rules_version': { schema: z.number().int().positive().nullable(), default: null },
  // 新しいバージョンの確認の間隔（時間）。coordinatorが定期のジョブに使う（docs/design/release-update.md §5.3）
  'release.settings': {
    schema: z.object({ checkIntervalHours: z.number().int().min(1).max(168) }),
    default: { checkIntervalHours: 24 },
  },
  // coordinatorが確かめている取得元。確認しない（未設定）ならnull
  'release.source': { schema: releaseSourceStateSchema.nullable(), default: null },
  // 最後の確認の結果。まだ確かめていなければnull
  'release.latest': { schema: releaseLatestSchema.nullable(), default: null },
  // Miruneのインストーラーで用意したチューナーPCの、バージョンと更新の要否。鍵はマシンのID。coordinatorのマシンの確認が書く
  // （docs/design/release-update.md §10）
  'machines.tuner_pc': {
    schema: z.record(
      z.string(),
      z.object({ version: z.string(), tunerPcHash: z.string(), needsUpdate: z.boolean() }),
    ),
    default: {},
  },
  // 元のバージョンに復元できるか。update.shが書き、復元のあとにnullにする（docs/design/release-update.md §8.2）。
  // シェルが書く値なので、形が違えばnull（復元できない）として読む
  'release.rollback': { schema: updateRollbackStateSchema.nullable().catch(null), default: null },
} as const;

/** 設定のキー */
export type SettingKey = keyof typeof settingDefinitions;

/** 設定のキーの一覧 */
export const settingKeys = Object.keys(settingDefinitions) as SettingKey[];

/** キーに対応する設定の値の型 */
export type SettingValue<K extends SettingKey> = z.infer<(typeof settingDefinitions)[K]['schema']>;

/**
 * 設定の値をキーのスキーマで検証する。
 *
 * @param key 設定のキー
 * @param value 検証する値
 * @returns 検証を通った値
 * @throws {ZodError} 値がスキーマに合わないとき
 */
export function parseSetting<K extends SettingKey>(key: K, value: unknown): SettingValue<K> {
  return settingDefinitions[key].schema.parse(value) as SettingValue<K>;
}

/**
 * 全キーの既定値を返す。行がまだないときのシードに使う。
 *
 * @returns キーと既定値の組の一覧
 */
export function defaultSettings(): { key: SettingKey; value: unknown }[] {
  return settingKeys.map((key) => ({ key, value: settingDefinitions[key].default }));
}

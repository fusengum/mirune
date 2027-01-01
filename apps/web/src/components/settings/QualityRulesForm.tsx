/**
 * 「番組ごとのルール」の編集フォーム。
 *
 * ルールの一覧を上から順に当てはめる条件として編集し、ルールのAPIへまとめて保存する。
 *
 * @see docs/design/convert-rules.md §4
 * @module
 */

'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import {
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  type MatchKind,
  type QualityTier,
  duplicateRuleIndexes,
  qualityRuleInputSchema,
  qualityTiers,
  type StoreMode,
} from '@mirune/shared/domain';
import { qualityLabels } from '../../lib/format';
import {
  CHANNEL_DEFAULTS_NOTE,
  CHANNEL_DEFAULTS_SUMMARY,
  RULES_EMPTY_TEXT,
  RULES_INVALID_TEXT,
  RULES_REVERT,
  RULES_SAVE,
  RULES_SAVED_TEXT,
  RULE_ADD,
  RULE_ALL_CHANNELS,
  RULE_AUTO_KEEP_LABEL,
  RULE_AUTO_KEEP_NOTE,
  RULE_CHANNEL_LABEL,
  RULE_DELETE,
  RULE_DUPLICATE_TEXT,
  RULE_ENABLED_LABEL,
  RULE_GENRE_LABEL,
  RULE_KEYWORD_LABEL,
  RULE_KEYWORD_NOTE,
  RULE_KEYWORD_PLACEHOLDER,
  RULE_KEYWORD_REQUIRED_TEXT,
  RULE_KIND_LABEL,
  RULE_KIND_LABELS,
  RULE_MATCH_LABEL,
  RULE_MATCH_LINK,
  RULE_MOVE_DOWN,
  RULE_MOVE_UP,
  RULE_NO_VALUE_TEXT,
  RULE_PROFILE_AUTO,
  RULE_PROFILE_LABEL,
  RULE_PROFILE_SKIP,
  RULE_SKIP_NOTE,
  RULE_QUALITY_KEEP,
  RULE_QUALITY_LABEL,
  RULE_RETENTION_INVALID_TEXT,
  RULE_RETENTION_LABEL,
  RULE_RETENTION_NOTE,
  RULE_RETENTION_PLACEHOLDER,
  RULE_UNSAVED_MATCH,
  genreOptionName,
  matchCountText,
  ruleSearchHref,
} from '../../lib/rules-messages';
import {
  QUALITY_UNUSED_NOTE,
  RULE_SKIP_UNUSED_NOTE,
  SAVE_FAILED_TEXT,
} from '../../lib/settings-messages';
import type { RulesSettings, SettingsRule } from '../../lib/settings-rules';
import styles from './Settings.module.css';

/** 変換の設定の選択肢「変換しない」の値（変換の設定のidは数字なので重ならない） */
const SKIP_VALUE = 'skip';

/** 選べるジャンルの大分類（番組情報の番号。11までと「その他」） */
const GENRE_CHOICES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15] as const;

/** ルール1件の編集中の値 */
interface Draft {
  /** 画面の中で行を見分けるキー（保存済みのルールのidとは別） */
  key: number;
  /** 保存済みのルールのid。追加したばかりならundefined */
  id?: number;
  /** ルールを有効にするか */
  enabled: boolean;
  /** 条件の種類 */
  matchKind: MatchKind;
  /** 条件の文字列（キーワードなど） */
  pattern: string;
  /** 対象の局のid。nullなら全局 */
  channelId: number | null;
  /** 変換の画質。nullなら局の設定のまま */
  quality: QualityTier | null;
  /** 使用する変換の設定のid。nullなら自動 */
  profileId: number | null;
  /** 入力中の文字列。空は「局の設定のまま」 */
  retentionDays: string;
  /** 条件に合う番組を自動で残すか */
  autoKeep: boolean;
  /** 変換の設定の「変換しない」。選ぶと画質と番組を残す期間は使わない */
  skipConvert: boolean;
  /** 利用者が触った（触るまでは、入力の問題を警告として出さない） */
  touched: boolean;
}

/** 行を見分けるキーの最後の値 */
let lastKey = 0;
/**
 * 行を見分けるキーを振る（画面の中でのみ使う。保存済みのルールのidとは別）。
 *
 * @returns 新しいキー
 */
const newKey = (): number => {
  lastKey += 1;
  return lastKey;
};

/**
 * 保存済みのルールを編集中の値にする。
 *
 * @param rule 保存済みのルール
 * @param key 行を見分けるキー
 * @returns 編集中の値
 */
const toDraft = (rule: SettingsRule, key: number): Draft => ({
  key,
  id: rule.id,
  enabled: rule.enabled,
  matchKind: rule.matchKind,
  pattern: rule.pattern,
  channelId: rule.channelId,
  quality: rule.quality,
  profileId: rule.profileId,
  retentionDays: rule.retentionDays === null ? '' : String(rule.retentionDays),
  autoKeep: rule.autoKeep,
  skipConvert: rule.skipConvert,
  touched: true,
});

/**
 * 入力中の保持期間を数にする。
 *
 * @param draft 編集中の値
 * @returns 保持期間（日）。空ならnull
 */
const retentionOf = (draft: Draft): number | null =>
  draft.retentionDays.trim() === '' ? null : Number(draft.retentionDays);

const toInput = (draft: Draft) => ({
  ...(draft.id === undefined ? {} : { id: draft.id }),
  enabled: draft.enabled,
  matchKind: draft.matchKind,
  pattern: draft.pattern,
  channelId: draft.channelId,
  quality: draft.quality,
  profileId: draft.profileId,
  retentionDays: retentionOf(draft),
  autoKeep: draft.autoKeep,
  skipConvert: draft.skipConvert,
});

/**
 * 1件のルールの入力の問題を、画面の言葉の文にする。
 *
 * @param draft 編集中の値
 * @returns 問題の文。問題がなければnull
 */
function problemOf(draft: Draft): string | null {
  const days = retentionOf(draft);
  if (
    days !== null &&
    !(Number.isInteger(days) && days >= MIN_RETENTION_DAYS && days <= MAX_RETENTION_DAYS)
  ) {
    return RULE_RETENTION_INVALID_TEXT;
  }
  if (draft.matchKind === 'keyword' && draft.pattern.trim() === '')
    return RULE_KEYWORD_REQUIRED_TEXT;
  const parsed = qualityRuleInputSchema.safeParse(toInput(draft));
  if (parsed.success) return null;
  const message = parsed.error.issues[0]?.message ?? RULES_INVALID_TEXT;
  return message.includes('どれか') ? RULE_NO_VALUE_TEXT : message;
}

const conditionOf = (rule: {
  matchKind: MatchKind;
  pattern: string;
  channelId: number | null;
}): string => `${rule.matchKind}\u0000${rule.pattern.trim()}\u0000${rule.channelId ?? ''}`;

/**
 * 番組ごとのルールを表示する。上のルールから順に当てはめる。ルールが0件のときは、一言と追加のボタンのみを出す
 * （何も設定しなくても、ジャンルに合わせておまかせで変換する）。局の既定は別の枠（ChannelDefaultsCard）。
 */
export function QualityRulesForm({
  initial,
  storeMode = 'convert',
}: {
  /** 保存済みのルール、局、変換の設定 */
  initial: RulesSettings;
  /**
   * 番組の残し方。DR（放送画質）のまま残す間は、画質と変換の設定（「変換しない」を含む）を使用しないので入力を止め、
   * 保持期間と自動で残すのみ変えられる（docs/design/dr-store.md §16.4）
   */
  storeMode?: StoreMode;
}) {
  const dr = storeMode === 'dr';
  const draftsOf = (data: RulesSettings) => data.rules.map((rule) => toDraft(rule, newKey()));
  const [data, setData] = useState(initial);
  const [drafts, setDrafts] = useState<Draft[]>(() => draftsOf(initial));
  const [defaults, setDefaults] = useState<Map<number, number | null>>(
    () => new Map(initial.channels.map((c) => [c.id, c.defaultProfileId])),
  );
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);

  const dirty = useMemo(() => {
    const current = JSON.stringify(drafts.map((d) => toInput(d)));
    const saved = JSON.stringify(data.rules.map((rule) => toInput(toDraft(rule, 0))));
    const defaultsChanged = data.channels.some(
      (c) => (defaults.get(c.id) ?? null) !== c.defaultProfileId,
    );
    return current !== saved || defaultsChanged;
  }, [drafts, data, defaults]);

  const duplicates = useMemo(() => new Set(duplicateRuleIndexes(drafts)), [drafts]);
  const problems = drafts.map(problemOf);
  const invalid = problems.some((problem) => problem !== null);

  const update = (key: number, patch: Partial<Draft>) => {
    setDrafts((list) => list.map((d) => (d.key === key ? { ...d, ...patch, touched: true } : d)));
    setResult(null);
  };
  const move = (index: number, delta: -1 | 1) => {
    setDrafts((list) => {
      const target = index + delta;
      if (target < 0 || target >= list.length) return list;
      const next = [...list];
      const a = next[index];
      const b = next[target];
      if (a === undefined || b === undefined) return list;
      next[index] = b;
      next[target] = a;
      return next;
    });
    setResult(null);
  };
  const add = () => {
    setDrafts((list) => [
      ...list,
      {
        key: newKey(),
        enabled: true,
        matchKind: 'keyword',
        pattern: '',
        channelId: null,
        quality: 'high',
        profileId: null,
        retentionDays: '',
        autoKeep: false,
        skipConvert: false,
        touched: false,
      },
    ]);
    setResult(null);
  };

  const revert = () => {
    setDrafts(draftsOf(data));
    setDefaults(new Map(data.channels.map((c) => [c.id, c.defaultProfileId])));
    setResult(null);
  };

  const save = async () => {
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch('/api/settings/rules', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rules: drafts.map((d) => toInput(d)),
          channelDefaults: data.channels.map((c) => ({
            id: c.id,
            defaultProfileId: defaults.get(c.id) ?? null,
          })),
        }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { issues?: string[] } | null;
        setResult({
          tone: 'danger',
          text:
            body?.issues === undefined || body.issues.length === 0
              ? SAVE_FAILED_TEXT
              : `${RULES_INVALID_TEXT}${body.issues.join(' ')}`,
        });
        return;
      }
      // 保存でidが決まるので、読み直して画面の状態を置き換える
      const fresh = await fetch('/api/settings/rules');
      if (fresh.ok) {
        const next = (await fresh.json()) as RulesSettings;
        setData(next);
        setDrafts(draftsOf(next));
        setDefaults(new Map(next.channels.map((c) => [c.id, c.defaultProfileId])));
      }
      setResult({ tone: 'ok', text: RULES_SAVED_TEXT });
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  const channelOptions = data.channels;
  const showDefaults = channelOptions.some((c) => c.timeshiftEnabled);
  const anyDefaultSet = data.channels.some((c) => c.defaultProfileId !== null);
  const disabled = busy;
  const empty = drafts.length === 0;

  return (
    <>
      <section className={styles.card} aria-label="ルールの一覧">
        {dr ? <p className={styles.cardNote}>{QUALITY_UNUSED_NOTE}</p> : null}
        {empty ? <p className={styles.cardNote}>{RULES_EMPTY_TEXT}</p> : null}
        {empty ? null : (
          <ol className={styles.editList}>
            {drafts.map((rule, index) => {
              const saved =
                rule.id === undefined ? undefined : data.rules.find((r) => r.id === rule.id);
              const sameCondition =
                saved !== undefined &&
                conditionOf(saved) === conditionOf({ ...rule, pattern: rule.pattern });
              const count = saved === undefined ? undefined : data.matches[saved.id];
              const href = ruleSearchHref(rule);
              const problem = rule.touched ? (problems[index] ?? null) : null;
              return (
                <li key={rule.key} className={styles.editItem} data-disabled={!rule.enabled}>
                  <div className={styles.editHead}>
                    <span className={styles.strong}>ルール{index + 1}</span>
                    <label className={styles.check}>
                      <input
                        type="checkbox"
                        checked={rule.enabled}
                        disabled={disabled}
                        onChange={(event) => {
                          update(rule.key, { enabled: event.target.checked });
                        }}
                      />
                      {RULE_ENABLED_LABEL}
                    </label>
                    <>
                      <button
                        type="button"
                        className={styles.button}
                        disabled={disabled || index === 0}
                        onClick={() => {
                          move(index, -1);
                        }}
                      >
                        {RULE_MOVE_UP}
                      </button>
                      <button
                        type="button"
                        className={styles.button}
                        disabled={disabled || index === drafts.length - 1}
                        onClick={() => {
                          move(index, 1);
                        }}
                      >
                        {RULE_MOVE_DOWN}
                      </button>
                      <button
                        type="button"
                        className={`${styles.button} ${styles.dangerButton}`}
                        disabled={disabled}
                        onClick={() => {
                          setDrafts((list) => list.filter((d) => d.key !== rule.key));
                          setResult(null);
                        }}
                      >
                        {RULE_DELETE}
                      </button>
                    </>
                  </div>
                  <div className={styles.fieldRow}>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>{RULE_KIND_LABEL}</span>
                      <select
                        className={styles.select}
                        value={rule.matchKind}
                        disabled={disabled}
                        onChange={(event) => {
                          const matchKind = event.target.value as MatchKind;
                          update(rule.key, {
                            matchKind,
                            pattern: matchKind === 'genre' ? '7' : '',
                          });
                        }}
                      >
                        <option value="keyword">{RULE_KIND_LABELS.keyword}</option>
                        <option value="genre">{RULE_KIND_LABELS.genre}</option>
                      </select>
                    </label>
                    {rule.matchKind === 'keyword' ? (
                      <label className={`${styles.field} ${styles.wideField}`}>
                        <span className={styles.fieldLabel}>{RULE_KEYWORD_LABEL}</span>
                        <input
                          className={styles.input}
                          type="text"
                          maxLength={100}
                          value={rule.pattern}
                          disabled={disabled}
                          placeholder={RULE_KEYWORD_PLACEHOLDER}
                          onChange={(event) => {
                            update(rule.key, { pattern: event.target.value });
                          }}
                        />
                      </label>
                    ) : (
                      <label className={styles.field}>
                        <span className={styles.fieldLabel}>{RULE_GENRE_LABEL}</span>
                        <select
                          className={styles.select}
                          value={rule.pattern}
                          disabled={disabled}
                          onChange={(event) => {
                            update(rule.key, { pattern: event.target.value });
                          }}
                        >
                          {GENRE_CHOICES.map((lv1) => (
                            <option key={lv1} value={String(lv1)}>
                              {genreOptionName(lv1)}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>{RULE_CHANNEL_LABEL}</span>
                      <select
                        className={styles.select}
                        value={rule.channelId ?? ''}
                        disabled={disabled}
                        onChange={(event) => {
                          update(rule.key, {
                            channelId:
                              event.target.value === '' ? null : Number(event.target.value),
                          });
                        }}
                      >
                        <option value="">{RULE_ALL_CHANNELS}</option>
                        {channelOptions.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className={styles.fieldRow}>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>{RULE_QUALITY_LABEL}</span>
                      <select
                        className={styles.select}
                        value={rule.quality ?? ''}
                        disabled={disabled || dr || rule.skipConvert}
                        onChange={(event) => {
                          update(rule.key, {
                            quality:
                              event.target.value === ''
                                ? null
                                : (event.target.value as QualityTier),
                          });
                        }}
                      >
                        <option value="">{RULE_QUALITY_KEEP}</option>
                        {qualityTiers.map((tier) => (
                          <option key={tier} value={tier}>
                            {qualityLabels[tier]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>{RULE_PROFILE_LABEL}</span>
                      <select
                        className={styles.select}
                        value={rule.skipConvert ? SKIP_VALUE : (rule.profileId ?? '')}
                        disabled={disabled || dr}
                        onChange={(event) => {
                          const value = event.target.value;
                          update(
                            rule.key,
                            value === SKIP_VALUE
                              ? {
                                  skipConvert: true,
                                  profileId: null,
                                  quality: null,
                                  retentionDays: '',
                                }
                              : {
                                  skipConvert: false,
                                  profileId: value === '' ? null : Number(value),
                                },
                          );
                        }}
                      >
                        <option value="">{RULE_PROFILE_AUTO}</option>
                        <option value={SKIP_VALUE}>{RULE_PROFILE_SKIP}</option>
                        {data.profiles.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className={styles.field}>
                      <span className={styles.fieldLabel}>{RULE_RETENTION_LABEL}</span>
                      <input
                        className={`${styles.input} ${styles.numInput}`}
                        type="number"
                        inputMode="numeric"
                        min={MIN_RETENTION_DAYS}
                        max={MAX_RETENTION_DAYS}
                        value={rule.retentionDays}
                        disabled={disabled || rule.skipConvert}
                        placeholder={RULE_RETENTION_PLACEHOLDER}
                        onChange={(event) => {
                          update(rule.key, { retentionDays: event.target.value });
                        }}
                      />
                    </label>
                    <label className={styles.check}>
                      <input
                        type="checkbox"
                        checked={rule.autoKeep}
                        disabled={disabled}
                        onChange={(event) => {
                          update(rule.key, { autoKeep: event.target.checked });
                        }}
                      />
                      {RULE_AUTO_KEEP_LABEL}
                    </label>
                  </div>
                  {rule.skipConvert ? (
                    <p className={styles.cardNote}>{dr ? RULE_SKIP_UNUSED_NOTE : RULE_SKIP_NOTE}</p>
                  ) : null}
                  {problem === null ? null : (
                    <p className={styles.notice} data-tone="danger" role="alert">
                      {problem}
                    </p>
                  )}
                  {duplicates.has(index) ? (
                    <p className={styles.notice} data-tone="warn">
                      {RULE_DUPLICATE_TEXT}
                    </p>
                  ) : null}
                  <p className={styles.cardNote}>
                    {RULE_MATCH_LABEL}：
                    {saved !== undefined && sameCondition && count !== undefined
                      ? matchCountText(count)
                      : RULE_UNSAVED_MATCH}
                    {saved !== undefined && sameCondition && href !== null ? (
                      <>
                        {' '}
                        <Link href={href}>{RULE_MATCH_LINK}</Link>
                      </>
                    ) : null}
                  </p>
                </li>
              );
            })}
          </ol>
        )}
        {empty ? null : (
          <>
            <p className={styles.cardNote}>{RULE_KEYWORD_NOTE}</p>
            <p className={styles.cardNote}>{RULE_AUTO_KEEP_NOTE}</p>
            <p className={styles.cardNote}>{RULE_RETENTION_NOTE}</p>
          </>
        )}
        <div className={styles.actions}>
          <button type="button" className={styles.button} disabled={disabled} onClick={add}>
            {RULE_ADD}
          </button>
          {dirty ? (
            <>
              <button
                type="button"
                className={`${styles.button} ${styles.primary}`}
                disabled={disabled || invalid}
                aria-busy={busy}
                onClick={() => {
                  void save();
                }}
              >
                {RULES_SAVE}
              </button>
              <button type="button" className={styles.button} disabled={disabled} onClick={revert}>
                {RULES_REVERT}
              </button>
            </>
          ) : null}
        </div>

        {result === null ? null : (
          <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
            {result.text}
          </p>
        )}
      </section>

      {showDefaults ? (
        <section className={styles.card} aria-label={CHANNEL_DEFAULTS_SUMMARY}>
          <details className={styles.details} open={anyDefaultSet}>
            <summary className={styles.summary}>{CHANNEL_DEFAULTS_SUMMARY}</summary>
            <div className={styles.detailsBody}>
              <p className={styles.cardNote}>{CHANNEL_DEFAULTS_NOTE}</p>
              {channelOptions
                .filter((c) => c.timeshiftEnabled)
                .map((c) => (
                  <label key={c.id} className={styles.field}>
                    <span className={styles.fieldLabel}>{c.name}</span>
                    <select
                      className={styles.select}
                      value={defaults.get(c.id) ?? ''}
                      disabled={disabled || dr}
                      onChange={(event) => {
                        const value = event.target.value === '' ? null : Number(event.target.value);
                        setDefaults((map) => new Map(map).set(c.id, value));
                        setResult(null);
                      }}
                    >
                      <option value="">{RULE_PROFILE_AUTO}</option>
                      {data.profiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              <div className={styles.actions}>
                <button
                  type="button"
                  className={`${styles.button} ${styles.primary}`}
                  disabled={disabled || invalid || !dirty}
                  aria-busy={busy}
                  onClick={() => {
                    void save();
                  }}
                >
                  {RULES_SAVE}
                </button>
              </div>
            </div>
          </details>
        </section>
      ) : null}
    </>
  );
}

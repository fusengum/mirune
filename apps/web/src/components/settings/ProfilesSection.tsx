/**
 * 「変換」の画面の、ジャンル別の変換の設定の一覧と編集。
 *
 * 変換の設定のAPI（`/api/settings/encoding/profiles`）へ、追加・更新・削除・並び替えを送る。
 *
 * @see docs/design/convert-rules.md §4
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import {
  type DeinterlaceMode,
  type FpsMode,
  type QualityParams,
  deinterlaceModes,
  fpsModes,
  isChangedFromBuiltin,
  overlappingGenres,
  qualityTiers,
} from '@mirune/shared/domain';
import { qualityLabels } from '../../lib/format';
import {
  DEINTERLACE_LABELS,
  FPS_LABELS,
  PROFILES_DETAILS_NOTE,
  PROFILES_DETAILS_SUMMARY,
  PROFILES_LEAD,
  PROFILES_ORDER_NOTE,
  PROFILES_TITLE,
  PROFILE_ADD,
  PROFILE_BUILTIN_TAG,
  PROFILE_CANCEL_ADD,
  PROFILE_CHANGED_TAG,
  PROFILE_DEINTERLACE_LABEL,
  PROFILE_DELETE,
  PROFILE_DELETED_TEXT,
  PROFILE_EXTRA_TAG,
  PROFILE_FPS_LABEL,
  PROFILE_FPS_NOTE,
  PROFILE_GENRES_LABEL,
  PROFILE_GENRES_NOTE,
  PROFILE_NAME_LABEL,
  PROFILE_NAME_REQUIRED_TEXT,
  PROFILE_NEW_NAME,
  PROFILE_NO_CATCH_ALL_TEXT,
  PROFILE_NAME_TAKEN_TEXT,
  PROFILE_QUALITY_LABEL,
  PROFILE_QUALITY_NOTE,
  PROFILE_QVBR_INVALID_TEXT,
  PROFILE_RESET,
  PROFILE_RESET_DONE_TEXT,
  PROFILE_SAVE,
  PROFILE_SAVED_TEXT,
  PROFILE_SCALE_LABEL,
  PROFILE_SCALE_NOTE,
  PROFILE_SCALE_ORIGINAL,
  RULE_MOVE_DOWN,
  RULE_MOVE_UP,
  SCALE_PRESETS,
  genreOptionName,
  genreOverlapText,
  profileDeleteConfirm,
  profileGenresText,
  profileInUseText,
  profileResetConfirm,
  profileUsageText,
  qualityValuesText,
  scaleLabel,
  scaleValue,
} from '../../lib/rules-messages';
import { SAVE_FAILED_TEXT } from '../../lib/settings-messages';
import type { SettingsProfile } from '../../lib/settings-encoding';
import { ConfirmDialog } from './ConfirmDialog';
import styles from './Settings.module.css';

const GENRE_CHOICES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15] as const;

type Scale = { width: number; height: number } | undefined;

/** 変換の設定の編集中の値 */
interface Draft {
  /** 変換の設定の名前 */
  name: string;
  /** 対象のジャンル（番組情報の大分類の番号） */
  genres: number[];
  /** コマ数の扱い */
  fpsMode: FpsMode;
  /** インターレース解除の方式 */
  deinterlace: DeinterlaceMode;
  /** 入力中の文字列（高画質・標準・長時間の順） */
  qvbr: [string, string, string];
  /** 入力中の解像度（`幅x高さ`の文字列。高画質・標準・長時間の順。空なら元のまま） */
  scale: [string, string, string];
}

const draftOf = (profile: SettingsProfile | null): Draft => {
  const q = profile?.qualityParams;
  return {
    name: profile?.name ?? PROFILE_NEW_NAME,
    genres: profile === null ? [] : [...profile.genreLv1],
    fpsMode: profile?.fpsMode ?? 'cfr60',
    deinterlace: profile?.deinterlace ?? 'bwdif',
    qvbr: [String(q?.high.qvbr ?? 32), String(q?.standard.qvbr ?? 36), String(q?.long.qvbr ?? 40)],
    scale: [scaleValue(q?.high.scale), scaleValue(q?.standard.scale), scaleValue(q?.long.scale)],
  };
};

const parseScale = (value: string): Scale => {
  const [width, height] = value.split('x').map(Number);
  return width === undefined || height === undefined || !(width > 0) || !(height > 0)
    ? undefined
    : { width, height };
};

/**
 * 入力中の値を送る形にする。
 *
 * @param draft 編集中の値
 * @returns 送る形の画質の値。画質の値が0〜51の整数でなければnull
 */
function toQualityParams(draft: Draft): QualityParams | null {
  const tiers = qualityTiers.map((_, index) => {
    const text = (draft.qvbr[index] ?? '').trim();
    const qvbr = text === '' ? Number.NaN : Number(text);
    if (!Number.isInteger(qvbr) || qvbr < 0 || qvbr > 51) return null;
    const scale = parseScale(draft.scale[index] ?? '');
    return { qvbr, ...(scale === undefined ? {} : { scale }) };
  });
  const [high, standard, long] = tiers;
  if (high == null || standard == null || long == null) return null;
  return { high, standard, long };
}

const dirtyKey = (draft: Draft) =>
  JSON.stringify([
    draft.name.trim(),
    [...draft.genres].sort((a, b) => a - b),
    draft.fpsMode,
    draft.deinterlace,
    draft.qvbr.map((v) => v.trim()),
    draft.scale,
  ]);

/**
 * 同梱の値から変えてあるか（画面の「変更済み」）を調べる。
 *
 * @param profile 調べる変換の設定
 * @returns 変えてあればtrue
 */
const changedFromBuiltin = (profile: SettingsProfile): boolean =>
  isChangedFromBuiltin({
    name: profile.name,
    genreLv1: profile.genreLv1,
    fpsMode: profile.fpsMode,
    deinterlace: profile.deinterlace,
    qualityParams: profile.qualityParams,
    extraArgsCount: profile.extraArgsCount,
  });

type Notify = (tone: 'ok' | 'danger', text: string) => void;

/** 変換の設定1つぶんの編集（名前、対象のジャンル、コマ数、インターレース解除、画質の値と解像度）を表示する。profileがnullなら追加 */
function ProfileEditCard({
  profile,
  index,
  count,
  overlaps,
  onMove,
  onChanged,
  onCancelAdd,
  notify,
}: {
  /** 編集する変換の設定。nullなら追加 */
  profile: SettingsProfile | null;
  /** 一覧での位置（0始まり） */
  index: number;
  /** 一覧の件数 */
  count: number;
  /** ジャンルごとの、重なっている別の変換の設定の名前 */
  overlaps: Map<number, string[]>;
  /** 並び順を1つ上（-1）か下（1）へ動かす */
  onMove: (delta: -1 | 1) => void;
  /** 保存・削除したあとに呼ぶ */
  onChanged: () => void;
  /** 追加を取りやめたときに呼ぶ */
  onCancelAdd: () => void;
  /** 結果を一覧の上に表示する */
  notify: Notify;
}) {
  const original = useMemo(() => draftOf(profile), [profile]);
  const [draft, setDraft] = useState<Draft>(original);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<'reset' | 'delete' | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const qualityParams = toQualityParams(draft);
  const problem =
    draft.name.trim() === ''
      ? PROFILE_NAME_REQUIRED_TEXT
      : qualityParams === null
        ? PROFILE_QVBR_INVALID_TEXT
        : null;
  const dirty = profile === null || dirtyKey(draft) !== dirtyKey(original);
  const builtin = profile?.isBuiltin === true;
  const changed = profile !== null && builtin && changedFromBuiltin(profile);

  const set = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setMessage(null);
  };
  const setTier = (key: 'qvbr' | 'scale', index: number, value: string) => {
    setDraft((d) => {
      const next = [...d[key]] as [string, string, string];
      next[index] = value;
      return { ...d, [key]: next };
    });
    setMessage(null);
  };

  const request = async (
    url: string,
    method: 'POST' | 'PUT' | 'DELETE',
    body: unknown,
    doneText: string,
  ) => {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(url, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as {
          error?: string;
          rules?: number;
          channels?: number;
        } | null;
        setMessage(
          data?.error === 'in_use'
            ? profileInUseText({ rules: data.rules ?? 0, channels: data.channels ?? 0 })
            : data?.error === 'no_catch_all'
              ? PROFILE_NO_CATCH_ALL_TEXT
              : data?.error === 'name_taken'
                ? PROFILE_NAME_TAKEN_TEXT
                : SAVE_FAILED_TEXT,
        );
        return;
      }
      notify('ok', doneText);
      onChanged();
    } catch {
      setMessage(SAVE_FAILED_TEXT);
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  const save = () => {
    if (qualityParams === null || problem !== null) return;
    void request(
      profile === null
        ? '/api/settings/encoding/profiles'
        : `/api/settings/encoding/profiles/${profile.id}`,
      profile === null ? 'POST' : 'PUT',
      {
        name: draft.name.trim(),
        genreLv1: draft.genres,
        fpsMode: draft.fpsMode,
        deinterlace: draft.deinterlace,
        qualityParams,
        ...(profile === null ? {} : { sortOrder: profile.sortOrder }),
      },
      PROFILE_SAVED_TEXT,
    );
  };

  const overlapNotes = draft.genres.flatMap((lv1) => {
    const names = overlaps.get(lv1);
    return names === undefined ? [] : [genreOverlapText(lv1, names)];
  });
  const usage = profile === null ? null : profileUsageText(profile.usedBy);

  return (
    <li className={styles.editItem}>
      <div className={styles.editHead}>
        <span className={styles.strong}>{profile?.name ?? PROFILE_NEW_NAME}</span>
        {builtin ? <span className={styles.tag}>{PROFILE_BUILTIN_TAG}</span> : null}
        {changed ? <span className={styles.tag}>{PROFILE_CHANGED_TAG}</span> : null}
        {profile !== null && profile.extraArgsCount > 0 ? (
          <span className={styles.tag}>{PROFILE_EXTRA_TAG}</span>
        ) : null}
        {usage === null ? null : <span className={styles.muted}>{usage}</span>}
        {profile === null ? null : (
          <>
            <button
              type="button"
              className={styles.button}
              disabled={busy || index === 0}
              onClick={() => {
                onMove(-1);
              }}
            >
              {RULE_MOVE_UP}
            </button>
            <button
              type="button"
              className={styles.button}
              disabled={busy || index === count - 1}
              onClick={() => {
                onMove(1);
              }}
            >
              {RULE_MOVE_DOWN}
            </button>
          </>
        )}
      </div>
      <div className={styles.fieldRow}>
        <label className={`${styles.field} ${styles.wideField}`}>
          <span className={styles.fieldLabel}>{PROFILE_NAME_LABEL}</span>
          <input
            className={styles.input}
            type="text"
            maxLength={40}
            value={draft.name}
            disabled={busy || builtin}
            onChange={(event) => {
              set({ name: event.target.value });
            }}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>{PROFILE_FPS_LABEL}</span>
          <select
            className={styles.select}
            value={draft.fpsMode}
            disabled={busy}
            onChange={(event) => {
              set({ fpsMode: event.target.value as FpsMode });
            }}
          >
            {fpsModes.map((mode) => (
              <option key={mode} value={mode}>
                {FPS_LABELS[mode]}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>{PROFILE_DEINTERLACE_LABEL}</span>
          <select
            className={styles.select}
            value={draft.deinterlace}
            disabled={busy}
            onChange={(event) => {
              set({ deinterlace: event.target.value as DeinterlaceMode });
            }}
          >
            {deinterlaceModes.map((mode) => (
              <option key={mode} value={mode}>
                {DEINTERLACE_LABELS[mode]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <fieldset style={{ border: 'none', margin: 0, padding: 0 }}>
        <legend className={styles.fieldLabel}>{PROFILE_GENRES_LABEL}</legend>
        <div className={styles.genreGrid}>
          {GENRE_CHOICES.map((lv1) => (
            <label key={lv1} className={styles.check}>
              <input
                type="checkbox"
                checked={draft.genres.includes(lv1)}
                disabled={busy}
                onChange={(event) => {
                  set({
                    genres: event.target.checked
                      ? [...draft.genres, lv1]
                      : draft.genres.filter((g) => g !== lv1),
                  });
                }}
              />
              {genreOptionName(lv1)}
            </label>
          ))}
        </div>
        <p className={styles.cardNote}>{PROFILE_GENRES_NOTE}</p>
      </fieldset>
      {overlapNotes.map((text) => (
        <p key={text} className={styles.notice} data-tone="warn">
          {text}
        </p>
      ))}
      <div className={styles.fieldRow}>
        {qualityTiers.map((tier, tierIndex) => (
          <div key={tier} className={styles.fieldRow}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                {PROFILE_QUALITY_LABEL}（{qualityLabels[tier]}）
              </span>
              <input
                className={`${styles.input} ${styles.numInput}`}
                type="number"
                inputMode="numeric"
                min={0}
                max={51}
                value={draft.qvbr[tierIndex]}
                disabled={busy}
                onChange={(event) => {
                  setTier('qvbr', tierIndex, event.target.value);
                }}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                {PROFILE_SCALE_LABEL}（{qualityLabels[tier]}）
              </span>
              <select
                className={styles.select}
                value={draft.scale[tierIndex]}
                disabled={busy}
                onChange={(event) => {
                  setTier('scale', tierIndex, event.target.value);
                }}
              >
                <option value="">{PROFILE_SCALE_ORIGINAL}</option>
                {SCALE_PRESETS.map((preset) => (
                  <option key={scaleValue(preset)} value={scaleValue(preset)}>
                    {scaleLabel(preset)}
                  </option>
                ))}
                {draft.scale[tierIndex] !== '' &&
                !SCALE_PRESETS.some((p) => scaleValue(p) === draft.scale[tierIndex]) ? (
                  <option value={draft.scale[tierIndex]}>
                    {scaleLabel(parseScale(draft.scale[tierIndex] ?? ''))}
                  </option>
                ) : null}
              </select>
            </label>
          </div>
        ))}
      </div>
      <p className={styles.cardNote}>{PROFILE_QUALITY_NOTE}</p>
      <p className={styles.cardNote}>{PROFILE_SCALE_NOTE}</p>
      <p className={styles.cardNote}>{PROFILE_FPS_NOTE}</p>
      {problem === null ? null : (
        <p className={styles.notice} data-tone="danger" role="alert">
          {problem}
        </p>
      )}
      {message === null ? null : (
        <p className={styles.notice} data-tone="danger" role="alert">
          {message}
        </p>
      )}
      <div className={styles.actions}>
        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          disabled={busy || problem !== null || !dirty}
          aria-busy={busy}
          onClick={save}
        >
          {profile === null ? PROFILE_ADD : PROFILE_SAVE}
        </button>
        {profile === null ? (
          <button type="button" className={styles.button} disabled={busy} onClick={onCancelAdd}>
            {PROFILE_CANCEL_ADD}
          </button>
        ) : builtin ? (
          <button
            type="button"
            className={styles.button}
            disabled={busy || !changed}
            onClick={() => {
              setConfirm('reset');
            }}
          >
            {PROFILE_RESET}
          </button>
        ) : (
          <button
            type="button"
            className={`${styles.button} ${styles.dangerButton}`}
            disabled={busy}
            onClick={() => {
              setConfirm('delete');
            }}
          >
            {PROFILE_DELETE}
          </button>
        )}
      </div>
      {profile === null ? null : (
        <ConfirmDialog
          open={confirm !== null}
          title={confirm === 'delete' ? PROFILE_DELETE : PROFILE_RESET}
          lines={[
            confirm === 'delete'
              ? profileDeleteConfirm(profile.name)
              : profileResetConfirm(profile.name),
          ]}
          confirmLabel={confirm === 'delete' ? PROFILE_DELETE : PROFILE_RESET}
          cancelLabel="やめる"
          danger={confirm === 'delete'}
          busy={busy}
          onConfirm={() => {
            if (confirm === 'delete') {
              void request(
                `/api/settings/encoding/profiles/${profile.id}`,
                'DELETE',
                undefined,
                PROFILE_DELETED_TEXT,
              );
            } else {
              void request(
                `/api/settings/encoding/profiles/${profile.id}/reset`,
                'POST',
                undefined,
                PROFILE_RESET_DONE_TEXT,
              );
            }
          }}
          onCancel={() => {
            setConfirm(null);
          }}
        />
      )}
    </li>
  );
}

/**
 * 「変換」の画面のジャンル別の変換の設定を表示する。ふだんは一覧を見せるのみ（おまかせで変換している）で、
 * 値の編集は「細かく設定する」を開いたときだけ出す（既定は閉じている）
 */
export function ProfilesSection({
  profiles,
}: {
  /** 変換の設定の一覧（並び順どおり） */
  profiles: SettingsProfile[];
}) {
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);
  const overlaps = useMemo(() => overlappingGenres(profiles), [profiles]);

  const notify: Notify = (tone, text) => {
    setResult({ tone, text });
  };
  const changed = () => {
    setAdding(false);
    router.refresh();
  };
  /**
   * 隣と並び順を入れ替える（並び順は1から振り直す）。
   *
   * @param index 動かす変換の設定の位置（0始まり）
   * @param delta 上へ動かすなら-1、下へなら1
   */
  const move = async (index: number, delta: -1 | 1) => {
    const order = [...profiles];
    const target = index + delta;
    const a = order[index];
    const b = order[target];
    if (a === undefined || b === undefined) return;
    order[index] = b;
    order[target] = a;
    try {
      for (const [position, profile] of order.entries()) {
        if (profile.sortOrder === position + 1) continue;
        const response = await fetch(`/api/settings/encoding/profiles/${profile.id}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: profile.name,
            genreLv1: profile.genreLv1,
            fpsMode: profile.fpsMode,
            deinterlace: profile.deinterlace,
            qualityParams: profile.qualityParams,
            sortOrder: position + 1,
          }),
        });
        if (!response.ok) throw new Error('order');
      }
      notify('ok', PROFILE_SAVED_TEXT);
    } catch {
      notify('danger', SAVE_FAILED_TEXT);
    }
    router.refresh();
  };

  return (
    <section className={styles.card} aria-labelledby="profiles-heading">
      <h2 id="profiles-heading" className={styles.cardTitle}>
        {PROFILES_TITLE}
      </h2>
      <p className={styles.cardNote}>{PROFILES_LEAD}</p>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">名前</th>
              <th scope="col">対象のジャンル</th>
              <th scope="col">コマ数</th>
              <th scope="col">インターレース解除</th>
              <th scope="col" className={styles.wrap}>
                画質の値（高画質／標準／長時間）
              </th>
            </tr>
          </thead>
          <tbody>
            {profiles.map((p) => (
              <tr key={p.id}>
                <td className={styles.strong}>
                  {p.name}
                  {p.isBuiltin ? (
                    <span className={styles.tag} style={{ marginLeft: 6 }}>
                      {PROFILE_BUILTIN_TAG}
                    </span>
                  ) : null}
                  {p.isBuiltin && changedFromBuiltin(p) ? (
                    <span className={styles.tag} style={{ marginLeft: 6 }}>
                      {PROFILE_CHANGED_TAG}
                    </span>
                  ) : null}
                </td>
                <td className={styles.wrap}>{profileGenresText(p.genreLv1)}</td>
                <td className={styles.wrap}>{FPS_LABELS[p.fpsMode]}</td>
                <td className={styles.wrap}>{DEINTERLACE_LABELS[p.deinterlace]}</td>
                <td className={styles.num}>{qualityValuesText(p.qualityParams)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details className={styles.details}>
        <summary className={styles.summary}>{PROFILES_DETAILS_SUMMARY}</summary>
        <div className={styles.detailsBody}>
          <p className={styles.cardNote}>{PROFILES_DETAILS_NOTE}</p>
          <p className={styles.cardNote}>{PROFILES_ORDER_NOTE}</p>
          {result === null ? null : (
            <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
              {result.text}
            </p>
          )}
          <ol className={styles.editList}>
            {profiles.map((p, index) => (
              <ProfileEditCard
                key={`${p.id}:${JSON.stringify([p.name, p.genreLv1, p.fpsMode, p.deinterlace, p.qualityParams, p.sortOrder, p.usedBy, p.extraArgsCount])}`}
                profile={p}
                index={index}
                count={profiles.length}
                overlaps={overlaps}
                onMove={(delta) => {
                  void move(index, delta);
                }}
                onChanged={changed}
                onCancelAdd={() => {
                  setAdding(false);
                }}
                notify={notify}
              />
            ))}
            {adding ? (
              <ProfileEditCard
                profile={null}
                index={profiles.length}
                count={profiles.length + 1}
                overlaps={overlaps}
                onMove={() => undefined}
                onChanged={changed}
                onCancelAdd={() => {
                  setAdding(false);
                }}
                notify={notify}
              />
            ) : null}
          </ol>
          {adding ? null : (
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.button}
                onClick={() => {
                  setAdding(true);
                  setResult(null);
                }}
              >
                {PROFILE_ADD}
              </button>
            </div>
          )}
        </div>
      </details>
    </section>
  );
}

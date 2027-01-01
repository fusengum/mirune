/**
 * ユーザーの名前・色・PINを入力する欄と、追加・変更の面（`/viewers`、個人設定、設定のユーザーの管理で使う）。
 *
 * @see docs/design/users.md §13
 * @module
 */
'use client';

import { type ReactNode, useEffect, useState } from 'react';
import { type ViewerColor, viewerColors } from '@mirune/shared/domain';
import {
  PIN_LABEL,
  VIEWER_ADMIN_CHECK_LABEL,
  VIEWER_ADMIN_HINT,
  VIEWER_BUSY_LABEL,
  VIEWER_CANCEL_LABEL,
  VIEWER_COLOR_LABEL,
  VIEWER_DISCARD_CONFIRM_LABEL,
  VIEWER_DISCARD_KEEP_LABEL,
  VIEWER_DISCARD_TEXT,
  VIEWER_DISCARD_TITLE,
  VIEWER_NAME_HINT,
  VIEWER_NAME_LABEL,
  VIEWER_NAME_PLACEHOLDER,
  VIEWER_PIN_CHANGE_LABEL,
  VIEWER_PIN_HINT_NEW,
  VIEWER_PIN_NEEDS_PIN_TEXT,
  VIEWER_PIN_REMOVED_TEXT,
  VIEWER_PIN_REMOVE_LABEL,
  VIEWER_PIN_REQUIRED_HINT,
  VIEWER_PIN_RESET_LABEL,
  VIEWER_PIN_RESET_TEXT,
  VIEWER_PIN_SET_LABEL,
  VIEWER_PREVIEW_NOTE,
} from '../../lib/viewer-messages';
import { ConfirmDialog } from '../settings/ConfirmDialog';
import settings from '../settings/Settings.module.css';
import { PinInput } from './PinInput';
import { Sheet } from './Sheet';
import { ViewerAvatar } from './ViewerAvatar';
import styles from './Viewers.module.css';

/** 色の読み上げ名（丸の色だけで見分けさせない。名前の頭文字と、この名前を添える） */
const COLOR_NAMES: Record<ViewerColor, string> = {
  blue: '青',
  red: '赤',
  purple: '紫',
  brown: '茶',
  green: '緑',
  gray: '灰',
};

/** 欄に入力した値 */
export interface ViewerFormValue {
  /** ユーザーの名前 */
  name: string;
  /** 丸の色 */
  color: ViewerColor;
  /** 4桁なら付ける・変える、nullなら外す、undefinedなら変えない（追加ではPINなし） */
  pin: string | null | undefined;
  /** 管理者にするか（管理者の面`mode="admin"`のときだけ意味がある） */
  admin: boolean;
}

/** 欄を開いたときの値 */
interface ViewerFormInitial {
  /** ユーザーの名前 */
  name: string;
  /** 丸の色 */
  color: ViewerColor;
  /** PINがあるか */
  hasPin: boolean;
  /** 管理者か（省けば標準ユーザー） */
  isAdmin?: boolean;
}
/** PINの扱い。keep：変えない、change：付ける・変える、remove：外す */
type PinMode = 'keep' | 'change' | 'remove';

const initialAdmin = (initial: ViewerFormInitial, requirePin: boolean): boolean =>
  initial.isAdmin === true || requirePin;
const initialPinMode = (initial: ViewerFormInitial): PinMode =>
  initial.hasPin ? 'keep' : 'change';

/**
 * 欄が開いたときから変わったか（閉じる前の確認に使う）
 *
 * @param initial - 欄を開いたときの値
 * @param requirePin - PINが必須か
 * @param now - いまの入力
 * @returns 変わっていればtrue
 */
export function viewerFormChanged(
  initial: ViewerFormInitial,
  requirePin: boolean,
  now: { name: string; color: ViewerColor; admin: boolean; pinMode: PinMode; pin: string },
): boolean {
  return (
    now.name !== initial.name ||
    now.color !== initial.color ||
    now.admin !== initialAdmin(initial, requirePin) ||
    now.pinMode !== initialPinMode(initial) ||
    now.pin !== ''
  );
}

/**
 * 最初のユーザー・ユーザーの追加・ユーザーの変更の、同じ欄。
 * - `self`（既定）：本人の面（「個人設定」）。PINを付ける・変える・なくす。管理者はPINをなくせない
 * - `admin`：管理者がほかのユーザーを追加・変更する面。「管理者にする」の欄があり、PINは付ける（追加）か解除する（変更）だけ。
 *   PINのない人を管理者にするときは、最初のPINを付ける
 * - `requirePin`：PINが必須（最初のユーザー）
 */
export function ViewerForm({
  initial,
  submitLabel,
  error,
  busy,
  onSubmit,
  onCancel,
  extra,
  mode = 'self',
  isNew = false,
  requirePin = false,
  onDirtyChange,
}: {
  /** 欄を開いたときの値 */
  initial: ViewerFormInitial;
  /** 送信ボタンの文字 */
  submitLabel: string;
  /** 送信の失敗で出す文（なければnull） */
  error: string | null;
  /** 送信中 */
  busy: boolean;
  /** 送信したときに呼ぶ */
  onSubmit: (value: ViewerFormValue) => void;
  /** 「やめる」を押したときに呼ぶ（省けばボタンを出さない） */
  onCancel?: () => void;
  /** PINの欄と操作の間に出すもの（変更の面の「この人を削除」） */
  extra?: ReactNode;
  /** 欄の種類（上の説明のself・admin） */
  mode?: 'self' | 'admin';
  /** ユーザーの追加か */
  isNew?: boolean;
  /** PINが必須か */
  requirePin?: boolean;
  /** 入力が開いたときから変わったかを知らせる（ViewerFormSheetの閉じる前の確認） */
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [name, setName] = useState(initial.name);
  const [color, setColor] = useState<ViewerColor>(initial.color);
  const [admin, setAdmin] = useState(initialAdmin(initial, requirePin));
  /** keep：変えない／change：新しいPINを入れる／remove：外す。PINのない人はchange */
  const [pinMode, setPinMode] = useState<PinMode>(initialPinMode(initial));
  const [pin, setPin] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const dirty = viewerFormChanged(initial, requirePin, { name, color, admin, pinMode, pin });
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  // 管理者（今そうである人、これからそうする人）はPINが必須で、なくせない
  const pinNeeded = requirePin || admin;
  /** PINの欄を出せるか：本人、追加、管理者にするとき（ほかの人のPINを変えることはできない） */
  const canType = mode === 'self' || isNew || admin;
  const pinTyping = canType && (pinMode === 'change' || (pinNeeded && !initial.hasPin));
  const canRemove = initial.hasPin && !pinNeeded;
  const canChange = initial.hasPin && mode === 'self';

  const submit = () => {
    const typed = pinTyping ? pin : '';
    const hasPinAfter = (initial.hasPin && pinMode !== 'remove') || typed.length === 4;
    if (typed !== '' && typed.length !== 4) {
      setLocalError(VIEWER_PIN_NEEDS_PIN_TEXT);
      return;
    }
    if (pinNeeded && !hasPinAfter) {
      setLocalError(VIEWER_PIN_REQUIRED_HINT);
      return;
    }
    setLocalError(null);
    onSubmit({
      name,
      color,
      admin,
      pin: pinMode === 'remove' && !pinNeeded ? null : typed !== '' ? typed : undefined,
    });
  };

  const shown = localError ?? error;
  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className={styles.preview}>
        <ViewerAvatar name={name.trim() === '' ? ' ' : name.trim()} color={color} size={56} />
        <p className={styles.previewNote}>{VIEWER_PREVIEW_NOTE}</p>
      </div>
      <label className={settings.field}>
        <span className={settings.fieldLabel}>{VIEWER_NAME_LABEL}</span>
        <input
          className={settings.input}
          style={{ fontSize: 'max(16px, var(--text-body))' }}
          value={name}
          maxLength={24}
          placeholder={VIEWER_NAME_PLACEHOLDER}
          autoComplete="off"
          autoFocus
          disabled={busy}
          onChange={(event) => {
            setName(event.target.value);
          }}
        />
        <small className={styles.hint}>{VIEWER_NAME_HINT}</small>
      </label>
      <div className={settings.field}>
        <span className={settings.fieldLabel} id="viewer-color-label">
          {VIEWER_COLOR_LABEL}
        </span>
        <div className={styles.swatches} role="radiogroup" aria-labelledby="viewer-color-label">
          {viewerColors.map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={value === color}
              aria-label={COLOR_NAMES[value]}
              className={styles.swatch}
              data-color={value}
              disabled={busy}
              onClick={() => {
                setColor(value);
              }}
            />
          ))}
        </div>
      </div>
      {mode === 'admin' ? (
        <div className={settings.field}>
          <label className={styles.option}>
            <input
              type="checkbox"
              checked={admin}
              disabled={busy}
              onChange={(event) => {
                setAdmin(event.target.checked);
                if (event.target.checked && pinMode === 'remove') setPinMode('keep');
              }}
            />
            <span className={styles.optionText}>
              <span className={styles.optionTitle}>{VIEWER_ADMIN_CHECK_LABEL}</span>
              {VIEWER_ADMIN_HINT}
            </span>
          </label>
        </div>
      ) : null}
      <div className={settings.field}>
        <span className={settings.fieldLabel}>{PIN_LABEL}</span>
        {initial.hasPin ? (
          <span className={styles.pinState}>
            <span className={styles.badge}>{VIEWER_PIN_SET_LABEL}</span>
            {canChange ? (
              <button
                type="button"
                className={settings.button}
                disabled={busy}
                onClick={() => {
                  setPinMode(pinMode === 'change' ? 'keep' : 'change');
                  setPin('');
                }}
              >
                {VIEWER_PIN_CHANGE_LABEL}
              </button>
            ) : null}
            {canRemove ? (
              <button
                type="button"
                className={settings.button}
                disabled={busy}
                onClick={() => {
                  setPinMode(pinMode === 'remove' ? 'keep' : 'remove');
                  setPin('');
                }}
              >
                {mode === 'self' ? VIEWER_PIN_REMOVE_LABEL : VIEWER_PIN_RESET_LABEL}
              </button>
            ) : null}
          </span>
        ) : null}
        {pinTyping ? <PinInput value={pin} onChange={setPin} disabled={busy} /> : null}
        {pinMode === 'remove' && canRemove ? (
          <small className={styles.hint}>
            {mode === 'self' ? VIEWER_PIN_REMOVED_TEXT : VIEWER_PIN_RESET_TEXT}
          </small>
        ) : null}
        {pinNeeded ? (
          <small className={styles.hint}>{VIEWER_PIN_REQUIRED_HINT}</small>
        ) : initial.hasPin || !canType ? null : (
          <small className={styles.hint}>{VIEWER_PIN_HINT_NEW}</small>
        )}
      </div>
      {extra}
      {shown === null ? null : (
        <p className={settings.notice} data-tone="danger" role="alert">
          {shown}
        </p>
      )}
      <div className={styles.actions}>
        {onCancel === undefined ? null : (
          <button type="button" className={settings.button} disabled={busy} onClick={onCancel}>
            {VIEWER_CANCEL_LABEL}
          </button>
        )}
        <button
          type="submit"
          className={`${settings.button} ${settings.primary}`}
          disabled={busy || name.trim() === ''}
          aria-busy={busy}
        >
          {busy ? VIEWER_BUSY_LABEL : submitLabel}
        </button>
      </div>
    </form>
  );
}

/**
 * 追加・変更の面（Sheet＋ViewerForm）。入力を変えたまま閉じる（Esc・後ろの面・「やめる」）ときは、
 * 破棄してよいかを確認する。変えていなければすぐ閉じる。保存のあとの閉じは呼び出し側が直接行う
 */
export function ViewerFormSheet({
  title,
  onClose,
  busy,
  ...form
}: Omit<Parameters<typeof ViewerForm>[0], 'onCancel' | 'onDirtyChange'> & {
  /** 面の見出し */
  title: string;
  /** 閉じるときに呼ぶ */
  onClose: () => void;
}) {
  const [dirty, setDirty] = useState(false);
  const [asking, setAsking] = useState(false);
  const requestClose = () => {
    if (dirty) setAsking(true);
    else onClose();
  };
  return (
    <>
      {/* 確認を出している間は、面のEscと後ろの面で閉じない（確認のほうで受ける） */}
      <Sheet title={title} onClose={requestClose} busy={busy || asking}>
        <ViewerForm {...form} busy={busy} onCancel={requestClose} onDirtyChange={setDirty} />
      </Sheet>
      <ConfirmDialog
        open={asking}
        title={VIEWER_DISCARD_TITLE}
        lines={[VIEWER_DISCARD_TEXT]}
        confirmLabel={VIEWER_DISCARD_CONFIRM_LABEL}
        cancelLabel={VIEWER_DISCARD_KEEP_LABEL}
        danger
        onConfirm={onClose}
        onCancel={() => {
          setAsking(false);
        }}
      />
    </>
  );
}

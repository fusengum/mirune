/**
 * ロゴのデータのファイルを選ぶ手順（手順1）。読み取りは画面の中で行い、ファイルはサーバーに送らない。
 *
 * @see docs/design/cm-detection.md §4.17
 * @module
 */
'use client';

import { useId, useState } from 'react';
import { LOGO_FILE_MAX_BYTES, type LogoFileInfo, parseLogoFile } from '@mirune/shared/domain';
import {
  FILE_DROP_TEXT,
  FILE_FACT_LABEL,
  FILE_INPUT_ARIA,
  FILE_NOTE,
  FILE_PICK_LABEL,
  FILE_REPICK_LABEL,
  IMPORT_PICTURE_ALT,
  KIND_FACT_LABEL,
  LOGOS_ARIA,
  LOGOS_TITLE,
  LOGO_PICTURE_NOTE,
  LOGO_PICTURE_TITLE,
  NO_NAME_TEXT,
  NO_USABLE_LOGO_TEXT,
  POSITION_FACT_LABEL,
  SIZE_FACT_LABEL,
  SOURCE_FRAME_FACT_LABEL,
  SUPPORTED_FORMATS,
  SUPPORTED_TITLE,
  TRUNCATED_TEXT,
  fileErrorText,
  fileKindLabel,
  fileLimitText,
  frameSizeText,
  logoCountText,
  logoPositionText,
  logoProblemText,
  logoSizeText,
} from '../../../lib/cm-skip-messages';
import shared from '../Settings.module.css';
import styles from './CmSkip.module.css';
import { LogoPicture } from './LogoPicture';

/** 選んだファイル（画面の中だけで持つ。送るのは確かめを始めるときのみ） */
export interface PickedLogoFile {
  /** 選んだファイル */
  file: File;
  /** ファイルを読み取った結果（入っているロゴの一覧など） */
  info: LogoFileInfo;
}

/**
 * ファイルに入っているロゴのうち、使えるものの最初の番号を返す。
 *
 * @param info ファイルを読み取った結果
 * @returns 使えるロゴのうち最初の番号。なければ`null`
 */
export const firstUsableIndex = (info: LogoFileInfo): number | null =>
  info.logos.find((logo) => logo.problem === null)?.index ?? null;

/**
 * ロゴのデータのファイルを選ぶ欄を表示する。ドラッグ＆ドロップとファイルの選択（スマホはファイルの選択のみ）ができ、
 * 入っているロゴの一覧と、選んだロゴの画像を出す。
 */
export function LogoFileImport({
  picked,
  selectedIndex,
  onPicked,
  onSelect,
  disabled = false,
}: {
  /** 選んだファイル。まだ選んでいなければ`null` */
  picked: PickedLogoFile | null;
  /** ファイルの中で選んでいるロゴの番号。なければ`null` */
  selectedIndex: number | null;
  /** ファイルを選んだとき（読み取れなかったときは`null`）に呼ばれる */
  onPicked: (picked: PickedLogoFile | null) => void;
  /** ファイルの中のロゴを選んだときに呼ばれる */
  onSelect: (index: number) => void;
  /** `true`のあいだは操作できない（既定は`false`） */
  disabled?: boolean;
}) {
  const inputId = useId();
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const read = async (file: File | undefined) => {
    if (file === undefined) return;
    setError(null);
    if (file.size > LOGO_FILE_MAX_BYTES) {
      setError(fileErrorText('file_too_large'));
      onPicked(null);
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer().catch(() => new ArrayBuffer(0)));
    const result = parseLogoFile(bytes);
    if (!result.ok) {
      setError(fileErrorText(result.error));
      onPicked(null);
      return;
    }
    onPicked({ file, info: result.file });
    const first = firstUsableIndex(result.file);
    if (first !== null) onSelect(first);
  };

  const info = picked?.info ?? null;
  const selected = info?.logos.find((logo) => logo.index === selectedIndex) ?? null;

  return (
    <>
      <p className={styles.note}>{FILE_NOTE}</p>
      <div
        className={styles.drop}
        data-dragging={dragging}
        data-disabled={disabled}
        onDragOver={(event) => {
          if (disabled) return;
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => {
          setDragging(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (!disabled) void read(event.dataTransfer.files[0]);
        }}
      >
        <p className={styles.dropText}>
          <span className={styles.dropPointer}>{FILE_DROP_TEXT}</span>
          <label
            htmlFor={inputId}
            className={`${shared.button} ${info === null ? shared.primary : ''}`}
          >
            {info === null ? FILE_PICK_LABEL : FILE_REPICK_LABEL}
          </label>
        </p>
        <input
          id={inputId}
          className={styles.fileInput}
          type="file"
          accept=".lgd,.lgd2,.ldp,.ldp2,application/octet-stream"
          aria-label={FILE_INPUT_ARIA}
          disabled={disabled}
          onChange={(event) => {
            void read(event.target.files?.[0]);
            // 同じファイルを選び直しても読み直せるように
            event.target.value = '';
          }}
        />
        <p className={styles.dropLimit}>{fileLimitText()}</p>
      </div>
      {error === null ? null : (
        <p className={shared.notice} data-tone="danger" role="status">
          {error}
        </p>
      )}
      {info === null ? (
        <details className={shared.details}>
          <summary className={shared.summary}>{SUPPORTED_TITLE}</summary>
          <ul className={`${shared.detailsBody} ${styles.formatList}`}>
            {SUPPORTED_FORMATS.map((format) => (
              <li key={format}>{format}</li>
            ))}
          </ul>
        </details>
      ) : (
        <div className={styles.importGrid}>
          <div className={styles.importMain}>
            <dl className={shared.facts}>
              <div className={shared.fact}>
                <dt>{FILE_FACT_LABEL}</dt>
                <dd className={styles.breakAnywhere}>{picked?.file.name}</dd>
              </div>
              <div className={shared.fact}>
                <dt>{KIND_FACT_LABEL}</dt>
                <dd>{fileKindLabel(info.kind)}</dd>
              </div>
              {info.amatsukaze === null ? null : (
                <div className={shared.fact}>
                  <dt>{SOURCE_FRAME_FACT_LABEL}</dt>
                  <dd>
                    {frameSizeText(info.amatsukaze.frame.width, info.amatsukaze.frame.height)}
                  </dd>
                </div>
              )}
            </dl>
            {info.truncated ? (
              <p className={shared.notice} data-tone="warn">
                {TRUNCATED_TEXT}
              </p>
            ) : null}
            {firstUsableIndex(info) === null ? (
              <p className={shared.notice} data-tone="danger" role="status">
                {NO_USABLE_LOGO_TEXT}
              </p>
            ) : null}
            {info.logos.length > 1 ? (
              <>
                <span className={styles.stepTitle}>{LOGOS_TITLE}</span>
                <p className={styles.note}>{logoCountText(info.logos.length)}</p>
                <fieldset className={styles.recordings} aria-label={LOGOS_ARIA}>
                  {info.logos.map((logo) => (
                    <label
                      key={logo.index}
                      className={styles.recording}
                      data-disabled={logo.problem !== null}
                    >
                      <input
                        type="radio"
                        name="cm-logo-import"
                        value={logo.index}
                        checked={logo.index === selectedIndex}
                        disabled={disabled || logo.problem !== null}
                        onChange={() => {
                          onSelect(logo.index);
                        }}
                      />
                      <span className={styles.recordingBody}>
                        <span className={styles.recordingName}>
                          {logo.name === '' ? NO_NAME_TEXT : logo.name}
                        </span>
                        <span className={styles.recordingMeta}>{logoSizeText(logo.w, logo.h)}</span>
                        {logo.problem === null ? null : (
                          <span className={styles.logoProblem}>
                            {logoProblemText(logo.problem)}
                          </span>
                        )}
                      </span>
                    </label>
                  ))}
                </fieldset>
              </>
            ) : selected?.problem != null ? (
              <p className={shared.notice} data-tone="danger" role="status">
                {logoProblemText(selected.problem)}
              </p>
            ) : null}
          </div>
          {selected?.problem !== null ? null : (
            <div className={styles.logoPicture}>
              <span className={styles.stepTitle}>{LOGO_PICTURE_TITLE}</span>
              <LogoPicture logo={selected} alt={IMPORT_PICTURE_ALT} />
              <dl className={shared.facts}>
                <div className={shared.fact}>
                  <dt>{SIZE_FACT_LABEL}</dt>
                  <dd>{logoSizeText(selected.w, selected.h)}</dd>
                </div>
                <div className={shared.fact}>
                  <dt>{POSITION_FACT_LABEL}</dt>
                  <dd>{logoPositionText(selected.x, selected.y)}</dd>
                </div>
              </dl>
              <p className={shared.cardNote}>{LOGO_PICTURE_NOTE}</p>
            </div>
          )}
        </div>
      )}
    </>
  );
}

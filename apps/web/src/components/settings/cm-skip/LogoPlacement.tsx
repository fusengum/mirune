/**
 * 読み込んだロゴのデータを録画の場面に重ねて確かめる手順（手順3）。
 *
 * @see docs/design/cm-detection.md §4.17
 * @module
 */
'use client';

import { useEffect, useRef, useState } from 'react';
import type { CmLogoDetail } from '../../../lib/cm-skip';
import { logoFileUrl } from '../../../lib/cm-skip-flow';
import { type LogoPixels, overlayLogo, zoomArea } from '../../../lib/cm-skip-import';
import {
  NEXT_FRAME_LABEL,
  OVERLAY_LABEL,
  PLACE_IMAGE_ALT,
  PLACE_LOADING_TEXT,
  PLACE_NOTE,
  PLACE_ZOOM_TITLE,
  frameCountText,
} from '../../../lib/cm-skip-messages';
import { rectPercent } from '../../../lib/cm-skip-rect';
import shared from '../Settings.module.css';
import styles from './CmSkip.module.css';

/** 場面の画像の大きさ（符号化の画素数） */
interface Frame {
  width: number;
  height: number;
}

/**
 * 読み込んだロゴのデータを、録画の場面に重ねて表示する。
 * 場面（符号化の大きさのJPEG）の画素にロゴのデータを重ねてcanvasに描き、表示の比率（16:9）に引き伸ばす。
 * ロゴのあたりは拡大して横（狭い画面では下）に出す。「ロゴのデータを重ねる」を外すと、場面のままを見比べられる
 */
export function LogoPlacement({
  logo,
  data,
  problem,
}: {
  /** 重ねる先のロゴの下書き（場面と範囲を持つ） */
  logo: Pick<CmLogoDetail, 'id' | 'frames' | 'frame' | 'display' | 'rect'>;
  /** 重ねるロゴのデータ。読み込めていなければ`null` */
  data: LogoPixels | null;
  /** ロゴが録画に合わない理由の文。合えばnull */
  problem: string | null;
}) {
  const items = logo.frames?.items ?? [];
  const [position, setPosition] = useState(0);
  const [overlay, setOverlay] = useState(true);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const main = useRef<HTMLCanvasElement>(null);
  const zoom = useRef<HTMLCanvasElement>(null);
  const item = items[position % Math.max(1, items.length)];
  const frame: Frame | null = logo.frame;

  // 場面の画像を読む（同じ口から配るので、canvasで画素を読める）
  useEffect(() => {
    if (item === undefined) return;
    let stopped = false;
    const next = new Image();
    next.onload = () => {
      if (!stopped) setImage(next);
    };
    next.src = logoFileUrl(logo.id, item.file);
    return () => {
      stopped = true;
    };
  }, [logo.id, item]);

  useEffect(() => {
    const target = main.current;
    const context = target?.getContext('2d', { willReadFrequently: true });
    if (target == null || context == null || image === null || frame === null) return;
    target.width = frame.width;
    target.height = frame.height;
    context.drawImage(image, 0, 0, frame.width, frame.height);
    if (overlay && data !== null) {
      // ロゴのまわりだけを読み書きする
      const area = zoomArea(data, frame);
      const pixels = context.getImageData(area.x, area.y, area.w, area.h);
      overlayLogo(pixels, { ...data, x: data.x - area.x, y: data.y - area.y });
      context.putImageData(pixels, area.x, area.y);
    }
    const small = zoom.current;
    const zoomContext = small?.getContext('2d');
    if (small == null || zoomContext == null || data === null) return;
    const area = zoomArea(data, frame);
    small.width = area.w;
    small.height = area.h;
    zoomContext.drawImage(target, area.x, area.y, area.w, area.h, 0, 0, area.w, area.h);
  }, [image, overlay, data, frame]);

  if (frame === null || logo.display === null || item === undefined) return null;
  const percent = logo.rect === null ? null : rectPercent(logo.rect, frame);
  const area = data === null ? null : zoomArea(data, frame);
  const sx = logo.display.width / frame.width;

  return (
    <>
      <p className={styles.note}>{PLACE_NOTE}</p>
      <div className={styles.rectLayout}>
        <div className={styles.rectMain}>
          <div className={styles.zoomBar}>
            <label className={shared.check}>
              <input
                type="checkbox"
                checked={overlay}
                onChange={(event) => {
                  setOverlay(event.target.checked);
                }}
              />
              {OVERLAY_LABEL}
            </label>
            {items.length > 1 ? (
              <span className={styles.sceneSwitch}>
                <span className={styles.frameCount}>
                  {frameCountText((position % items.length) + 1, items.length)}
                </span>
                <button
                  type="button"
                  className={shared.button}
                  onClick={() => {
                    setPosition((n) => (n + 1) % items.length);
                  }}
                >
                  {NEXT_FRAME_LABEL}
                </button>
              </span>
            ) : null}
          </div>
          <div className={styles.placeFrame}>
            <canvas
              ref={main}
              className={styles.placeCanvas}
              role="img"
              aria-label={PLACE_IMAGE_ALT}
            />
            {percent === null ? null : (
              <span
                className={styles.placeRect}
                aria-hidden="true"
                style={{
                  left: `${percent.left}%`,
                  top: `${percent.top}%`,
                  width: `${percent.width}%`,
                  height: `${percent.height}%`,
                }}
              />
            )}
            {image === null ? (
              <span className={styles.placeLoading}>{PLACE_LOADING_TEXT}</span>
            ) : null}
          </div>
          {problem === null ? null : (
            <p className={shared.notice} data-tone="danger" role="status">
              {problem}
            </p>
          )}
        </div>
        <div className={styles.preview}>
          <span className={styles.previewTitle}>{PLACE_ZOOM_TITLE}</span>
          {area === null ? (
            <span className={styles.rectInfo}>{PLACE_LOADING_TEXT}</span>
          ) : (
            <canvas
              ref={zoom}
              className={styles.zoomCanvas}
              aria-hidden="true"
              style={{ aspectRatio: `${area.w * sx} / ${area.h}` }}
            />
          )}
        </div>
      </div>
    </>
  );
}

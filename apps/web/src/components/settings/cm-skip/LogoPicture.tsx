/**
 * ロゴのデータから、ロゴの画像をcanvasに描く部品とフック。
 *
 * @see docs/design/cm-detection.md §4.17
 * @module
 */
'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { readLgd } from '@mirune/shared/domain';
import { logoDataUrl } from '../../../lib/cm-skip-flow';
import { type LogoPixels, renderLogoPicture } from '../../../lib/cm-skip-import';
import styles from './CmSkip.module.css';

/** 画像を拡大して表示する倍率の上限（解析で作るロゴの画像と同じ4倍） */
const PICTURE_SCALE = 4;

/**
 * ロゴの画像（灰色・黒・白の背景に重ねたもの）をcanvasに描いて表示する。
 * 読み込んだロゴのデータには、解析で作るロゴの画像（PNG）がないため、データから画面で描く。
 */
export function LogoPicture({
  logo,
  alt,
  className,
}: {
  /** 描くロゴの画素。読み込めていなければ`null`（空の枠を出す） */
  logo: Pick<LogoPixels, 'w' | 'h' | 'pixels'> | null;
  /** 画像の代替テキスト */
  alt: string;
  /** canvasに追加するクラス名 */
  className?: string | undefined;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const picture = useMemo(() => (logo === null ? null : renderLogoPicture(logo)), [logo]);

  useEffect(() => {
    const target = canvas.current;
    const context = target?.getContext('2d');
    if (target == null || context == null || picture === null) return;
    target.width = picture.width;
    target.height = picture.height;
    context.putImageData(new ImageData(picture.data, picture.width, picture.height), 0, 0);
  }, [picture]);

  if (picture === null) return <span className={styles.pictureEmpty} aria-hidden="true" />;
  return (
    <canvas
      ref={canvas}
      role="img"
      aria-label={alt}
      className={`${styles.logoCanvas} ${className ?? ''}`}
      style={{ width: `min(100%, ${picture.width * PICTURE_SCALE}px)` }}
    />
  );
}

/**
 * ロゴのデータ（Miruneの形式）をサーバーから読み、画素にする。
 *
 * @param logoId 読むロゴのID。`null`なら読まない
 * @returns ロゴの画素。読み込み中・読めなかったとき・`logoId`が`null`のときは`null`
 */
export function useLogoData(logoId: number | null): LogoPixels | null {
  const [state, setState] = useState<{ id: number; logo: LogoPixels } | null>(null);
  useEffect(() => {
    if (logoId === null) return;
    let stopped = false;
    void fetch(logoDataUrl(logoId))
      .then(async (response) => (response.ok ? new Uint8Array(await response.arrayBuffer()) : null))
      .then((bytes) => {
        if (stopped || bytes === null) return;
        const logo = readLgd(bytes);
        setState({ id: logoId, logo });
      })
      .catch(() => undefined);
    return () => {
      stopped = true;
    };
  }, [logoId]);
  return state !== null && state.id === logoId ? state.logo : null;
}

/** 保存されているロゴのデータから描いたロゴの画像を表示する（読み込んだロゴの結果と、使用中のロゴの表示で使用する） */
export function LogoDataPicture({
  logoId,
  alt,
  className,
}: {
  /** 読むロゴのID */
  logoId: number;
  /** 画像の代替テキスト */
  alt: string;
  /** canvasに追加するクラス名 */
  className?: string | undefined;
}) {
  const logo = useLogoData(logoId);
  return <LogoPicture logo={logo} alt={alt} className={className} />;
}

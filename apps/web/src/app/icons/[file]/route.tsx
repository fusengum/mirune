/**
 * `GET /icons/{file}`。Webアプリのアイコン（PNG）。
 *
 * 呼び出せる人：LAN・Tailscaleから開ける誰でも。利用者の情報は含まず、ビルド時に作る。
 *
 * @module
 */
import { ImageResponse } from 'next/og';
import { AppIcon } from '../../../components/AppIcon';
import { ICONS } from '../../../lib/pwa';

/** アイコンの絵は、ビルド時に1度だけ作る（利用者に依らず、ログインも要らない） */
export const dynamic = 'force-static';
/** `ICONS`にないファイル名は404にする */
export const dynamicParams = false;

/**
 * ビルド時に作るアイコンのファイル名の一覧。
 *
 * @returns `ICONS`の各ファイル名
 */
export function generateStaticParams(): { file: string }[] {
  return ICONS.map((icon) => ({ file: icon.file }));
}

/**
 * 単純な図形のアイコン：青の背景に、番組表のバーで組んだM（app/icon.svg と同じ絵）。外部の素材は使わない。
 * 絵は512のグリッドで描いて大きさに合わせて縮める。バーの角はmaskableの安全領域（中心から40 %）に収まる。
 *
 * @param _request 使用しない
 * @param context ルートのパラメーター（`file`は`ICONS`のファイル名）
 * @returns 200（PNGの画像）。`ICONS`にないファイル名は404（本文`not found`）
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ file: string }> },
): Promise<Response> {
  const { file } = await params;
  const spec = ICONS.find((icon) => icon.file === file);
  if (spec === undefined) return new Response('not found', { status: 404 });
  const { size, kind } = spec;
  return new ImageResponse(
    <div style={{ display: 'flex', width: size, height: size }}>
      <AppIcon size={size} rounded={kind === 'any'} />
    </div>,
    { width: size, height: size },
  );
}

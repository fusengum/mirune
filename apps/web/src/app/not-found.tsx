/**
 * 存在しないURLの画面（404）。メニュー付きで出す。
 *
 * @module
 */
import type { Metadata } from 'next';
import { NOT_FOUND_TITLE, NotFoundView } from '../components/NotFoundView';

export const metadata: Metadata = { title: NOT_FOUND_TITLE };

/** 存在しないページ。既定の英語の404の代わりに、メニュー付きの画面を出す */
export default function NotFound() {
  return <NotFoundView />;
}

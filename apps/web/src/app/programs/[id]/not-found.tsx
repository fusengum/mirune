/**
 * `/programs/{id}`で番組が見つからないときの画面。
 *
 * @module
 */
import {
  NotFoundView,
  PROGRAM_NOT_FOUND_TEXT,
  PROGRAM_NOT_FOUND_TITLE,
} from '../../../components/NotFoundView';

/** 削除済みの番組（または存在しない番号）の詳細のアドレス */
export default function ProgramDetailNotFound() {
  return <NotFoundView title={PROGRAM_NOT_FOUND_TITLE} text={PROGRAM_NOT_FOUND_TEXT} />;
}

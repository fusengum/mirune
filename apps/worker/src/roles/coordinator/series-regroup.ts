/**
 * シリーズの決まりが変わったときの、既存のシリーズのまとめ直し。
 *
 * 取り込み（epgキュー、`epgPayloadSchema`）の処理の頭から呼ぶ。DBの`series`と設定`series.rules_version`、
 * 通知（`series_regrouped`）に触れる。
 *
 * @see docs/design/search.md §2.4.1
 * @module
 */
import { type Database, readSetting, regroupSeries, series, writeSetting } from '@mirune/shared/db';
import { SERIES_RULES_VERSION } from '@mirune/shared/domain';
import type { Deps } from './deps';
import { raiseNotification } from './notify';
import { seriesRegroupedMessage } from './notify-messages';

/**
 * シリーズの決まりの版が、記録した版（設定`series.rules_version`）と違えば、シリーズのまとめ直しを1回流して版を記録する。
 *
 * 同じなら1行読むだけ。流すのは1つのトランザクションなので、失敗したら何も変わらず、
 * 版も記録しない（次の起動でやり直す）。番組情報の取り込みと同時に走らないよう、取り込みのキューの処理の頭で呼ぶ。
 * バックアップは取らない：シリーズは番組名から作り直せる派生のデータで、番組・録画・ファイルは消さない。
 * 新しく入れたMirune（シリーズがない）は、版だけ記録する。まとまる・分かれるものがなければ、通知は出さない。
 *
 * @param deps DB、Redis、キュー、ログ
 * @param run まとめ直しの本体。テストで差し替える
 * @returns `current`は版が同じ、`marked`はシリーズがなく版だけ記録、`regrouped`はまとめ直した、`failed`は失敗（版は記録しない）
 */
export async function ensureSeriesRules(
  deps: Pick<Deps, 'db' | 'redis' | 'queues' | 'log'>,
  run: typeof regroupSeries = regroupSeries,
): Promise<'current' | 'marked' | 'regrouped' | 'failed'> {
  const { db, log } = deps;
  try {
    if ((await readSetting(db, 'series.rules_version')) === SERIES_RULES_VERSION) return 'current';
    if (!(await hasSeries(db))) {
      await writeSetting(db, 'series.rules_version', SERIES_RULES_VERSION);
      return 'marked';
    }
    const r = await run(db);
    await writeSetting(db, 'series.rules_version', SERIES_RULES_VERSION);
    log.info(
      { ...r, version: SERIES_RULES_VERSION },
      'シリーズの決まりが変わったので、まとめ直した',
    );
    if (r.removed + r.renamed + r.splitPrograms > 0) {
      await raiseNotification(deps, {
        kind: 'series_regrouped',
        severity: 'info',
        message: seriesRegroupedMessage(r.programs + r.splitPrograms),
        payload: { ...r, version: SERIES_RULES_VERSION },
        dedupeKey: `series_regrouped:${SERIES_RULES_VERSION}`,
        once: true,
      });
    }
    return 'regrouped';
  } catch (error) {
    log.error({ err: error }, 'シリーズのまとめ直しに失敗した（印を付けず、次の起動でやり直す）');
    return 'failed';
  }
}

/**
 * シリーズが1つでもあるかを調べる。
 *
 * @param db DB
 * @returns 1つでもあれば`true`
 */
async function hasSeries(db: Database): Promise<boolean> {
  const rows = await db.select({ id: series.id }).from(series).limit(1);
  return rows.length > 0;
}

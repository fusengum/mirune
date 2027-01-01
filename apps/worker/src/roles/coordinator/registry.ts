/**
 * registryキューの処理：encoderが作った変換版の結果を登録する。
 *
 * キューは`registry`、ペイロードは`@mirune/shared/queue`の`registryPayloadSchema`（ここでは`register-converted`）。
 * 積むのは変換を終えたencoder。encoderはDBに書かないので、変換版の行を`ready`にするのはここだけである。
 * 何度届いても同じ結果になる（すでに`ready`なら何もしない）。取り消された変換の結果が届いたら、置かれたファイルを消す。
 * 登録できない状態や行がないときは例外にして、BullMQの再試行に任せる。
 *
 * @see docs/design/skeleton.md §4.4
 * @module
 */
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import {
  channelHealth,
  channels,
  ensureProgramSeries,
  insertKeep as insertKeepWithCopy,
  jobs,
  programMedia,
  programs,
  seriesRules,
  storages,
} from '@mirune/shared/db';
import { captionFromProbe, resolveAutoKeep, resolveRetentionDays } from '@mirune/shared/domain';
import type { RegistryPayload } from '@mirune/shared/queue';
import { removeFileInside } from '../../adapters/storage';
import { raiseNotification } from './notify';
import { isPartialRecord } from './partial-record';
import { checkSoftwareFallbackStreak } from './encoder-alerts';
import { DAY_MS, type Deps } from './deps';
import { releaseFallbackCopy } from './keep-copy';
import { insertKeep, loadEnabledRules, programGenres } from './rules';
import { enqueueStoryboard } from './storyboard';

/** 記録の開始がこれ以上遅くなっていたら、頭が上書きで切り詰められたとする（秒の丸めの差を除く） */
const HEAD_CROP_MARGIN_MS = 1_000;

/** 変換が進行中の`program_media.status` */
const IN_PROGRESS = ['queued', 'extracting', 'encoding', 'verifying'] as const;

/**
 * encoderの結果を登録する（docs/design/skeleton.md §4.4）。encoderはDBに書かないので、変換版の行を`ready`にするのは
 * ここだけ。何度届いても同じ結果になる（すでにreadyなら何もしない）。
 *
 * @param deps coordinatorの依存
 * @param payload `register-converted`のペイロード（変換版の行のIDと変換の結果）
 * @returns 登録したら`registered`、すでに登録済みなら`duplicate`、取り消されていたら`cancelled`
 * @throws {Error} 変換版の行・番組・局がないとき、または登録できない状態のとき
 */
export async function registerConverted(
  deps: Deps,
  payload: Extract<RegistryPayload, { kind: 'register-converted' }>,
): Promise<'registered' | 'duplicate' | 'cancelled'> {
  const { db, now, log } = deps;
  const { mediaId, result } = payload;

  const outcome = await db.transaction(async (tx) => {
    const [media] = await tx
      .select()
      .from(programMedia)
      .where(and(eq(programMedia.id, mediaId), eq(programMedia.kind, 'converted')))
      .for('update');
    if (media === undefined) throw new Error(`変換版の行がない: ${mediaId}`);
    if (media.status === 'ready') return { status: 'duplicate' as const };
    // 取り消された変換の結果が届いた（変換が終わる直前に取り消された）。登録せず、置かれたファイルを片づける
    if (media.status === 'cancelled') return { status: 'cancelled' as const };
    if (!(IN_PROGRESS as readonly string[]).includes(media.status)) {
      throw new Error(`登録できない状態: media ${mediaId}は${media.status}`);
    }

    const [program] = await tx.select().from(programs).where(eq(programs.id, media.programId));
    if (program === undefined) throw new Error(`番組がない: ${media.programId}`);
    const [channel] = await tx.select().from(channels).where(eq(channels.id, program.channelId));
    if (channel === undefined) throw new Error(`局がない: ${program.channelId}`);

    const finishedAt = now();
    const base = media.recordedTo ?? finishedAt;
    // 上書きで記録の頭が切り詰められた：変換した記録は、積んだときより開始が遅い。録り始めと「途中から」のマーカーを直し、
    // 番組の頭が欠けていることを通知する（録画一覧と詳細に「番組の頭が欠けています」を出す）
    const headCropped =
      result.recordStartMs !== undefined &&
      media.recordedFrom !== null &&
      result.recordStartMs > media.recordedFrom.getTime() + HEAD_CROP_MARGIN_MS;
    const croppedFields =
      headCropped && result.recordStartMs !== undefined && media.recordedTo !== null
        ? {
            recordedFrom: new Date(result.recordStartMs),
            isPartial: isPartialRecord({
              recordStartMs: result.recordStartMs,
              recordEndMs: media.recordedTo.getTime(),
              programStartMs: program.startAt.getTime(),
              programEndMs: program.endAt.getTime(),
              recording: false,
            }),
          }
        : {};
    // 保持期間は、当たるルールのものがあればそれ、なければ局の既定
    const rules = await loadEnabledRules(tx);
    const programInfo = {
      name: program.name,
      description: program.description,
      genres: programGenres(program.genres),
      searchText: program.searchText,
    };
    const retentionDays = resolveRetentionDays(rules, programInfo, {
      id: channel.id,
      retentionDays: channel.retentionDays,
    });
    // 変換版に字幕の流れがなければ字幕なし。流れがあっても中身が空の局があるので、ありは字幕を取り出したときに
    // 行の数で決める（caption-extract.tsのrefreshProgramCaption）
    if (captionFromProbe(result.probe) === false) {
      await tx.update(programs).set({ hasCaption: false }).where(eq(programs.id, program.id));
    }
    await tx
      .update(programMedia)
      .set({
        status: 'ready',
        storageId: result.storageId,
        path: result.path,
        sizeBytes: result.sizeBytes,
        durationMs: result.durationMs,
        probe: result.probe,
        sha256: result.sha256,
        thumbnailPath: result.thumbnailPath,
        sourceTei: result.sourceTei,
        sourceCcErrors: result.sourceCcErrors,
        sourceScrambled: result.sourceScrambled,
        // 再生の原点（CMの区間を変換済みの秒に直す。cm-detection.md §4.6）。送らない古いencoderなら今の値のまま
        ...(result.playOriginPts === undefined ? {} : { playOriginPts: result.playOriginPts }),
        ...croppedFields,
        expiresAt: new Date(base.getTime() + retentionDays * DAY_MS),
      })
      .where(eq(programMedia.id, mediaId));
    // 変換の代わりに残していたDRは、変換が済んだので手放す（残していない番組は、次の自動削除が消す）
    await releaseFallbackCopy(tx, media.recordingId, finishedAt);

    await tx
      .update(jobs)
      .set({ state: 'completed', finishedAt, metrics: result.metrics, error: null })
      .where(
        and(
          eq(jobs.mediaId, mediaId),
          eq(jobs.kind, 'convert'),
          or(
            inArray(jobs.state, ['queued', 'active']),
            // QueueEventsのcompletedが先にjobsをcompletedにしていることがある。変換し直した番組の前の履歴は書き換えないよう、いちばん新しい行だけ
            and(
              eq(jobs.state, 'completed'),
              eq(
                jobs.id,
                tx
                  .select({ id: jobs.id })
                  .from(jobs)
                  .where(and(eq(jobs.mediaId, mediaId), eq(jobs.kind, 'convert')))
                  .orderBy(desc(jobs.createdAt))
                  .limit(1),
              ),
            ),
          ),
        ),
      );

    await tx
      .update(storages)
      .set({ usedBytes: sql`${storages.usedBytes} + ${result.sizeBytes}` })
      .where(eq(storages.id, result.storageId));

    await tx.insert(channelHealth).values({
      channelId: channel.id,
      at: finishedAt,
      tei: result.sourceTei,
      ccErrors: result.sourceCcErrors,
      scrambled: result.sourceScrambled ?? 0,
      source: 'extract',
    });

    // 「毎回残す」のシリーズなら、この番組を残す（残すのは1番組1行）。残すとDR（放送画質）も残す流れに乗る。
    // シリーズをまだ判定していない番組（番組情報の取り込みが録画より遅れた）は、ここで判定する
    const programSeries =
      program.seriesBasis === null ? await ensureProgramSeries(tx, program.id) : null;
    const seriesId = program.seriesId ?? programSeries?.id ?? null;
    if (seriesId !== null) {
      // 毎回残すを付けた人ごとに、その人の持ち主の行を足す（登録の時点では、付けたあとに登録された回はすべて対象。search.md §取りこぼしの拾い直し）
      const alwaysRules = await tx
        .select()
        .from(seriesRules)
        .where(and(eq(seriesRules.seriesId, seriesId), eq(seriesRules.alwaysKeep, true)))
        .orderBy(asc(seriesRules.createdAt), asc(seriesRules.userId));
      for (const rule of alwaysRules) {
        const kept = await insertKeepWithCopy(tx, { programId: program.id, userId: rule.userId });
        if (kept.ownerAdded) log.info({ mediaId, programId: program.id }, '「毎回残す」で残した');
      }
    }

    // 「自動保存」のルールに当たる番組も保存する。ルールはこのMiruneで共通なので、残した人はなし（NULL＝共通）
    if (resolveAutoKeep(rules, { ...programInfo, endAt: program.endAt }, channel.id)) {
      if (await insertKeep(tx, program.id, null)) {
        log.info({ mediaId, programId: program.id }, '自動保存のルールで保存した');
      }
    }
    log.info({ mediaId, path: result.path, retentionDays }, '変換版を登録した');
    return {
      status: 'registered' as const,
      headLost: headCropped
        ? { programId: program.id, programName: program.name, channelName: channel.name }
        : null,
    };
  });
  if (outcome.status === 'duplicate') return 'duplicate';
  if (outcome.status === 'cancelled') {
    await discardCancelledResult(deps, mediaId, result);
    return 'cancelled';
  }

  // 上書きで番組の頭が欠けた番組は、番組ごとに1回通知する
  if (outcome.headLost !== null) {
    await raiseNotification(deps, {
      kind: 'record_head_lost',
      severity: 'warning',
      message: `${outcome.headLost.channelName}「${outcome.headLost.programName}」は、録画の頭が上書きされたため、番組の頭が欠けています。残っている部分を変換して残しました。`,
      payload: { programId: outcome.headLost.programId },
      dedupeKey: `record_head_lost:${outcome.headLost.programId}`,
      once: true,
    }).catch((error: unknown) => {
      log.warn({ err: error }, '頭が欠けた番組の通知を出せなかった');
    });
  }
  // ソフトウェアへの切り替えが続けて起きたら通知する（失敗しても登録の結果は変えない）
  if (result.metrics.softwareFallback === true) {
    await checkSoftwareFallbackStreak(deps).catch((error: unknown) => {
      log.warn({ err: error }, 'ソフトウェアへの切り替えの通知を確認できなかった');
    });
  }
  // ドロップとエラーの通知は、ここでは出さない。局ごとに1日1回、翌朝にまとめて出す（signal-digest.ts）
  // ストーリーボードは、変換済みができたときに、低い優先度で作る（storyboard.md §3）
  await enqueueStoryboard(deps, { mediaId, kind: 'converted', path: result.path });
  return 'registered';
}

/**
 * 取り消したあとに届いた変換の結果のファイル（本体とサムネイル）を消す。保存先（変換版の保存先）の下のものだけ。
 *
 * @param deps coordinatorの依存
 * @param mediaId 変換版の行のID
 * @param result 取り消された変換の結果
 */
async function discardCancelledResult(
  deps: Deps,
  mediaId: number,
  result: Extract<RegistryPayload, { kind: 'register-converted' }>['result'],
): Promise<void> {
  const files = [result.thumbnailPath, result.path].filter((file) => file !== null);
  for (const file of files) {
    await removeFileInside([deps.archiveRoot], file).catch((error: unknown) => {
      deps.log.warn({ err: error, mediaId, file }, '取り消した変換のファイルを消せなかった');
    });
  }
  deps.log.info({ mediaId }, '取り消した変換の結果が届いたので、登録せずにファイルを消した');
}

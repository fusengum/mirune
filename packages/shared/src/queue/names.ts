/**
 * キューの名前、Redisのキー、ジョブのIDの決まり。web・coordinator・encoder・streamerが同じ名前で話すために、ここに集める。
 *
 * @see docs/design/skeleton.md §4.5
 * @module
 */

/** BullMQのキュー名（docs/design/skeleton.md §4.5）。`:`は使えない */
export const queueNames = {
  convert: 'convert',
  convertUrgent: 'convert-urgent',
  /**
   * 全録から外した局の録画（放送画質がdetached）の変換。リングを直接読むので、リングのルート（MIRUNE_RING_ROOT）が見える
   * encoder（録画サーバーのencoder）だけが取る。ほかのマシンの変換ワーカーは聞かない（docs/design/retention.md §7.6）
   */
  convertRing: 'convert-ring',
  keepCopy: 'keep-copy',
  export: 'export',
  registry: 'registry',
  reconcile: 'reconcile',
  epg: 'epg',
  retention: 'retention',
  health: 'health',
  logos: 'logos',
  /** 有料の局を見られるかの確かめ（docs/design/paid-channels-remote-card.md §2.3）。coordinatorが1本ずつ */
  channelAccess: 'channel-access',
  backup: 'backup',
  /** 新しいバージョンの確認（docs/design/release-update.md §5.3）。coordinatorが1本ずつ */
  release: 'release',
  mirakcConfig: 'mirakc-config',
  notify: 'notify',
  setup: 'setup',
  /** CMスキップのロゴ作りの重いジョブ（解析、確かめ）。encoderがこのMirune全体で1本ずつ（docs/design/cm-detection.md §4.7） */
  cmLogo: 'cm-logo',
  /**
   * CMスキップのロゴ作りの場面（1枚）。利用者が画面で数秒待つジョブなので、cm-logoの後ろに並ばないよう別のキューにし、
   * 重いジョブと並んで動かす（docs/design/cm-detection.md §4.7）
   */
  cmLogoFrame: 'cm-logo-frame',
  /** CMスキップの番組ごとの検出。CMのツールが揃ったencoderが1本ずつ、低い優先度で（docs/design/cm-detection.md §4.7） */
  cmDetect: 'cm-detect',
  /**
   * CMスキップの軽いジョブ：変換済みのファイルの再生の原点を読む（ffprobe 1回）。番組ごとの検出と別にして、
   * その待ちに並ばず、すぐ動かす（docs/design/cm-detection.md §4.6）
   */
  cmOrigin: 'cm-origin',
  /**
   * 字幕の取り出し（docs/design/caption-search.md §2.3）。ffmpegが使えるencoderが1本ずつ、視聴と変換を優先して
   */
  captionExtract: 'caption-extract',
  /**
   * シークバーのストーリーボードの作成（docs/design/storyboard.md）。ffmpegが使えるencoderが1本ずつ、
   * 低い優先度で。全録の書き込みと視聴・変換を邪魔しない
   */
  storyboard: 'storyboard',
  /**
   * 音声の文字起こし（docs/design/transcript-search.md §7.3）。文字起こしのツール（asr）を持つencoderが1本ずつ、
   * 変換のキューが空のときのみ
   */
  transcribe: 'transcribe',
  /**
   * テロップの読み取り（docs/design/transcript-search.md §8.3）。asrを持つencoderが1本ずつ、文字起こしの待ちが空のときのみ
   */
  telopOcr: 'telop-ocr',
  /**
   * 通常の予約録画のシグナル（docs/design/reservation.md §10）。予約を録画の仕組み（mirakc B）と突き合わせる（登録・取り消し・
   * 結果の取り込み）。webの登録・取り消し、Bのイベント、5分ごとの定期から同じ処理を呼ぶ。coordinatorが1本ずつ
   */
  reservation: 'reservation',
} as const;

/** キューの名前 */
export type QueueName = (typeof queueNames)[keyof typeof queueNames];

/** 変換の受け付けを止めるシグナル（redisKeys.convertDrain）の期限（秒）。待っている間は置き直す */
export const CONVERT_DRAIN_TTL_SECONDS = 20 * 60;
/** redisKeys.convertDrainAwareの期限（秒）。encoderはTRANSCODES_POLL_MSごとに書き直す */
export const CONVERT_DRAIN_AWARE_TTL_SECONDS = 60;

/** BullMQのキーの先頭。MiruneのRedisのキーはmirune: で始める */
export const BULL_PREFIX = 'mirune:bull';

/** Redisのキー。名前に含める値（recorder、マシンの番号など）を取るものは関数で作る */
export const redisKeys = {
  /** coordinatorは1つだけ動かす。値は持っているworkerの名前 */
  coordinatorLock: 'mirune:coordinator:lock',
  /** 自動削除は同時に1つだけ走らせる。coordinatorが重なる引き継ぎの間も守る */
  retentionLock: 'mirune:retention:lock',
  /** recorderごとの、測ったリングの保持の幅（ミリ秒。docs/design/retention.md §3.4） */
  ringSpan: (recorder: string) => `mirune:recorder:${recorder}:ring-span`,
  /** recorderごとのtimeshift.stoppedの時刻（sorted set、scoreはUNIXミリ秒） */
  recorderStops: (recorder: string) => `mirune:recorder:${recorder}:stops`,
  /** recorderの記録の一覧が0件だった最初の時刻（UNIXミリ秒）。1件以上あれば消す */
  recorderEmptySince: (recorder: string) => `mirune:recorder:${recorder}:empty-since`,
  /** バックアップは同時に1つだけ（定期、追いつき、管理コマンドの間も、pg_dumpを重ねない） */
  backupLock: 'mirune:backup:lock',
  /** health（全録が止まっていないかの確認）は同時に1つだけ。coordinatorが重なる引き継ぎの間も守る */
  healthLock: 'mirune:health:lock',
  /** 全録が止まっている状態の記録（hash：downSince、notified、checkedAt）。workerが替わっても引き継ぐ */
  healthRecording: 'mirune:health:recording',
  /** 全録の書き込みの遅れの記録（JSON：局ごとの続けて遅れた回数、遅れ始めた時刻、通知したか）。workerが替わっても引き継ぐ */
  healthRecordingLag: 'mirune:health:recording-lag',
  /**
   * 全録の書き込みが遅れている印（値は1、5分の期限つき。healthが遅れを見ている間は張り直す）。ある間は、DR（放送画質）を
   * 保存先へ残すコピーを新しく始めず、コピー中のものは読み書きを止めて待つ（docs/design/dr-store.md §2.3）
   */
  storeCopyHold: 'mirune:store-copy:hold',
  /**
   * DR（放送画質）のまま残す番組のうち、まだ知らせていない「残せなかった」（missed）・「失敗した」（failed）の行（集合：
   * 放送画質の行のID）。局ごとに束ねて知らせ、知らせたら消す（クールダウンの間に増えた分も落とさない）
   */
  drStoreNotify: (kind: 'missed' | 'failed', channelId: number) =>
    `mirune:dr-store:notify:${kind}:${channelId}`,
  /**
   * 保存先（全録の録画先と各保存先）のつながりの記録（hash）。`mounted:<パス>`：ほかのファイルシステムとしてつながって
   * いたことがある（マーカー。消えない）、`missing:<パス>`：つながっていない状態を最初に見た時刻（UNIXミリ秒。戻れば消す）、
   * `notified`：「保存先が見つかりません」を通知した（戻ったときの通知に使う）。workerが替わっても引き継ぐ
   */
  healthStorages: 'mirune:health:storages',
  /**
   * マーカーのファイルが見つからない保存先（hash。キーは種類（ring・archive・backup）、値は見つからなくなった最初の時刻
   * （UNIXミリ秒））。coordinatorが1分ごとに書き直し（期限つき）、webが画面のバナーに出す。すべてあれば消える
   */
  storageMarkerMissing: 'mirune:health:storage-marker',
  /** 全録のmirakcにpcscdの起動し直しを要求する間隔のキー。値は1、期限つき（続けて要求しない） */
  pcscdRestartCooldown: 'mirune:pcscd:restart-cooldown',
  /** チューナーのあるマシンが応答しない状態の記録（hash：downSince、notified、checkedAt）。マシンごと */
  healthHost: (hostId: number) => `mirune:health:host:${hostId}`,
  /** 局ロゴの収集は同時に1つだけ（受信に使うチューナーは1本）。coordinatorが重なる引き継ぎと、管理コマンドの依頼の間も守る */
  logosLock: 'mirune:logos:lock',
  /** 番組表をネットワーク越しのマシンから取り込んだ局（JSONの局のIDの配列）。Bの知らせで上書きしないため（epg-import.ts） */
  epgUpstreamServed: 'mirune:epg:upstream-served',
  /** 局ロゴの収集が、mirakc Bのジョブ（番組情報の収集など）を見たマーカー。消えるまでBの受信を使わない（logos.ts） */
  logosBJobSeen: 'mirune:logos:b-job-seen',
  /** 電波（transport_group）ごとの、最後に局ロゴを集めに行った記録（hash。値はJSONのat、outcome） */
  logoAttempts: 'mirune:logos:attempts',
  /** 有料の局の確かめは同時に1つだけ（受信のチューナーとカードを使う） */
  channelAccessLock: 'mirune:channel-access:lock',
  /** 最後の確かめの結果（JSON：at、checked、none、unavailable、running）。設定の画面が読む */
  channelAccessLast: 'mirune:channel-access:last',
  /** 有料の局を最後に確かめたときのカードの識別値（cardFingerprint）。カードリーダーの確認でこれと違えば、確かめを積む */
  channelAccessCard: 'mirune:channel-access:card',
  /** 実行中の放送画質のコピーを止めるシグナル（残すのをやめられた）。値は1、短い期限つき */
  keepCopyCancel: (mediaId: number) => `mirune:keep-copy:cancel:${mediaId}`,
  /** 実行中の書き出しを止めるシグナル（残すのをやめた）。値は1、短い期限つき */
  exportCancel: (targetId: number, mediaId: number) =>
    `mirune:export:cancel:${targetId}:${mediaId}`,
  /** 実行中の変換を止めるシグナル（利用者が変換を取り消した）。値は1、短い期限つき。encoderが数秒ごとに見る */
  convertCancel: (mediaId: number) => `mirune:convert:cancel:${mediaId}`,
  /**
   * 変換の受け付けを止めるシグナル（更新でworkerを入れ替える前に置く）。置かれている間、すべてのencoderは新しい変換
   * （convert、convert-urgent）を取らず、動いている変換は最後まで続ける。値は置いた時刻（ISO 8601）。
   * 期限つき（CONVERT_DRAIN_TTL_SECONDS）で、置いた側が待っている間は置き直す。置いた側が落ちても、期限で消えて再開する。
   * 管理コマンド`mirune admin convert drain / resume`と更新コマンドが置き、外す
   */
  convertDrain: 'mirune:convert:drain',
  /**
   * このencoderが更新のシグナル（convertDrain）に対応していることの印（値は1、期限60秒）。encoderが数秒ごとに書き直す。
   * 管理コマンドのdrain --waitが、変換中のマシンがこの印を持つかを見て、シグナルを知らない古いバージョンなら待たずに知らせる
   */
  convertDrainAware: (workerName: string) => `mirune:worker:${workerName}:convert-drain-aware`,
  /** 通知の重複を抑えるクールダウン */
  notifyCooldown: (dedupeKey: string) => `mirune:notify:cooldown:${dedupeKey}`,
  /**
   * 通知を送った印（値は1、期限はNOTIFY_SENT_MARK_TTL_SECONDS）。行の番号でなく、dedupe_keyと記録の時刻（ミリ秒）で引く。
   * データベースを復元すると、送ったあとの`sent_at`が失われ、番号も別の行に付き直すため、送り直しをこの印で防ぐ
   * （復元はこのキーを消さない。docs/design/release-update.md §8.2）
   *
   * @example redisKeys.notifySent('low_space', 1767139200000) // 'mirune:notify:sent:1767139200000:low_space'
   */
  notifySent: (dedupeKey: string, createdAtMs: number) =>
    `mirune:notify:sent:${String(createdAtMs)}:${dedupeKey}`,
  /** 空いたチューナーを予約・視聴用へ戻せなかった日数（続けて失敗した回数。成功で消す） */
  tunerSettleFailures: 'mirune:tuner-roles-settle:failures',
  /**
   * 局の透かしロゴのデータ（.lgdのバイト列）。encoderはDBにつながないので、ここから読み、sha256で照合する。
   * 解析が終わったロゴはencoderが期限つき（CM_LOGO_LGD_DRAFT_TTL_SECONDS）で置き、coordinatorが登録する。
   * 使用中のロゴは、coordinatorが使い始めたときと起動時に期限なしで置き直す（docs/design/cm-detection.md §4.7）
   */
  cmLogoLgd: (logoId: number) => `mirune:cm-logo:lgd:${logoId}`,
  /** ロゴ作りのジョブを止めるシグナル（画面の「中止」）。値は1、期限1時間。encoderが2秒おきに見る */
  cmLogoCancel: (logoId: number) => `mirune:cm-logo:cancel:${logoId}`,
  /** ロゴ作りのジョブはこのMirune全体で1つだけ（どのマシンのencoderでも） */
  cmLogoLock: 'mirune:cm-logo:lock',
  /**
   * 変換ワーカーごとの設定（同時実行数、変換する時間帯、エンコーダー）。webとcoordinatorがDBのworkersからコピーし、
   * encoder（DBにつながない）が起動時と1分ごとに読む（hash。値はJSON）
   */
  workerSettings: (workerName: string) => `mirune:worker:${workerName}:settings`,
  /**
   * 変換ワーカーのマシンで、視聴のために動いているトランスコード（ffmpeg）の数（文字列の整数）。
   * 同じworkerのstreamerが数秒ごとに期限つきで書き直し、encoderが読んで変換の同時数を下げる。
   * streamerが落ちると期限で消える（数が残り続けて変換が絞られたままにならない）
   */
  workerTranscodes: (workerName: string) => `mirune:worker:${workerName}:transcodes`,
  /**
   * このマシンで、いまCMの位置を同時に調べてよい数（文字列の整数。0は取らない）。encoderのcm-detectのWorkerが数秒ごとに
   * 期限つきで書き直す。別のマシンのencoderが、録画データを持つマシンに検出を任せるか決めるのと、「処理の状況」の
   * 待機の理由に使う（docs/design/cm-detection.md §4.22）
   */
  workerCmDetect: (workerName: string) => `mirune:worker:${workerName}:cm-detect`,
  /**
   * 変換でコピーした録画データを、CMの位置を調べるために残している記録（JSON、cmSourceRecordSchema。期限つき）。
   * キーは録画の番号（recordings.id。docs/design/program-identity.md §4.3）。
   * 持ち主のencoderが残したときに書き、検出が引き取ったとき・片づけで消したときに消す。coordinatorは、待っている検出の
   * ない記録のものを消して「要らない」と伝え、持ち主の片づけがファイルを消す（docs/design/cm-detection.md §4.22）
   */
  cmSource: (recordingId: number) => `mirune:cm-source:${recordingId}`,
  cmSourcePattern: 'mirune:cm-source:*',
  /**
   * GPUを見失って、workerを立て直した（再起動した）時刻の一覧（JSONの数の配列、UNIXミリ秒。期限つき）。
   * 再起動でコンテナが作り直されても残るようRedisに置き、窓の中の回数が上限を超えたら再起動をやめる
   * （gpu-lost.tsのdecideGpuRecovery）
   */
  workerGpuRecovery: (workerName: string) => `mirune:worker:${workerName}:gpu-recovery`,
  /**
   * このマシンのencoderが見た、文字起こしのツール（asr）の状態（JSON、asrStatusSchema。期限60秒）。encoderが数秒ごとに書き直す。
   * coordinatorは、stateがreadyのキーが1つもなければ文字起こしを積まない（docs/design/transcript-search.md §7.3、§7.12）
   */
  workerAsr: (workerName: string) => `mirune:worker:${workerName}:asr`,
  workerAsrPattern: 'mirune:worker:*:asr',
  /**
   * このマシンのencoderが見た、テロップの読み取りの状態（JSON。期限60秒）。coordinatorは、stateがreadyのキーが1つもなければ
   * テロップの読み取りを積まない（docs/design/transcript-search.md §8.3）
   */
  workerTelop: (workerName: string) => `mirune:worker:${workerName}:telop`,
  workerTelopPattern: 'mirune:worker:*:telop',
  /**
   * 「もう一度取得する」のシグナル（設定の画面が置く。期限つき）。encoderが見つけたら、asrにモデルの取得のやり直しを頼んで消す
   * （docs/design/transcript-search.md §7.12。asrの1分ごとの自動のやり直しとは別に、すぐ試すため）
   */
  asrFetchRetry: 'mirune:asr:fetch-retry',
  /** 文字起こしを待っている録画の数（JSON {count, at}。期限15分）。coordinatorが突き合わせのたびに書く。docs/design/transcript-search.md §7.12 */
  transcriptsBacklog: 'mirune:transcripts:backlog',
  /** テロップを読むのを待っている録画の数（JSON {count, at}。期限15分）。coordinatorが突き合わせのたびに書く。docs/design/transcript-search.md §8.3 */
  telopsBacklog: 'mirune:telops:backlog',
  /**
   * GPUを見失ったまま戻らない出来事（JSON、GpuAlert）の一覧。workerのguardが積み（DBにつながないencoderも積める）、
   * coordinatorがhealthの確認のたびに取り出して通知にする
   */
  gpuAlerts: 'mirune:gpu:alerts',
  /**
   * 変換ワーカーの名前ごとのキーのすべて。ワーカーの行を消す（古い名前をまとめる）とき、Redisに残さないために使う。
   * ワーカーの名前を含むキーを足したら、ここにも足す
   */
  workerKeys: (workerName: string) => [
    `mirune:worker:${workerName}:settings`,
    `mirune:worker:${workerName}:transcodes`,
    `mirune:worker:${workerName}:convert-drain-aware`,
    `mirune:worker:${workerName}:cm-detect`,
    `mirune:worker:${workerName}:gpu-recovery`,
    `mirune:worker:${workerName}:asr`,
    `mirune:worker:${workerName}:telop`,
  ],
} as const;

/** BullMQのjobIdは`:`を含められないので`-`で区切る。対象から決めて二重投入を弾く */
export const jobIds = {
  convert: (mediaId: number) => `convert-${mediaId}`,
  reconcile: (recorder: string | null) => `reconcile-${recorder ?? 'all'}`,
  epg: (serviceId: number | null) => `epg-${serviceId ?? 'all'}`,
  registry: (mediaId: number) => `registry-${mediaId}`,
  keepCopy: (mediaId: number) => `keep-copy-${mediaId}`,
  /** 残してから待つ時間が過ぎた時刻に、コピーを積む突き合わせを呼ぶシグナル */
  keepCopyWake: 'keep-copy-wake',
  /** 録画の書き出し。書き出し先と実体の組ごとに1つ */
  export: (targetId: number, mediaId: number) => `export-${targetId}-${mediaId}`,
  /** 残してから待つ時間が過ぎた時刻に、書き出しを積む突き合わせを呼ぶシグナル */
  exportWake: 'export-wake',
  registryExport: (targetId: number, mediaId: number) => `registry-export-${targetId}-${mediaId}`,
  registryKeepCopy: (mediaId: number) => `registry-keep-copy-${mediaId}`,
  purgeDetached: (serviceId: number | null) => `purge-detached-${serviceId ?? 'all'}`,
  /** 予約で録った番組の手での削除。番組ごとに1つ（続けて押されても1回にまとめる） */
  deleteReserved: (programId: number) => `delete-reserved-${programId}`,
  /** 管理コマンドからの依頼。電波ごとに1つ（同じ電波の依頼が重なったら1つにまとめる） */
  logos: (transportGroup: string) => `logos-${transportGroup.replaceAll(':', '-')}`,
  /** 有料の局の確かめ。重なった依頼は1つにまとめる */
  channelAccess: 'channel-access',
  notify: (notificationId: number) => `notify-${notificationId}`,
  /** 起動時の追いつき（直近のバックアップが古いとき）。定期のジョブとは別のID */
  backupCatchUp: 'backup-catch-up',
  /** 設定の反映（config_revisionsの1行）。同じリビジョンの依頼は1つにまとめる */
  mirakcConfig: (revisionId: number) => `mirakc-config-${revisionId}`,
  /** 予約録画のために延ばした反映。延ばすたびに、別のIDで積み直す（動いているジョブと同じIDは弾かれるため） */
  mirakcConfigDeferred: (revisionId: number, retryAtMs: number) =>
    `mirakc-config-${revisionId}-deferred-${retryAtMs}`,
  /** 初期設定の作業（チューナーの検出、チャンネルの検出、保存先の確認）。setup_tasksの1行 */
  setup: (taskId: number) => `setup-${taskId}`,
  /**
   * ロゴ作りのジョブ（docs/design/cm-detection.md §4.7）。BullMQのjobIdは`:`を含められないので`-`で区切る。
   * 選び直し（同じロゴの2回目の解析）を弾かないよう、依頼の番号（attempt）を足す
   */
  cmLogo: (logoId: number, kind: string, attempt: number) => `cm-logo-${logoId}-${kind}-${attempt}`,
  /**
   * 番組ごとの検出（docs/design/cm-detection.md §4.7）。
   * 記録とロゴで1つのcm_analysesの行の番号と、探し直しの番号（attempt）で決める
   */
  cmDetect: (analysisId: number, attempt: number) => `cm-detect-${analysisId}-${attempt}`,
  /** 変換済みの再生の原点を読むジョブ（変換済みの行ごとに1つ） */
  cmOrigin: (mediaId: number) => `cm-origin-${mediaId}`,
  /** サムネイルの取り直し（積むたびに1つ。同じ番組を続けて積んでも、終わったあとの重複で弾かれない） */
  convertedThumbnail: (mediaId: number, at: number) => `converted-thumbnail-${mediaId}-${at}`,
  /** DR（放送画質）のまま残した番組のサムネイル。DRの行ごとに1つ（失敗したジョブが残る間は積み直さない） */
  broadcastThumbnail: (mediaId: number) => `broadcast-thumbnail-${mediaId}`,
  /** ストーリーボードの作成。実体ごとに1つ（終わったジョブは短く残るだけなので、あとからの作り直しは同じIDで積める） */
  storyboard: (mediaId: number) => `storyboard-${mediaId}`,
  /** 字幕の抽出。録画ごとに、積み直しの番号（attempt）で1つ */
  captionExtract: (recordingId: number, attempt: number) =>
    `caption-extract-${recordingId}-${attempt}`,
  registryCaptions: (recordingId: number, attempt: number) =>
    `registry-captions-${recordingId}-${attempt}`,
  /** 音声の文字起こし。録画ごとに、積み直しの番号（attempt）で1つ */
  transcribe: (recordingId: number, attempt: number) => `transcribe-${recordingId}-${attempt}`,
  registryTranscript: (recordingId: number, attempt: number) =>
    `registry-transcript-${recordingId}-${attempt}`,
  /** テロップの読み取り。録画ごとに、積み直しの番号（attempt）で1つ */
  telopOcr: (recordingId: number, attempt: number) => `telop-ocr-${recordingId}-${attempt}`,
  registryTelop: (recordingId: number, attempt: number) =>
    `registry-telop-${recordingId}-${attempt}`,
  /** 予約の突き合わせのシグナル。続けて来たシグナルは1つにまとめる */
  reservationSync: 'reservation-sync',
  /**
   * 登録待ちの予約の、開始の間際の突き合わせ（docs/design/reservation.md §3.2の9）。開始が動くと実行する時刻も動く。
   * 待っている・動いているシグナルと同じIDは弾かれるので、実行する時刻を含める
   */
  reservationNearStart: (reservationId: number, dueAtMs: number) =>
    `reservation-near-start-${reservationId}-${dueAtMs}`,
  /**
   * 途切れた録画の続きを録る突き合わせ（docs/design/reservation.md §3.2の7）。途切れた直後と、空きを待つ30秒ごと。
   * 完了したシグナルのjobIdは残るので、実行する時刻（30秒の刻み）を含めて重ならないようにする
   */
  reservationResume: (reservationId: number, slot: number) =>
    `reservation-resume-${reservationId}-${slot}`,
  /** 予約で録ったDRのディレクトリの走査（取り込み漏れの保険。維持の時刻に1回） */
  reservationSweep: 'reservation-sweep',
  /** 毎回予約の規則の展開（番組情報の取り込みのあとと、規則の保存のシグナル） */
  reservationExpand: 'reservation-expand',
  registryCmOrigin: (mediaId: number, at: number) => `registry-cm-origin-${mediaId}-${at}`,
  registryCmDetect: (analysisId: number, attempt: number) =>
    `registry-cm-detect-${analysisId}-${attempt}`,
  /** ロゴ作りの結果の登録。録画ごとの確かめは、録画の番号も足す */
  registryCmLogo: (logoId: number, kind: string, attempt: number, suffix?: string) =>
    `registry-cm-${logoId}-${kind}-${attempt}${suffix === undefined ? '' : `-${suffix}`}`,
} as const;

/** 解析が終わって登録を待つロゴのデータを、Redisに置いておく期限（秒）。登録されれば置き直す */
export const CM_LOGO_LGD_DRAFT_TTL_SECONDS = 7 * 24 * 3600;
/** ロゴ作りを止めるシグナルの期限（秒） */
export const CM_LOGO_CANCEL_TTL_SECONDS = 3600;

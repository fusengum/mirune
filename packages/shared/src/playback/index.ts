/**
 * 再生のセッション。webとstreamerが同じ決まりで話すための、リクエストとレスポンスのスキーマ、ファイル名、エラーコード。
 *
 * streamerはDBを見ない。webがDBの値（変換版のファイルのパス）を渡し、streamerは保存先のルートの外を拒む。
 *
 * @see docs/design/playback.md
 * @module
 */
import { z } from 'zod';
import { resolutions } from '../domain/resolution';
import { streamCodecs } from '../domain/stream-quality';

/** セッションIDはstreamerが作るUUID。ディレクトリ名とファイルのURLに使うので形を固定する */
export const sessionIdSchema = z.uuid();

/** メディアのプレイリストのファイル名 */
export const PLAYLIST_FILE = 'index.m3u8';
/**
 * マスターのプレイリスト（CODECS・RESOLUTION・BANDWIDTHと、`index.m3u8`への参照のみ。ffmpegの`-master_pl_name`が
 * 最初のセグメントと一緒に1度だけ書く）。iOS 27.2.1の実機は、映像と音声を一緒に入れたfMP4のセグメントを、マスターなしの
 * メディアのプレイリストから直接読むと取り込まない。Safariのそのままの再生は、こちらを読む
 */
export const MASTER_PLAYLIST_FILE = 'master.m3u8';
/** 初期化セグメントのファイル名（fMP4） */
export const INIT_FILE = 'init.mp4';
/**
 * 映像の形式が途中で変わる番組（マルチ編成の切り替え）の、2つ目以降の区間の初期化セグメント。
 * 区間ごとにffmpegを動かし、プレイリストに区間ごとのEXT-X-MAPを入れる（docs/design/convert-direct.md §7.6）
 *
 * @param section 区間の番号（0から）
 * @returns 初期化セグメントのファイル名
 */
export const sectionInitFile = (section: number): string =>
  section === 0 ? INIT_FILE : `init_${section}.mp4`;
/**
 * セグメントのファイル名。
 *
 * @param index セグメントの番号（0から）
 * @returns ファイル名（例：`seg_00012.m4s`）
 * @example segmentFile(12) // 'seg_00012.m4s'
 */
export const segmentFile = (index: number): string => `seg_${String(index).padStart(5, '0')}.m4s`;
/**
 * 字幕だけのTS（ffmpegの第2出力。ARIB字幕のPESを`-c copy`で抜いたもの。PTSはセグメントと同じ時間軸）。
 * 字幕のない番組では作らない。ブラウザがPESを組み立ててaribb24.jsに渡す（docs/design/playback.md §11）
 */
export const CAPTIONS_FILE = 'captions.ts';
/**
 * データ放送のメッセージ（JSON Lines。1行が`{ t: 秒, msg: web-bml のメッセージ }`）。workerがTSから抽出して書く。
 * データ放送のない番組では作らない
 */
export const DATA_BROADCAST_FILE = 'data.jsonl';

/** 配ってよいファイル名。これ以外（`..`、`/`、`.tmp`など）はURLに出てきても読まない */
const HLS_FILE =
  /^(?:index\.m3u8|master\.m3u8|init(?:_\d+)?\.mp4|seg_\d{5}\.m4s|captions\.ts|data\.jsonl)$/;
/**
 * 配ってよいHLSのファイル名か。
 *
 * @param name URLから取り出したファイル名
 * @returns 配ってよい名前ならtrue
 */
export const isHlsFileName = (name: string): boolean => HLS_FILE.test(name);

/**
 * 送る音声の選び方。indexはPMTに並ぶ音声のESの順（0が主音声）。dualMonoは二か国語（1本のESに主・副が
 * 左右で入っている）のどちらを聞くか。dualMonoを指定したときは片方だけを抽出して、ステレオのAACに変換し直す。
 * 再生は、選び方によらず音声を変換し直す
 */
export const audioSelectionSchema = z.object({
  index: z.number().int().min(0).max(15),
  dualMono: z.enum(['main', 'sub']).optional(),
});
/** 送る音声の選び方 */
export type AudioSelection = z.infer<typeof audioSelectionSchema>;
/** 既定の音声の選び方（主音声） */
export const DEFAULT_AUDIO: AudioSelection = { index: 0 };

/** 解像度の名前のスキーマ */
export const resolutionSchema = z.enum(resolutions);
/** 送る映像のコーデックのスキーマ */
export const streamCodecSchema = z.enum(streamCodecs);

/** どこの何を再生するか。変換済みの番組はファイル、放送画質は全録の記録（録画中を含む） */
const startCommon = {
  /** 再生する実体（program_media）のid。ログ用 */
  mediaId: z.number().int().positive(),
  /** 変換して流す解像度。プレーヤーで選んだもののみを作る */
  resolution: resolutionSchema,
  /** 元の映像の高さ。resolutionがこれと同じ解像度（元の解像度）なら、変換せずに流す。放送の番組情報からwebが決める */
  sourceHeight: z.number().int().min(240).max(4320),
  /** 記録の頭からの位置（秒）。途中から始めるとき（解像度の切り替え、離れた位置への移動）に0より大きい */
  startSec: z
    .number()
    .min(0)
    .max(48 * 3600),
  /**
   * 送る音声のチャンネル数。番組の主音声が5.1chなら6、それ以外は2（番組情報からwebが決める。
   * domainのplaybackAudioChannelsOf）。再生は音声を変換し直し、この数のまま最後まで送る（途中のステレオは
   * 6chに上げ、形を変えない）。なければ2
   */
  audioChannels: z.union([z.literal(2), z.literal(6)]).optional(),
  /**
   * この端末が再生できる映像のコーデック（ブラウザに問い合わせた結果）。HEVCを再生できればHEVCで送り、
   * そうでなければH.264。変換済みの元の解像度（HEVCのリマックス）も、HEVCを再生できない端末ではH.264に変換する
   */
  codecs: z.array(streamCodecSchema).min(1).max(2),
  /** これを終えてから始める（同時数の上限を超えないように、切り替えは1つの依頼で行う） */
  replaces: sessionIdSchema.optional(),
  /** 送る音声。なければ主音声（最初のES） */
  audio: audioSelectionSchema.optional(),
  /**
   * 音声の形式が途中で変わっても、音声のフィルターを作り直さない（ffmpegの`-reinit_filter:a 0`）。
   * 受信の欠けで壊れたフレーム（19chのような変換できない形式）を通せるが、正しい形式の切り替え（ステレオ↔5.1ch）で
   * 止まる。プレーヤーは、セッションがaudioFormatFailedで止まったとき、その位置からこれを反対にして作り直す
   */
  keepAudioFilters: z.boolean().optional(),
};

const absolutePath = z.string().min(1).max(4096).startsWith('/');

const ringFilesSchema = z.object({ tsFile: absolutePath, dataFile: absolutePath });

/** 再生元の指定（再生の開始とキャプチャで共通）。場所はDBの値で、webが載せる */
const convertedSource = {
  source: z.literal('converted'),
  /** DBのpath。変換済みの保存先（MIRUNE_ARCHIVE_ROOT）の下の絶対パス */
  path: absolutePath,
};
const broadcastSource = {
  source: z.literal('broadcast'),
  /** mirakc Aのrecorder名と記録の番号（records APIのid） */
  recorder: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  recordId: z.number().int().positive(),
  /**
   * 全録のリングのファイル（DBの局の録画先から作る）。streamerが同じマシンで読めるなら直接読み、
   * 読めなければmirakcのAPIで読む。MIRUNE_RING_ROOTの下であることはstreamerが確かめる
   */
  ring: ringFilesSchema.optional(),
};
const broadcastCopySource = {
  /** 残した番組の放送画質のコピー（archiveのファイル）。変換済みの保存先の下 */
  source: z.literal('broadcast_copy'),
  path: absolutePath,
  /** 記録の長さ（秒）。DBの値。growingのときは使わない（録画の開始からの秒を入れる） */
  durationSec: z.number().positive(),
  /** 録画中で伸びているファイル（予約の録画の始めから再生）。読み手が書き込みの先を追う */
  growing: z.boolean().optional(),
};
const broadcastDetachedSource = {
  /**
   * 全録から外した局の放送画質。外した局のリング（orphan/ に移したts-fileとdata-file）を直接読む。
   * mirakcはもう知らない記録なので、APIでは読めない。MIRUNE_RING_ROOTの下であることはstreamerが確かめる
   */
  source: z.literal('broadcast_detached'),
  recordId: z.number().int().positive(),
  ring: ringFilesSchema,
  /** 記録の大きさ（バイト）と長さ（秒）。DBの値 */
  sizeBytes: z.number().int().positive(),
  durationSec: z.number().positive(),
};

/** 再生の開始のリクエスト。再生元の種類（`source`）ごとに、場所の指定が違う */
export const startSessionRequestSchema = z.discriminatedUnion('source', [
  z.object({ ...startCommon, ...convertedSource }),
  z.object({ ...startCommon, ...broadcastSource }),
  z.object({ ...startCommon, ...broadcastCopySource }),
  z.object({ ...startCommon, ...broadcastDetachedSource }),
]);
/** 再生の開始のリクエスト */
export type StartSessionRequest = z.infer<typeof startSessionRequestSchema>;

/** 記録をどこから読んでいるか。ringは全録のリングのファイルを直接、apiはmirakcのAPI、fileは変換版のファイル */
export const readerKinds = ['file', 'ring', 'api'] as const;
/** 記録の読み方 */
export type ReaderKind = (typeof readerKinds)[number];

/**
 * 再生中のセッションの状態。録画中の番組（始めから再生）では、読める範囲が伸びていく。
 * 位置はすべて記録の頭からの秒で、セッションの映像の時間軸（0から）はoriginSecだけずれる。
 */
export const sessionInfoSchema = z.object({
  /** セッションの映像の0秒が、記録の頭から何秒の位置か（途中から始めたときのみ0でない） */
  originSec: z.number().min(0),
  /** 録画中の番組で、読める範囲の先（記録の頭からの秒）。録画中でなければnull（全長まで読める） */
  readableSec: z.number().min(0).nullable(),
  recording: z.boolean(),
  /** 録画中のとき、読める範囲の先が生放送より何秒前か。録画中でなければnull */
  delaySec: z.number().min(0).nullable(),
  reader: z.enum(readerKinds),
  /** 送っている映像のコーデック（ログ・確認用。画面には出さない） */
  codec: streamCodecSchema,
  /** 字幕のTS（captions.ts）を書いているか。PMTに字幕のESがあるとき */
  captions: z.boolean().optional(),
  /** データ放送のメッセージ（data.jsonl）を書いているか。PMTにデータ放送のESがあるとき */
  dataBroadcast: z.boolean().optional(),
  /** PMTに並ぶ音声のESの数（0が主音声）。2以上なら副音声を選べる */
  audioCount: z.number().int().min(0).optional(),
  /**
   * 頼まれた音声（副音声）が始める位置にはなく、主音声で始めた（番組の途中から現れる解説放送など。
   * docs/design/playback.md §11.3）。画面は案内を出し、選択を主音声に戻す
   */
  audioFallback: z.boolean().optional(),
  /**
   * 映像の最初のコマが、セッションの0秒（音声の頭）より何秒遅れて出るか（変換済みのリマックスで最大約1.7秒）。
   * Safariのそのままの再生は映像の頭を0秒とするので、プレーヤーはこの秒を足して位置を合わせる。0なら載せない
   */
  videoLeadSec: z.number().min(0).optional(),
  /**
   * セグメントを作るプロセスが、音声の形式の変化を扱えずに止まった（これ以上のセグメントは来ない）。プレーヤーは止まった位置から、
   * keepAudioFiltersを反対にして作り直す。止まっていなければ載せない
   */
  audioFormatFailed: z.boolean().optional(),
});
/** 再生中のセッションの状態 */
export type SessionInfo = z.infer<typeof sessionInfoSchema>;

/** 再生の開始のレスポンス。セッションの状態に、セッションIDを足したもの */
export const startSessionResponseSchema = sessionInfoSchema.extend({ sessionId: sessionIdSchema });
/** 再生の開始のレスポンス */
export type StartSessionResponse = z.infer<typeof startSessionResponseSchema>;

/* ---------- キャプチャ（docs/design/capture.md） ---------- */

/** 字幕の絵（PNG）のbase64の上限。1920×1080の透明な絵に字幕の数行で、ふつうは100KBに満たない */
export const CAPTURE_OVERLAY_MAX_BASE64 = 4 * 1024 * 1024;

const captureCommon = {
  /** 撮る実体（program_media）のid。ログ用 */
  mediaId: z.number().int().positive(),
  /** 記録の頭からの位置（秒）。再生のセッションのoriginSec + 映像のcurrentTime */
  atSec: z
    .number()
    .min(0)
    .max(48 * 3600),
  /** 字幕の絵（透明なPNGのbase64）。あれば映像の大きさに伸ばして重ねる */
  overlayPng: z.base64().min(1).max(CAPTURE_OVERLAY_MAX_BASE64).optional(),
};

/** キャプチャのリクエスト。再生元の種類（`source`）ごとに、場所の指定が違う */
export const captureRequestSchema = z.discriminatedUnion('source', [
  z.object({ ...captureCommon, ...convertedSource }),
  z.object({ ...captureCommon, ...broadcastSource }),
  z.object({ ...captureCommon, ...broadcastCopySource }),
  z.object({ ...captureCommon, ...broadcastDetachedSource }),
]);
/** キャプチャのリクエスト */
export type CaptureRequest = z.infer<typeof captureRequestSchema>;

/** キャプチャのファイルを置くディレクトリの名前（archiveの直下）。ファイル名はstreamerが付ける */
export const CAPTURE_DIR = 'captures';
/** キャプチャのファイル名のスキーマ（`<UUID>.jpg`） */
export const captureFileSchema = z.string().regex(/^[0-9a-f-]{36}\.jpg$/);

/** キャプチャのレスポンス。作ったJPEGのファイル名と大きさ */
export const captureResponseSchema = z.object({
  file: captureFileSchema,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  sizeBytes: z.number().int().positive(),
});
/** キャプチャのレスポンス */
export type CaptureResponse = z.infer<typeof captureResponseSchema>;

/** streamerが返すエラーのコード。webはcodeで利用者向けの文言を選ぶ */
export const streamerErrorCodes = [
  'invalid_request',
  'invalid_path',
  'file_not_found',
  'too_many_sessions',
  /** 変換済みの番組の低い解像度は、1本ずつしか変換できない */
  'transcode_busy',
  /** 記録が見つからない・読めない（上書きで消えた、mirakcに届かない） */
  'source_unavailable',
  /** 全録から外した局の放送画質は、リングを直接読める（同じマシンの）構成でのみ再生できる */
  'ring_unreadable',
  'start_failed',
  'not_found',
  /** ダウンロードの同時数の上限に達している */
  'too_many_downloads',
  /** 録画中の番組のDR（放送画質）は、録画が完了するまでダウンロードできない */
  'still_recording',
  /** ほかのキャプチャを処理している（1つずつ） */
  'capture_busy',
] as const;
/** streamerが返すエラーのコード */
export type StreamerErrorCode = (typeof streamerErrorCodes)[number];

/** streamerが返すエラーのレスポンス */
export const streamerErrorSchema = z.object({
  error: z.enum(streamerErrorCodes),
  message: z.string().optional(),
});
/** streamerが返すエラーのレスポンス */
export type StreamerError = z.infer<typeof streamerErrorSchema>;

export * from './caption-ts';
export * from './ts-reader';
export * from './sections';
export * from './storyboard';

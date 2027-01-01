/**
 * 変換の失敗の種類の判定。エラーの文字列（NVEncCの標準エラーの行を含むjobs.error / BullMQのfailedReason）から決める。
 *
 * 副作用なし。worker（次の試行の読み方）とweb（利用者の言葉への言い換え）の両方が、この1か所を使う。
 *
 * @module
 */

/**
 * 元の映像の読み取りで止まった失敗のマーカー。NVEncCの`--avsw`（libavcodec）が、録画の受信エラー（TEI）の塊で
 * AVERROR_INVALIDDATAを返すと、致命的なエラーとして止まる。例：
 *   avsw: failed to send packet to video decoder: Invalid data found when processing input.
 *   INPUT: Error in reader: undefined behavior..
 * 入力の読み方（デコーダー）を変えない限り同じ場所で必ず止まるので、同じ引数の再試行は意味がない。
 *
 * `Error in reader`はNVEncCの入力のタスク（INPUT）が出す行で、デコーダーを問わない。NVDEC（avhw）が読めないときも、
 * この行（と`Break in task INPUT`）で止まるので、同じマーカーで拾える。NVDEC側に固有の致命エラーの文言は、
 * 未確認のため含めない。
 */
const INPUT_READ_FAILURE = /failed to send packet to video decoder|Error in reader/;

/** 読み取りの失敗の文のうち、CPU（avsw、libavcodec）で読んで止まったことを示す行 */
const CPU_READ_FAILURE = /\bavsw:|failed to send packet to video decoder/;

/**
 * 失敗の文が、元の映像の読み取りで止まったものか。
 *
 * @param error 失敗の文
 * @returns 読み取りで止まったものならtrue
 */
export function isInputReadFailure(error: string | null | undefined): boolean {
  return error !== null && error !== undefined && INPUT_READ_FAILURE.test(error);
}

/**
 * 失敗の文が、NVDEC（avhw）で読んで止まった読み取りの失敗か。
 * 次の試行でCPU（avsw）に切り替えるかどうかの判定に使う。
 * CPUで読んで止まった失敗ならfalse（またCPUで読んでも同じ所で止まる）。
 *
 * @param error 失敗の文
 * @returns NVDECで読んで止まったものならtrue
 */
export function isGpuInputReadFailure(error: string | null | undefined): boolean {
  return isInputReadFailure(error) && !CPU_READ_FAILURE.test(error ?? '');
}

/**
 * 暗号を解けていない録画（B-CASの復号に失敗したまま録られた録画）の失敗の文の頭。
 * 変換の元の検査（inspect-source）が出し、worker（再試行しない）とcoordinator（専用の通知、pcscdの起動し直し）と
 * web（利用者の言葉への言い換え）がこの文で見分ける。
 */
export const UNDECODED_SOURCE_REASON = '録画の暗号を解けていない';

/**
 * mirakc Aのrecords APIが「その記録はない」（404）と答えて、変換の元を取れなかったときの失敗の文。
 * 変換の準備が出し、coordinatorが、放送画質が全録から外した局のリングに移っていた（detached）ときの積み直しの
 * 判定に使う（docs/design/retention.md §7.6）。リングを読んでの失敗には使わない（積み直しは1回だけにするため）
 */
export const CONVERT_RECORD_GONE = '記録がリングから消えていた（上書きされた）';

/**
 * 全録の記録が使えず、「残す」でコピーしたDRから変換しようとしたが、コピーのファイルが保存先になかったときの失敗の文。
 * 画面では「写しが見つからず」と言い換える（上書きの文と区別する）
 */
export const COPY_FILE_GONE = '残した番組の写しのファイルがない（消された）';

/**
 * 暗号のまま録られた保存先のDRを解き直して置き換えたとき、暗号のままの元を同じ場所に残す名前の後ろ
 * （`<DRのファイル名>.scrambled.bak`。docs/design/paid-channels-remote-card.md §6.4）。DRを削除するときに一緒に削除する
 */
export const SCRAMBLED_BACKUP_SUFFIX = '.scrambled.bak';

/**
 * 失敗の文が、記録がリングから消えていたものか。
 *
 * @param error 失敗の文
 * @returns 記録が消えていたものならtrue
 */
export function isRecordGoneFailure(error: string | null | undefined): boolean {
  return error?.includes(CONVERT_RECORD_GONE) === true;
}

/**
 * 失敗の文が、暗号を解けていない録画のものか。
 *
 * @param error 失敗の文
 * @returns 暗号を解けていない録画のものならtrue
 */
export function isUndecodedFailure(error: string | null | undefined): boolean {
  return error?.includes(UNDECODED_SOURCE_REASON) === true;
}

/**
 * 暗号を解けていない録画とみなす割合。映像と音声のPESの先頭（PUSI）のうち、PESの開始符号（00 00 01）で
 * 始まっていないもの（暗号のまま）が、この割合以上のとき。
 *
 * 根拠：
 * - 復号ありの録画：暗号のままの先頭は15〜20個（録り始めの数パケット。鍵が届くまで）。映像と音声の先頭は1番組で
 *   数千〜数万個あるので、割合は0.1% 前後。
 * - 復号なしの録画：310秒で14435個、別の録画で15739個。ほぼすべて（99% 超）が暗号のまま。
 * この2つの間の50% を境にする。どちらの群からも桁違いに離れているので、受信の乱れ（TEIやCCの不連続で、
 * PESの先頭が失われる）や、録り始めの鍵待ちの数個では越えない。カードの抜けなどで途中だけ解けなかった録画
 * （50% 未満）は、変換に進む（壊れた区間は映像の乱れとして残る）。ただし、終わりまで解けていなくて
 * 再生時間を読めない録画は別に扱う（isUndecodedSourceのdurationSec）。
 */
export const UNDECODED_SHARE_THRESHOLD = 0.5;

/**
 * 割合の分母が小さすぎて当てにならないときは、判定しない。映像と音声の先頭がこの数に届かない録画（数秒の録画、
 * 映像も音声もほとんどない録画）は、割合が偶然に大きくなりうる。1本の番組の通常の録画は、数千個以上ある
 */
export const UNDECODED_MIN_MEDIA_PUSI = 100;

/**
 * 暗号を解けていない録画か調べる。
 *
 * durationSecは元をffprobeで読んだ再生時間（読めなければnull）。録画の終わりが暗号のままだと、ffprobeは末尾から
 * PTSを拾えず、再生時間をN/Aで返す（暗号のパケットを捨てるため）。こうなると変換しても検証の「再生時間を読めない」で
 * 必ず落ちるので、割合が50% 未満でも、暗号のままの先頭が録り始めの鍵待ち（10〜20個）を桁違いに越えていれば、
 * 暗号を解けていない録画として扱う。渡さなければ、割合だけで決める。
 *
 * @param counts 暗号のままの先頭の数（undecoded）、映像と音声の先頭の総数（media）、元の再生時間（秒。durationSec）
 * @returns 暗号を解けていない録画ならtrue
 */
export function isUndecodedSource(counts: {
  /** 暗号のままのPESの先頭の数 */
  undecoded: number;
  /** 映像と音声のPESの先頭の総数 */
  media: number;
  /** 元をffprobeで読んだ再生時間（秒）。読めなければnull */
  durationSec?: number | null;
}): boolean {
  if (counts.media < UNDECODED_MIN_MEDIA_PUSI) return false;
  if (counts.durationSec === null && counts.undecoded >= UNDECODED_MIN_MEDIA_PUSI) return true;
  return counts.undecoded / counts.media >= UNDECODED_SHARE_THRESHOLD;
}

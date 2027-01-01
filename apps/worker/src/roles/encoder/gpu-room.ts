/**
 * 変換と並行して、文字起こし・テロップの読み取りをGPUに載せてよいか。
 * GPUの種類やvGPUかどうかでは決めず、asrが答える今のメモリの空きで決める。空きが分からない（GPUで動かしていない、
 * nvidia-smiがない、古いasr）ときは、載らないものとみなす。asrのHTTP APIを呼ぶ（{@link readGpuState}）。
 *
 * @see docs/design/transcript-search.md §7.3
 * @module
 */
import type { AsrClient } from '../../adapters/asr/client';

/** 変換1本が使うメモリの見込み（MB）。1080pの実測は約400 */
const CONVERT_MB = 450;
/** 視聴が始まったときのために空けておく分（MB） */
const STREAM_MB = 500;

/** asrが答えるGPUのメモリの状況 */
export interface GpuState {
  /** 今の空き（MB）。載っているモデルの分は含まない */
  freeMb: number;
  /** 載せるのに要る大きさの見込み（MB） */
  /** 文字起こしのモデルを載せるのに要る大きさの見込み（MB） */
  asrMb: number;
  /** テロップの読み取りのモデルを載せるのに要る大きさの見込み（MB） */
  ocrMb: number;
  /** 文字起こしのモデルがすでに載っているか */
  asrLoaded: boolean;
  /** テロップの読み取りのモデルがすでに載っているか */
  ocrLoaded: boolean;
}

/** 文字起こし・テロップの読み取りをGPUに載せる余裕 */
export interface GpuRoom {
  /** 文字起こしを載せられるか */
  asr: boolean;
  /** テロップの読み取りを載せられるか */
  ocr: boolean;
  /** 両方を同時に */
  both: boolean;
}

/**
 * GPUのメモリの空きから、文字起こし・テロップの読み取りを載せられるかを決める。
 *
 * @param gpu - asrが答えたGPUの状況。分からないときはnull（何も載らない）
 * @param convertSlots - これから始まりうる変換の数（同時数の設定 − 動いている数）
 * @returns 載せられるものの組み合わせ
 */
export function gpuRoom(gpu: GpuState | null, convertSlots: number): GpuRoom {
  if (gpu === null) return { asr: false, ocr: false, both: false };
  const spare = gpu.freeMb - STREAM_MB - Math.max(0, convertSlots) * CONVERT_MB;
  const asr = gpu.asrLoaded ? 0 : gpu.asrMb;
  const ocr = gpu.ocrLoaded ? 0 : gpu.ocrMb;
  return { asr: spare >= asr, ocr: spare >= ocr, both: spare >= asr + ocr };
}

/**
 * asrに今の空きを聞く。
 *
 * @param asr - asrのクライアント。asrを使わない構成ではnull
 * @returns GPUの状況。聞けなければnull
 */
export async function readGpuState(
  asr: Pick<AsrClient, 'health'> | null,
): Promise<GpuState | null> {
  const health = await asr?.health().catch(() => null);
  if (health?.gpu == null) return null;
  return {
    ...health.gpu,
    asrLoaded: health.loaded,
    ocrLoaded: health.ocr?.loaded ?? false,
  };
}

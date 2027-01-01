"""mirune-asr：音声の文字起こしとテロップの読み取りのHTTPサービス（docs/design/transcript-search.md §7.1・§8）。

標準の http.server と faster-whisper、RapidOCR（onnxruntime）で作る。口はcomposeの内側（asr:9200）だけで、ホストには出さない。
- GET  /healthz        状態（ready / downloading / error）とモデルの取得の進み。ocrはテロップのOCRの分
- POST /v1/transcribe  16kHz・モノラル・s16leのPCMを受け、区間の文字を返す。時刻は単語の時刻から取る。同時は1件（重なると409）
- POST /v1/ocr         1コマぶんの画素（telop_features.split_frameの並び。?prev=0・?next=0で前後の段を省く）を受け、
                       行と特徴を返す。同時は1件。文字起こしのモデルが載っている間は409
- POST /v1/telop/judge 番組1本ぶんの行を受け、索引に入れる行を返す（telop_judge。副作用なし）
- POST /v1/yomi        {texts: [...]} を、同じ順のひらがな {yomi: [...]} にする（別のプロセスのyomi.py）
- POST /v1/unload      モデルをメモリから下ろす。?target=asr（既定）｜ocr
- POST /v1/fetch       取得の失敗の待ちを切り上げて、すぐやり直す（取得中・取得済みなら何もしない）

文字起こしとOCRをGPUに同時に載せるのは、メモリの空きがあるときだけ。なければどちらか1つ。OCRが載っていて動いていなければ、文字起こしの要求はOCRを下ろしてから読む（文字起こしが先）。
モデルは、起動したときになければ自分で取得する（fetch-model.sh。帯域を絞り、続きから取り、失敗は1時間ごとにやり直す。
文字起こしとOCRは別々に取る。OCRは小さい）。
"""

from __future__ import annotations

import collections
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))

# fetch-model.shの終了コード → healthzのerror
FETCH_ERRORS = {2: "checksum", 3: "space", 4: "network", 5: "lock"}
SAMPLE_RATE = 16000
# 区間の中で単語の間がこれ以上空いたら、別の区間に分ける（秒）。区間の開始が無音・歌の手前まで早まるのを避ける
WORD_GAP_SEC = 1.0


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def read_lock(path: str) -> list[tuple[str, int, str]]:
    """model.lockを (SHA-256, 大きさ, 置き場の下のパス) の一覧にする"""
    out = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            sha, size, name, _url = line.split(None, 3)
            out.append((sha, int(size), name))
    return out


def _size(path: str) -> int:
    try:
        return os.path.getsize(path)
    except OSError:
        return 0


def release_memory() -> None:
    """下ろしたモデルのメモリをOSに返す。glibcでないとき（macOSの試験など）はgcのみ"""
    import ctypes
    import gc

    gc.collect()
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except (OSError, AttributeError):
        pass


def split_by_words(segment: Any, gap: float = WORD_GAP_SEC) -> list[dict[str, Any]]:
    """区間を、単語の間がgap秒以上空いたところで分け、それぞれの最初の単語の開始と最後の単語の終わりを付ける。
    単語の時刻がなければ区間のまま。空の文は捨てる"""
    words = list(getattr(segment, "words", None) or [])
    groups = []
    for w in words:
        if groups and w.start - groups[-1][-1].end >= gap:
            groups.append([])
        if not groups:
            groups.append([])
        groups[-1].append(w)
    parts = [(g[0].start, g[-1].end, "".join(w.word for w in g)) for g in groups] or [
        (segment.start, segment.end, segment.text)
    ]
    return [
        {"startMs": round(a * 1000), "endMs": round(b * 1000), "text": t.strip()}
        for a, b, t in parts
        if t.strip()
    ]


def default_load_model(path: str, device: str, compute_type: str, cpu_threads: int) -> Any:
    from faster_whisper import WhisperModel  # 遅く読む（試験と、取得だけの間に重い読み込みをしない）

    return WhisperModel(path, device=device, compute_type=compute_type, cpu_threads=cpu_threads)


CUDA_COMPUTE_TYPE = "int8_float32"
# モデルをGPUに載せるのに要る大きさの見込み（MB）。実測は文字起こしが約2460、OCRが1200〜2150
ASR_MB = 2500
OCR_MB = 2200


def gpu_mb(kind: str, pick: Callable[[list[int]], int]) -> int | None:
    """GPUのメモリの大きさ（kindはtotalかfree。MB）。2枚以上あれば、pickで1つにする。分からなければNone"""
    try:
        r = subprocess.run(
            ["nvidia-smi", f"--query-gpu=memory.{kind}", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return pick([int(line) for line in r.stdout.split()]) if r.returncode == 0 else None
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None


def default_gpu_free_mb() -> int | None:
    """GPUのメモリの空き（MB）。2枚以上あれば、どれに載るか決められないので少ないほう"""
    return gpu_mb("free", min)


def default_cuda_compute_type() -> str:
    """GPUでの計算の型。float16を速く計算できるGPU（Turing以降など）はint8_float16、それ以外（Pascalなど）はint8_float32"""
    try:
        import ctranslate2

        if "int8_float16" in ctranslate2.get_supported_compute_types("cuda"):
            return "int8_float16"
    except (ImportError, RuntimeError, ValueError):
        pass
    return CUDA_COMPUTE_TYPE


def default_detect_device() -> str:
    forced = os.environ.get("ASR_DEVICE", "auto")
    if forced != "auto":
        return forced
    import ctranslate2

    if ctranslate2.get_cuda_device_count() == 0:
        return "cpu"
    # 対応していない古いGPUや、モデルが載らない小さいGPUでは、失敗と起こし直しを繰り返すのでCPUにする
    if CUDA_COMPUTE_TYPE not in ctranslate2.get_supported_compute_types("cuda"):
        log(f"このGPUは{CUDA_COMPUTE_TYPE}に対応していないので、CPUで動かす")
        return "cpu"
    total = gpu_mb("total", max)
    if total is not None and total < ASR_MB:
        log(f"GPUのメモリ（{total}MB）にモデル（約{ASR_MB}MB）が載らないので、CPUで動かす")
        return "cpu"
    return "cuda"


def default_detect_ocr_provider(device: str) -> str:
    """OCRを動かす先。文字起こしと同じくGPUが使えて、onnxruntimeがCUDAつき（cudaの変種）のときのみcuda"""
    if device != "cuda":
        return "cpu"
    import onnxruntime

    return "cuda" if "CUDAExecutionProvider" in onnxruntime.get_available_providers() else "cpu"


def default_load_ocr(det_path: str, rec_path: str, provider: str, threads: int) -> Any:
    """PP-OCRv5 mobileの検出と認識（日本語の読みは中国語用の認識モデルのまま使う。試しと同じ）。向きの判定は使わない。
    モデルはocr.lockで固定して取得したファイルを渡し、RapidOCRには取得させない。
    CUDAは、確保を増やしすぎない設定（kSameAsRequested、畳み込みの探し方はHEURISTIC）"""
    from rapidocr import LangRec, ModelType, OCRVersion, RapidOCR

    params: dict[str, Any] = {
        "Det.model_path": det_path,
        "Det.ocr_version": OCRVersion.PPOCRV5,
        "Det.model_type": ModelType.MOBILE,
        "Rec.model_path": rec_path,
        "Rec.ocr_version": OCRVersion.PPOCRV5,
        "Rec.model_type": ModelType.MOBILE,
        "Rec.lang_type": LangRec.CH,
        "Global.use_cls": False,
        "Global.log_level": "error",
        "EngineConfig.onnxruntime.intra_op_num_threads": threads,
    }
    if provider == "cuda":
        params.update(
            {
                "EngineConfig.onnxruntime.use_cuda": True,
                "EngineConfig.onnxruntime.cuda_ep_cfg.arena_extend_strategy": "kSameAsRequested",
                "EngineConfig.onnxruntime.cuda_ep_cfg.cudnn_conv_algo_search": "HEURISTIC",
            }
        )
    return RapidOCR(params=params)


def default_cpu_threads() -> int:
    # 既定はコアの半分で最大8（docs/design/transcript-search.md §7.1）。それより増やしても、ほとんど速くならない
    return int(os.environ.get("ASR_CPU_THREADS") or max(1, min(8, (os.cpu_count() or 2) // 2)))


class Fetcher:
    """lockのファイルを置き場へ取得する（fetch-model.sh）。進みと失敗の種類を持つ。取得の道は文字起こしとOCRで同じ"""

    def __init__(self, svc: "Service", dest: str, lock_path: str) -> None:
        self.svc = svc
        self.dest = dest
        self.lock_path = lock_path
        self.files = read_lock(lock_path)
        self.total_bytes = sum(size for _, size, _ in self.files)
        self.error: tuple[str, str] | None = None  # (種類, 詳細)
        self._samples: collections.deque[tuple[float, int]] = collections.deque()
        self.retry = threading.Event()  # 失敗の待ちを切り上げる合図（POST /v1/fetch）

    def complete(self) -> bool:
        return all(_size(os.path.join(self.dest, name)) == size for _, size, name in self.files)

    def done_bytes(self) -> int:
        total = 0
        for _, size, name in self.files:
            p = os.path.join(self.dest, name)
            total += size if _size(p) == size else min(_size(p + ".part"), size)
        return total

    def _bytes_per_sec(self) -> int:
        now = time.monotonic()
        while self._samples and now - self._samples[0][0] > 10:
            self._samples.popleft()
        if len(self._samples) < 2:
            return 0
        (t0, b0), (t1, b1) = self._samples[0], self._samples[-1]
        return max(0, int((b1 - b0) / (t1 - t0))) if t1 > t0 else 0

    def fetch_once(self) -> bool:
        """取得を1回行う。済めばTrue。失敗はerrorに種類を入れてFalse"""
        self._samples.clear()
        proc = subprocess.Popen(
            ["sh", self.svc.fetch_script, self.lock_path, self.dest],
            stderr=subprocess.PIPE,
            text=True,
        )
        err_lines: list[str] = []
        t = threading.Thread(target=lambda: err_lines.extend(proc.stderr or []), daemon=True)
        t.start()
        while proc.poll() is None:
            self._samples.append((time.monotonic(), self.done_bytes()))
            time.sleep(1)
        t.join(2)
        code = proc.returncode
        if code == 0 and self.complete():
            with self.svc._state_lock:
                self.error = None
            return True
        detail = "".join(err_lines).strip()
        with self.svc._state_lock:
            self.error = (FETCH_ERRORS.get(code, "unknown"), detail)
        log(f"モデルの取得に失敗（{os.path.basename(self.dest)}、終了コード{code}）: {detail}")
        return False

    def loop(self) -> None:
        svc = self.svc
        while not svc._stop.is_set() and not self.complete():
            if self.fetch_once():
                break
            self.retry.clear()
            self.retry.wait(svc.retry_seconds)  # 待ちの間は失敗の状態（error）を見せる
            if svc._stop.is_set():
                break
            with svc._state_lock:
                self.error = None  # やり直しの間はdownloadingに戻す

    def start(self) -> None:
        if not self.complete():
            threading.Thread(target=self.loop, daemon=True).start()

    def health(self) -> dict[str, Any]:
        with self.svc._state_lock:
            error = self.error
        ready = self.complete()
        body: dict[str, Any] = {"state": "error" if error else ("ready" if ready else "downloading"), "download": None}
        if error:
            body["error"], body["detail"] = error
        elif not ready:
            body["download"] = {
                "doneBytes": self.done_bytes(),
                "totalBytes": self.total_bytes,
                "bytesPerSec": self._bytes_per_sec(),
            }
        return body


class Service:
    def __init__(
        self,
        *,
        model_dir: str,
        model_name: str,
        lock_path: str,
        fetch_script: str,
        ocr_name: str = "ppocrv5-mobile",
        ocr_lock_path: str | None = None,
        load_model: Callable[..., Any] = default_load_model,
        load_ocr: Callable[..., Any] = default_load_ocr,
        detect_device: Callable[[], str] = default_detect_device,
        detect_ocr_provider: Callable[[str], str] = default_detect_ocr_provider,
        gpu_free_mb: Callable[[], int | None] = default_gpu_free_mb,
        compute_type: str | None = None,
        cuda_compute_type: Callable[[], str] = default_cuda_compute_type,
        cpu_threads: int | None = None,
        retry_seconds: float = 3600,
        exit_fn: Callable[[int], None] = os._exit,
        max_pcm_bytes: int = 64 * 1024 * 1024,
        max_judge_bytes: int = 256 * 1024 * 1024,
    ) -> None:
        self.model_name = model_name
        self.fetch_script = fetch_script
        self._load_model = load_model
        self._load_ocr = load_ocr
        self.device = detect_device()
        self.ocr_provider = detect_ocr_provider(self.device)
        self.compute_type = compute_type or (cuda_compute_type() if self.device == "cuda" else "int8")
        self.cpu_threads = cpu_threads or default_cpu_threads()
        self.retry_seconds = retry_seconds
        self.exit_fn = exit_fn
        self.max_pcm_bytes = max_pcm_bytes
        self.max_judge_bytes = max_judge_bytes

        self._state_lock = threading.Lock()
        self._stop = threading.Event()
        self.whisper_files = Fetcher(self, os.path.join(model_dir, model_name), lock_path)
        self.ocr_dir = os.path.join(model_dir, ocr_name)
        self.ocr_files = Fetcher(self, self.ocr_dir, ocr_lock_path or os.path.join(HERE, "ocr.lock"))
        self._model: Any = None
        self._ocr: Any = None
        self._busy = threading.Lock()  # 文字起こしは、同時に1件だけ
        self._ocr_busy = threading.Lock()  # OCRも、同時に1件だけ
        self._load = threading.Lock()  # 空きの確かめと読み込みを、1つずつ行う
        self._gpu_free_mb = gpu_free_mb
        self._gpu_free: tuple[float, int | None] = (float("-inf"), None)

    # ---- モデルの取得 ----

    def retry_now(self) -> tuple[int, dict[str, Any]]:
        """待っているやり直しを今すぐにする。取得中は2重に走らせず、取得済みなら何もしない"""
        self.whisper_files.retry.set()
        self.ocr_files.retry.set()
        return 202, {"accepted": True}

    def start(self) -> None:
        self.whisper_files.start()
        self.ocr_files.start()

    # ---- GPUのメモリ ----

    def gpu_free(self, max_age: float = 0) -> int | None:
        """GPUのメモリの空き（MB）。GPUで動かしていない・分からないならNone"""
        if self.device != "cuda":
            return None
        at, free = self._gpu_free
        if time.monotonic() - at > max_age:
            free = self._gpu_free_mb()
            self._gpu_free = (time.monotonic(), free)
        return free

    def _has_room(self, need_mb: int) -> bool:
        free = self.gpu_free()
        return free is not None and free >= need_mb

    # ---- 状態 ----

    def health(self) -> dict[str, Any]:
        w = self.whisper_files.health()
        o = self.ocr_files.health()
        body: dict[str, Any] = {
            "state": w["state"],
            "device": self.device,
            "model": self.model_name,
            "computeType": self.compute_type,
            "loaded": self._model is not None,
            "download": w["download"],
        }
        if "error" in w:
            body["error"], body["detail"] = w["error"], w["detail"]
        # OCRのファイルの取得に失敗しても、文字起こしの状態（state）は変えない
        body["ocr"] = {"state": o["state"], "provider": self.ocr_provider, "loaded": self._ocr is not None, "download": o["download"]}
        if "error" in o:
            body["ocr"]["error"], body["ocr"]["detail"] = o["error"], o["detail"]
        # workerが、変換と並行して動かせるかを決めるのに使う
        free = self.gpu_free(max_age=2)
        body["gpu"] = None if free is None else {"freeMb": free, "asrMb": ASR_MB, "ocrMb": OCR_MB}
        return body

    # ---- 口 ----

    def transcribe(self, pcm: bytes) -> tuple[int, dict[str, Any]]:
        if self.whisper_files.health()["state"] != "ready":
            return 503, {"code": "not_ready"}
        if len(pcm) % 2:
            return 400, {"code": "bad_pcm", "message": "s16leの長さが奇数"}
        if not self._busy.acquire(blocking=False):
            return 409, {"code": "busy"}
        try:
            import numpy as np

            audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
            started = time.monotonic()
            try:
                with self._load:
                    if self._model is None:
                        if not self._has_room(ASR_MB):
                            # 文字起こしが先。動いていないOCRは下ろして、同じGPUに載せ替える
                            if not self._ocr_busy.acquire(blocking=False):
                                return 409, {"code": "busy"}
                            try:
                                if self._ocr is not None:
                                    log("OCRを下ろす（文字起こしを先にする）")
                                    self._drop_ocr()
                            finally:
                                self._ocr_busy.release()
                        log(f"モデルを読み込む（{self.device}、{self.compute_type}）")
                        self._model = self._load_model(
                            self.whisper_files.dest, self.device, self.compute_type, self.cpu_threads
                        )
                segments, _info = self._model.transcribe(
                    audio, language="ja", beam_size=5, vad_filter=True, word_timestamps=True
                )
                # 生成器なのでここで実際に計算される
                out = [part for s in segments for part in split_by_words(s)]
            except RuntimeError as e:
                msg = str(e)
                if "out of memory" in msg.lower():
                    self._model = None
                    return 503, {"code": "gpu_memory", "message": msg}
                if self.device == "cuda":
                    # GPUを見失ったときなど。プロセスを終え、restart: unless-stoppedに起こし直させる
                    log(f"CUDAの失敗。プロセスを終える: {msg}")
                    threading.Timer(0.5, self.exit_fn, args=(70,)).start()
                    return 500, {"code": "cuda_error", "message": msg}
                raise
            return 200, {"segments": out, "elapsedMs": round((time.monotonic() - started) * 1000)}
        finally:
            self._busy.release()

    def ocr(self, body: bytes, prev: bool, nxt: bool) -> tuple[int, dict[str, Any]]:
        import telop_features

        if self.ocr_files.health()["state"] != "ready":
            return 503, {"code": "not_ready"}
        want = telop_features.frame_size(prev, nxt)
        if len(body) != want:
            return 400, {"code": "bad_size", "message": f"本体は{want}バイト（受けたのは{len(body)}）"}
        if not self._ocr_busy.acquire(blocking=False):
            return 409, {"code": "busy"}
        try:
            started = time.monotonic()
            try:
                with self._load:
                    if self._ocr is None:
                        # 文字起こしが載っていて、両方を載せる空きがなければ読まない
                        if self._model is not None and not self._has_room(OCR_MB):
                            return 409, {"code": "busy"}
                        log(f"OCRを読み込む（{self.ocr_provider}）")
                        self._ocr = self._load_ocr(
                            os.path.join(self.ocr_dir, OCR_DET),
                            os.path.join(self.ocr_dir, OCR_REC),
                            self.ocr_provider,
                            self.cpu_threads,
                        )
                lines = telop_features.read_lines(self._ocr, body, prev, nxt)
            except Exception as e:  # noqa: BLE001 onnxruntimeの例外はRuntimeErrorでない
                msg = str(e)
                if "out of memory" in msg.lower() or "failed to allocate memory" in msg.lower():
                    self._drop_ocr()
                    return 503, {"code": "gpu_memory", "message": msg}
                if self.ocr_provider == "cuda":
                    log(f"CUDAの失敗。プロセスを終える: {msg}")
                    threading.Timer(0.5, self.exit_fn, args=(70,)).start()
                    return 500, {"code": "cuda_error", "message": msg}
                log(f"OCRの失敗: {msg}")
                return 500, {"code": "ocr_failed", "message": msg}
            return 200, {"lines": lines, "elapsedMs": round((time.monotonic() - started) * 1000)}
        finally:
            self._ocr_busy.release()

    def telop_judge(self, obj: Any) -> tuple[int, dict[str, Any]]:
        import telop_judge

        try:
            n_frames, lines, cm = telop_judge.parse_request(obj)
        except (ValueError, TypeError, AttributeError, KeyError) as e:
            return 400, {"code": "bad_request", "message": str(e)}
        return 200, telop_judge.judge(n_frames, lines, cm)

    def yomi(self, texts: list[str]) -> tuple[int, dict[str, Any]]:
        r = subprocess.run(
            [sys.executable, os.path.join(HERE, "yomi.py")],
            input=json.dumps(texts, ensure_ascii=False),
            capture_output=True,
            text=True,
            timeout=120,
        )
        if r.returncode != 0:
            log(f"yomi.pyが失敗: {r.stderr[-500:]}")
            return 500, {"code": "yomi_failed"}
        return 200, {"yomi": json.loads(r.stdout)}

    def _drop_ocr(self) -> None:
        self._ocr = None
        release_memory()

    def unload(self, target: str = "asr") -> tuple[int, dict[str, Any]]:
        if target not in ("asr", "ocr"):
            return 400, {"code": "bad_request", "message": "targetはasrかocr"}
        busy = self._ocr_busy if target == "ocr" else self._busy
        if not busy.acquire(blocking=False):
            return 409, {"code": "busy"}
        try:
            if target == "ocr":
                self._drop_ocr()
            else:
                self._model = None
                release_memory()
            return 200, {"unloaded": True}
        finally:
            busy.release()


OCR_DET = "ch_PP-OCRv5_det_mobile.onnx"
OCR_REC = "ch_PP-OCRv5_rec_mobile.onnx"


def make_handler(svc: Service) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            if self.path != "/healthz":
                log(f"{self.address_string()} {format % args}")

        def _send(self, status: int, body: dict[str, Any]) -> None:
            data = json.dumps(body, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _body(self, limit: int) -> bytes | None:
            """本体を読む。大きすぎれば413を返してNone"""
            n = int(self.headers.get("Content-Length") or 0)
            if n > limit:
                self.close_connection = True
                self._send(413, {"code": "too_large"})
                return None
            return self.rfile.read(n)

        def do_GET(self) -> None:  # noqa: N802
            if urlsplit(self.path).path == "/healthz":
                self._send(200, svc.health())
            else:
                self._send(404, {"code": "not_found"})

        def do_POST(self) -> None:  # noqa: N802
            url = urlsplit(self.path)
            query = parse_qs(url.query)
            if url.path == "/v1/transcribe":
                body = self._body(svc.max_pcm_bytes)
                if body is not None:
                    self._send(*svc.transcribe(body))
            elif url.path == "/v1/ocr":
                import telop_features

                body = self._body(telop_features.frame_size())
                if body is not None:
                    self._send(*svc.ocr(body, query.get("prev") != ["0"], query.get("next") != ["0"]))
            elif url.path == "/v1/telop/judge":
                body = self._body(svc.max_judge_bytes)
                if body is None:
                    return
                try:
                    obj = json.loads(body)
                except ValueError:
                    self._send(400, {"code": "bad_request", "message": "JSONでない"})
                    return
                self._send(*svc.telop_judge(obj))
            elif url.path == "/v1/yomi":
                body = self._body(16 * 1024 * 1024)
                if body is None:
                    return
                try:
                    texts = json.loads(body)["texts"]
                    assert isinstance(texts, list) and all(isinstance(t, str) for t in texts)
                except (ValueError, KeyError, TypeError, AssertionError):
                    self._send(400, {"code": "bad_request"})
                    return
                self._send(*svc.yomi(texts))
            elif url.path == "/v1/fetch":
                self._body(0)
                self._send(*svc.retry_now())
            elif url.path == "/v1/unload":
                self._body(0)
                self._send(*svc.unload((query.get("target") or ["asr"])[0]))
            else:
                self._send(404, {"code": "not_found"})

    return Handler


def main() -> None:
    env = os.environ.get
    svc = Service(
        model_dir=env("ASR_MODEL_DIR", "/var/lib/mirune/asr-models"),
        model_name=env("ASR_MODEL_NAME", "large-v3-turbo"),
        lock_path=env("ASR_MODEL_LOCK", os.path.join(HERE, "model.lock")),
        ocr_name=env("ASR_OCR_MODEL_NAME", "ppocrv5-mobile"),
        ocr_lock_path=env("ASR_OCR_MODEL_LOCK", os.path.join(HERE, "ocr.lock")),
        fetch_script=os.path.join(HERE, "fetch-model.sh"),
        compute_type=env("ASR_COMPUTE_TYPE") or None,
    )
    svc.start()
    httpd = ThreadingHTTPServer((env("ASR_HOST", "0.0.0.0"), int(env("ASR_PORT", "9200"))), make_handler(svc))
    httpd.daemon_threads = True
    log(f"mirune-asr: {svc.device}、{svc.compute_type}、モデル {svc.model_name}、OCR {svc.ocr_provider}")
    httpd.serve_forever()


if __name__ == "__main__":
    main()

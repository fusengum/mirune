import hashlib
import json
import os
import sys
import threading
import types
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import server  # noqa: E402

FETCH_SCRIPT = os.path.join(os.path.dirname(server.__file__), "fetch-model.sh")
EMPTY_LOCK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "empty.lock")


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def write_lock(path, entries):
    """entries: [(sha, size, name, url)]"""
    with open(path, "w", encoding="utf-8") as f:
        f.write("# 試験用\n")
        for e in entries:
            f.write(" ".join(str(x) for x in e) + "\n")


class FakeSegment:
    def __init__(self, start, end, text, words=None):
        self.start, self.end, self.text, self.words = start, end, text, words


class FakeWord:
    def __init__(self, start, end, word):
        self.start, self.end, self.word = start, end, word


class FakeModel:
    """faster-whisperの代わり。gateがあれば、transcribeの中でそのEventを待つ"""

    def __init__(self, gate=None, fail=None):
        self.gate, self.fail, self.calls = gate, fail, []

    def transcribe(self, audio, **kw):
        self.calls.append((len(audio), kw))
        if self.gate is not None:
            self.gate.wait(10)
        if self.fail is not None:
            raise self.fail
        return iter([FakeSegment(0.0, 1.5, " こんにちは "), FakeSegment(2.0, 2.5, " ")]), None


class FakeOcr:
    """RapidOCRの代わり。呼ばれた絵の形を残し、決まった行を返す。gateがあれば、その中でEventを待つ"""

    def __init__(self, lines=(), gate=None, fail=None):
        self.lines, self.gate, self.fail, self.calls = lines, gate, fail, []

    def __call__(self, img):
        self.calls.append(img.shape)
        if self.gate is not None:
            self.gate.wait(10)
        if self.fail is not None:
            raise self.fail
        if not self.lines:
            return types.SimpleNamespace(txts=None, scores=None, boxes=None)
        return types.SimpleNamespace(
            txts=tuple(t for t, _s, _b in self.lines),
            scores=tuple(s for _t, s, _b in self.lines),
            boxes=np.array([b for _t, _s, b in self.lines], dtype=float),
        )


def box(x0, y0, x1, y1):
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]


@pytest.fixture
def complete_model(tmp_path):
    """置き場に、lockのとおりのファイル（文字起こしとOCR）を置いた状態のService用の引数"""
    files = {"model.bin": b"x" * 100, "config.json": b"{}"}
    lock = tmp_path / "model.lock"
    write_lock(lock, [(sha(b), len(b), n, f"http://127.0.0.1:1/{n}") for n, b in files.items()])
    dest = tmp_path / "models" / "test"
    dest.mkdir(parents=True)
    for n, b in files.items():
        (dest / n).write_bytes(b)
    ocr_files = {server.OCR_DET: b"d" * 10, server.OCR_REC: b"r" * 20}
    ocr_lock = tmp_path / "ocr.lock"
    write_lock(ocr_lock, [(sha(b), len(b), n, f"http://127.0.0.1:1/{n}") for n, b in ocr_files.items()])
    (tmp_path / "models" / "ocr").mkdir()
    for n, b in ocr_files.items():
        (tmp_path / "models" / "ocr" / n).write_bytes(b)
    return dict(
        model_dir=str(tmp_path / "models"),
        model_name="test",
        lock_path=str(lock),
        ocr_name="ocr",
        ocr_lock_path=str(ocr_lock),
    )


def make_service(args, model=None, device="cpu", exit_fn=None, ocr=None, ocr_provider=None, **kw):
    args = {"ocr_lock_path": EMPTY_LOCK, **args}  # OCRのファイルが要らない試験では、取得しないlockを使う
    return server.Service(
        fetch_script=FETCH_SCRIPT,
        load_model=lambda *a: model or FakeModel(),
        load_ocr=lambda *a: ocr or FakeOcr(),
        detect_device=lambda: device,
        detect_ocr_provider=lambda d: ocr_provider or ("cuda" if d == "cuda" else "cpu"),
        exit_fn=exit_fn or (lambda code: None),
        retry_seconds=0.2,
        **args,
        **kw,
    )


class Client:
    def __init__(self, port):
        self.base = f"http://127.0.0.1:{port}"

    def call(self, method, path, body=None):
        req = urllib.request.Request(self.base + path, data=body, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())


@pytest.fixture
def serve():
    servers = []

    def _serve(svc):
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.make_handler(svc))
        httpd.daemon_threads = True
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        servers.append(httpd)
        return Client(httpd.server_address[1])

    yield _serve
    for s in servers:
        s.shutdown()


class RangeHandler(BaseHTTPRequestHandler):
    """Rangeに応えるだけの取得元。filesは{パス: bytes}、requestsに受けたRangeを残す"""

    files: dict = {}
    requests: list = []

    def log_message(self, *a):
        pass

    def do_GET(self):
        data = self.files.get(self.path)
        if data is None:
            self.send_error(404)
            return
        rng = self.headers.get("Range")
        self.requests.append(rng)
        start = int(rng.split("=")[1].rstrip("-")) if rng else 0
        self.send_response(206 if rng else 200)
        if rng:
            self.send_header("Content-Range", f"bytes {start}-{len(data) - 1}/{len(data)}")
        self.send_header("Content-Length", str(len(data) - start))
        self.end_headers()
        self.wfile.write(data[start:])


@pytest.fixture
def origin():
    handler = type("H", (RangeHandler,), {"files": {}, "requests": []})
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    handler.base = f"http://127.0.0.1:{httpd.server_address[1]}"
    yield handler
    httpd.shutdown()

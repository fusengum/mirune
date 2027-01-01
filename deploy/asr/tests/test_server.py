import subprocess
import sys
import threading
import time
import types

import pytest
import server
from conftest import FakeModel, FakeSegment, FakeWord, make_service, sha, write_lock

PCM = b"\x00\x00" * 16000  # 1秒


def test_healthz_ready(complete_model, serve):
    c = serve(make_service(complete_model))
    status, body = c.call("GET", "/healthz")
    assert status == 200
    assert body == {
        "state": "ready",
        "device": "cpu",
        "model": "test",
        "computeType": "int8",
        "loaded": False,
        "download": None,
        "ocr": {"state": "ready", "provider": "cpu", "loaded": False, "download": None},
        "gpu": None,
    }


def test_healthz_reports_gpu_memory(complete_model, serve):
    c = serve(make_service(complete_model, device="cuda", gpu_free_mb=lambda: 3641))
    assert c.call("GET", "/healthz")[1]["gpu"] == {"freeMb": 3641, "asrMb": 2500, "ocrMb": 2200}
    # 分からないとき（nvidia-smiがないなど）は、ないものとして扱わせる
    c = serve(make_service(complete_model, device="cuda", gpu_free_mb=lambda: None))
    assert c.call("GET", "/healthz")[1]["gpu"] is None


def test_compute_type_by_device(complete_model):
    pascal = make_service(complete_model, device="cuda", cuda_compute_type=lambda: "int8_float32")
    assert pascal.compute_type == "int8_float32"
    turing = make_service(complete_model, device="cuda", cuda_compute_type=lambda: "int8_float16")
    assert turing.compute_type == "int8_float16"
    assert make_service(complete_model, device="cpu").compute_type == "int8"
    assert make_service(complete_model, device="cuda", compute_type="float32").compute_type == "float32"
    # GPUがなく調べられないときは、どのGPUでも動く型
    assert server.default_cuda_compute_type() in ("int8_float32", "int8_float16")


@pytest.mark.parametrize(
    ("count", "supported", "total", "device"),
    [
        (0, set(), None, "cpu"),
        (1, {"int8", "int8_float32", "float32"}, 4096, "cuda"),
        (1, {"int8", "int8_float32", "float32"}, None, "cuda"),
        (1, {"float32"}, 8192, "cpu"),  # int8の計算ができない古いGPU
        (1, {"int8", "int8_float32", "float32"}, 2048, "cpu"),  # モデルが載らない
    ],
)
def test_detect_device(monkeypatch, count, supported, total, device):
    monkeypatch.delenv("ASR_DEVICE", raising=False)
    fake = types.ModuleType("ctranslate2")
    fake.get_cuda_device_count = lambda: count
    fake.get_supported_compute_types = lambda _device: supported
    monkeypatch.setitem(sys.modules, "ctranslate2", fake)
    monkeypatch.setattr(server, "gpu_mb", lambda _kind, _pick: total)
    assert server.default_detect_device() == device


def test_gpu_mb_picks_from_several(monkeypatch):
    out = subprocess.CompletedProcess([], 0, stdout="2048\n24576\n", stderr="")
    monkeypatch.setattr(server.subprocess, "run", lambda *_a, **_k: out)
    assert server.gpu_mb("total", max) == 24576
    assert server.default_gpu_free_mb() == 2048
    out.stdout = ""  # 1枚も見つからない
    assert server.gpu_mb("total", max) is None


def test_downloading_reports_progress(complete_model, serve, tmp_path):
    import os

    dest = os.path.join(complete_model["model_dir"], "test")
    os.remove(os.path.join(dest, "model.bin"))
    with open(os.path.join(dest, "model.bin.part"), "wb") as f:
        f.write(b"x" * 40)
    c = serve(make_service(complete_model))  # start()はしない（取得を起こさない）
    status, body = c.call("GET", "/healthz")
    assert status == 200
    assert body["state"] == "downloading"
    # config.json（2）は置いてあり、model.binは.partの40
    assert body["download"] == {"doneBytes": 42, "totalBytes": 102, "bytesPerSec": 0}
    # 取得が済むまで、文字起こしは受けない
    assert c.call("POST", "/v1/transcribe", PCM)[1]["code"] == "not_ready"
    assert c.call("POST", "/v1/transcribe", PCM)[0] == 503


def test_transcribe(complete_model, serve):
    model = FakeModel()
    c = serve(make_service(complete_model, model=model))
    status, body = c.call("POST", "/v1/transcribe", PCM)
    assert status == 200
    # 空の区間は捨て、時刻はミリ秒、文字は前後の空白を落とす
    assert body["segments"] == [{"startMs": 0, "endMs": 1500, "text": "こんにちは"}]
    assert isinstance(body["elapsedMs"], int)
    # 固定の設定（日本語、beam 5、VADあり、単語の時刻あり）
    assert model.calls == [
        (16000, {"language": "ja", "beam_size": 5, "vad_filter": True, "word_timestamps": True})
    ]
    assert c.call("GET", "/healthz")[1]["loaded"] is True


def test_transcribe_rejects_odd_length(complete_model, serve):
    c = serve(make_service(complete_model))
    assert c.call("POST", "/v1/transcribe", b"\x00\x00\x00")[0] == 400


def test_transcribe_rejects_too_large(complete_model, serve):
    c = serve(make_service(complete_model, max_pcm_bytes=1000))
    assert c.call("POST", "/v1/transcribe", PCM)[0] == 413


def test_busy_409_and_unload(complete_model, serve):
    gate = threading.Event()
    c = serve(make_service(complete_model, model=FakeModel(gate=gate)))
    first = {}
    t = threading.Thread(target=lambda: first.update(r=c.call("POST", "/v1/transcribe", PCM)))
    t.start()
    time.sleep(0.5)  # 最初の要求がtranscribeの中で待つまで
    assert c.call("POST", "/v1/transcribe", PCM) == (409, {"code": "busy"})
    assert c.call("POST", "/v1/unload") == (409, {"code": "busy"})
    gate.set()
    t.join(10)
    assert first["r"][0] == 200
    assert c.call("GET", "/healthz")[1]["loaded"] is True
    assert c.call("POST", "/v1/unload") == (200, {"unloaded": True})
    assert c.call("GET", "/healthz")[1]["loaded"] is False


def test_gpu_out_of_memory_is_503(complete_model, serve):
    exits = []
    model = FakeModel(fail=RuntimeError("CUDA failed with error out of memory"))
    c = serve(make_service(complete_model, model=model, device="cuda", exit_fn=exits.append))
    status, body = c.call("POST", "/v1/transcribe", PCM)
    assert (status, body["code"]) == (503, "gpu_memory")
    time.sleep(0.8)
    assert exits == []  # メモリ不足では終えない（次の要求でまた読み込む）
    assert c.call("GET", "/healthz")[1]["loaded"] is False


def test_other_cuda_failure_exits_process(complete_model, serve):
    exits = []
    model = FakeModel(fail=RuntimeError("CUDA failed with error unknown error"))
    c = serve(make_service(complete_model, model=model, device="cuda", exit_fn=exits.append))
    status, body = c.call("POST", "/v1/transcribe", PCM)
    assert (status, body["code"]) == (500, "cuda_error")
    time.sleep(0.8)
    assert exits == [70]


def test_yomi(complete_model, serve):
    c = serve(make_service(complete_model))
    status, body = c.call("POST", "/v1/yomi", '{"texts": ["醍醐味ですね", "カタカナ", ""]}'.encode())
    assert status == 200
    assert body == {"yomi": ["だいごみですね", "かたかな", ""]}
    assert c.call("POST", "/v1/yomi", b'{"texts": [1]}')[0] == 400
    assert c.call("POST", "/v1/yomi", b"x")[0] == 400


def test_fetch_failure_shows_error_then_retries(tmp_path, serve, origin):
    body = b"hello"
    lock = tmp_path / "model.lock"
    write_lock(lock, [(sha(body), len(body), "model.bin", f"{origin.base}/model.bin")])
    args = dict(model_dir=str(tmp_path / "m"), model_name="t", lock_path=str(lock))
    svc = make_service(args)  # 取得元にまだファイルがない（404）
    svc.start()
    c = serve(svc)
    deadline = time.time() + 20
    while time.time() < deadline and c.call("GET", "/healthz")[1]["state"] != "error":
        time.sleep(0.2)
    h = c.call("GET", "/healthz")[1]
    assert (h["state"], h["error"]) == ("error", "network")
    # 取得元が戻ると、自動のやり直しで済む
    origin.files["/model.bin"] = body
    deadline = time.time() + 20
    while time.time() < deadline and c.call("GET", "/healthz")[1]["state"] != "ready":
        time.sleep(0.2)
    assert c.call("GET", "/healthz")[1]["state"] == "ready"


def test_fetch_waits_then_post_fetch_retries_now(tmp_path, serve, origin):
    body = b"hello"
    lock = tmp_path / "model.lock"
    write_lock(lock, [(sha(body), len(body), "model.bin", f"{origin.base}/model.bin")])
    args = dict(model_dir=str(tmp_path / "m"), model_name="t", lock_path=str(lock))
    svc = make_service(args)
    svc.retry_seconds = 3600  # 自動のやり直しは待たせ、口だけで進むことを見る
    svc.start()
    c = serve(svc)
    deadline = time.time() + 20
    while time.time() < deadline and c.call("GET", "/healthz")[1]["state"] != "error":
        time.sleep(0.2)
    origin.files["/model.bin"] = body
    time.sleep(1.5)
    assert c.call("GET", "/healthz")[1]["state"] == "error"  # 1時間は待つ
    assert c.call("POST", "/v1/fetch")[0] == 202
    deadline = time.time() + 20
    while time.time() < deadline and c.call("GET", "/healthz")[1]["state"] != "ready":
        time.sleep(0.2)
    assert c.call("GET", "/healthz")[1]["state"] == "ready"


def test_post_fetch_is_harmless_when_ready(complete_model, serve):
    c = serve(make_service(complete_model))
    assert c.call("POST", "/v1/fetch")[0] == 202
    assert c.call("GET", "/healthz")[1]["state"] == "ready"


def test_split_by_words():
    # 確からしさの低い1語のあと数秒空いて本文が続く区間は、本文の頭から別の区間にする
    seg = FakeSegment(
        55.96,
        72.56,
        "いやー えー ここで",
        [
            FakeWord(55.96, 56.4, "いや"),
            FakeWord(56.4, 56.8, "ー"),
            FakeWord(69.16, 69.5, " え"),
            FakeWord(69.5, 69.8, "ー"),
            FakeWord(70.5, 70.9, " ここで"),
        ],
    )
    assert server.split_by_words(seg) == [
        {"startMs": 55960, "endMs": 56800, "text": "いやー"},
        {"startMs": 69160, "endMs": 70900, "text": "えー ここで"},
    ]
    # 単語の時刻がなければ区間のまま。空の文は捨てる
    assert server.split_by_words(FakeSegment(1.0, 2.0, " はい ")) == [
        {"startMs": 1000, "endMs": 2000, "text": "はい"}
    ]
    assert server.split_by_words(FakeSegment(1.0, 2.0, " ", [FakeWord(1.0, 2.0, " ")])) == []

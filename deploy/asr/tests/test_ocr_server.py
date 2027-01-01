"""OCRとテロップの見分けの口（docs/design/transcript-search.md §8.1・§8.4）。OCRは差し替えて、口の決まりを見る"""

import json
import os
import threading
import time

from conftest import FakeModel, FakeOcr, box, make_service, sha, write_lock

import server
import telop_features

PCM = b"\x00\x00" * 16000  # 1秒
FRAME = bytes(telop_features.frame_size())  # 真っ黒の1コマ（A、BとC、前、次）
OCR_LINES = [
    ("今日のゲスト", 0.97, box(200, 800, 700, 860)),
    ("ろ", 0.99, box(100, 100, 130, 130)),  # 1文字は使わない
    ("読みかけ", 0.5, box(900, 100, 1200, 150)),  # 確からしさが低い行は使わない（枠は輪から外すのみ）
]


def test_ocr_returns_lines_and_features(complete_model, serve):
    eng = FakeOcr(OCR_LINES)
    c = serve(make_service(complete_model, ocr=eng))
    status, body = c.call("POST", "/v1/ocr", FRAME)
    assert status == 200
    assert eng.calls == [(1080, 1920, 3)]
    assert isinstance(body["elapsedMs"], int)
    (line,) = body["lines"]
    assert (line["t"], line["s"]) == ("今日のゲスト", 0.97)
    assert line["q"] == box(200.0, 800.0, 700.0, 860.0)
    assert set(line["ap"]) == set(telop_features.AP_KEYS)
    assert set(line["mo"]) == set(telop_features.SIDES) == set(line["gm"])
    assert line["mo"]["m3"] is not None and line["mo"]["m05"]["ncc"] is not None
    assert c.call("GET", "/healthz")[1]["ocr"]["loaded"] is True


def test_ocr_edge_frames_skip_prev_and_next(complete_model, serve):
    c = serve(make_service(complete_model, ocr=FakeOcr(OCR_LINES)))
    status, body = c.call("POST", "/v1/ocr?prev=0", bytes(telop_features.frame_size(prev=False)))
    assert status == 200
    assert body["lines"][0]["mo"]["m3"] is None and body["lines"][0]["mo"]["p3"] is not None
    status, body = c.call("POST", "/v1/ocr?next=0", bytes(telop_features.frame_size(nxt=False)))
    assert body["lines"][0]["mo"]["p3"] is None and body["lines"][0]["mo"]["m3"] is not None
    status, body = c.call("POST", "/v1/ocr?prev=0&next=0", bytes(telop_features.frame_size(False, False)))
    assert status == 200 and body["lines"][0]["gm"]["m3"] is None and body["lines"][0]["gm"]["p3"] is None
    # 本体の長さは省く段に合わせる
    assert c.call("POST", "/v1/ocr?prev=0", FRAME)[1]["code"] == "bad_size"
    assert c.call("POST", "/v1/ocr", b"x")[0] == 400


def test_ocr_without_text(complete_model, serve):
    c = serve(make_service(complete_model, ocr=FakeOcr()))
    assert c.call("POST", "/v1/ocr", FRAME)[1]["lines"] == []


def test_ocr_waits_for_model_files(complete_model, serve):
    os.remove(os.path.join(complete_model["model_dir"], "ocr", server.OCR_REC))
    c = serve(make_service(complete_model))
    h = c.call("GET", "/healthz")[1]
    assert h["state"] == "ready"  # OCRのファイルがなくても、文字起こしは動く
    assert h["ocr"]["state"] == "downloading" and h["ocr"]["download"]["doneBytes"] == 10
    assert c.call("POST", "/v1/ocr", FRAME) == (503, {"code": "not_ready"})


def test_ocr_and_transcribe_do_not_share_a_small_gpu(complete_model, serve):
    c = serve(make_service(complete_model, ocr=FakeOcr(OCR_LINES)))
    assert c.call("POST", "/v1/transcribe", PCM)[0] == 200
    assert c.call("GET", "/healthz")[1]["loaded"] is True
    # 文字起こしのモデルが載っている間は、OCRを読まない
    assert c.call("POST", "/v1/ocr", FRAME) == (409, {"code": "busy"})
    assert c.call("POST", "/v1/unload") == (200, {"unloaded": True})  # 付けなければ文字起こし
    assert c.call("POST", "/v1/ocr", FRAME)[0] == 200
    h = c.call("GET", "/healthz")[1]
    assert (h["loaded"], h["ocr"]["loaded"]) == (False, True)
    # 動いていないOCRは、文字起こしの要求で下ろされる（文字起こしが先）
    assert c.call("POST", "/v1/transcribe", PCM)[0] == 200
    h = c.call("GET", "/healthz")[1]
    assert (h["loaded"], h["ocr"]["loaded"]) == (True, False)


def test_ocr_and_transcribe_share_a_large_gpu(complete_model, serve):
    """空きがあれば両方を載せ、文字起こしの間もOCRを受ける"""
    gate = threading.Event()
    model = FakeModel(gate=gate)
    svc = make_service(complete_model, model=model, ocr=FakeOcr(OCR_LINES), device="cuda", gpu_free_mb=lambda: 5000)
    c = serve(svc)
    assert c.call("POST", "/v1/ocr", FRAME)[0] == 200
    first = {}
    t = threading.Thread(target=lambda: first.update(r=c.call("POST", "/v1/transcribe", PCM)))
    t.start()
    time.sleep(0.5)  # 最初の要求がtranscribeの中で待つまで
    h = c.call("GET", "/healthz")[1]
    assert (h["loaded"], h["ocr"]["loaded"]) == (True, True)  # 文字起こしを始めても、OCRは下ろさない
    assert c.call("POST", "/v1/ocr", FRAME)[0] == 200
    gate.set()
    t.join(10)
    assert first["r"][0] == 200


def test_ocr_is_not_loaded_without_room(complete_model, serve):
    """文字起こしが載っていて空きが足りなければ、OCRは載せない"""
    free = [5000]
    c = serve(make_service(complete_model, ocr=FakeOcr(OCR_LINES), device="cuda", gpu_free_mb=lambda: free[0]))
    assert c.call("POST", "/v1/transcribe", PCM)[0] == 200
    free[0] = 1000
    assert c.call("POST", "/v1/ocr", FRAME) == (409, {"code": "busy"})


def test_unload_target(complete_model, serve):
    c = serve(make_service(complete_model, ocr=FakeOcr(OCR_LINES)))
    c.call("POST", "/v1/ocr", FRAME)
    assert c.call("POST", "/v1/unload?target=asr") == (200, {"unloaded": True})
    assert c.call("GET", "/healthz")[1]["ocr"]["loaded"] is True  # 文字起こしを下ろしても、OCRは載ったまま
    assert c.call("POST", "/v1/unload?target=ocr") == (200, {"unloaded": True})
    assert c.call("GET", "/healthz")[1]["ocr"]["loaded"] is False
    assert c.call("POST", "/v1/unload?target=x")[0] == 400


def test_ocr_running_blocks_everything(complete_model, serve):
    gate = threading.Event()
    c = serve(make_service(complete_model, ocr=FakeOcr(OCR_LINES, gate=gate)))
    first = {}
    t = threading.Thread(target=lambda: first.update(r=c.call("POST", "/v1/ocr", FRAME)))
    t.start()
    time.sleep(0.8)  # 最初の要求がOCRの中で待つまで
    assert c.call("POST", "/v1/ocr", FRAME) == (409, {"code": "busy"})
    assert c.call("POST", "/v1/transcribe", PCM) == (409, {"code": "busy"})
    assert c.call("POST", "/v1/unload?target=ocr") == (409, {"code": "busy"})
    gate.set()
    t.join(10)
    assert first["r"][0] == 200


def test_ocr_gpu_out_of_memory_is_503(complete_model, serve):
    exits = []
    eng = FakeOcr(OCR_LINES, fail=RuntimeError("CUDA failure 2: out of memory"))
    c = serve(make_service(complete_model, ocr=eng, device="cuda", exit_fn=exits.append))
    status, body = c.call("POST", "/v1/ocr", FRAME)
    assert (status, body["code"]) == (503, "gpu_memory")
    time.sleep(0.8)
    assert exits == []  # メモリ不足では終えない（次の要求でまた読み込む）
    assert c.call("GET", "/healthz")[1]["ocr"]["loaded"] is False


def test_ocr_other_cuda_failure_exits_process(complete_model, serve):
    exits = []
    eng = FakeOcr(OCR_LINES, fail=Exception("CUDA failure 999: unknown error"))  # onnxruntimeの例外はRuntimeErrorでない
    c = serve(make_service(complete_model, ocr=eng, device="cuda", exit_fn=exits.append))
    status, body = c.call("POST", "/v1/ocr", FRAME)
    assert (status, body["code"]) == (500, "cuda_error")
    time.sleep(0.8)
    assert exits == [70]


def test_ocr_failure_on_cpu_does_not_exit(complete_model, serve):
    exits = []
    eng = FakeOcr(OCR_LINES, fail=ValueError("壊れた絵"))
    c = serve(make_service(complete_model, ocr=eng, exit_fn=exits.append))
    assert c.call("POST", "/v1/ocr", FRAME)[1]["code"] == "ocr_failed"
    time.sleep(0.8)
    assert exits == []


def test_ocr_fetch_failure_does_not_stop_transcribe(tmp_path, serve, origin, complete_model):
    body = b"hello"
    lock = tmp_path / "ocr2.lock"
    write_lock(lock, [(sha(body), len(body), "a.onnx", f"{origin.base}/a.onnx")])
    svc = make_service({**complete_model, "ocr_name": "ocr2", "ocr_lock_path": str(lock)})  # 取得元にまだファイルがない
    svc.start()
    c = serve(svc)
    deadline = time.time() + 20
    while time.time() < deadline and c.call("GET", "/healthz")[1]["ocr"]["state"] != "error":
        time.sleep(0.2)
    h = c.call("GET", "/healthz")[1]
    assert (h["state"], h["ocr"]["state"], h["ocr"]["error"]) == ("ready", "error", "network")
    assert c.call("POST", "/v1/transcribe", PCM)[0] == 200
    origin.files["/a.onnx"] = body  # 取得元が戻ると、自動のやり直しで済む
    deadline = time.time() + 20
    while time.time() < deadline and c.call("GET", "/healthz")[1]["ocr"]["state"] != "ready":
        time.sleep(0.2)
    assert c.call("GET", "/healthz")[1]["ocr"]["state"] == "ready"


def test_post_fetch_retries_the_ocr_files_too(tmp_path, serve, origin, complete_model):
    body = b"hello"
    lock = tmp_path / "ocr3.lock"
    write_lock(lock, [(sha(body), len(body), "a.onnx", f"{origin.base}/a.onnx")])
    svc = make_service({**complete_model, "ocr_name": "ocr3", "ocr_lock_path": str(lock)})
    svc.retry_seconds = 3600  # 自動のやり直しは待たせ、「もう一度取得する」の口だけで進むことを見る
    svc.start()
    c = serve(svc)
    deadline = time.time() + 20
    while time.time() < deadline and c.call("GET", "/healthz")[1]["ocr"]["state"] != "error":
        time.sleep(0.2)
    origin.files["/a.onnx"] = body
    time.sleep(1.5)
    assert c.call("GET", "/healthz")[1]["ocr"]["state"] == "error"  # 1時間は待つ
    assert c.call("POST", "/v1/fetch")[0] == 202
    deadline = time.time() + 20
    while time.time() < deadline and c.call("GET", "/healthz")[1]["ocr"]["state"] != "ready":
        time.sleep(0.2)
    assert c.call("GET", "/healthz")[1]["ocr"]["state"] == "ready"


def test_telop_judge_endpoint(complete_model, serve):
    c = serve(make_service(complete_model))
    status, body = c.call("POST", "/v1/telop/judge", json.dumps({"frames": 5, "lines": []}).encode())
    assert (status, body["lines"], body["metrics"]["kept"]) == (200, [], 0)
    assert c.call("POST", "/v1/telop/judge", b"x")[0] == 400
    assert c.call("POST", "/v1/telop/judge", b'{"frames": 5, "lines": [{"i": 9}]}')[1]["code"] == "bad_request"
    assert c.call("POST", "/v1/telop/judge", b'{"frames": "a", "lines": []}')[0] == 400

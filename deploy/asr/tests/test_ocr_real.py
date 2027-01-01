"""本物のRapidOCR（PP-OCRv5 mobile）で、文字を描いた合成の絵を読む。CIでは飛ばす。

MIRUNE_OCR_MODEL_DIRに、ocr.lockで取得したファイルのあるフォルダ（asr-models/ppocrv5-mobile）を渡す。
イメージの中では、取得が済んだ状態のasrで:  docker compose exec asr env MIRUNE_OCR_MODEL_DIR=/var/lib/mirune/asr-models/ppocrv5-mobile python -m pytest ...
"""

import os

import cv2
import numpy as np
import pytest

import server
import telop_features as tf

MODEL_DIR = os.environ.get("MIRUNE_OCR_MODEL_DIR")
pytestmark = pytest.mark.skipif(not MODEL_DIR, reason="MIRUNE_OCR_MODEL_DIRがない")


def draw(text):
    im = np.full((1080, 1920, 3), (60, 90, 60), np.uint8)
    cv2.putText(im, text, (200, 900), cv2.FONT_HERSHEY_DUPLEX, 3.0, (0, 0, 0), 14, cv2.LINE_AA)
    cv2.putText(im, text, (200, 900), cv2.FONT_HERSHEY_DUPLEX, 3.0, (255, 255, 255), 6, cv2.LINE_AA)
    return im


def test_real_engine_reads_drawn_text_and_features():
    eng = server.default_load_ocr(
        os.path.join(MODEL_DIR, server.OCR_DET), os.path.join(MODEL_DIR, server.OCR_REC), "cpu", 2
    )
    a = draw("ABC 2468 XYZ")
    shifted = np.roll(a, 40, axis=0)  # 0.5秒あとは、画面が少し動いている
    pad = lambda im: np.hstack([cv2.resize(im, (960, 540), interpolation=cv2.INTER_AREA), np.zeros((540, 960, 3), np.uint8)])  # noqa: E731
    small = lambda im: cv2.resize(im, (960, 540), interpolation=cv2.INTER_AREA)  # noqa: E731
    body = a.tobytes() + np.hstack([small(a), small(shifted)]).tobytes() + pad(a).tobytes() + pad(shifted).tobytes()
    lines = tf.read_lines(eng, body)
    assert lines, "文字が読めない"
    best = max(lines, key=lambda l: len(l["t"]))
    assert best["t"].replace(" ", "").upper().startswith("ABC2468")
    assert best["s"] >= 0.8 and best["ap"]["h"] > 30 and best["ap"]["con"] > 100
    assert best["mo"]["m05"]["ncc"] > 0.9  # 前の0.5秒は同じ絵

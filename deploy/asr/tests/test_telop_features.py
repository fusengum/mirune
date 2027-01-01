"""絵からの特徴（telop_features）。文字を描いた合成の絵で、止まった字と動く背景、傾いた字などを見る（放送の画面は使わない）"""

import json
import math

import cv2
import numpy as np
import pytest
from conftest import FakeOcr

import telop_features as tf

RNG = np.random.default_rng(7)
# 模様のある背景（隣のタイルとも似ない）。1920×1080
BG = RNG.integers(40, 200, size=(1080, 1920, 3), dtype=np.uint8)
TEXT_BOX = (400, 800, 1000, 900)  # 文字の枠（1920×1080の座標）


def with_text(bg, box=TEXT_BOX):
    im = bg.copy()
    x0, y0, x1, y1 = box
    cv2.rectangle(im, (x0, y0), (x1, y1), (30, 30, 30), -1)
    cv2.putText(im, "TELOP 123", (x0 + 20, y1 - 25), cv2.FONT_HERSHEY_DUPLEX, 2.6, (255, 255, 255), 6, cv2.LINE_AA)
    return im


def quad(b):
    x0, y0, x1, y1 = b
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]


def half_gray(im):
    return cv2.resize(cv2.cvtColor(im, cv2.COLOR_BGR2GRAY), (960, 540), interpolation=cv2.INTER_AREA)


def small(im):
    return cv2.resize(im, (960, 540), interpolation=cv2.INTER_AREA)


def pad(im):
    return np.hstack([small(im), np.zeros((540, 960, 3), np.uint8)])


def pack(a, b, c, prev, nxt):
    """telop_features.split_frameの並びに、1920×1080の絵から本体を作る（B・C・前・次は縮める）"""
    return a.tobytes() + np.hstack([small(b), small(c)]).tobytes() + pad(prev).tobytes() + pad(nxt).tobytes()


def test_frame_sizes_match_the_design():
    assert tf.frame_size() == 15_552_000
    assert tf.frame_size(prev=False) == tf.frame_size(nxt=False) == 12_441_600
    assert tf.frame_size(False, False) == 9_331_200


def test_split_frame_cuts_at_fixed_offsets():
    a = np.full((1080, 1920, 3), 10, np.uint8)
    row = lambda l, r: np.hstack([np.full((540, 960, 3), l, np.uint8), np.full((540, 960, 3), r, np.uint8)])  # noqa: E731
    body = a.tobytes() + row(20, 30).tobytes() + row(40, 99).tobytes() + row(50, 99).tobytes()
    img, cur, b, c, prev, nxt = tf.split_frame(body)
    assert img.shape == (1080, 1920, 3) and cur.shape == b.shape == (540, 960)
    assert [int(x.mean()) for x in (cur, b, c, prev, nxt)] == [10, 20, 30, 40, 50]
    _, _, _, _, p2, n2 = tf.split_frame(body[: tf.frame_size(True, False)], True, False)
    assert p2 is not None and n2 is None
    with pytest.raises(ValueError):
        tf.split_frame(body[:-1])


def test_ncc_extremes():
    g = RNG.integers(0, 255, size=(60, 60), dtype=np.uint8)
    assert tf.ncc(g, g) == pytest.approx(1.0, abs=1e-6)
    assert tf.ncc(g, 255 - g) == pytest.approx(-1.0, abs=1e-6)
    assert tf.ncc(g, np.full_like(g, 7)) == 0.0  # 平らな絵は比べられない


def test_motion_text_still_while_background_moves():
    """止まった字（テロップ）：字の枠の中はそのままで、まわりが変わる"""
    now = with_text(BG)
    other_bg = np.roll(BG, 301, axis=1)
    later = with_text(other_bg)
    G, P = half_gray(now), half_gray(later)
    box = tf.half(quad(TEXT_BOX))
    m = tf.motion(G, P, box, [box])
    assert m["ncc"] > 0.9 and m["fring"] > 0.5
    assert tf.gmot(G, P, [box]) > 0.8
    assert tf.motion(G, None, box, [box]) is None and tf.gmot(G, None, [box]) is None


def test_motion_text_moves_with_the_scene():
    """映像に写った文字：字の枠もまわりも同じだけ動く／字の枠だけが違うときは似よりが低い"""
    G = half_gray(with_text(BG))
    box = tf.half(quad(TEXT_BOX))
    same = tf.motion(G, G.copy(), box, [box])
    assert same["ncc"] == pytest.approx(1.0, abs=1e-3) and same["fring"] == 0.0 and same["din"] == 0.0
    changed = G.copy()
    x0, y0, x1, y1 = box
    changed[y0:y1, x0:x1] = 255 - changed[y0:y1, x0:x1]
    assert tf.motion(G, changed, box, [box])["ncc"] < 0.0
    assert tf.gmot(G, changed, [box]) < 0.1  # まわりは同じ（枠にかかるタイルがわずかに変わる）


def test_appearance_straight_text_has_zero_tilt_and_height_from_quad():
    ap = tf.appearance(with_text(BG), quad(TEXT_BOX))
    assert ap["tilt"] == 0.0 and ap["skew"] == 0.0 and ap["h"] == 100.0 and ap["w"] == 600.0
    assert ap["con"] > 150 and ap["emax"] > 100 and 0 < ap["sharp"] < 2


def test_appearance_tilted_quad_has_tilt():
    cx, cy, w, h, deg = 700.0, 850.0, 600.0, 100.0, 10.0
    r = math.radians(deg)
    pts = [(-w / 2, -h / 2), (w / 2, -h / 2), (w / 2, h / 2), (-w / 2, h / 2)]
    q = [[cx + x * math.cos(r) - y * math.sin(r), cy + x * math.sin(r) + y * math.cos(r)] for x, y in pts]
    ap = tf.appearance(with_text(BG), q)
    assert ap["tilt"] == pytest.approx(deg, abs=0.01) and ap["skew"] == pytest.approx(0.0, abs=0.01)
    assert ap["h"] == pytest.approx(h, abs=0.1)


def test_appearance_outside_the_image_is_none():
    assert tf.appearance(with_text(BG), quad((2000, 100, 2100, 160))) is None


def test_half_box_is_clamped_and_at_least_two_pixels():
    assert tf.half(quad((-10, -10, 3, 3))) == (0, 0, 2, 2)
    assert tf.half(quad((1900, 1070, 1990, 1100))) == (950, 535, 960, 540)


def test_read_lines_end_to_end_with_a_fake_engine():
    now = with_text(BG)
    body = pack(now, b=now, c=with_text(np.roll(BG, 301, axis=1)), prev=now, nxt=with_text(np.roll(BG, 99, axis=1)))
    eng = FakeOcr([("TELOP 123", 0.97, quad(TEXT_BOX)), ("x", 0.99, quad((10, 10, 40, 40))), ("low conf", 0.4, quad((1500, 100, 1800, 160)))])
    (l,) = tf.read_lines(eng, body)
    assert (l["t"], l["s"]) == ("TELOP 123", 0.97)
    assert set(l["ap"]) == set(tf.AP_KEYS) and set(l["mo"]) == set(tf.SIDES)
    assert l["mo"]["m05"]["ncc"] > 0.9 and set(l["mo"]["m05"]) == {"ncc", "fring"}  # 前の0.5秒は同じ絵
    assert l["mo"]["p05"]["ncc"] > 0.9 and l["mo"]["p05"]["fring"] > 0.5  # 後の0.5秒は字だけ同じで背景が動く
    assert l["gm"]["m05"] == 0.0 and l["gm"]["p05"] > 0.8
    assert "NaN" not in json.dumps(l)  # 返すのはJSONにできる値だけ

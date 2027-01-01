"""コマの絵からの特徴（docs/design/transcript-search.md §8.1・§8.4）。

調整のときの`feat.py`の`motion`・`gmot`・`appearance`の式を、そのまま移したもの（式は変えない）。違うのは入力だけで、
jpgのコマではなく、workerが渡す画素（bgr24、1920×1080のA、960×540のBとC、前後のコマの960×540）を読む。

1コマぶんの本体（`split_frame`）は、次の順につながっている：
  A    1920×1080  tのコマ                                              6,220,800バイト
  B|C  1920×540   左がt−0.5秒、右がt＋0.5秒（各960×540）               3,110,400バイト
  前   1920×540   前のコマを960×540に縮めたもの（左）と余白（右）        3,110,400バイト（?prev=0で省く）
  次   1920×540   次のコマを960×540に縮めたもの（左）と余白（右）        3,110,400バイト（?next=0で省く）
"""

from __future__ import annotations

import math
from typing import Any, Protocol

import cv2
import numpy as np

W, H = 1920, 1080
HW, HH = 960, 540
A_BYTES = W * H * 3
ROW_BYTES = W * HH * 3  # 1920×540の段


def frame_size(prev: bool = True, nxt: bool = True) -> int:
    return A_BYTES + ROW_BYTES * (1 + int(prev) + int(nxt))


def _gray(rgb: np.ndarray) -> np.ndarray:
    return cv2.cvtColor(np.ascontiguousarray(rgb), cv2.COLOR_BGR2GRAY)


def split_frame(
    body: bytes, prev: bool = True, nxt: bool = True
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray | None, np.ndarray | None, np.ndarray]:
    """本体を、A（bgr）、tのコマの960×540のグレー、B・C・前・次の960×540のグレーに分ける。前・次は省けばNone。
    戻りは (A, cur, B, C, 前, 次)"""
    if len(body) != frame_size(prev, nxt):
        raise ValueError(f"本体の長さが合わない: {len(body)} != {frame_size(prev, nxt)}")
    buf = np.frombuffer(body, dtype=np.uint8)
    a = buf[:A_BYTES].reshape(H, W, 3).copy()  # 読み取り専用の絵のままOCRに渡さない
    rows = buf[A_BYTES:].reshape(-1, HH, W, 3)
    bc = rows[0]
    cur = cv2.resize(_gray(a), (HW, HH), interpolation=cv2.INTER_AREA)
    i = 1
    p = n = None
    if prev:
        p = _gray(rows[i][:, :HW])
        i += 1
    if nxt:
        n = _gray(rows[i][:, :HW])
    return a, cur, _gray(bc[:, :HW]), _gray(bc[:, HW:]), p, n


def ncc(a: np.ndarray, b: np.ndarray) -> float:
    a = a.astype(np.float32) - a.mean()
    b = b.astype(np.float32) - b.mean()
    d = math.sqrt(float((a * a).sum()) * float((b * b).sum()))
    return float((a * b).sum() / d) if d > 1e-3 else 0.0


def sob(g: np.ndarray) -> np.ndarray:
    g = g.astype(np.float32)
    return cv2.magnitude(cv2.Sobel(g, cv2.CV_32F, 1, 0), cv2.Sobel(g, cv2.CV_32F, 0, 1)) / 4


def motion(
    G: np.ndarray,
    P: np.ndarray | None,
    box: tuple[int, int, int, int],
    others: list[tuple[int, int, int, int]],
) -> dict[str, Any] | None:
    """G,P: 960x540のグレー。box: (x0,y0,x1,y1) 縮めた画面の座標。
    戻り: 枠の中の似より、輪の差、画面全体の変わりよう。相手がなければNone"""
    if P is None:
        return None
    x0, y0, x1, y1 = box
    h = y1 - y0
    gi, pi = G[y0:y1, x0:x1], P[y0:y1, x0:x1]
    m = max(6, int(0.75 * h))
    X0, Y0, X1, Y1 = max(0, x0 - m), max(0, y0 - m), min(HW, x1 + m), min(HH, y1 + m)
    mask = np.ones((Y1 - Y0, X1 - X0), bool)
    for ox0, oy0, ox1, oy1 in others:  # ほかの文字の枠（自分も含む）は輪から外す
        mask[max(0, oy0 - 2 - Y0) : max(0, oy1 + 2 - Y0), max(0, ox0 - 2 - X0) : max(0, ox1 + 2 - X0)] = False
    d = cv2.absdiff(G[Y0:Y1, X0:X1], P[Y0:Y1, X0:X1])
    ring = d[mask]
    return dict(
        ncc=round(ncc(gi, pi), 3),
        ncce=round(ncc(sob(gi), sob(pi)), 3),
        din=round(float(cv2.absdiff(gi, pi).mean()), 2),
        dring=round(float(ring.mean()), 2) if ring.size > 20 else None,
        fring=round(float((ring > 10).mean()), 3) if ring.size > 20 else None,
    )


def gmot(G: np.ndarray, P: np.ndarray | None, boxes: list[tuple[int, int, int, int]]) -> float | None:
    """文字の枠の外の、模様のあるタイル(60x60)のうち、相手のコマと似ていない(NCC<0.8)ものの割合"""
    if P is None:
        return None
    occ = np.zeros((HH, HW), bool)
    for x0, y0, x1, y1 in boxes:
        occ[y0:y1, x0:x1] = True
    n = c = 0
    for ty in range(0, HH, 60):
        for tx in range(0, HW, 60):
            if occ[ty : ty + 60, tx : tx + 60].mean() > 0.3:
                continue
            a = G[ty : ty + 60, tx : tx + 60]
            if a.std() < 6:
                continue
            n += 1
            c += ncc(a, P[ty : ty + 60, tx : tx + 60]) < 0.8
    return round(c / n, 3) if n >= 5 else None


def appearance(im: np.ndarray, q: list[list[float]]) -> dict[str, Any] | None:
    """文字の枠（4点q、1920×1080の座標）の見た目。枠が画面の外で絵が切り出せなければNone"""
    xs = [p[0] for p in q]
    ys = [p[1] for p in q]
    x0, y0, x1, y1 = max(0, int(min(xs)) - 6), max(0, int(min(ys)) - 6), min(W, int(max(xs)) + 6), min(H, int(max(ys)) + 6)
    c = im[y0:y1, x0:x1]
    if c.shape[0] < 2 or c.shape[1] < 2:
        return None
    g = cv2.cvtColor(c, cv2.COLOR_BGR2GRAY)
    top = math.degrees(math.atan2(q[1][1] - q[0][1], q[1][0] - q[0][0]))
    left = math.degrees(math.atan2(q[3][1] - q[0][1], q[3][0] - q[0][0]))
    hq = math.hypot(q[3][0] - q[0][0], q[3][1] - q[0][1])
    wq = math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1])
    p5, p95 = np.percentile(g, [5, 95])
    con = float(p95 - p5)
    e = sob(g)
    sharp = float(np.percentile(e, 95)) / (con + 1)  # 輪郭の鋭さ：1画素で切り替わる輪郭ほど大きい
    _th, tm = cv2.threshold(g, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    tm = tm > 0
    if tm.mean() > 0.5:
        tm = ~tm  # 少ないほうを文字とみなす
    k = np.ones((3, 3), np.uint8)
    t8 = tm.astype(np.uint8)
    core = cv2.erode(t8, k) > 0
    r1 = max(1, int(hq * 0.05))
    r2 = max(3, int(hq * 0.14))
    d1 = cv2.dilate(t8, k, iterations=r1) > 0
    d2 = cv2.dilate(t8, k, iterations=r2) > 0
    d3 = cv2.dilate(t8, k, iterations=r2 * 2) > 0
    band = d2 & ~d1
    far = ~d3

    def st(m: np.ndarray) -> tuple[float | None, float | None]:
        return (float(g[m].mean()), float(g[m].std())) if m.sum() > 10 else (None, None)

    tmn, tsd = st(core if core.sum() > 10 else tm)
    bmn, bsd = st(band)
    fmn, fsd = st(far)
    hsv = cv2.cvtColor(c, cv2.COLOR_BGR2HSV)
    return dict(
        tilt=round(top, 2),
        skew=round(left - 90 - top, 2),
        h=round(hq, 1),
        w=round(wq, 1),
        cx=round((x0 + x1) / 3840, 3),
        cy=round((y0 + y1) / 2160, 3),
        con=round(con, 1),
        sharp=round(sharp, 3),
        tfrac=round(float(tm.mean()), 3),
        tmn=tmn and round(tmn, 1),
        tsd=tsd and round(tsd, 1),
        bmn=bmn and round(bmn, 1),
        bsd=bsd and round(bsd, 1),
        fmn=fmn and round(fmn, 1),
        fsd=fsd and round(fsd, 1),
        sat=round(float(hsv[..., 1][tm].mean()), 1) if tm.sum() else None,
        emax=round(float(np.percentile(e, 99)), 1),
    )


def half(q: list[list[float]]) -> tuple[int, int, int, int]:
    """4点の枠を、縮めた画面（960×540）の長方形にする"""
    xs = [p[0] for p in q]
    ys = [p[1] for p in q]
    x0, y0, x1, y1 = int(min(xs) / 2), int(min(ys) / 2), int(math.ceil(max(xs) / 2)), int(math.ceil(max(ys) / 2))
    return max(0, x0), max(0, y0), min(HW, max(x1, x0 + 2)), min(HH, max(y1, y0 + 2))


# 見分け（telop_rules）が使う値だけを返す
AP_KEYS = ("h", "con", "emax", "sharp", "tilt", "skew", "tsd", "bsd", "fsd", "sat", "cy")
MO_KEYS = ("ncc", "fring")
SIDES = ("m05", "p05", "m3", "p3")  # 0.5秒前・0.5秒後・前のコマ・次のコマ
MIN_SCORE = 0.8  # これ未満の確からしさの行は使わない
MIN_CHARS = 2  # 1文字の行は使わない


class OcrResult(Protocol):
    txts: Any
    scores: Any
    boxes: Any


def read_lines(engine: Any, body: bytes, prev: bool = True, nxt: bool = True) -> list[dict[str, Any]]:
    """1コマぶんの本体から、行（t=文字、s=確からしさ、q=4点の枠、ap=見た目、mo=枠の動き、gm=画面の動き）を作る"""
    a, cur, b, c, p, n = split_frame(body, prev, nxt)
    r: OcrResult = engine(a)
    txts = list(r.txts) if r.txts is not None else []
    scores = list(r.scores) if r.scores is not None else []
    boxes = list(r.boxes) if r.boxes is not None else []
    quads = [[[round(float(x), 1), round(float(y), 1)] for x, y in bx] for bx in boxes]
    allb = [half(q) for q in quads]  # 確からしさの低い行の枠も、ほかの文字の枠として輪から外す
    keep = [i for i, (t, s) in enumerate(zip(txts, scores)) if float(s) >= MIN_SCORE and len(t.strip()) >= MIN_CHARS]
    if not keep:
        return []
    others = dict(m05=b, p05=c, m3=p, p3=n)
    gm = {k: gmot(cur, v, allb) for k, v in others.items()}
    out = []
    for i in keep:
        ap = appearance(a, quads[i])
        if ap is None:
            continue
        mo = {k: motion(cur, v, allb[i], allb) for k, v in others.items()}
        out.append(
            dict(
                t=txts[i],
                s=round(float(scores[i]), 3),
                q=quads[i],
                ap={k: ap[k] for k in AP_KEYS},
                mo={k: (None if m is None else {x: m[x] for x in MO_KEYS}) for k, m in mo.items()},
                gm=gm,
            )
        )
    return out

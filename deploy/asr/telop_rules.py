"""テロップの見分けの決まり（docs/design/transcript-search.md §8.4）。

調整に使用した`rules3.py`（SHA-256 e86f4ceca6653058b22e5ddd81c561226e5ed04a3d7d6862fa59a2e43b8d3e79）の式を、
そのまま移したもの。式・重み・しきいは変えない（変えるなら調整のやり直しで、`TELOP_METHOD_VERSION`も上げる）。
答えが元と同じであることは、tests/test_telop_rules.pyが固定の試料（tests/fixtures/telop_labels.jsonl）で確かめる。

1行の入力 l は dict：
  mo[相手] = {ncc, fring, ...}、gm[相手]  … 相手のコマ（m05=0.5秒前、p05=0.5秒後、m3/p3=3秒前後）との比べ。telop_features.motion / gmot
  ap = {h, con, emax, sharp, tilt, skew, tsd, bsd, fsd, sat, cy}  … 見た目。telop_features.appearance
  s=OCRの確からしさ、t=読んだ文字
  gn=続けて出たコマの数、nlines=同じコマの行の数、
  slot_y / slot_xy=同じ高さ（と左端か中心）に別の時刻・別の文字で出たまとまりの数（telop_judge.add_slots）
"""

from __future__ import annotations

import math
import re
from typing import Any

# 重み。目で付けた正解2149行（テロップ1322、映像に写った文字827）、27本から、ロジスティック回帰で決めた
COEF = {
    "lh": 0.326807,
    "con": 0.0112941,
    "emax": 0.01259,
    "sharp": 0.258686,
    "atilt": -0.189462,
    "askew": -0.566382,
    "tsd": -0.0239595,
    "bsd": -0.0105255,
    "fsd": 0.00486354,
    "sat": 0.0042094,
    "cy": 2.15793,
    "s": 2.017,
    "len": 0.00901099,
    "digit": -1.01093,
    "gn": 0.208092,
    "nlines": -0.0288398,
    "ncc_max": 0.264984,
    "ncc_min": 0.633002,
    "stat_moved": 1.59897,
    "gm_max": 0.651169,
    "pop": 2.50302,
    "slot1": 1.73166,
    "lslot": 0.753914,
    "lk": 0.421449,
    "mT": 1.79251,
    "mS": -0.96677,
}
BIAS = -9.8696
HI = 0.82  # これ以上はテロップ（調整に使う組で、残した文字のうちテロップが98%以上になるしきい）
HI_STRICT = 0.94  # 厳しめ（同じく99%以上）。1コマだけの行に当てる（docs/design/transcript-search.md §8.10の1）
LO = 0.13  # これ未満は映像に写った文字
# 前の決まりの、動きと見た目のしきい（特徴として使う）
P = dict(a=0.9, b=0.6, g=0.3, r=0.1, h=45, con=170, emax=150, tilt=1.0)


def _side(l: dict[str, Any], k: str) -> tuple[float, float, float] | None:
    m = l["mo"].get(k)
    return None if not m else (m["ncc"], m["fring"] or 0.0, l["gm"].get(k) or 0.0)


def motion_rule(l: dict[str, Any], keys: tuple[str, ...] = ("m05", "p05")) -> str:
    S = [x for x in (_side(l, k) for k in keys) if x]
    if any(n >= P["a"] and g >= P["g"] and f >= P["r"] for n, f, g in S):
        return "T"
    if S and all(n < P["b"] for n, f, g in S):
        return "S"
    return "U"


def look_points(l: dict[str, Any]) -> int:
    a = l["ap"]
    return (
        (a["h"] >= P["h"])
        + (a["con"] >= P["con"])
        + (a["emax"] >= P["emax"])
        + (abs(a["tilt"]) <= P["tilt"])
    )


def features(l: dict[str, Any]) -> dict[str, float]:
    a = l["ap"]
    t = l["t"]
    z = lambda v: 0.0 if v is None else v  # noqa: E731
    S = [x for x in (_side(l, k) for k in ("m05", "p05")) if x]
    Q = [x for x in (_side(l, k) for k in ("m05", "p05", "m3", "p3")) if x]
    mr = motion_rule(l)
    return dict(
        lh=math.log(max(a["h"], 8)),
        con=a["con"],
        emax=a["emax"],
        sharp=a["sharp"],
        atilt=min(abs(a["tilt"]), 30),
        askew=min(abs(a["skew"]), 10),
        tsd=z(a["tsd"]),
        bsd=z(a["bsd"]),
        fsd=z(a["fsd"]),
        sat=z(a["sat"]),
        cy=a["cy"],
        s=l["s"],
        len=min(len(t), 30),
        digit=sum(c.isdigit() for c in t) / max(1, len(t)),
        gn=min(l["gn"], 20),
        nlines=min(l["nlines"], 40),
        ncc_max=max((x[0] for x in S), default=0.0),
        ncc_min=min((x[0] for x in S), default=0.0),
        # 枠の中はそのままで、まわりが変わった
        stat_moved=max((max(x[0], 0) * min(x[2], 2.5 * x[1], 1.0) for x in S), default=0.0),
        gm_max=max((x[2] for x in S), default=0.0),
        # まわりはそのままで、枠の中だけ変わった
        pop=max(
            (
                (1 - max(x[0], 0)) * (1 - min(1.0, x[2] / 0.3)) * (1 - min(1.0, x[1] / 0.15))
                for x in Q
            ),
            default=0.0,
        ),
        slot1=float(l.get("slot_xy", 0) >= 1),
        lslot=math.log1p(min(l.get("slot_y", 0), 30)),
        lk=look_points(l),
        mT=float(mr == "T"),
        mS=float(mr == "S"),
    )


def score(l: dict[str, Any]) -> float:
    """テロップらしさ（0〜1）"""
    f = features(l)
    return 1 / (1 + math.exp(-(BIAS + sum(COEF[k] * f[k] for k in COEF))))


def classify(l: dict[str, Any], hi: float = HI, lo: float = LO) -> str:
    """"T"（テロップ）／"S"（映像に写った文字）／"U"（決めきれない）"""
    p = score(l)
    return "T" if p >= hi else "S" if p < lo else "U"


_NUM = re.compile(r"^[\d\s.,:：;/%％円¥￥▲▼△▽+＋\-−ー~〜()（）°℃位分秒時日月年個人回倍kmgKMG]*$")


def numeric_only(t: str) -> bool:
    """数字と単位だけの行（時刻、金額、得点など）。索引に入れない"""
    return bool(_NUM.match(t)) and sum(c.isdigit() for c in t) >= max(1, len(t) * 0.4)


def always_on(l: dict[str, Any]) -> bool:
    """出し続ける表示（隅の題、時刻、為替、天気）。frac=同じ位置・同じ文字が番組のコマに占める割合、
    pos_*=同じ場所に出た行のまとまりの様子（telop_judge.add_pos）。索引に入れない"""
    return l.get("frac", 0) >= 0.3 or (
        l.get("pos_occ", 0) >= 0.3
        and l.get("pos_n", 0) >= 6
        and (l.get("pos_rep", 0) >= 0.5 or l.get("pos_dg", 0) >= 0.5)
    )


def keep_for_index(l: dict[str, Any], hi: float = HI) -> bool:
    return classify(l, hi) == "T" and not numeric_only(l["t"]) and not always_on(l)


# 自己チェック：rules3.pyの8行。文字は長さだけを残して置き換えてある（文字はscoreの長さと数字の割合にしか効かない）
_CHECK_AP = ("h", "con", "emax", "sharp", "tilt", "skew", "tsd", "bsd", "fsd", "sat", "cy")


def _chk(ap, gm, mo, gn, nlines, s, slot_xy, slot_y, length):  # type: ignore[no-untyped-def]
    keys = ("m05", "m3", "p05", "p3")
    return dict(
        ap=dict(zip(_CHECK_AP, ap)),
        gm=dict(zip(keys, gm)),
        mo={k: (None if v is None else dict(ncc=v[0], fring=v[1])) for k, v in zip(keys, mo)},
        gn=gn,
        nlines=nlines,
        s=s,
        slot_xy=slot_xy,
        slot_y=slot_y,
        t="あ" * length,
    )


_CHECKS = [
    (
        _chk(
            (29.0, 191.0, 193.0, 0.858, 0.0, 0.0, 50.9, 11.4, 9.0, 7.3, 0.911),
            (0.663, None, 1.0, 1.0),
            ((0.981, 0.151), None, (0.019, 1.0), (0.033, 0.999)),
            1, 8, 0.881, 4, 4, 77,
        ),
        0.9981,
    ),
    (
        _chk(
            (86.1, 42.0, 15.3, 0.28, 1.79, 0.21, 5.0, 1.3, 0.6, 37.7, 0.155),
            (0.642, 0.836, 0.0, 0.94),
            ((-0.259, 0.411), (0.542, 0.836), (0.995, 0.0), (-0.189, 0.648)),
            1, 15, 0.997, 0, 0, 3,
        ),
        0.0067,
    ),
    (
        _chk(
            (361.2, 67.0, 107.3, 0.791, -12.59, -0.37, 20.0, 6.8, None, 43.0, 0.312),
            (0.536, 1.0, 0.607, 0.929),
            ((0.388, 0.149), (0.012, 0.986), (0.394, 0.147), (0.002, 0.267)),
            1, 67, 0.998, 0, 0, 4,
        ),
        0.0017,
    ),
    (
        _chk(
            (34.0, 215.0, 208.5, 0.904, 0.0, 0.0, 10.6, 5.3, 5.0, 41.8, 0.786),
            (0.441, 1.0, 0.61, 0.661),
            ((0.995, 0.042), (-0.056, 0.988), (0.994, 0.046), (0.998, 0.0)),
            2, 9, 0.985, 0, 0, 4,
        ),
        0.9558,
    ),
    (
        _chk(
            (64.0, 214.0, 170.8, 0.634, 0.6, -0.6, 5.5, 14.8, 15.0, 12.4, 0.856),
            (0.085, 1.0, 0.085, 1.0),
            ((0.998, 0.003), (0.061, 0.664), (0.998, 0.006), (-0.039, 0.742)),
            1, 2, 0.989, 0, 1, 7,
        ),
        0.9452,
    ),
    (
        _chk(
            (189.0, 211.0, 138.1, 0.422, 0.07, -0.07, 24.1, 39.6, 4.1, 14.1, 0.909),
            (0.013, 0.975, 0.95, 0.95),
            ((0.999, 0.038), (0.004, 0.919), (0.151, 0.907), (0.184, 0.92)),
            1, 9, 1.0, 3, 8, 13,
        ),
        0.9934,
    ),
    (
        _chk(
            (88.0, 52.0, 38.3, 0.547, 0.0, 0.0, 8.9, 4.4, 19.6, 198.5, 0.123),
            (0.952, 0.952, 0.869, 0.976),
            ((0.148, 0.865), (0.145, 0.864), (0.239, 0.401), (0.166, 0.709)),
            1, 9, 1.0, 0, 0, 2,
        ),
        0.0359,
    ),
    (
        _chk(
            (83.0, 86.0, 65.9, 0.632, 0.0, 0.0, 3.1, 1.6, None, 94.0, 0.205),
            (1.0, 1.0, 0.32, 1.0),
            ((-0.049, 0.338), (-0.028, 0.327), (0.997, 0.04), (0.064, 0.962)),
            1, 3, 0.998, 0, 0, 6,
        ),
        0.1626,
    ),
]


def self_check() -> None:
    for l, want in _CHECKS:
        assert abs(score(l) - want) < 1e-3, (score(l), want)
    assert numeric_only("159.53") and numeric_only("7:07") and numeric_only("3,600円")
    assert not numeric_only("第18節") and not numeric_only("渋谷")
    assert always_on(dict(frac=0.5))
    assert not always_on(dict(frac=0.1, pos_occ=0.5, pos_n=20, pos_rep=0.1, pos_dg=0.0))


self_check()

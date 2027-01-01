"""番組1本ぶんの行から、索引に入れる行を決める（docs/design/transcript-search.md §8.4。POST /v1/telop/judge）。

調整のときの`common.load`・`ds.add_slots`・`ds.add_pos`の式を、そのまま移したもの（式は変えない）。足したのは、
時刻の枠の検出（docs/design/transcript-search.md §6の9）、CMの区間のコマの除外（§6の8）、まとまりごとの決め方と外し方（§6の10・11、§8.10の1）だけ。

入力の行は、telop_features.read_linesの行に、コマの番号 i（0から）を足したもの。副作用はない。
コマnの時刻は FRAME_OFFSET_MS + FRAME_STEP_MS × n（最初の映像のコマが原点。§8.1）。
"""

from __future__ import annotations

import collections
import difflib
import functools
import math
import re
from typing import Any

import numpy as np

import telop_rules as rules
from telop_features import AP_KEYS, SIDES

FRAME_STEP_MS = 3000
FRAME_OFFSET_MS = 1500
GROUP_GAP = 10  # 続けて出たとみなす間（コマ。30秒）
HEAD_FRAMES = 60  # 時刻の枠を探す、はじめの3分
SLOT_SHARE = 0.3  # 枠のコマの割合
SLOT_GROW = 0.25  # 枠の高さに対する広げ幅
SINGLE_FRAME_MIN: float | None = rules.HI_STRICT  # 1コマだけの行を入れるテロップらしさ。Noneなら入れない（docs/design/transcript-search.md §8.10の1）
MAX_CHARS = 500
MAX_LINES = 30000
TIME_RE = re.compile(r"\d{1,2}\s*[:：]\s*\d{2}")

Line = dict[str, Any]
Box = tuple[float, float, float, float]


# ---- 文字と枠の比べ ----


def bbox(q: list[list[float]]) -> Box:
    xs = [p[0] for p in q]
    ys = [p[1] for p in q]
    return min(xs), min(ys), max(xs), max(ys)


def iou(a: Box, b: Box) -> float:
    ix = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - ix * iy
    return ix * iy / u if u > 0 else 0


@functools.lru_cache(maxsize=1 << 18)
def sim_ge(a: str, b: str, th: float) -> bool:
    """difflib.SequenceMatcher(None, a, b).ratio() >= th と同じ答え。上の見積もりで先に外れるものは計算を省く"""
    sm = difflib.SequenceMatcher(None, a, b)
    return sm.real_quick_ratio() >= th and sm.quick_ratio() >= th and sm.ratio() >= th


# ---- 時刻の枠 ----


def find_time_slots(L: list[Line], n_frames: int) -> list[Box]:
    """はじめの3分で、時刻の形（数字:数字）の行を位置（IoU 0.5以上）でまとめ、30%以上のコマに出た枠を返す"""
    head = min(n_frames, HEAD_FRAMES)
    if head <= 0:
        return []
    clusters: list[tuple[Box, set[int]]] = []
    for l in L:
        if l["i"] >= head or not TIME_RE.search(l["t"]):
            continue
        for box, frames in clusters:
            if iou(l["bb"], box) >= 0.5:
                frames.add(l["i"])
                break
        else:
            clusters.append((l["bb"], {l["i"]}))
    return [box for box, frames in clusters if len(frames) / head >= SLOT_SHARE]


def in_time_slot(l: Line, slots: list[Box]) -> bool:
    """行の枠の中心が、時刻の枠（高さの25%広げる）に入るか"""
    cx = (l["bb"][0] + l["bb"][2]) / 2
    cy = (l["bb"][1] + l["bb"][3]) / 2
    for x0, y0, x1, y1 in slots:
        g = (y1 - y0) * SLOT_GROW
        if x0 - g <= cx <= x1 + g and y0 - g <= cy <= y1 + g:
            return True
    return False


# ---- まとめ（common.load） ----


def group_lines(L: list[Line]) -> int:
    """続けて出る行をまとめ、各行にまとまりの番号gを付ける。同じ位置（IoU 0.5以上）・同じ文字（似より0.7以上）が10コマ以内。
    Lはコマの順。まとまりの数を返す"""
    act: list[list[Any]] = []  # [gid, 最後のコマ, 枠, 文字]
    gid = 0
    for l in L:
        best = None
        for a in act:
            if l["i"] - a[1] <= GROUP_GAP and l["i"] != a[1] and iou(l["bb"], a[2]) >= 0.5 and sim_ge(l["t"], a[3], 0.7):
                best = a
                break
        if best:
            best[1], best[2] = l["i"], l["bb"]
            l["g"] = best[0]
        else:
            l["g"] = gid
            act.append([gid, l["i"], l["bb"], l["t"]])
            gid += 1
        act = [a for a in act if l["i"] - a[1] <= GROUP_GAP]
    return gid


def add_frac(L: list[Line], n_frames: int, cm_frames: set[int]) -> None:
    """gn=まとまりが出たコマの数、frac=同じ位置・同じ文字が番組のコマに占める割合（間が空いても同じとみなす。
    CMの区間のコマは、分子と分母から除く）"""
    first: dict[int, Line] = {}
    cnt: dict[int, set[int]] = {}
    for l in L:
        first.setdefault(l["g"], l)
        cnt.setdefault(l["g"], set()).add(l["i"])
    reps: list[list[Any]] = []  # [枠, 文字, コマの集合, [g]]
    for g, l in first.items():
        for r in reps:
            if iou(l["bb"], r[0]) >= 0.5 and sim_ge(l["t"], r[1], 0.7):
                r[2] |= cnt[g]
                r[3].append(g)
                break
        else:
            reps.append([l["bb"], l["t"], set(cnt[g]), [g]])
    denom = n_frames - len(cm_frames)
    frac = {g: (len(r[2] - cm_frames) / denom if denom > 0 else 0.0) for r in reps for g in r[3]}
    for l in L:
        l["frac"] = frac[l["g"]]
        l["gn"] = len(cnt[l["g"]])


def add_slots(L: list[Line]) -> None:
    """同じ高さ(上端・下端が±4画素)に、別の時刻(3コマ以上離れる)・別の文字で出た行のまとまりの数。
    テロップは同じ型の位置に何度も出る。slot_y=高さのみ一致、slot_xy=左端か中心も一致(±8画素)"""
    if not L:
        return
    reps: dict[int, dict[str, Any]] = {}
    for l in L:
        r = reps.setdefault(l["g"], dict(bb=l["bb"], t=l["t"], lo=l["i"], hi=l["i"]))
        r["hi"] = l["i"]
    R = list(reps.values())
    bb = np.array([r["bb"] for r in R])
    lo = np.array([r["lo"] for r in R])
    hi = np.array([r["hi"] for r in R])
    gids = list(reps)
    for l in L:
        b = l["bb"]
        m = (np.abs(bb[:, 1] - b[1]) <= 4) & (np.abs(bb[:, 3] - b[3]) <= 4) & ((lo > l["i"] + 2) | (hi < l["i"] - 2))
        idx = [j for j in np.nonzero(m)[0] if gids[j] != l["g"] and not sim_ge(R[j]["t"], l["t"], 0.5)]
        l["slot_y"] = len(idx)
        l["slot_xy"] = sum(1 for j in idx if abs(bb[j, 0] - b[0]) <= 8 or abs((bb[j, 0] + bb[j, 2]) - (b[0] + b[2])) <= 16)


def add_pos(L: list[Line], n_frames: int) -> None:
    """同じ場所（上端・下端が±4画素、横の重なりが狭いほうの半分以上）に出た行をひとまとめにし、
    その場所が番組のコマに占める割合 pos_occ、まとまりの数 pos_n、1まとまりが続くコマの数 pos_run を付ける。
    常時の数字の表示（時刻、為替、天気）は、場所の割合が高く、中身がすぐ変わる"""
    groups: dict[int, list[Line]] = {}
    for l in L:
        groups.setdefault(l["g"], []).append(l)
    cl: list[list[Any]] = []  # [y0, y1, x0, x1, コマの集合, まとまりの数, [g]]
    for g, ls in groups.items():
        b = ls[0]["bb"]
        fr = set(l["i"] for l in ls)
        for c in cl:
            ov = min(c[3], b[2]) - max(c[2], b[0])
            if abs(c[0] - b[1]) <= 4 and abs(c[1] - b[3]) <= 4 and ov >= 0.5 * min(c[3] - c[2], b[2] - b[0]):
                c[4] |= fr
                c[5] += 1
                c[6].append(g)
                c[2] = min(c[2], b[0])
                c[3] = max(c[3], b[2])
                break
        else:
            cl.append([b[1], b[3], b[0], b[2], set(fr), 1, [g]])
    info: dict[int, tuple[float, int, float, float, float]] = {}
    for c in cl:
        texts = [groups[g][0]["t"] for g in c[6]]
        uniq: list[str] = []
        if len(texts) <= 400:
            for t in texts:
                if not any(sim_ge(t, u, 0.7) for u in uniq):
                    uniq.append(t)
        rep = 1 - len(uniq) / len(texts) if uniq else 0.0  # 同じ文字が繰り返し戻ってくる割合
        dg = float(np.mean([sum(ch.isdigit() for ch in t) / max(1, len(t)) >= 0.5 for t in texts]))  # 数字が主の行の割合
        for g in c[6]:
            info[g] = (len(c[4]) / n_frames, c[5], len(c[4]) / c[5], rep, dg)
    for l in L:
        l["pos_occ"], l["pos_n"], l["pos_run"], l["pos_rep"], l["pos_dg"] = info[l["g"]]


# ---- 決め方 ----


def frame_ms(i: int) -> int:
    return FRAME_OFFSET_MS + FRAME_STEP_MS * i


def cm_frame_set(n_frames: int, ranges: list[tuple[int, int]] | None) -> set[int]:
    """CMの区間（ミリ秒。コマの時刻と同じ原点）に入るコマの番号"""
    if not ranges:
        return set()
    return {i for i in range(n_frames) if any(a <= frame_ms(i) < b for a, b in ranges)}


def pick_reading(ls: list[Line]) -> str:
    """まとまりの中でいちばん多かった読み。同数なら確からしさの高いもの"""
    n: collections.Counter[str] = collections.Counter(l["t"] for l in ls)
    top: dict[str, float] = {}
    for l in ls:
        top[l["t"]] = max(top.get(l["t"], 0.0), l["s"])
    return max(n, key=lambda t: (n[t], top[t]))


def judge(
    n_frames: int,
    lines: list[Line],
    cm: list[tuple[int, int]] | None = None,
    single_frame_min: float | None = SINGLE_FRAME_MIN,
) -> dict[str, Any]:
    """番組1本ぶんの行（コマの番号 i 付き）から、索引に入れる行 [[開始ミリ秒, 文], …] と、数え（metrics）を返す"""
    L = sorted((dict(l) for l in lines), key=lambda l: l["i"])  # 並べ替えは安定。同じコマの中の順は変えない
    for l in L:
        l["bb"] = bbox(l["q"])
    cm_frames = cm_frame_set(n_frames, cm)
    metrics: dict[str, Any] = dict(frames=n_frames, cmFrames=len(cm_frames), ocrLines=len(L))

    slots = find_time_slots(L, n_frames)
    L2 = [l for l in L if not in_time_slot(l, slots)]
    metrics["timeSlots"] = [[round(v) for v in s] for s in slots]
    metrics["timeSlotLines"] = len(L) - len(L2)
    L = L2

    per_frame = collections.Counter(l["i"] for l in L)
    for l in L:
        l["nlines"] = per_frame[l["i"]]
    metrics["groups"] = group_lines(L)
    if L:
        add_frac(L, n_frames, cm_frames)
        add_slots(L)
        add_pos(L, n_frames)

    groups: dict[int, list[Line]] = {}
    for l in L:
        groups.setdefault(l["g"], []).append(l)
    dropped = dict(notTelop=0, numericOnly=0, alwaysOn=0, singleFrame=0)
    out: list[tuple[int, int, str]] = []
    for g, ls in groups.items():
        sc = [rules.score(l) for l in ls]
        if sum(p >= rules.HI for p in sc) * 2 < len(ls):  # しきい以上の行が半分以上ならテロップ
            dropped["notTelop"] += 1
            continue
        text = pick_reading(ls)
        if rules.numeric_only(text):
            dropped["numericOnly"] += 1
            continue
        if rules.always_on(ls[0]):
            dropped["alwaysOn"] += 1
            continue
        if ls[0]["gn"] == 1 and (single_frame_min is None or sc[0] < single_frame_min):
            dropped["singleFrame"] += 1
            continue
        out.append((ls[0]["i"], g, text[:MAX_CHARS]))
    out.sort()
    metrics["dropped"] = dropped
    metrics["truncated"] = len(out) > MAX_LINES
    out = out[:MAX_LINES]
    metrics["kept"] = len(out)
    return {"lines": [[frame_ms(i), t] for i, _g, t in out], "metrics": metrics}


# ---- 入力の検査 ----


def _num(v: Any, nullable: bool = False) -> float | None:
    if v is None and nullable:
        return None
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise ValueError("数でない値")
    return float(v)


def parse_request(obj: Any) -> tuple[int, list[Line], list[tuple[int, int]] | None]:
    """リクエストのJSONを (frames, 行, CMの区間) にする。形が違えばValueError"""
    if not isinstance(obj, dict):
        raise ValueError("オブジェクトでない")
    n = obj.get("frames")
    if isinstance(n, bool) or not isinstance(n, int) or not 0 <= n <= 1_000_000:
        raise ValueError("framesが整数でない")
    raw = obj.get("lines")
    if not isinstance(raw, list) or len(raw) > 2_000_000:
        raise ValueError("linesが配列でない")
    lines: list[Line] = []
    for r in raw:
        if not isinstance(r, dict):
            raise ValueError("行がオブジェクトでない")
        i = r.get("i")
        if isinstance(i, bool) or not isinstance(i, int) or not 0 <= i < n:
            raise ValueError("iが範囲の外")
        if not isinstance(r.get("t"), str):
            raise ValueError("tが文字列でない")
        q = r.get("q")
        if not (isinstance(q, list) and len(q) == 4 and all(isinstance(p, list) and len(p) == 2 for p in q)):
            raise ValueError("qが4点でない")
        ap, mo, gm = r.get("ap"), r.get("mo"), r.get("gm")
        if not (isinstance(ap, dict) and isinstance(mo, dict) and isinstance(gm, dict)):
            raise ValueError("ap・mo・gmがオブジェクトでない")
        nullable = ("tsd", "bsd", "fsd", "sat")
        lines.append(
            dict(
                i=i,
                t=r["t"],
                s=_num(r.get("s")),
                q=[[_num(p[0]), _num(p[1])] for p in q],
                ap={k: _num(ap.get(k), k in nullable) for k in AP_KEYS},
                mo={
                    k: (
                        None
                        if mo.get(k) is None
                        else dict(ncc=_num(mo[k].get("ncc")), fring=_num(mo[k].get("fring"), True))
                    )
                    for k in SIDES
                },
                gm={k: _num(gm.get(k), True) for k in SIDES},
            )
        )
    cm_raw = obj.get("cm")
    cm = None
    if cm_raw is not None:
        if not (isinstance(cm_raw, list) and all(isinstance(r, list) and len(r) == 2 for r in cm_raw)):
            raise ValueError("cmが区間の配列でない")
        cm = [(int(_num(a) or 0), int(_num(b) or 0)) for a, b in cm_raw]
    return n, lines, cm

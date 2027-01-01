"""手元の試料があるときのみ回す比べ（CIでは飛ばす。docs/design/transcript-search.md §8.4）。

MIRUNE_TELOP_DATAに、調整の道具のフォルダ（feat_<番組>.jsonとlabels.jsonlがあるところ。放送の文字を含むのでリポジトリの外）を渡す。
番組まるごとの行から作ったまとめと番組まるごとの特徴が、調整のときの値（labels.jsonl）と合うこと、
時刻の枠が時刻のある番組だけで見つかることを確かめる。
"""

import collections
import json
import os

import pytest

import telop_judge as tj

DATA = os.environ.get("MIRUNE_TELOP_DATA")
pytestmark = pytest.mark.skipif(not DATA, reason="MIRUNE_TELOP_DATAがない")


def labels():
    by = collections.defaultdict(list)
    with open(os.path.join(DATA, "labels.jsonl"), encoding="utf-8") as f:
        for l in f:
            r = json.loads(l)
            by[r["key"]].append(r)
    return by


def program(key):
    with open(os.path.join(DATA, f"feat_{key}.json"), encoding="utf-8") as f:
        d = json.load(f)
    for l in d["lines"]:
        l["bb"] = tj.bbox(l["q"])
    return d["n_frames"], d["lines"]


def test_whole_program_features_match_the_tuned_values():
    for key, rows in labels().items():
        n, L = program(key)
        tj.group_lines(L)
        tj.add_frac(L, n, set())
        tj.add_slots(L)
        tj.add_pos(L, n)
        per_frame = collections.Counter(l["i"] for l in L)
        index = {(l["i"], tuple(map(tuple, l["q"])), l["t"]): l for l in L}
        for r in rows:
            l = index[(r["frame"], tuple(map(tuple, r["quad"])), r["text"])]
            assert (l["gn"], l["slot_y"], l["slot_xy"], l["pos_n"]) == (r["gn"], r["slot_y"], r["slot_xy"], r["pos_n"]), key
            assert per_frame[l["i"]] == r["nlines"], key
            # labels.jsonlは割合を丸めて持っている（frac 4桁、pos_* 3桁）
            assert abs(l["frac"] - r["frac"]) < 6e-5 and abs(l["pos_occ"] - r["pos_occ"]) < 6e-4, key
            assert abs(l["pos_rep"] - r["pos_rep"]) < 6e-4 and abs(l["pos_dg"] - r["pos_dg"]) < 6e-4, key


def test_time_slots_are_found_only_in_programs_with_a_clock():
    found = {}
    for key in labels():
        n, L = program(key)
        found[key] = len(tj.find_time_slots(L, n))
    # 3秒おきの試料で、時刻のある4本のみ（設計の記録：4本が75〜100%、ほかは7%以下）
    assert sorted(k for k, v in found.items() if v) == ["i01", "i02", "i04", "n01"]

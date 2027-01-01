"""移した見分けの計算が、元のrules3.pyと同じ答えを出すことの試験（docs/design/transcript-search.md §8.4）。

tests/fixtures/telop_labels.jsonlは、正解4,711個の特徴の数字と、元のrules3.pyが出したテロップらしさ（deploy/asr/tools/make_telop_fixture.py）。
文字は、数字の数と長さのみ残して置き換えてあり、放送の画面も文字も含まない。
"""

import json
import os

import pytest

import telop_rules as rules

FIXTURE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "telop_labels.jsonl")


def load_rows() -> list[dict]:
    with open(FIXTURE, encoding="utf-8") as f:
        head = json.loads(f.readline())
        rows = []
        for line in f:
            r = dict(zip(head["fields"], json.loads(line)))
            r["ap"] = dict(zip(head["ap"], r["ap"]))
            r["mo"] = {k: (None if v is None else dict(ncc=v[0], fring=v[1])) for k, v in zip(head["sides"], r["mo"])}
            r["gm"] = dict(zip(head["sides"], r["gm"]))
            # 長さと数字の数（0）を元に戻す。数字と単位だけの行は単位の字（円）、そうでない行は単位でない字（あ）で埋める
            r["t"] = "0" * r["nd"] + ("円" if r["num"] else "あ") * (r["n"] - r["nd"])
            rows.append(r)
    return rows


@pytest.fixture(scope="module")
def rows() -> list[dict]:
    return load_rows()


def test_fixture_is_whole(rows):
    assert len(rows) == 4711
    assert sum(r["sp"] == "test" for r in rows) == 1191
    assert len({r["p"] for r in rows}) == 39


def test_score_matches_rules3_everywhere(rows):
    worst = max(abs(rules.score(r) - r["score"]) for r in rows)
    assert worst < 1e-6, worst


def test_numeric_and_always_on_match(rows):
    assert all(rules.numeric_only(r["t"]) == r["num"] for r in rows)
    assert all(rules.always_on(r) == r["always"] for r in rows)


def counts(rows, pred):
    t = [r for r in rows if r["y"] == "T"]
    s = [r for r in rows if r["y"] == "S"]
    return sum(map(pred, t)), len(t), sum(map(pred, s)), len(s)


def test_held_out_counts_match_the_record(rows):
    """確かめるだけの組（12本、1,191個）"""
    test = [r for r in rows if r["sp"] == "test"]
    # しきい0.82：テロップ416／490を残し、映像に写った文字20／231を誤って残す（残した文字のうちテロップ95.4%）
    assert counts(test, lambda r: rules.classify(r) == "T") == (416, 490, 20, 231)
    # 厳しめ0.94：361／490、誤って残す10／231（97.3%）
    assert counts(test, lambda r: rules.classify(r, rules.HI_STRICT) == "T") == (361, 490, 10, 231)


def test_single_frame_choices_match_design(rows):
    """1コマだけの行の扱いごとの数（数字と単位だけの行と出し続ける表示を外したあと。docs/design/transcript-search.md §8.10の1）"""
    test = [r for r in rows if r["sp"] == "test"]
    idx = lambda r: rules.classify(r) == "T" and not rules.numeric_only(r["t"]) and not rules.always_on(r)  # noqa: E731
    # 見分けで残ったものは入れる：75%、残した文字のうちテロップ94.8%
    assert counts(test, idx) == (366, 490, 20, 231)
    # 1コマだけは入れない：47%、97.0%
    assert counts(test, lambda r: idx(r) and r["gn"] >= 2) == (229, 490, 7, 231)
    # 1コマだけは0.94を越えたものだけ入れる：71%、96.2%
    assert counts(test, lambda r: idx(r) and (r["gn"] >= 2 or rules.score(r) >= rules.HI_STRICT)) == (350, 490, 14, 231)


def test_self_check_rows_and_helpers():
    rules.self_check()
    assert rules.numeric_only("159.53") and not rules.numeric_only("渋谷")
    assert rules.always_on(dict(frac=0.3)) and not rules.always_on(dict(frac=0.29))

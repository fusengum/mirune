"""まとめと番組まるごとの特徴、時刻の枠、決め方の小さな例（docs/design/transcript-search.md §8.4）"""

import pytest

import telop_judge as tj
import telop_rules as rules

BOX = (200, 800, 700, 860)


def quad(b):
    x0, y0, x1, y1 = b
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]


def line(i, t="ごはんです", box=BOX, moving=True, s=0.99):
    """moving=Trueは、字の枠の中は止まったまま、まわりの画面が動いている行（テロップらしさ0.99）。
    Falseは動きの手がかりのない行（0.85。しきい0.82は越え、厳しめの0.94は越えない）"""
    side = dict(ncc=0.98, fring=0.3) if moving else None
    return dict(
        i=i,
        t=t,
        s=s,
        q=quad(box),
        ap=dict(h=60.0, con=200.0, emax=190.0, sharp=0.8, tilt=0.0, skew=0.0, tsd=10.0, bsd=10.0, fsd=10.0, sat=10.0, cy=0.8),
        mo={"m05": side, "p05": side, "m3": None, "p3": None},
        gm={"m05": 0.6 if moving else None, "p05": 0.6 if moving else None, "m3": None, "p3": None},
    )


def run(n, lines, **kw):
    return tj.judge(n, lines, **kw)


def texts(r):
    return [(ms, t) for ms, t in r["lines"]]


def test_template_scores_are_in_the_intended_bands():
    base = dict(line(0), gn=1, nlines=1)
    assert rules.score(base) > rules.HI_STRICT
    assert rules.HI < rules.score(dict(line(0, moving=False), gn=1, nlines=1)) < rules.HI_STRICT


def test_group_gap_is_ten_frames():
    r = run(60, [line(0), line(10)])  # 10コマ（30秒）以内なら1つ
    assert texts(r) == [(1500, "ごはんです")] and r["metrics"]["groups"] == 1
    r = run(60, [line(0), line(11)])  # 11コマ離れると別のまとまり。1コマずつだが、強い行なので入る
    assert texts(r) == [(1500, "ごはんです"), (34500, "ごはんです")] and r["metrics"]["groups"] == 2


def test_group_iou_boundary():
    wide = (200, 800, 900, 860)  # 幅500と700：IoU 500/700 = 0.71
    assert run(60, [line(0), line(1, box=wide)])["metrics"]["groups"] == 1
    a, b = (0, 800, 100, 860), (0, 800, 200, 860)  # IoUちょうど0.5は同じ
    assert run(60, [line(0, box=a), line(1, box=b)])["metrics"]["groups"] == 1
    assert run(60, [line(0, box=a), line(1, box=(0, 800, 201, 860))])["metrics"]["groups"] == 2  # 0.4975


def test_group_similarity_boundary_and_reading():
    same = run(60, [line(0, t="abcdefghij"), line(1, t="abcdefgxyz", s=0.995)])  # 似より0.7ちょうど
    assert same["metrics"]["groups"] == 1
    assert texts(same) == [(1500, "abcdefgxyz")]  # 同数なら確からしさの高い読み
    assert run(60, [line(0, t="abcdefghij"), line(1, t="abcdefxyzw")])["metrics"]["groups"] == 2  # 0.6
    r = run(60, [line(0, t="ごはんです"), line(1, t="ごはんでず", s=0.999), line(2, t="ごはんです")])
    assert texts(r) == [(1500, "ごはんです")]  # いちばん多かった読み。時刻は出始め


def test_same_frame_lines_do_not_join():
    r = run(60, [line(0), line(0)])  # 同じコマの同じ行は、別のまとまり
    assert r["metrics"]["groups"] == 2


def test_start_time_is_first_frame():
    assert texts(run(60, [line(4), line(5)])) == [(13500, "ごはんです")]


def test_single_frame_needs_the_strict_threshold():
    weak = [line(5, moving=False)]
    assert texts(run(60, weak)) == []  # 0.82は越えるが0.94は越えない（既定：厳しめ）
    assert run(60, weak)["metrics"]["dropped"]["singleFrame"] == 1
    assert texts(run(60, weak, single_frame_min=rules.HI)) == [(16500, "ごはんです")]  # 見分けで残ったものは入れる場合（docs/design/transcript-search.md §8.10の1）
    assert texts(run(60, [line(5)])) == [(16500, "ごはんです")]  # 強い行は1コマでも入る
    assert texts(run(60, [line(5)], single_frame_min=None)) == []  # 1コマだけの行を入れない場合
    assert texts(run(60, [line(5, moving=False), line(6, moving=False)])) == [(16500, "ごはんです")]  # 2コマ以上なら0.82でよい


def test_group_is_telop_when_half_the_lines_pass():
    ok = line(0)
    bad = dict(line(1), ap=dict(line(1)["ap"], con=10.0, emax=5.0, h=9.0, tilt=20.0), mo={"m05": None, "p05": None, "m3": None, "p3": None}, gm={"m05": None, "p05": None, "m3": None, "p3": None})
    assert rules.score(dict(bad, gn=2, nlines=1)) < rules.HI
    assert texts(run(60, [ok, bad])) == [(1500, "ごはんです")]  # 半分ちょうど（1／2）はテロップ
    r = run(60, [ok, bad, dict(bad, i=2)])  # 1／3はテロップでない
    assert r["lines"] == [] and r["metrics"]["dropped"]["notTelop"] == 1


def test_numeric_only_is_dropped():
    r = run(60, [line(0, t="159.53"), line(1, t="159.53")])
    assert r["lines"] == [] and r["metrics"]["dropped"]["numericOnly"] == 1
    assert texts(run(60, [line(0, t="第18節"), line(1, t="第18節")])) == [(1500, "第18節")]


def test_always_on_by_share_of_frames():
    on = [line(i) for i in range(16)]  # 16／60 = 27%：入る
    assert texts(run(60, on)) == [(1500, "ごはんです")]
    r = run(60, on + [line(i) for i in range(30, 36)])  # 22／60 = 37%：出し続ける表示
    assert r["lines"] == [] and r["metrics"]["dropped"]["alwaysOn"] == 2  # 間が空いた2つのまとまりが、同じ位置・同じ文字


def test_cm_frames_are_left_out_of_the_share():
    on = [line(i) for i in range(16)]
    cm_tail = [(tj.frame_ms(40), tj.frame_ms(59) + 1)]  # 40〜59のコマがCM。16／40 = 40%
    r = run(60, on, cm=cm_tail)
    assert r["metrics"]["cmFrames"] == 20 and r["lines"] == [] and r["metrics"]["dropped"]["alwaysOn"] == 1
    cm_head = [(0, tj.frame_ms(9) + 1)]  # 0〜9のコマがCM（行が出たコマ10個）。6／50 = 12%
    assert texts(run(60, on, cm=cm_head)) == [(1500, "ごはんです")]
    assert tj.cm_frame_set(5, [(4500, 7500)]) == {1}  # 開始は含み、終わりは含まない


def test_time_slot_is_found_and_its_lines_are_dropped():
    slot = (1700, 40, 1880, 100)
    clock = [line(i, t=f"7:{i:02d}", box=slot) for i in range(0, 60, 2)]  # はじめの3分の半分のコマに時刻
    inside = line(5, t="あい", box=(1660, 50, 1720, 90))  # 中心(1690,70)が、高さの25%（15）広げた枠の中
    outside = line(5, t="あい", box=(1650, 50, 1700, 90))  # 中心(1675,70)は外
    far = [line(i) for i in (20, 21)]
    r = run(600, clock + [inside, outside] + far)
    assert r["metrics"]["timeSlots"] == [list(slot)]
    assert r["metrics"]["timeSlotLines"] == 31
    assert texts(r) == [(16500, "あい"), (61500, "ごはんです")]


def test_no_time_slot_when_clock_is_rare():
    slot = (1700, 40, 1880, 100)
    r = run(600, [line(i, t="7:07", box=slot) for i in range(0, 34, 2)])  # 17／60 = 28%
    assert r["metrics"]["timeSlots"] == [] and r["metrics"]["timeSlotLines"] == 0


def test_time_slot_is_only_searched_in_the_first_three_minutes():
    slot = (1700, 40, 1880, 100)
    r = run(600, [line(i, t="7:07", box=slot) for i in range(100, 200)])
    assert r["metrics"]["timeSlots"] == []


def test_time_pattern():
    assert all(tj.TIME_RE.search(t) for t in ("7:07", "12：34", "今 7 : 07 現在"))
    assert not any(tj.TIME_RE.search(t) for t in ("7.07", "第7節", "1:2"))


def test_limits(monkeypatch):
    long = run(60, [line(0, t="あ" * 600), line(1, t="あ" * 600)])
    assert texts(long) == [(1500, "あ" * 500)]
    monkeypatch.setattr(tj, "MAX_LINES", 2)
    boxes = [(200, 100 + 150 * k, 700, 160 + 150 * k) for k in range(4)]
    many = run(60, [line(0, t=f"番組{k}", box=b) for k, b in enumerate(boxes)])
    assert len(many["lines"]) == 2 and many["metrics"]["truncated"] is True and many["metrics"]["kept"] == 2


def test_slot_features_count_other_texts_at_same_height():
    """同じ高さに、3コマ以上離れて別の文字で出たまとまりの数（slot_y）と、左端か中心も合うもの（slot_xy）"""
    L = [dict(line(i, t=t, box=b), bb=tj.bbox(quad(b))) for i, t, b in [
        (0, "あいう", (200, 800, 700, 860)),
        (4, "かきく", (205, 800, 705, 860)),  # 4コマ離れ・別の文字・左端が5画素違い
        (8, "さしす", (600, 802, 900, 862)),  # 高さ±4以内・左端も中心も違う
        (2, "たちつ", (200, 800, 700, 860)),  # 2コマ差：数えない
        (9, "あいう", (200, 800, 700, 860)),  # 同じ文字：数えない
        (12, "なにぬ", (200, 600, 700, 660)),  # 高さが違う
    ]]
    tj.group_lines(L)
    tj.add_slots(L)
    got = {l["i"]: (l["slot_y"], l["slot_xy"]) for l in L}
    assert got[0] == (2, 1)  # 4と8
    assert got[4] == (1, 0)  # 8のみ（0〜9のまとまりは自分と時間が重なり、2のコマは差が2）
    assert got[8] == (2, 0)  # 4と2
    assert got[12] == (0, 0)


def test_parse_request_rejects_bad_shapes():
    ok = dict(line(0))
    assert tj.parse_request({"frames": 1, "lines": [ok]})[0] == 1
    for bad in (
        [],
        {"frames": 1.5, "lines": []},
        {"frames": 1, "lines": [dict(ok, i=1)]},  # 範囲の外
        {"frames": 1, "lines": [dict(ok, q=[[0, 0]])]},
        {"frames": 1, "lines": [dict(ok, ap={})]},
        {"frames": 1, "lines": [dict(ok, s="x")]},
        {"frames": 1, "lines": [dict(ok, s=float("nan"))]},
        {"frames": 1, "lines": [], "cm": [[1]]},
    ):
        with pytest.raises((ValueError, TypeError, AttributeError, KeyError)):
            tj.parse_request(bad)

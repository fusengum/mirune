"""同じ答えの試験の試料（tests/fixtures/telop_labels.jsonl）を作る道具（docs/design/transcript-search.md §8.4）。

調整のときの道具一式（rules3.py、rules3.sha256、labels.jsonl）は、リポジトリの外にある（放送の画面の文字を含むため）。
そこから、文字を長さと数字の数だけに置き換え、番組名を記号にして、試料に書き出す。放送の画面も文字も含まない。

  python make_telop_fixture.py <調整の道具のフォルダ> <出力のjsonl>

1行目は項目の名前（fields）。2行目からは1行に1つの正解（4,711個）の、項目の順の配列：番組の記号 p、ジャンル g、局 st、組 sp（tune／test）、正解 y（T／S／K／O）、
見分けに使う特徴（ap・mo・gm・s）、文字の長さ n・数字の数 nd・数字と単位だけか num、
まとめの特徴（gn・nlines・slot_y・slot_xy・frac・pos_*）、元のrules3.pyが出したテロップらしさ score と
出し続ける表示か always。
"""

from __future__ import annotations

import hashlib
import json
import os
import sys

AP_KEYS = ("h", "con", "emax", "sharp", "tilt", "skew", "tsd", "bsd", "fsd", "sat", "cy")
SIDES = ("m05", "p05", "m3", "p3")
FIELDS = (
    "p g st sp y ap mo gm s n nd num gn nlines slot_y slot_xy frac pos_occ pos_n pos_rep pos_dg score always"
).split()


def main(src: str, out: str) -> None:
    out = os.path.abspath(out)
    sys.path.insert(0, src)
    os.chdir(src)
    want = open("rules3.sha256").read().split()[0]
    got = hashlib.sha256(open("rules3.py", "rb").read()).hexdigest()
    assert got == want, f"rules3.pyが凍らせたものと違う: {got}"
    import rules3  # 取り込んだときに自己チェックが走る

    rows = [json.loads(l) for l in open("labels.jsonl", encoding="utf-8")]
    ids = {k: f"p{n + 1:02d}" for n, k in enumerate(sorted({r["key"] for r in rows}))}
    with open(out, "w", encoding="utf-8") as f:
        f.write(json.dumps(dict(fields=FIELDS, ap=AP_KEYS, sides=SIDES), ensure_ascii=False, separators=(",", ":")) + "\n")
        for r in rows:
            r["t"], r["s"] = r["text"], r["ocr_score"]
            row = [
                ids[r["key"]],
                r["genre"],
                r["station"],
                r["split"],
                r["label"],
                [r["ap"][k] for k in AP_KEYS],
                [(None if r["mo"].get(k) is None else [r["mo"][k]["ncc"], r["mo"][k]["fring"]]) for k in SIDES],
                [r["gm"].get(k) for k in SIDES],
                r["s"],
                len(r["t"]),
                sum(c.isdigit() for c in r["t"]),
                rules3.numeric_only(r["t"]),
                r["gn"],
                r["nlines"],
                r["slot_y"],
                r["slot_xy"],
                r["frac"],
                r["pos_occ"],
                r["pos_n"],
                r["pos_rep"],
                r["pos_dg"],
                rules3.score(r),
                rules3.always_on(r),
            ]
            f.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(f"{len(rows)}行を書いた: {out}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])

"""読み（ひらがな）を作る。標準入力のJSON配列（文字列）を、同じ順のひらがなのJSON配列にして標準出力へ出す。

pykakasiはGPL-3.0なので、サービス本体（server.py）とは別のプロセスとして呼ぶ（THIRD_PARTY.md、
docs/design/transcript-search.md §6の17）。server.pyはこのファイルをimportしない。
"""

import json
import sys

import pykakasi


def main() -> None:
    kks = pykakasi.kakasi()
    texts = json.load(sys.stdin)
    out = ["".join(item["hira"] for item in kks.convert(t)) for t in texts]
    json.dump(out, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()

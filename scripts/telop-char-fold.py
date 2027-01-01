"""テロップの文字の対応表（packages/shared/src/domain/telop-char-fold-table.ts）を作る。

テロップの読み取り（OCR）は、日本の字体のかわりに中国の字体や旧字体で読むことがある（「敗北」→「败北」、「毎週」→「每週」）。
日本の字（cp932で表せる字）でない漢字を、OpenCCの辞書で日本の字体に置き換える表を作る。

使い方（OpenCC 1.4.2で作った）::

    python3 -m venv /tmp/occ && /tmp/occ/bin/pip install opencc==1.4.2
    /tmp/occ/bin/python scripts/telop-char-fold.py > packages/shared/src/domain/telop-char-fold-table.ts
"""

import opencc

S2T = opencc.OpenCC('s2t')
T2JP = opencc.OpenCC('t2jp')
JP2T = opencc.OpenCC('jp2t')

# 常用漢字の字体なので置き換えない
KEEP = set('剝頰塡')

# 辞書にない、OCRの読み誤り。「売」を「壳」、「〒」を「亍」、「・」を「·」（中黒でない点）で読む
EXTRA = {'壳': '売', '亍': '〒', '·': '・'}

RANGES = [(0x3400, 0x4DC0), (0x4E00, 0xA000), (0xF900, 0xFB00)]


def is_japanese(c: str) -> bool:
    try:
        c.encode('cp932')
        return True
    except UnicodeEncodeError:
        return False


def build() -> dict[str, str]:
    pairs: dict[str, str] = {}
    # 新字体→旧字体の表を逆に引く（每→毎）
    for cp in range(0x4E00, 0xA000):
        c = chr(cp)
        if not is_japanese(c):
            continue
        t = JP2T.convert(c)
        if len(t) == 1 and t != c and not is_japanese(t) and t not in KEEP:
            pairs.setdefault(t, c)
    # 簡体字→繁体字→日本の字体（败→敗）
    for lo, hi in RANGES:
        for cp in range(lo, hi):
            c = chr(cp)
            if is_japanese(c) or c in KEEP or c in pairs:
                continue
            r = T2JP.convert(S2T.convert(c))
            if len(r) == 1 and r != c and is_japanese(r):
                pairs[c] = r
    pairs.update(EXTRA)
    assert not set(pairs) & set(pairs.values()), '置き換えた先をさらに置き換えない'
    return pairs


def main() -> None:
    pairs = build()
    keys = sorted(pairs)
    print(
        """/**
 * テロップの文字の対応表。scripts/telop-char-fold.pyで作る（手で書き換えない）。
 *
 * OpenCC（https://github.com/BYVoid/OpenCC、Apache License 2.0）の辞書から作った。
 *
 * @module
 */

/** 置き換える字。`TELOP_CHAR_FOLD_TO`と同じ順 */
export const TELOP_CHAR_FOLD_FROM =
  '%s';

/** 置き換えた先の字。`TELOP_CHAR_FOLD_FROM`と同じ順 */
export const TELOP_CHAR_FOLD_TO =
  '%s';"""
        % (''.join(keys), ''.join(pairs[k] for k in keys))
    )


if __name__ == '__main__':
    main()

"""字幕の字体のTTFをwoff2に包み直す（字の形・並び・表は変えない）。

使い方: python convert.py <入力.ttf> <出力.woff2>
同じ入力と同じ版のfontToolsなら、同じバイト列になる（head.modifiedを更新しない）。
"""

import sys

from fontTools.ttLib import TTFont

font = TTFont(sys.argv[1], recalcTimestamp=False)
font.flavor = "woff2"
font.save(sys.argv[2])

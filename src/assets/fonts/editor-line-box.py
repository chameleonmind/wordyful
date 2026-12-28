"""Builds editor-line-box.ttf. Usage: pip install fonttools && python3 editor-line-box.py

The font has no characters, only a height. `_editor.scss` says what it is for. ASCENT + DESCENT must
equal `--editor-line-height`; the split between them decides how high the caret sits around the text.
"""

from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.ttLib.tables._g_l_y_f import Glyph

UNITS_PER_EM = 1000
ASCENT = 1110
DESCENT = 610

NAME = "Wordyful Line Box"

font = FontBuilder(UNITS_PER_EM, isTTF=True)
font.setupGlyphOrder([".notdef"])
# Mapping a character here would make it invisible in the editor.
font.setupCharacterMap({})
font.setupGlyf({".notdef": Glyph()})
font.setupHorizontalMetrics({".notdef": (0, 0)})
font.setupHorizontalHeader(ascent=ASCENT, descent=-DESCENT, lineGap=0)
font.setupNameTable(
    {
        "familyName": NAME,
        "styleName": "Regular",
        "uniqueFontIdentifier": NAME,
        "fullName": NAME,
        "psName": "WordyfulLineBox-Regular",
        "version": "Version 1.000",
    }
)
# The x-height, cap height and line positions are those of Source Serif 4.
font.setupOS2(
    version=4,
    sTypoAscender=ASCENT,
    sTypoDescender=-DESCENT,
    sTypoLineGap=0,
    usWinAscent=ASCENT,
    usWinDescent=DESCENT,
    fsSelection=0xC0,
    sxHeight=475,
    sCapHeight=670,
    yStrikeoutPosition=285,
    yStrikeoutSize=50,
)
font.setupPost(keepGlyphNames=False, underlinePosition=-50, underlineThickness=50)
font.font["head"].created = font.font["head"].modified = 0
font.save(Path(__file__).with_suffix(".ttf"))

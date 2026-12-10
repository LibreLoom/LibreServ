#!/usr/bin/env python3
"""Split the FreeMono WOFF2 faces into base / symbols / extended tiers.

The regular and oblique faces used to ship their full cmap in one WOFF2
(189 KiB and 145 KiB), and a normal dashboard downloaded all of it for a
handful of Latin glyphs. Split by unicode-range instead so a page only
downloads the tier its text actually uses:

- base: Latin, Latin Extended and common punctuation (the dashboard tier)
- sym:  arrows, math, box drawing and dingbats (U+2190-27FF)
- ext:  every other codepoint in the TTF cmap (scripts, symbols, ...)

No glyph is dropped: the three tiers partition each TTF cmap. The bold
faces keep their earlier single-file Latin subset. The TTF fallbacks in
CSS are unchanged.

Run from the repo root:  python3 sol/perf/subset-fonts.py
Needs fonttools (pyftsubset on PATH). Writes shared/ui/fonts/*.woff2 and
copies them to sol/server/frontend/public/fonts/, then writes the CSS
unicode-range snippet to stdout in the order the app stylesheets declare
the faces (regular tiers, oblique tiers), ready to paste in place of the
two single-face @font-face blocks.
"""

import subprocess
import sys
from pathlib import Path

from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parents[2]
FONT_DIR = ROOT / "shared" / "ui" / "fonts"
SOL_COPY = ROOT / "sol" / "server" / "frontend" / "public" / "fonts"

BASE_RANGES = [(0x20, 0x7F), (0xA0, 0x250), (0x2000, 0x2070), (0x20A0, 0x20D0)]
SYM_RANGES = [(0x2190, 0x2800)]


def in_ranges(cp, ranges):
    return any(lo <= cp < hi for lo, hi in ranges)


def css_ranges(codepoints):
    cps = sorted(codepoints)
    out, start, prev = [], cps[0], cps[0]
    for cp in cps[1:]:
        if cp == prev + 1:
            prev = cp
            continue
        out.append((start, prev))
        start = prev = cp
    out.append((start, prev))
    return ", ".join(
        f"U+{lo:04X}" if lo == hi else f"U+{lo:04X}-{hi:04X}" for lo, hi in out
    )


def face_block(stem, suffix, ranges, style):
    srcs = [
        f"url('/fonts/{stem}{suffix}.woff2') format('woff2')",
        f"url('/fonts/{stem}.ttf') format('truetype')",
    ]
    return (
        "@font-face {\n"
        "  font-family: 'FreeMono';\n"
        f"  font-style: {style};\n"
        "  font-weight: 400;\n"
        "  font-display: swap;\n"
        f"  src: {srcs[0]},\n"
        f"       {srcs[1]};\n"
        f"  unicode-range: {ranges};\n"
        "}\n"
    )


blocks = []
for stem, style in (("FreeMono", "normal"), ("FreeMonoOblique", "italic")):
    cmap = TTFont(str(FONT_DIR / f"{stem}.ttf")).getBestCmap()
    base = {cp for cp in cmap if in_ranges(cp, BASE_RANGES)}
    sym = {cp for cp in cmap if in_ranges(cp, SYM_RANGES)}
    ext = set(cmap) - base - sym
    for suffix, cps in (("", base), ("Sym", sym), ("Ext", ext)):
        if not cps:
            raise SystemExit(f"empty tier: {stem}{suffix} has no glyphs")
        unicodes = css_ranges(cps)
        out = FONT_DIR / f"{stem}{suffix}.woff2"
        result = subprocess.run(
            [
                "pyftsubset",
                str(FONT_DIR / f"{stem}.ttf"),
                f"--unicodes={unicodes}",
                "--flavor=woff2",
                f"--output-file={out}",
            ],
            capture_output=True,
            text=True,
        )
        if result.returncode != 0:
            sys.stderr.write(result.stderr)
            raise SystemExit(f"pyftsubset failed for {out.name}")
        SOL_COPY.mkdir(parents=True, exist_ok=True)
        (SOL_COPY / out.name).write_bytes(out.read_bytes())
        print(f"/* {out.name}: {out.stat().st_size} bytes, {len(cps)} glyphs */", file=sys.stderr)
        blocks.append(face_block(stem, suffix, unicodes, style))
    blocks.append("")

header = (
    "/* Tiered by unicode-range: a page downloads only the tier its\n"
    "   text uses. Regenerate with sol/perf/subset-fonts.py. */\n"
)
sys.stdout.write(header + "\n".join(blocks))

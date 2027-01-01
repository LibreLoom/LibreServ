#!/usr/bin/env python3
"""Rebuild the slide 3 comparison matrix from native OOXML shapes and text.

Reads a .pptx, strips any previous matrix shapes/pictures from slide 3, adds
native text boxes and thin rule shapes inside the black rounded panel, and
writes a new .pptx. No images are added.
"""

from __future__ import annotations

import argparse
import re
import zipfile
from xml.sax.saxutils import escape

# Slide 3's black panel:
#   shape origin x=1647412 y=998454, ext 11869615 x 5597769 (right edge is past
#   the 12192000-wide slide and is clipped there).
# Safe content box kept inside the visible black area and clear of the rounded
# left corners:
X0 = 2_120_000
X1 = 11_840_000
W = X1 - X0
Y0 = 1_300_000
Y_BOTTOM = 6_300_000
H = Y_BOTTOM - Y0

KICKER_H = 200_000
HEADER_H = 470_000
SECTION_H = 300_000
ROW_H = 375_000
FOOTER_H = 355_000

COL1_W = 3_840_000
COL_W = (W - COL1_W) // 3  # 1,960,000

COL_X = [X0 + COL1_W + i * COL_W for i in range(3)]

# Colors
CREAM = "F1EEE5"
INK = "EFEBE2"
LUNA_NOTE = "E5E1D8"
HEAD_WHITE = "E8E5DD"
MUTED = "B9B6AD"
DIM = "8A877F"
FAINT = "77746D"
RULE_STRONG = "3A3834"
RULE_LIGHT = "232220"
CROSS = "D08C7B"
CROSS_NOTE = "D7B4A9"
DISADV_TITLE = "E6C4BA"

FONT_BODY = "Open Sans"
FONT_MONO = "FreeMono"
FONT_SYMBOL = "Segoe UI Symbol"

ADVANTAGES = [
    ("Buy once, no monthly plan",
     ("✓", "$49 once; no monthly fee"),
     ("—", "Free 15 GB; paid from $1.99/mo"),
     ("—", "Free 5 GB; paid from $1.99/mo")),
    ("Your files live on a drive you own",
     ("✓", "Read on any PC; add drives"),
     ("—", "In Google's cloud; buy space"),
     ("—", "In Microsoft's cloud; buy space")),
    ("No online account needed",
     ("✓", "Local login; works at home"),
     ("—", "Google account required"),
     ("—", "Microsoft account required")),
    ("Offsite backup locked with your recovery phrase",
     ("✓", "You hold the phrase"),
     ("—", "Google holds the keys"),
     ("—", "Microsoft holds the keys")),
    ("Open source",
     ("✓", "Anyone can inspect it"),
     ("—", "Closed source"),
     ("—", "Closed source")),
]

DISADVANTAGES = [
    ("Files can be deleted if you're idle or over limit",
     ("—", "A disk in a drawer works"),
     ("✕", "2 years idle, 2 years over limit"),
     ("✕", "2 years idle, 6 months over limit")),
    ("One space limit shared with email and photos",
     ("—", "Only your drive's space"),
     ("✕", "15 GB with Gmail and Photos"),
     ("✕", "5 GB with photos and email")),
    ("An AI assistant you never asked for",
     ("—", "Just files"),
     ("✕", "Gemini, on some paid plans"),
     ("✕", "Copilot, on some Microsoft plans")),
    ("Already installed on devices you own",
     ("—", "Only on a Luna you choose"),
     ("✕", "Many Android phones"),
     ("✕", "Windows 10 and 11")),
]

FOOTNOTE = (
    "US prices (before tax) and policies checked December 2026. Offsite backup row covers personal accounts; "
    "work plans add controls not shown. OneDrive's free 5 GB includes Outlook.com attachments; its 15 GB "
    "mailbox allowance is separate. Gemini in Drive needs a Google AI or Workspace plan; Copilot in OneDrive "
    "needs Microsoft 365 Personal or Family (owner only on Family). Luna's optional offsite backup costs "
    "$8/TB per month (monthly average), with a $3 monthly minimum; extra downloads beyond 3 times stored "
    "data cost $0.01/GB. Local features need no subscription. Sources: Luna docs; Google One and Google Help; "
    "Microsoft 365 docs."
)


class Ids:
    def __init__(self, start: int = 2_000_000_000) -> None:
        self.value = start

    def next(self) -> int:
        self.value += 1
        return self.value


def run_xml(text: str, *, font: str, size: int, color: str, bold: bool = False,
            italic: bool = False, spc: int = 0) -> str:
    attrs = [f'lang="en-US"', f'sz="{size}"']
    if bold:
        attrs.append('b="1"')
    if italic:
        attrs.append('i="1"')
    if spc:
        attrs.append(f'spc="{spc}"')
    return (
        "<a:r><a:rPr " + " ".join(attrs) + ">"
        f'<a:solidFill><a:srgbClr val="{color}"/></a:solidFill>'
        f'<a:latin typeface="{font}"/><a:ea typeface="{font}"/><a:cs typeface="{font}"/>'
        "</a:rPr>"
        f"<a:t>{escape(text)}</a:t></a:r>"
    )


def textbox(ids: Ids, name: str, x: int, y: int, cx: int, cy: int, runs: list[dict],
            *, align: str = "l", anchor: str = "ctr", wrap: str = "none",
            line_pct: int | None = None) -> str:
    sid = ids.next()
    ppr = f'<a:pPr algn="{align}" marL="0" indent="0"><a:buNone/>'
    if line_pct:
        ppr += f'<a:lnSpc><a:spcPct val="{line_pct}"/></a:lnSpc>'
    ppr += "</a:pPr>"
    body = "".join(run_xml(**r) for r in runs)
    return (
        "<p:sp><p:nvSpPr>"
        f'<p:cNvPr id="{sid}" name="{escape(name)}"/>'
        '<p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>'
        '<p:spPr><a:xfrm>'
        f'<a:off x="{x}" y="{y}"/><a:ext cx="{cx}" cy="{cy}"/>'
        '</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
        '<a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>'
        "<p:txBody>"
        f'<a:bodyPr wrap="{wrap}" lIns="0" tIns="0" rIns="0" bIns="0" anchor="{anchor}" '
        'anchorCtr="0" vertOverflow="overflow" horzOverflow="overflow"/>'
        "<a:lstStyle/>"
        f"<a:p>{ppr}{body}<a:endParaRPr lang=\"en-US\"/></a:p>"
        "</p:txBody></p:sp>"
    )


def rule(ids: Ids, name: str, x: int, y_center: int, cx: int, thickness: int, color: str) -> str:
    sid = ids.next()
    y = y_center - thickness // 2
    return (
        "<p:sp><p:nvSpPr>"
        f'<p:cNvPr id="{sid}" name="{escape(name)}"/>'
        "<p:cNvSpPr/><p:nvPr/></p:nvSpPr>"
        "<p:spPr><a:xfrm>"
        f'<a:off x="{x}" y="{y}"/><a:ext cx="{cx}" cy="{thickness}"/>'
        '</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
        f'<a:solidFill><a:srgbClr val="{color}"/></a:solidFill>'
        '<a:ln><a:noFill/></a:ln></p:spPr></p:sp>'
    )


def mark_color(mark: str) -> str:
    if mark == "✓":
        return CREAM
    if mark == "✕":
        return CROSS
    return FAINT


def build_shapes() -> tuple[str, dict]:
    ids = Ids()
    shapes: list[str] = []

    # --- top kicker + legend ------------------------------------------------
    shapes.append(textbox(
        ids, "mx-kicker", X0 + 30_000, Y0, 5_600_000, KICKER_H,
        [dict(text="LUNA VS. GOOGLE DRIVE AND MICROSOFT ONEDRIVE", font=FONT_MONO,
              size=850, color=DIM)],
        anchor="ctr",
    ))
    legend_runs = [
        dict(text="✓ ", font=FONT_SYMBOL, size=900, color=CREAM),
        dict(text="advantage     ", font=FONT_BODY, size=850, color="A29F96"),
        dict(text="✕ ", font=FONT_SYMBOL, size=900, color=CROSS),
        dict(text="disadvantage     ", font=FONT_BODY, size=850, color="A29F96"),
        dict(text="— ", font=FONT_BODY, size=850, color=FAINT),
        dict(text="does not have it", font=FONT_BODY, size=850, color="A29F96"),
    ]
    shapes.append(textbox(
        ids, "mx-legend", 7_500_000, Y0, X1 - 7_500_000, KICKER_H, legend_runs,
        align="r", anchor="ctr",
    ))

    y_header = Y0 + KICKER_H  # 1,500,000
    y_header_rule = y_header + HEADER_H  # 1,970,000

    # --- product headers ----------------------------------------------------
    shapes.append(textbox(
        ids, "mx-header-label", X0 + 30_000, y_header, 2_600_000, HEADER_H - 55_000,
        [dict(text="COMPARISON", font=FONT_MONO, size=800, color=DIM)],
        anchor="b",
    ))
    headers = [
        ("Luna", 2000, CREAM, True),
        ("Google Drive", 1500, HEAD_WHITE, True),
        ("Microsoft OneDrive", 1500, HEAD_WHITE, True),
    ]
    for i, (label, size, color, bold) in enumerate(headers):
        shapes.append(textbox(
            ids, f"mx-product-{i}", COL_X[i] + 20_000, y_header, COL_W - 40_000, HEADER_H - 50_000,
            [dict(text=label, font=FONT_BODY, size=size, color=color, bold=bold)],
            anchor="b",
        ))

    shapes.append(rule(ids, "mx-rule-header", X0, y_header_rule, W, 9525, RULE_STRONG))

    def add_section(y: int, num: str, title: str, title_color: str, note: str) -> None:
        shapes.append(textbox(
            ids, f"mx-section-{num}-title", X0 + 30_000, y, 5_400_000, SECTION_H,
            [
                dict(text=f"{num}  ", font=FONT_MONO, size=850, color="6E6B64"),
                dict(text=title, font=FONT_MONO, size=980, color=title_color),
            ],
            anchor="ctr",
        ))
        shapes.append(textbox(
            ids, f"mx-section-{num}-note", X1 - 5_800_000, y, 5_800_000, SECTION_H,
            [dict(text=note, font=FONT_BODY, size=900, color=DIM, italic=True)],
            align="r", anchor="ctr",
        ))
        shapes.append(rule(ids, f"mx-rule-section-{num}-bottom", X0, y + SECTION_H, W, 9525, RULE_STRONG))

    def add_rows(rows: list[tuple], y_start: int, section: str, disadvantages: bool) -> int:
        y = y_start
        for idx, (label, luna, gd, od) in enumerate(rows, start=1):
            shapes.append(textbox(
                ids, f"mx-{section}-{idx}-label", X0 + 30_000, y, COL1_W - 60_000, ROW_H,
                [dict(text=label, font=FONT_BODY, size=1100, color=INK)],
                anchor="ctr",
            ))
            cells = [luna, gd, od]
            for j, (mark, note) in enumerate(cells):
                x = COL_X[j]
                shapes.append(textbox(
                    ids, f"mx-{section}-{idx}-mark-{j}", x + 20_000, y, 150_000, ROW_H,
                    [dict(text=mark, font=FONT_SYMBOL, size=1000, color=mark_color(mark))],
                    anchor="ctr",
                ))
                if j == 0:
                    note_color = LUNA_NOTE
                elif disadvantages:
                    note_color = CROSS_NOTE
                else:
                    note_color = MUTED
                shapes.append(textbox(
                    ids, f"mx-{section}-{idx}-note-{j}", x + 175_000, y, COL_W - 205_000, ROW_H,
                    [dict(text=note, font=FONT_BODY, size=850, color=note_color)],
                    anchor="ctr",
                ))
            # hairline under every row except the last one in this section
            if idx < len(rows):
                shapes.append(rule(ids, f"mx-rule-{section}-{idx}", X0, y + ROW_H, W, 6350, RULE_LIGHT))
            y += ROW_H
        return y

    # --- section 01: advantages --------------------------------------------
    y_sec1 = y_header_rule
    add_section(y_sec1, "01", "ADVANTAGES", CREAM, "What Luna gives you that they don't.")
    y_rows1 = y_sec1 + SECTION_H  # 2,270,000
    y_sec2 = add_rows(ADVANTAGES, y_rows1, "adv", disadvantages=False)  # 4,145,000

    # --- section 02: disadvantages -----------------------------------------
    add_section(y_sec2, "02", "DISADVANTAGES", DISADV_TITLE, "What comes with Google Drive and OneDrive.")
    y_rows2 = y_sec2 + SECTION_H  # 4,445,000
    y_footer = add_rows(DISADVANTAGES, y_rows2, "dis", disadvantages=True)  # 5,945,000

    # strong rule above the footnote
    shapes.append(rule(ids, "mx-rule-footer", X0, y_footer, W, 9525, RULE_STRONG))

    # --- footnote -----------------------------------------------------------
    shapes.append(textbox(
        ids, "mx-footnote", X0 + 30_000, y_footer + 38_000, W - 60_000, FOOTER_H - 50_000,
        [dict(text=FOOTNOTE, font=FONT_BODY, size=680, color="7A776F")],
        anchor="t", wrap="square", line_pct=108_000,
    ))

    bounds = {
        "left": X0, "top": Y0, "right": X1, "bottom": y_footer + FOOTER_H,
        "rules": 0, "shapes": len(shapes),
    }
    return "".join(shapes), bounds


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("dst")
    args = ap.parse_args()

    shapes, bounds = build_shapes()
    with zipfile.ZipFile(args.src) as zin:
        slide3 = zin.read("ppt/slides/slide3.xml").decode("utf-8")
        rels = zin.read("ppt/slides/_rels/slide3.xml.rels").decode("utf-8")

        # Remove any previous picture / generated matrix elements.
        slide3 = re.sub(r"<p:pic>.*?</p:pic>", "", slide3, flags=re.S)
        slide3 = re.sub(r'<p:sp><p:nvSpPr><p:cNvPr id="\d+" name="mx-[^"]*"/>.*?</p:sp>', "", slide3, flags=re.S)
        rels = re.sub(r'<Relationship Id="rId3"[^>]*/>', "", rels)
        if "Id=\"rId3\"" in slide3:
            raise SystemExit("slide3 still references rId3 after stripping the picture")

        if "</p:spTree>" not in slide3:
            raise SystemExit("slide3 has no spTree close before drawing")
        slide3 = slide3.replace("</p:spTree>", shapes + "</p:spTree>", 1)

        # Confirm panel geometry we designed around is still present.
        if 'x="1647412" y="998454"' not in slide3 or 'cx="11869615" cy="5597769"' not in slide3:
            raise SystemExit("slide 3 black panel geometry changed; update the layout")

        with zipfile.ZipFile(args.dst, "w", zipfile.ZIP_DEFLATED) as zout:
            for item in zin.infolist():
                if item.filename == "ppt/slides/slide3.xml":
                    zout.writestr(item, slide3)
                elif item.filename == "ppt/slides/_rels/slide3.xml.rels":
                    zout.writestr(item, rels)
                elif item.filename == "ppt/media/slide3-matrix.png":
                    continue
                else:
                    zout.writestr(item, zin.read(item.filename))

    print(f"wrote {args.dst}; {bounds['shapes']} native shapes; content bounds "
          f"({bounds['left']}, {bounds['top']}) to ({bounds['right']}, {bounds['bottom']}) EMU")


if __name__ == "__main__":
    main()

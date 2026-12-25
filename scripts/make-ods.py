#!/usr/bin/env python3
"""World の共有フォルダーに置く表計算ファイル（.ods）を、LibreOffice 無しで作る。
使い方: python scripts/make-ods.py <出力の .ods>
ODS は zip（mimetype を先頭・無圧縮で入れる）。式には計算済みの値も書く（開く前から値が見える）。
"""
import sys
import zipfile
from xml.sax.saxutils import escape

ROWS = [
    # 品名, 数量, 単価
    ("ノートPC用スタンド", 4, 3200),
    ("モニターアーム", 2, 4800),
    ("ワイヤレスマウス", 6, 1980),
    ("USBハブ", 3, 2480),
    ("ケーブルボックス", 5, 1500),
]


def text_cell(s):
    return f'<table:table-cell office:value-type="string" calcext:value-type="string"><text:p>{escape(s)}</text:p></table:table-cell>'


def num_cell(v, formula=None):
    f = f' table:formula="{escape(formula)}"' if formula else ""
    return f'<table:table-cell office:value-type="float" office:value="{v}" calcext:value-type="float"{f}><text:p>{v}</text:p></table:table-cell>'


def build_content():
    rows = ['<table:table-row>' + "".join(text_cell(h) for h in ("品名", "数量", "単価（円）", "金額（円）")) + "</table:table-row>"]
    total = 0
    for i, (name, qty, price) in enumerate(ROWS, start=2):
        amount = qty * price
        total += amount
        rows.append(
            "<table:table-row>"
            + text_cell(name)
            + num_cell(qty)
            + num_cell(price)
            + num_cell(amount, f"=B{i}*C{i}")  # 「of:=[.B2]*[.C2]」の書き方だと LibreOffice が Err:510 にする
            + "</table:table-row>"
        )
    last = len(ROWS) + 1
    rows.append(
        "<table:table-row>"
        + text_cell("合計")
        + '<table:table-cell/><table:table-cell/>'
        + num_cell(total, f"=SUM(D2:D{last})")
        + "</table:table-row>"
    )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" '
        'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" '
        'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" '
        'xmlns:calcext="urn:org:documentfoundation:names:experimental:calc:xmlns:calcext:1.0" office:version="1.3">'
        "<office:body><office:spreadsheet>"
        '<table:table table:name="備品">'
        '<table:table-column table:number-columns-repeated="4"/>'
        + "".join(rows)
        + "</table:table></office:spreadsheet></office:body></office:document-content>"
    )


MANIFEST = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">'
    '<manifest:file-entry manifest:full-path="/" manifest:version="1.3" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/>'
    '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>'
    "</manifest:manifest>"
)


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    out = sys.argv[1]
    with zipfile.ZipFile(out, "w") as z:
        z.writestr(zipfile.ZipInfo("mimetype", date_time=(2026, 1, 1, 0, 0, 0)), "application/vnd.oasis.opendocument.spreadsheet", compress_type=zipfile.ZIP_STORED)
        z.writestr(zipfile.ZipInfo("META-INF/manifest.xml", date_time=(2026, 1, 1, 0, 0, 0)), MANIFEST, compress_type=zipfile.ZIP_DEFLATED)
        z.writestr(zipfile.ZipInfo("content.xml", date_time=(2026, 1, 1, 0, 0, 0)), build_content(), compress_type=zipfile.ZIP_DEFLATED)
    print("wrote", out)
    return 0


if __name__ == "__main__":
    sys.exit(main())

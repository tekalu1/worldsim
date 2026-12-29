// 試験で使う Word・Excel・PDF・画像を、その場で組み立てる。
import zlib from "node:zlib";

/** zip。size を渡すと、書いてある大きさだけを偽る。 */
export function zip(files: Record<string, string | Buffer>, o: { size?: number; flags?: number } = {}): Buffer {
  const heads: Buffer[] = [], dirs: Buffer[] = [];
  let at = 0;
  for (const [name, body] of Object.entries(files)) {
    const raw = Buffer.from(body as string), packed = zlib.deflateRawSync(raw), title = Buffer.from(name), common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(o.flags ?? 0x800, 2);
    common.writeUInt16LE(8, 4);
    common.writeUInt32LE(zlib.crc32(raw), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(o.size ?? raw.length, 18);
    common.writeUInt16LE(title.length, 22);
    const dir = Buffer.alloc(14);
    dir.writeUInt32LE(at, 10);
    heads.push(Buffer.from([0x50, 0x4b, 3, 4]), common, title, packed);
    dirs.push(Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), common, dir, title);
    at += 30 + title.length + packed.length;
  }
  const dir = Buffer.concat(dirs), end = Buffer.alloc(18), n = Object.keys(files).length;
  end.writeUInt16LE(n, 4);
  end.writeUInt16LE(n, 6);
  end.writeUInt32LE(dir.length, 8);
  end.writeUInt32LE(at, 12);
  return Buffer.concat([...heads, dir, Buffer.from([0x50, 0x4b, 5, 6]), end]);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships", PKG = "http://schemas.openxmlformats.org/package/2006";
const rels = (xs: [id: string, type: string, target: string, external?: boolean][]) => `<Relationships xmlns="${PKG}/relationships">${xs.map(([id, type, target, out]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${esc(target)}"${out ? ' TargetMode="External"' : ""}/>`).join("")}</Relationships>`;

/** Word の段落。style は見出しの深さ。 */
export const para = (text: string, style?: number) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`;
/** Word の表。セルは [文字, まとめる列の数, 縦の結合]。 */
export const table = (rows: (string | [string, number, ("restart" | "continue")?])[][]) => `<w:tbl><w:tblPr/><w:tblGrid/>${rows.map((r) => `<w:tr>${r.map((c) => (typeof c === "string" ? [c, 1] as const : c)).map(([t, wide, tall]) => `<w:tc><w:tcPr>${wide > 1 ? `<w:gridSpan w:val="${wide}"/>` : ""}${tall ? `<w:vMerge w:val="${tall}"/>` : ""}</w:tcPr>${para(t)}</w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;
export const docx = (body: string, extra: { rels?: Parameters<typeof rels>[0]; head?: string; files?: Record<string, string | Buffer> } = {}) => zip({
  "[Content_Types].xml": `<Types xmlns="${PKG}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
  "_rels/.rels": rels([["rId1", "officeDocument", "word/document.xml"]]),
  "word/_rels/document.xml.rels": rels([["rId1", "styles", "styles.xml"], ...(extra.rels ?? [])]),
  "word/styles.xml": `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${[1, 2, 3].map((n) => `<w:style w:type="paragraph" w:styleId="${n}"><w:name w:val="heading ${n}"/></w:style>`).join("")}</w:styles>`,
  "word/document.xml": `${extra.head ?? ""}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${REL}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${body}</w:body></w:document>`,
  ...extra.files,
});

export interface SheetIn { name: string; /** セルの場所 → XML の属性と中身（`t="s"><v>0</v>` など）か、ただの文字・数。 */ cells: Record<string, string | number | { xml: string }>; merges?: string[]; state?: string }
/** formats は、セルの s（1 から）で使う書式。 */
export const xlsx = (sheets: SheetIn[], o: { formats?: (string | number)[]; strings?: string[]; date1904?: boolean; files?: Record<string, string> } = {}) => zip({
  "[Content_Types].xml": `<Types xmlns="${PKG}/content-types"/>`,
  "_rels/.rels": rels([["rId1", "officeDocument", "xl/workbook.xml"]]),
  "xl/workbook.xml": `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}">${o.date1904 ? '<workbookPr date1904="1"/>' : ""}<sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ""} r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": rels(sheets.map((_, i) => [`rId${i + 1}`, "worksheet", `worksheets/sheet${i + 1}.xml`])),
  "xl/styles.xml": `<styleSheet><numFmts>${(o.formats ?? []).flatMap((f, i) => (typeof f === "string" ? [`<numFmt numFmtId="${200 + i}" formatCode="${esc(f)}"/>`] : [])).join("")}</numFmts><cellXfs><xf numFmtId="0"/>${(o.formats ?? []).map((f, i) => `<xf numFmtId="${typeof f === "string" ? 200 + i : f}"/>`).join("")}</cellXfs></styleSheet>`,
  "xl/sharedStrings.xml": `<sst>${(o.strings ?? []).map((s) => `<si>${s}</si>`).join("")}</sst>`,
  ...Object.fromEntries(sheets.map((s, i) => {
    const rows = new Map<number, string[]>();
    for (const [ref, v] of Object.entries(s.cells)) {
      const r = Number(/\d+/.exec(ref)![0]);
      rows.set(r, [...(rows.get(r) ?? []), typeof v === "object" ? `<c r="${ref}" ${v.xml}</c>` : typeof v === "number" ? `<c r="${ref}"><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`]);
    }
    return [`xl/worksheets/sheet${i + 1}.xml`, `<worksheet><sheetData>${[...rows].map(([r, cs]) => `<row r="${r}">${cs.join("")}</row>`).join("")}</sheetData>${s.merges?.length ? `<mergeCells>${s.merges.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>` : ""}</worksheet>`];
  })),
  ...o.files,
});

/** PDF。字は埋め込まず、文字の表（CMap）だけで読ませる。items は [x, y, 文字]。extra は、ページの中に足す命令と、ページの辞書に足す物。 */
export function pdf(pages: { items?: [number, number, string][]; ops?: string; dict?: string; image?: Buffer }[], o: { catalog?: string } = {}): Buffer {
  const objs: (string | Buffer)[] = [], add = (s: string | Buffer) => objs.push(s);
  const stream = (dict: string, body: Buffer) => Buffer.concat([Buffer.from(`<<${dict}/Length ${body.length}>>stream\n`), body, Buffer.from("\nendstream")]);
  add(`<</Type/Catalog/Pages 2 0 R${o.catalog ?? ""}>>`);
  add("");
  add("<</Type/Font/Subtype/Type0/BaseFont/HeiseiKakuGo-W5/Encoding/UniJIS-UTF16-H/DescendantFonts[4 0 R]>>");
  add("<</Type/Font/Subtype/CIDFontType0/BaseFont/HeiseiKakuGo-W5/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 4>>/DW 1000/FontDescriptor 5 0 R>>");
  add("<</Type/FontDescriptor/FontName/HeiseiKakuGo-W5/Flags 4/FontBBox[0 -200 1000 900]/ItalicAngle 0/Ascent 880/Descent -120/CapHeight 700/StemV 80>>");
  const kids: number[] = [];
  for (const p of pages) {
    const hex = (s: string) => Buffer.from(s, "utf16le").swap16().toString("hex");
    const ops = [...(p.items ?? []).map(([x, y, s]) => `BT /F1 10 Tf 1 0 0 1 ${x} ${y} Tm <${hex(s)}> Tj ET`), p.ops ?? "", p.image ? "q 595 0 0 842 0 0 cm /Im1 Do Q" : ""].join("\n");
    const image = p.image ? add(stream("/Type/XObject/Subtype/Image/Width 1000/Height 1000/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode", p.image)) : 0;
    const body = add(stream("", Buffer.from(ops)));
    kids.push(add(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents ${body} 0 R/Resources<</Font<</F1 3 0 R>>${image ? `/XObject<</Im1 ${image} 0 R>>` : ""}>>${p.dict ?? ""}>>`));
  }
  objs[1] = `<</Type/Pages/Kids[${kids.map((k) => `${k} 0 R`).join(" ")}]/Count ${kids.length}>>`;
  const out: Buffer[] = [Buffer.from("%PDF-1.7\n")], at: number[] = [];
  let n = out[0].length;
  objs.forEach((x, i) => {
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), Buffer.from(x as string), Buffer.from("\nendobj\n")]);
    at.push(n);
    n += b.length;
    out.push(b);
  });
  out.push(Buffer.from(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((a) => `${String(a).padStart(10, "0")} 00000 n \n`).join("")}trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${n}\n%%EOF\n`));
  return Buffer.concat(out);
}

/** 白い PNG。 */
export function png(width: number, height: number): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const b = Buffer.concat([Buffer.from(type), body]), size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    crc.writeUInt32BE(zlib.crc32(b));
    return Buffer.concat([size, b, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  const rows = width * height > 1e7 ? Buffer.alloc(10) : Buffer.alloc((width + 1) * height, 255).map((x, i) => (i % (width + 1) ? x : 0));
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

// Excel（.xlsx）。値は、セルの書式を通して、人が見たとおりの文字にする。場所は、シートとセル。
import { format } from "numfmt";
import { broken, tooBig, type Part } from "./part.ts";
import { fillMerged, flat, rowsOf, withHeads, type Merge } from "./table.ts";
import { walk } from "./xml.ts";
import { openZip } from "./zip.ts";

const MAX_CELLS = 2_000_000;

/** 番号だけで決まる書式。日本語の Excel の見え方。 */
const BUILT_IN: Record<number, string> = {
  1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 5: "¥#,##0;¥-#,##0", 6: "¥#,##0;¥-#,##0", 7: "¥#,##0.00;¥-#,##0.00", 8: "¥#,##0.00;¥-#,##0.00",
  9: "0%", 10: "0.00%", 11: "0.00E+00", 12: "# ?/?", 13: "# ??/??", 14: "yyyy/m/d", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss", 22: "yyyy/m/d h:mm",
  27: "[$-411]ge.m.d", 28: '[$-411]ggge"年"m"月"d"日"', 29: '[$-411]ggge"年"m"月"d"日"', 30: "m/d/yy", 31: 'yyyy"年"m"月"d"日"', 32: 'h"時"mm"分"', 33: 'h"時"mm"分"ss"秒"', 34: 'yyyy"年"m"月"', 35: 'm"月"d"日"', 36: "[$-411]ge.m.d",
  37: "#,##0;-#,##0", 38: "#,##0;-#,##0", 39: "#,##0.00;-#,##0.00", 40: "#,##0.00;-#,##0.00", 41: "#,##0;-#,##0;-", 42: "¥#,##0;-¥#,##0;¥-", 43: "#,##0.00;-#,##0.00;-", 44: "¥#,##0.00;-¥#,##0.00;¥-", 45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss.0", 48: "##0.0E+0", 49: "@",
  50: "[$-411]ge.m.d", 51: '[$-411]ggge"年"m"月"d"日"', 52: 'yyyy"年"m"月"', 53: 'm"月"d"日"', 54: '[$-411]ggge"年"m"月"d"日"', 55: 'yyyy"年"m"月"', 56: 'm"月"d"日"', 57: "[$-411]ge.m.d", 58: '[$-411]ggge"年"m"月"d"日"',
};

const ERA = new Intl.DateTimeFormat("ja-JP-u-ca-japanese", { era: "long", year: "numeric", timeZone: "UTC" }), ROMAN = new Intl.DateTimeFormat("en-u-ca-japanese", { era: "narrow", year: "numeric", timeZone: "UTC" });

/** 書式の部品（numfmt）は元号を出せないので、g と e を、その日の元号と年の文字に替えておく。 */
function withEra(code: string, serial: number): string {
  if (!/^(?:"[^"]*"|\\.|[^"\\])*g/i.test(code.replace(/\[[^\]]*\]|General/gi, "")) && !/\[\$-(?:411|ja)/i.test(code)) return code;
  const day = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000), of = (f: Intl.DateTimeFormat, type: string) => f.formatToParts(day).find((p) => p.type === type)?.value ?? "";
  const era = of(ERA, "era"), year = of(ERA, "year").replace("元", "1");
  return code.replace(/"[^"]*"|\\.|\[[^\]]*\]|General|g+|e+(?![+-])/gi, (t) => (/^g+$/i.test(t) ? `"${t.length === 1 ? of(ROMAN, "era") : t.length === 2 ? era[0] : era}"` : /^e+$/i.test(t) ? `"${t.length > 1 ? year.padStart(2, "0") : year}"` : t));
}

function shown(value: number | string, code: string): string {
  try {
    if (typeof value === "string") return code.includes("@") ? format(code, value, { throws: true }) : value;
    return format(withEra(code, value), value, { locale: "ja-JP", throws: true });
  } catch {
    return String(value);
  }
}

const letters = (i: number): string => (i < 26 ? "" : letters(Math.floor(i / 26) - 1)) + String.fromCharCode(65 + (i % 26));
function cellAt(ref: string): [number, number] {
  const [, c, r] = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/.exec(ref) ?? [];
  if (!c) throw broken();
  return [Number(r) - 1, [...c].reduce((n, x) => n * 26 + x.charCodeAt(0) - 64, 0) - 1];
}

/** 文字の並び。ふりがな（rPh）は、画面に出ないので外す。 */
function stringsOf(xml: string): string[] {
  const out: string[] = [];
  let on = false, ruby = false, s = "";
  walk(xml, ({ name, close }) => {
    if (name === "t") on = !close;
    else if (name === "rPh") ruby = !close;
    else if (name === "si") {
      if (close) out.push(s);
      s = "";
    }
  }, (t) => {
    if (on && !ruby) s += t;
  });
  return out;
}

/** セルの見た目の番号 → 書式。 */
function formatsOf(xml: string): string[] {
  const own = new Map<number, string>(), out: string[] = [];
  let cells = false;
  walk(xml, ({ name, attrs, close }) => {
    if (name === "cellXfs") cells = !close;
    else if (name === "numFmt" && !close && attrs.formatCode !== undefined) own.set(Number(attrs.numFmtId), attrs.formatCode);
    else if (name === "xf" && cells && !close) out.push(own.get(Number(attrs.numFmtId)) ?? BUILT_IN[Number(attrs.numFmtId)] ?? "General");
  });
  return out;
}

export async function read(bytes: Buffer): Promise<Part[]> {
  const zip = openZip(bytes, "xl/"), xml = (name: string) => zip.get(name)?.().toString("utf8") ?? "";
  const targets = new Map<string, string>(), sheets: { name: string; file: string; hidden: boolean }[] = [];
  walk(xml("xl/_rels/workbook.xml.rels"), ({ attrs }) => {
    if (attrs.Id) targets.set(attrs.Id, attrs.Target.startsWith("/") ? attrs.Target.slice(1) : `xl/${attrs.Target}`);
  });
  let base = 0;
  walk(xml("xl/workbook.xml"), ({ name, attrs, close }) => {
    if (close) return;
    if (name === "workbookPr" && /^(?:1|true)$/.test(attrs.date1904 ?? "")) base = 1462;
    const id = Object.entries(attrs).find(([k]) => /:id$/.test(k))?.[1];
    if (name === "sheet" && id) sheets.push({ name: attrs.name, file: targets.get(id) ?? "", hidden: /hidden/i.test(attrs.state ?? "") });
  });
  if (!sheets.length) throw broken();
  const strings = stringsOf(xml("xl/sharedStrings.xml")), formats = formatsOf(xml("xl/styles.xml")), parts: Part[] = [];
  let count = 0;
  for (const { name: sheet, file } of sheets.filter((s) => !s.hidden && !/chartsheets|dialogsheets|macrosheets/.test(s.file))) {
    const source = xml(file);
    if (!source) throw broken();
    const grid: string[][] = [], merges: Merge[] = [];
    let r = -1, c = -1, cell: { t: string; s: string; v?: string; f?: string; is: string } | undefined, on = "", ruby = false;
    walk(source, ({ name, attrs, close }) => {
      if (name === "row" && !close) {
        r = attrs.r ? Number(attrs.r) - 1 : r + 1;
        c = -1;
      } else if (name === "c" && !close) {
        if (attrs.r) [r, c] = cellAt(attrs.r);
        else c++;
        cell = { t: attrs.t ?? "n", s: attrs.s ?? "0", is: "" };
      } else if (name === "rPh") ruby = !close;
      else if (name === "v" || name === "f" || name === "t") {
        on = close ? "" : name;
        if (cell && !close && name === "v") cell.v = "";
        if (cell && !close && name === "f") cell.f = "";
      } else if (name === "mergeCell" && !close && attrs.ref) {
        const [a, b = a] = attrs.ref.split(":");
        merges.push([...cellAt(a), ...cellAt(b)]);
      } else if (name === "c" && cell) {
        const { t, s, v, f, is } = cell, code = formats[Number(s)] ?? "General";
        const value = t === "s" ? strings[Number(v)] ?? "" : t === "inlineStr" ? is : v ?? "";
        const text = t === "b" ? (v === "1" ? "TRUE" : "FALSE") : t === "e" ? value : t === "n" && value.trim() !== "" && Number.isFinite(Number(value)) ? shown(Number(value) + (base && /[ymdge]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|General/gi, "")) ? base : 0), code)
          : t === "d" ? value.replace("T", " ").replace(/ 00:00(?::00)?(?:\.0+)?Z?$/, "").replace(/-/g, "/") : shown(value.replace(/_x([\dA-F]{4})_/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))), code);
        // 計算した結果がファイルに無い式は、空に見せず、式を出す
        const seen = flat(text) || (f && v === undefined ? `=${f}` : "");
        cell = undefined;
        if (!seen) return;
        if (++count > MAX_CELLS) throw tooBig(`値のあるセルが ${MAX_CELLS.toLocaleString("en")} を超える`);
        (grid[r] ??= [])[c] = seen;
      }
    }, (s) => {
      if (!cell || !on || ruby) return;
      if (on === "t") cell.is += s;
      else cell[on as "v" | "f"] += s;
    });
    const at = `シート「${sheet}」`;
    fillMerged(grid, merges);
    const rows = withHeads(rowsOf(grid, (row, column) => `${letters(column)}${row + 1}`));
    if (!rows.length) continue;
    parts.push({ text: `${parts.length ? "\n" : ""}# ${sheet}\n\n`, at });
    for (const row of rows) {
      if (!row) parts.at(-1)!.text += "\n";
      else if (row.cells.length === 1) parts.push({ text: `${row.cells[0].text}\n`, at: `${at} ${row.cells[0].of}` });
      else row.cells.forEach((x, i) => parts.push({ text: `| ${x.text} ${i === row.cells.length - 1 ? "|\n" : ""}`, at: `${at} ${x.of}` }));
    }
  }
  const hidden = sheets.filter((s) => s.hidden).map((s) => s.name);
  if (hidden.length && parts.length) parts.push({ text: `\n（表示していないシートは読んでいない: ${hidden.join("、")}）\n`, at: "ブックの終わり" });
  return parts;
}

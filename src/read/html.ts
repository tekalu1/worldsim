// HTML を文字にする。Word（mammoth が HTML にした物）と HTML のメールが通る。表示も実行もせず、中の文字だけを取る。
import { fillMerged, flat, type Merge } from "./table.ts";

export type Block = { text: string; level?: number; quote: number } | { rows: (string | undefined)[][]; quote: number };

const NAMED: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", copy: "©", reg: "®", yen: "¥", middot: "·", bull: "•", hellip: "…", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", times: "×", laquo: "«", raquo: "»", ensp: " ", emsp: " ", thinsp: " ", zwnj: "", zwj: "", shy: "" };
const unescape = (s: string) => s.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|([a-z]+\d?));/gi, (all, hex, dec, name) => {
  if (name) return NAMED[name] ?? NAMED[name.toLowerCase()] ?? all;
  const n = hex ? parseInt(hex, 16) : Number(dec);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
});
const attr = (attrs: string, name: string) => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(attrs);
  return m ? unescape(m[1] ?? m[2] ?? m[3]) : undefined;
};
const span = (attrs: string, name: string) => Math.max(1, Math.min(1000, Number(attr(attrs, name)) || 1));

const SILENT = new Set(["script", "style", "head", "template", "title", "svg"]);
const BREAKS = new Set("p div section article header footer address pre figure figcaption center form fieldset dl dt dd hr ul ol li blockquote h1 h2 h3 h4 h5 h6 body html".split(" "));
const TAGS = /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<(\/?)([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|[^<]+|</gi;

/** 広がりの付いたセルの行を、縦横のそろった升目にする。 */
function gridOf(rows: { text: string; tall: number; wide: number }[][]): (string | undefined)[][] {
  const grid: (string | undefined)[][] = rows.map(() => []), taken = rows.map(() => new Set<number>()), merges: Merge[] = [];
  rows.forEach((row, r) => {
    let c = 0;
    for (const { text, tall, wide } of row) {
      while (taken[r].has(c)) c++;
      grid[r][c] = text;
      for (let i = r; i < Math.min(r + tall, rows.length); i++) for (let k = 0; k < wide; k++) taken[i].add(c + k);
      if (tall > 1 || wide > 1) merges.push([r, c, r + tall - 1, c + wide - 1]);
      c += wide;
    }
  });
  fillMerged(grid, merges);
  return grid;
}

/** 段落・見出し・箇条書きの項目・表の並びにする。 */
export function htmlBlocks(html: string): Block[] {
  interface Table { up: Table | null; back: Block[]; rows: { tall: number; wide: number; blocks: Block[] }[][] }
  const done: Block[] = [], lists: { n: number | null }[] = [];
  let out = done, text = "", level = 0, quote = 0, mark = "", table: Table | null = null, silent: string | null = null;
  const flush = () => {
    // 半角の空白と改行は 1 つにまとめる。<br> は \x01 で持っている
    const t = text.replace(/[ \t\r\n\f]+/g, " ").replace(/ ?\x01 ?/g, "\n").trim();
    text = "";
    if (!t) return;
    out.push(level ? { text: `${"#".repeat(level)} ${flat(t)}`, level, quote } : { text: mark + t, quote });
    mark = "";
  };
  const closeTable = (t: Table) => {
    flush();
    out = t.back;
    table = t.up;
    const rows = t.rows.filter((r) => r.length);
    // 見た目をそろえるための表は、中身をそのまま並べる
    if (rows.every((r) => r.length < 2) || rows.some((r) => r.some((c) => c.blocks.some((b) => "rows" in b)))) for (const c of rows.flat()) out.push(...c.blocks);
    else out.push({ rows: gridOf(rows.map((r) => r.map((c) => ({ ...c, text: flat(c.blocks.map((b) => ("rows" in b ? "" : b.text)).join(" ")) })))), quote });
  };
  for (const [all, slash, tag, attrs] of html.matchAll(TAGS)) {
    if (all.startsWith("<!")) continue;
    if (!tag) {
      if (!silent) text += unescape(all.replace(/\x01/g, ""));
      continue;
    }
    const name = tag.toLowerCase(), close = slash === "/";
    if (silent) {
      if (close && name === silent) silent = null;
    } else if (SILENT.has(name)) {
      if (!close && !attrs.endsWith("/")) silent = name;
    } else if (name === "br") text += "\x01";
    else if (name === "img") {
      const alt = attr(attrs, "alt")?.trim();
      if (alt) text += `［画像: ${flat(alt)}］`;
    } else if (name === "table") {
      if (!close) {
        flush();
        table = { up: table, back: out, rows: [] };
        out = [];
      } else if (table) closeTable(table);
    } else if (table && name === "tr") {
      flush();
      if (!close) (table as Table).rows.push([]);
    } else if (table && (name === "td" || name === "th")) {
      flush();
      if (close) continue;
      const { rows } = table as Table, blocks: Block[] = [];
      if (!rows.length) rows.push([]);
      rows.at(-1)!.push({ tall: span(attrs, "rowspan"), wide: span(attrs, "colspan"), blocks });
      out = blocks;
    } else if (BREAKS.has(name)) {
      flush();
      if (/^h[1-6]$/.test(name)) level = close ? 0 : Number(name[1]);
      else if (name === "blockquote") quote = Math.max(0, quote + (close ? -1 : 1));
      else if (name === "ul" || name === "ol") {
        if (close) lists.pop();
        else lists.push({ n: name === "ol" ? 0 : null });
      } else if (name === "li") {
        const l = lists.at(-1);
        mark = close ? "" : `${"  ".repeat(Math.max(0, lists.length - 1))}${l?.n != null ? `${++l.n}.` : "-"} `;
      }
    }
  }
  while (table) closeTable(table);
  flush();
  return done;
}

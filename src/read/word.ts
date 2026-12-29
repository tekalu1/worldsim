// Word（.docx）。mammoth で HTML にして、共通の読み方を通す。場所は、見出しと、その中の段落・表の行。
import mammoth from "mammoth";
import { htmlBlocks } from "./html.ts";
import { writeNumbers } from "./numbering.ts";
import { broken, type Part } from "./part.ts";
import { lineOf, rowsOf, withHeads } from "./table.ts";
import { openZip, packZip } from "./zip.ts";

const TITLES = ["p[style-name='Title'] => h1:fresh", "p[style-name='Subtitle'] => h2:fresh"];

export async function read(bytes: Buffer): Promise<Part[]> {
  const zip = openZip(bytes, "word/"), files = new Map([...zip].filter(([name]) => /\.(?:xml|rels)$/i.test(name)).map(([name, open]) => [name, open()]));
  const text = (name: string) => files.get(name)?.toString("utf8") ?? "", main = "word/document.xml", numbers = "word/numbering.xml";
  if (files.has(main) && files.has(numbers)) {
    const w = writeNumbers(text(main), text(numbers), text("word/styles.xml"));
    files.set(main, Buffer.from(w.document)).set(numbers, Buffer.from(w.numbering));
  }
  // 画像の中身は読まない。外のファイルは、部品の既定で取りに行かない。代わりの文があれば、それだけ残す
  const { value } = await mammoth.convertToHtml({ buffer: packZip(files) }, { styleMap: TITLES, convertImage: mammoth.images.imgElement(async () => ({ src: "" })) }).catch(() => {
    throw broken();
  });
  const parts: Part[] = [];
  let heading = "", para = 0, tables = 0;
  for (const b of htmlBlocks(value)) {
    const gap = parts.length ? "\n" : "";
    if ("rows" in b) {
      tables++;
      if (gap) parts.at(-1)!.text += gap;
      withHeads(rowsOf(b.rows, (r) => r + 1)).forEach((r) => {
        if (!r) parts.at(-1)!.text += "\n";
        else parts.push({ text: `${lineOf(r.cells.map((c) => c.text))}\n`, at: `${heading}表 ${tables} の ${r.cells[0].of} 行目` });
      });
      continue;
    }
    if (b.level) {
      const name = b.text.replace(/^#+ /, "");
      heading = `「${name.length > 40 ? `${name.slice(0, 40)}…` : name}」の `;
      para = tables = 0;
      parts.push({ text: `${gap}${b.text}\n`, at: `見出し「${name.length > 40 ? `${name.slice(0, 40)}…` : name}」` });
    } else {
      // 箇条書きの項目は、間を空けずに並べる
      const item = /^ *(?:-|\d+\.) /.test(b.text), before = parts.at(-1)?.text.trimStart() ?? "";
      parts.push({ text: `${item && /^(?:-|\d+\.) /.test(before) ? "" : gap}${b.text}\n`, at: `${heading}${++para} 段落目` });
    }
  }
  return parts;
}

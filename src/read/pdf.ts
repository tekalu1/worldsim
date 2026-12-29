// PDF。文字の位置から行を組み立てる。文字の無いページ（紙を写しただけの物・字の割り当てが壊れた物）は、画像にして AI に写させる。
import { createRequire } from "node:module";
import path from "node:path";
import { getDocument, OPS, VerbosityLevel } from "pdfjs-dist/legacy/build/pdf.mjs";
import { broken, copiedAt, locked, tooBig, unlike, UnreadError, type Part, type Picture } from "./part.ts";
import { LONG_SIDE } from "./picture.ts";

const MAX_PAGES = 2000;
/** 文字がこれより少ないページは、画像が主かを見る。 */
const FEW = 50;

const home = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json")).split(path.sep).join("/");

async function open(bytes: Buffer) {
  if (bytes.subarray(0, 1024).indexOf("%PDF-") < 0) throw unlike();
  // 途中で切れた物も部品は読めるだけ読む。黙って途中までを全部と扱わないよう、終わりの印を見る
  if (bytes.subarray(-65536).indexOf("%%EOF") < 0) throw broken();
  const task = getDocument({
    data: new Uint8Array(bytes), verbosity: VerbosityLevel.ERRORS, disableFontFace: true, useSystemFonts: false, enableXfa: false, stopAtErrors: false, maxImageSize: 100_000_000,
    // 字の表も手元の物だけを使う。外へは取りに行かない
    useWorkerFetch: false, cMapUrl: `${home}/cmaps/`, cMapPacked: true, standardFontDataUrl: `${home}/standard_fonts/`, wasmUrl: `${home}/wasm/`, iccUrl: `${home}/iccs/`,
  });
  try {
    return await task.promise;
  } catch (e) {
    throw (e as Error).name === "PasswordException" ? locked() : broken();
  }
}
type Doc = Awaited<ReturnType<typeof open>>;
type Page = Awaited<ReturnType<Doc["getPage"]>>;

interface Bit { str: string; u: number; v: number; width: number; size: number }

/** 文字と、記入欄に入っている値。向きによらず、u は読む向き、v は行の並ぶ向き。 */
async function bitsOf(page: Page): Promise<Bit[]> {
  const { items, styles } = await page.getTextContent();
  const bits: Bit[] = [];
  for (const it of items) {
    if (!("str" in it) || !it.str) continue;
    const str = usual(it.str);
    const [a, b, c, d, x, y] = it.transform as number[], vertical = styles[it.fontName]?.vertical;
    const size = Math.hypot(c, d) || Math.hypot(a, b) || 1, along = Math.hypot(a, b) || 1;
    const [dx, dy] = vertical ? [0, -1] : [a / along, b / along];
    bits.push({ str, u: x * dx + y * dy, v: x * dy - y * dx, width: vertical ? Math.abs(it.height) : it.width, size });
  }
  for (const f of await page.getAnnotations()) {
    const v: unknown = f.subtype === "Widget" && !f.password ? (f.checkBox || f.radioButton ? (f.fieldValue && f.fieldValue !== "Off" && f.fieldValue === (f.exportValue ?? f.buttonValue) ? "☑" : "") : f.fieldValue) : "";
    const str = (Array.isArray(v) ? v.join("、") : typeof v === "string" ? v : "").trim(), size = Math.min(12, f.rect[3] - f.rect[1]);
    if (str) insert(bits, { str, u: f.rect[0], v: -(f.rect[1] + (f.rect[3] - f.rect[1] - size) / 2), width: f.rect[2] - f.rect[0], size });
  }
  return bits;
}

/** 部首だけの字（⽥・⻑）を、ふつうの漢字に直す。見た目が同じなので、字の割り当てが部首の側になっている PDF が多い。 */
const RADICAL: Record<string, string> = { "⺠": "民", "⺟": "母", "⺎": "兀", "⻁": "虎", "⻄": "西", "⻆": "角", "⻑": "長", "⻘": "青", "⻝": "食", "⻤": "鬼", "⻨": "麦", "⻩": "黄", "⻫": "斉", "⻭": "歯", "⻯": "竜", "⻲": "亀", "⻌": "辶", "⺼": "月", "⻂": "衤", "⺬": "示" };
const usual = (s: string) => s.replace(/[⺀-⿟]/g, (c) => RADICAL[c] ?? c.normalize("NFKC"));

/** 記入欄の値を、同じ高さの文字のうち、左にある物のすぐ後ろに入れる。 */
function insert(bits: Bit[], b: Bit) {
  let at = -1;
  bits.forEach((x, i) => {
    if (Math.abs(x.v - b.v) < Math.max(x.size, b.size) && x.u <= b.u && x.str.trim()) at = i;
  });
  bits.splice(at < 0 ? bits.length : at + 1, 0, b);
}

const LATIN = /[\x21-\x7e]/;

function linesOf(bits: Bit[]): string {
  const lines: { text: string; u: number; v: number; size: number }[] = [];
  const close = () => {
    if (line.trim() && first) lines.push({ text: line.trim(), u: first.u, v: first.v, size: first.size });
  };
  let last: Bit | undefined, first: Bit | undefined, line = "";
  for (const b of bits) {
    if (last && b.str === last.str && Math.abs(b.u - last.u) < 1.5 && Math.abs(b.v - last.v) < 1.5) continue; // 太字に見せるために重ねた字
    const end = last ? last.u + last.width : 0, gap = b.u - end, size = last ? Math.max(last.size, b.size) : b.size;
    const same = last && Math.abs(b.v - last.v) < size * 0.6 && gap > -size;
    if (!same) {
      close();
      line = "";
      first = b;
    } else if (gap > size && !/\s$/.test(line)) line += "  "; // 表の列の間
    else if (gap > size * 0.2 && !/\s$/.test(line) && (LATIN.test(line.at(-1) ?? "") || LATIN.test(b.str[0]))) line += " ";
    // 列の間を、幅の広い空白で書く PDF もある
    if (b.str.trim()) line += b.str.replace(/\s+/g, " ");
    else if (line && !/\s$/.test(line)) line += b.width > size ? "  " : " ";
    if (b.str.trim() || !same) last = b;
  }
  close();
  // 1 字ずつ縦に置いた題（様式の欄の名前など）は、上から下へつないで 1 行にする
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    let j = i + 1;
    const one = (k: number) => lines[k] && [...lines[k].text].length === 1, step = () => Math.sign(lines[i + 1].v - lines[i].v);
    if (one(i)) while (one(j) && Math.abs(lines[j].u - lines[i].u) < lines[i].size * 0.6 && Math.abs(lines[j].v - lines[j - 1].v) < lines[i].size * 4 && Math.sign(lines[j].v - lines[j - 1].v) === step()) j++;
    const run = lines.slice(i, j);
    out.push(run.sort((a, b) => a.v - b.v).map((l) => l.text).join(""));
    i = j;
  }
  return out.join("\n");
}

/** 字として読めない物（字の割り当ての無いフォント）の数。 */
const garbage = (s: string) => (s.match(/[\x00-\x08\x0e-\x1f\uE000-\uF8FF\uFFFD]/g) ?? []).length;

/** 画像にして見せるページか。何も無いページは blank。 */
async function drawn(page: Page, letters: number): Promise<"text" | "picture" | "blank"> {
  const { fnArray, argsArray } = await page.getOperatorList();
  let paths = 0, images = 0;
  fnArray.forEach((fn, i) => {
    if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
      const [w, h] = fn === OPS.paintImageXObject ? argsArray[i].slice(1) : [argsArray[i][0]?.width, argsArray[i][0]?.height];
      if (w * h > 200_000) images++;
    } else if (fn === OPS.paintImageMaskXObject || fn === OPS.paintImageMaskXObjectGroup) images++;
    else if (fn === OPS.constructPath) paths++;
  });
  // 字を形だけにした PDF は、線の集まりになる
  if (images || (!letters && paths > 50)) return "picture";
  return letters ? "text" : "blank";
}

export async function read(bytes: Buffer): Promise<Part[]> {
  const doc = await open(bytes), parts: Part[] = [];
  try {
    if (doc.numPages > MAX_PAGES) throw tooBig(`${doc.numPages.toLocaleString("en")} ページ`);
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n), text = linesOf(await bitsOf(page)), letters = text.replace(/\s/g, "").length, bad = garbage(text);
      const how = bad > letters * 0.2 ? "picture" : letters < FEW ? await drawn(page, letters) : "text";
      if (how === "picture") parts.push({ text: "", at: `${n} ページ ${copiedAt}`, line: true, picture: String(n) });
      else if (how === "text") parts.push({ text: `${text}\n\n`, at: `${n} ページ`, line: true });
      page.cleanup();
    }
    return parts;
  } catch (e) {
    throw e instanceof UnreadError ? e : broken();
  } finally {
    await doc.loadingTask.destroy();
  }
}

export async function picture(bytes: Buffer, ref: string): Promise<Picture> {
  const doc = await open(bytes);
  try {
    const { createCanvas } = await import("@napi-rs/canvas").catch(() => {
      throw new UnreadError("picture", "文字の無い PDF。ページを画像（PNG・JPEG）にして入れる");
    });
    const page = await doc.getPage(Number(ref)), base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: LONG_SIDE / Math.max(base.width, base.height) });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport, background: "#fff" }).promise;
    return { data: canvas.toBuffer("image/jpeg", 88).toString("base64"), mediaType: "image/jpeg" };
  } catch (e) {
    throw e instanceof UnreadError ? e : broken();
  } finally {
    await doc.loadingTask.destroy();
  }
}

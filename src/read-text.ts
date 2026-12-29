// 人のファイルを文字にする所。読める種類を足すときは、READERS に拡張子と読み方を足す。
import { isUtf8 } from "node:buffer";
import path from "node:path";

type Reader = (bytes: Buffer) => string | Promise<string>;

/** Markdown・テキスト・CSV。改行は \n にそろえる。 */
export function plainText(bytes: Buffer): string {
  if (!isUtf8(bytes) || bytes.includes(0)) throw new Error("UTF-8 の文章ではない");
  return bytes.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

const READERS: Record<string, Reader> = { ".md": plainText, ".markdown": plainText, ".txt": plainText, ".csv": plainText };

/** 種類に合う読み方で文字にする。読めなければ、理由を投げる。 */
export async function fileText(file: string, bytes: Buffer): Promise<string> {
  const read = READERS[path.extname(file).toLowerCase()];
  if (!read) throw new Error(`まだ読めない種類（読めるのは ${Object.keys(READERS).join(" ")}）`);
  return read(bytes);
}

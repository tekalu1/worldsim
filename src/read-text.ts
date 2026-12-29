// 人のファイルを文字にする所。読める種類を足すときは、READERS に拡張子と読み方を足す。
import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import type { UnreadCode } from "./core/intake.ts";

type Reader = (bytes: Buffer) => string | Promise<string>;

/** 読めない理由。 */
export class UnreadError extends Error {
  readonly code: UnreadCode;
  constructor(code: UnreadCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Markdown・テキスト・CSV。改行は \n にそろえる。 */
export function plainText(bytes: Buffer): string {
  if (!isUtf8(bytes) || bytes.includes(0)) throw new UnreadError("encoding", "UTF-8 の文章ではない");
  return bytes.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

const READERS: Record<string, Reader> = { ".md": plainText, ".markdown": plainText, ".txt": plainText, ".csv": plainText };
/** 読める種類（拡張子）。 */
export const READABLE: readonly string[] = Object.keys(READERS);
const OLD = new Set([".doc", ".xls", ".ppt", ".msg"]);
const RECORDING = new Set([".m4a", ".mp3", ".wav", ".aac", ".ogg", ".flac", ".wma", ".mp4", ".mov", ".webm", ".mkv", ".avi"]);

/** 1 件の長さの上限（字）と、読む前に断る大きさ（バイト。UTF-8 の 1 字は 4 バイトまで）。 */
const MAX_CHARS = 60_000;
const MAX_BYTES = MAX_CHARS * 4;

/** 種類に合う読み方で文字にする。読めなければ UnreadError を投げる。 */
export async function fileText(file: string): Promise<{ text: string; bytes: Buffer }> {
  const ext = path.extname(file).toLowerCase(), read = READERS[ext];
  if (RECORDING.has(ext)) throw new UnreadError("recording", "録音のまま。文字起こしを入れる");
  if (OLD.has(ext)) throw new UnreadError("old", "古い形。新しい形で保存し直す");
  if (!read) throw new UnreadError("kind", `まだ読めない種類（読めるのは ${READABLE.join(" ")}）`);
  const size = fs.statSync(file).size;
  if (size > MAX_BYTES) throw new UnreadError("too_long", `長すぎる（${size.toLocaleString("en")} バイト。上限 ${MAX_CHARS.toLocaleString("en")} 字。分けて置く）`);
  const bytes = fs.readFileSync(file), text = await read(bytes);
  if (!text.trim()) throw new UnreadError("empty", "空");
  if (text.length > MAX_CHARS) throw new UnreadError("too_long", `長すぎる（${text.length.toLocaleString("en")} 字。上限 ${MAX_CHARS.toLocaleString("en")} 字。分けて置く）`);
  return { text, bytes };
}

// 人のファイルを文字にする所。読める種類の表は read/kinds.ts。
import fs from "node:fs";
import path from "node:path";
import { pictureApart, readApart } from "./read/apart.ts";
import { decode } from "./read/decode.ts";
import { kindOf, KINDS, readBytes } from "./read/kinds.ts";
import { tooBig, UnreadError, type Part, type Picture } from "./read/part.ts";

export { decode as plainText, UnreadError };

/** 読める種類（拡張子）。 */
export const READABLE: readonly string[] = Object.keys(KINDS);

const MAX_MB = 50;
/** 部品で読んだ文字の上限（字）。分けて読むが、ここまで長い 1 件は、入れ間違いを疑う。 */
const MAX_CHARS = 5_000_000;

function load(file: string): Buffer {
  try {
    if (fs.statSync(file).size > MAX_MB * 1024 * 1024) throw tooBig(`${MAX_MB} MB を超える`);
    return fs.readFileSync(file);
  } catch (e) {
    throw e instanceof UnreadError ? e : new UnreadError("broken", "開けない。ほかのアプリで開いていれば、閉じてから入れ直す");
  }
}

/** 種類に合う読み方で、場所の付いた部分の並びにする。読めなければ UnreadError を投げる。長さは分けて読むので、短く切らない。 */
export async function readFile(file: string): Promise<{ parts: Part[]; bytes: Buffer }> {
  const ext = path.extname(file).toLowerCase(), kind = kindOf(ext), bytes = load(file);
  const parts = await (kind.apart && bytes.length ? readApart(ext, bytes) : readBytes(ext, bytes));
  if (!parts.some((p) => p.picture || p.text.trim())) throw new UnreadError("empty", "空");
  if (kind.apart && parts.reduce((n, p) => n + p.text.length, 0) > MAX_CHARS) throw tooBig(`${MAX_CHARS.toLocaleString("en")} 字を超える`);
  return { parts, bytes };
}

/** 文字の無い所を、AI に写させる画像にする。 */
export const readPicture = (file: string, ref: string): Promise<Picture> => pictureApart(path.extname(file).toLowerCase(), load(file), ref);

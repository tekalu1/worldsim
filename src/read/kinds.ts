// 読める種類の表。種類を足すときは、読み手を 1 つ書いて、ここに拡張子を足す。後の段は変えない。
import type { UnreadCode } from "../core/intake.ts";
import { decode } from "./decode.ts";
import { UnreadError, type Part, type Picture, type ReadModule } from "./part.ts";

interface Kind {
  load(): Promise<ReadModule>;
  /** 部品を使って解く物。時間とメモリの上限がある、別のスレッドで読む。 */
  apart?: true;
}
const plain: Kind = { load: async () => ({ read: (bytes) => [{ text: decode(bytes) }] }) };
const captions: Kind = { load: () => import("./captions.ts") };
const mail: Kind = { load: () => import("./mail.ts"), apart: true };
const picture: Kind = { load: () => import("./picture.ts"), apart: true };

export const KINDS: Record<string, Kind> = {
  ".md": plain, ".markdown": plain, ".txt": plain, ".csv": plain,
  ".pdf": { load: () => import("./pdf.ts"), apart: true },
  ".docx": { load: () => import("./word.ts"), apart: true },
  ".xlsx": { load: () => import("./excel.ts"), apart: true },
  ".eml": mail, ".mbox": mail,
  ".vtt": captions, ".srt": captions,
  ".png": picture, ".jpg": picture, ".jpeg": picture, ".webp": picture, ".gif": picture,
};

const same = (exts: string, code: UnreadCode, message: string) => Object.fromEntries(exts.split(" ").map((x) => [x, { code, message }]));
/** 読めない種類のうち、次にすることが決まっている物。 */
const INSTEAD: Record<string, { code: UnreadCode; message: string }> = {
  ...same(".doc .xls .ppt .msg", "old", "古い形。新しい形で保存し直す"),
  ...same(".m4a .mp3 .wav .aac .ogg .flac .wma .mp4 .mov .webm .mkv .avi", "recording", "録音のまま。文字起こしを入れる"),
  ...same(".pptx .odt .ods .odp .rtf .html .htm", "kind", "まだ読めない種類。PDF で保存し直す"),
  ...same(".heic .heif .bmp .tif .tiff", "kind", "まだ読めない画像の形。PNG か JPEG で保存し直す"),
};

/** 読める種類か。読めなければ、理由を投げる。 */
export function kindOf(ext: string): Kind {
  const kind = Object.hasOwn(KINDS, ext) ? KINDS[ext] : undefined, no = Object.hasOwn(INSTEAD, ext) ? INSTEAD[ext] : undefined;
  if (kind) return kind;
  throw no ? new UnreadError(no.code, no.message) : new UnreadError("kind", `まだ読めない種類（読めるのは ${Object.keys(KINDS).join(" ")}）`);
}

/** deep は、添付の中を読むときの深さ。 */
export async function readBytes(ext: string, bytes: Buffer, deep = 0): Promise<Part[]> {
  if (!bytes.length) throw new UnreadError("empty", "空");
  return ((await kindOf(ext).load()).read as (b: Buffer, deep: number) => Part[] | Promise<Part[]>)(bytes, deep);
}
export const pictureOf = async (ext: string, bytes: Buffer, ref: string): Promise<Picture> => (await kindOf(ext).load()).picture!(bytes, ref);

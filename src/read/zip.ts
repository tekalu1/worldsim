// Word と Excel の入れ物（zip）を、部品に渡す前に確かめる。書いてある大きさは信じず、実際に広げて数える。
import zlib from "node:zlib";
import { broken, locked, old, tooBig, unlike } from "./part.ts";

const MAX_BYTES = 300 * 1024 * 1024;
const MAX_FILES = 10_000;

/** 縮めずに 1 つに包む。部品に渡す前に、要る物だけを入れ直すため。 */
export function packZip(files: Map<string, Buffer>): Buffer {
  const heads: Buffer[] = [], dirs: Buffer[] = [];
  let at = 0;
  for (const [title, body] of files) {
    const name = Buffer.from(title), common = Buffer.alloc(26), tail = Buffer.alloc(14);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(0x800, 2); // 名前は UTF-8
    common.writeUInt32LE(zlib.crc32(body), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(body.length, 18);
    common.writeUInt16LE(name.length, 22);
    tail.writeUInt32LE(at, 10);
    heads.push(Buffer.from([0x50, 0x4b, 3, 4]), common, name, body);
    dirs.push(Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), common, tail, name);
    at += 30 + name.length + body.length;
  }
  const dir = Buffer.concat(dirs), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...heads, dir, end]);
}

/** 中のファイルの名前 → 中身を広げる口。inside は、その種類なら必ずある、入れ物の中の置き場（"word/" など）。 */
export function openZip(bytes: Buffer, inside: string): Map<string, () => Buffer> {
  // 鍵を付けた Word・Excel は、古い形と同じ入れ物に包まれる
  if (bytes.subarray(0, 8).toString("hex") === "d0cf11e0a1b11ae1") throw bytes.includes(Buffer.from("EncryptedPackage", "utf16le")) ? locked() : old();
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x04034b50) throw unlike();
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0 || end + 22 > bytes.length) throw broken();
  const count = bytes.readUInt16LE(end + 10);
  if (count > MAX_FILES) throw tooBig(`中のファイルが ${count.toLocaleString("en")} 個`);
  let at = bytes.readUInt32LE(end + 16), left = MAX_BYTES;
  const files = new Map<string, () => Buffer>();
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes.length || bytes.readUInt32LE(at) !== 0x02014b50) throw broken();
    const flags = bytes.readUInt16LE(at + 8), method = bytes.readUInt16LE(at + 10), size = bytes.readUInt32LE(at + 20), name = bytes.readUInt16LE(at + 28), title = bytes.toString("utf8", at + 46, at + 46 + name).replace(/^\//, ""), local = bytes.readUInt32LE(at + 42);
    if (flags & 1) throw locked();
    if (local + 30 > bytes.length) throw broken();
    const from = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    if (from + size > bytes.length) throw broken();
    const packed = bytes.subarray(from, from + size), open = (max: number) => (method === 8 ? zlib.inflateRawSync(packed, { maxOutputLength: max }) : packed);
    try {
      left -= open(left).length;
    } catch (e) {
      throw (e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? tooBig("広げると 300 MB を超える") : broken();
    }
    if (left <= 0) throw tooBig("広げると 300 MB を超える");
    files.set(title, () => open(MAX_BYTES));
    at += 46 + name + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  if (![...files.keys()].some((f) => f.startsWith(inside))) throw unlike();
  return files;
}

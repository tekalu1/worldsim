// 画像（.png・.jpg・.webp・.gif）。ここでは文字にせず、AI に見せる 1 枚を用意する。
import { broken, copiedAt, tooBig, unlike, UnreadError, type Part, type Picture } from "./part.ts";

/** AI に見せる長い辺（画素）と、1 枚の大きさ。これより細かい画像は、送り先で縮められる。 */
export const LONG_SIDE = 2000;
const MAX_BYTES = 3_500_000;
const MAX_PIXELS = 100_000_000;

const JPEG_SIZE = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** 種類・大きさを頭だけ見て決める。終わりまであるかも見る。広げる前に、広げた大きさが分かる。 */
function look(b: Buffer): { mediaType: Picture["mediaType"]; width: number; height: number; whole: boolean } | null {
  if (b.length < 30) return null;
  if (b.readUInt32BE(0) === 0x89504e47) return { mediaType: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20), whole: b.includes("IEND", -64, "latin1") || b.includes("IEND", 0, "latin1") };
  if (/^GIF8[79]a/.test(b.toString("latin1", 0, 6))) return { mediaType: "image/gif", width: b.readUInt16LE(6), height: b.readUInt16LE(8), whole: b.includes(0x3b, -16) };
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    const kind = b.toString("latin1", 12, 16), whole = b.length >= b.readUInt32LE(4) + 8;
    const [width, height] = kind === "VP8X" ? [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1] : kind === "VP8L" ? [(b.readUInt32LE(21) & 0x3fff) + 1, ((b.readUInt32LE(21) >>> 14) & 0x3fff) + 1] : [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
    return { mediaType: "image/webp", width, height, whole };
  }
  if (b.readUInt16BE(0) !== 0xffd8) return null;
  const whole = b.lastIndexOf(Buffer.from([0xff, 0xd9])) > b.length / 2;
  for (let i = 2; i + 9 < b.length; ) {
    if (b[i] !== 0xff) i++;
    else if (JPEG_SIZE.has(b[i + 1])) return { mediaType: "image/jpeg", width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5), whole };
    else if (b[i + 1] === 0xff || (b[i + 1] >= 0xd0 && b[i + 1] <= 0xd9)) i += b[i + 1] === 0xff ? 1 : 2;
    else i += 2 + b.readUInt16BE(i + 2);
  }
  return { mediaType: "image/jpeg", width: 0, height: 0, whole: false };
}

export function read(bytes: Buffer): Part[] {
  const p = look(bytes);
  if (!p) throw unlike();
  if (!p.whole || !p.width || !p.height) throw broken();
  if (p.width * p.height > MAX_PIXELS) throw tooBig(`${p.width}×${p.height} 画素`);
  return [{ text: "", at: copiedAt, line: true, picture: "whole" }];
}

export async function picture(bytes: Buffer): Promise<Picture> {
  const { mediaType, width, height } = look(bytes)!, small = Math.max(width, height) <= LONG_SIDE && bytes.length <= MAX_BYTES, asIs: Picture = { data: bytes.toString("base64"), mediaType };
  const lib = await import("@napi-rs/canvas").catch(() => null);
  if (!lib && small) return asIs;
  if (!lib) throw new UnreadError("too_big", `大きすぎる（${width}×${height} 画素）。長い辺を ${LONG_SIDE} 画素までに縮めて入れる`);
  // 中が壊れた画像は、送る前に分かる
  const { createCanvas, loadImage } = lib, image = await loadImage(bytes).catch(() => {
    throw broken();
  });
  if (small) return asIs;
  const scale = Math.min(1, LONG_SIDE / Math.max(image.width, image.height));
  const canvas = createCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale))), g = canvas.getContext("2d");
  g.fillStyle = "#fff";
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(image, 0, 0, canvas.width, canvas.height);
  return { data: canvas.toBuffer("image/jpeg", 88).toString("base64"), mediaType: "image/jpeg" };
}

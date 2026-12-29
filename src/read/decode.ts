// 文字コードを決めて、文字にする。確かでなければ読まない。
import { isUtf8 } from "node:buffer";
import { UnreadError } from "./part.ts";

const tidy = (s: string) => s.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
const strict = (label: string, bytes: Buffer): string | null => {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};
/** 制御文字・割り当ての無い字。文章には出ない。 */
const JUNK = /[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f\uE000-\uF8FF\uFFFD]/;
/** ふだんの日本語の文章にある字: かな・句読点と記号・全角の英数字。 */
const PLAIN = /[\u3000-\u30FF\uFF01-\uFF5E\u2010-\u2573\u25A0-\u25EF\u2605-\u2606]/;

/** Shift_JIS の第 1 水準の漢字（88 9F〜98 72）か。よく使う漢字は、ほとんどがここにある。 */
function commonShare(bytes: Buffer, text: string): number {
  let common = 0, all = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b < 0x80) continue;
    all++;
    if (b >= 0xa1 && b <= 0xdf) continue; // 半角のかな。別の文字コードを読み違えると、ここに集まる
    const two = (b << 8) | bytes[++i];
    if ((two >= 0x889f && two <= 0x9872) || (two >= 0x8140 && two <= 0x8396)) common++;
  }
  return all && PLAIN.test(text) ? common / all : all ? common / all - 0.1 : 0;
}

/** 改行は \n にそろえる。UTF-8・印（BOM）の付いた UTF-16・Shift_JIS（CP932）を読む。 */
export function decode(bytes: Buffer): string {
  if (isUtf8(bytes) && !bytes.includes(0)) return tidy(bytes.toString("utf8"));
  const unsure = new UnreadError("encoding", "UTF-8 の文章ではない。文字コードが分からないので、UTF-8 で保存し直す");
  const wide = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "";
  const text = strict(wide || "shift_jis", bytes);
  if (text === null || JUNK.test(text)) throw unsure;
  // 別の文字コードも、たまたま Shift_JIS として読めることがある。EUC-JP としても読める物と、ふだん使わない字の多い物は断る
  if (!wide && (strict("euc-jp", bytes) !== null || commonShare(bytes, text) < 0.7)) throw unsure;
  return tidy(text);
}

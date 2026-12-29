// 文字起こし（.vtt・.srt）。続けて同じ人が話す間は 1 行にまとめる。時刻は文に混ぜず、場所の印にする。
import { decode } from "./decode.ts";
import { unlike, type Part } from "./part.ts";

const TIME = /^\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,]\d{1,3}\s*-->/;
/** 行の頭の、話した人の名前。 */
const SPEAKER = /^([^\s:：][^:：\n]{0,30})[:：]\s*/;
/** 1 行にまとめる長さの目安（字）。 */
const LINE = 200;

export function read(bytes: Buffer): Part[] {
  const cues: { at: string; who: string; text: string }[] = [];
  for (const block of decode(bytes).split(/\n[ \t]*\n/)) {
    const lines = block.split("\n"), i = lines.findIndex((l) => TIME.test(l));
    if (i < 0) continue;
    const [, h, m, s] = TIME.exec(lines[i])!;
    const raw = lines.slice(i + 1).join("\n"), voice = /<v(?:\.[^\s>]+)?\s+([^>]+)>/.exec(raw)?.[1].trim();
    const text = raw.replace(/<\/?[a-z\d][^>]*>/gi, "").replace(/&(amp|lt|gt|nbsp);/g, (_, n: string) => ({ amp: "&", lt: "<", gt: ">", nbsp: " " })[n]!).replace(/\s*\n\s*/g, " ").trim();
    if (!text) continue;
    const who = voice ?? SPEAKER.exec(text)?.[1] ?? "", said = voice ? text : text.replace(SPEAKER, "");
    const at = [Number(h ?? 0), Number(m), Number(s)].map((n) => String(n).padStart(2, "0")).join(":"), last = cues.at(-1);
    // 出ている文に足しながら流す字幕は、最後の形だけを残す
    if (last && last.who === who && said.startsWith(last.text)) last.text = said;
    else if (last?.text !== said || last.who !== who) cues.push({ at, who, text: said });
  }
  if (!cues.length) throw unlike();
  let length = 0;
  return cues.map((c, i) => {
    // 長く話す間は、文の切れ目で行を分ける。文の途中には、名前も改行も入れない
    const before = cues[i - 1], go = i > 0 && before.who === c.who && (!/[。．.!?！？]$/.test(before.text) || (c.who !== "" && length < LINE));
    length = go ? length + c.text.length : c.text.length;
    return { at: c.at, text: (go ? " " : `${i ? "\n" : ""}${c.who ? `${c.who}: ` : ""}`) + c.text + (i === cues.length - 1 ? "\n" : "") };
  });
}

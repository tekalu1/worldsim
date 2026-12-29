// Word の自動の番号（「第 1 条」「(ア)」など）。番号は文に入っておらず、数え方だけが別に書いてあるので、数えて文字にする。
import { walk } from "./xml.ts";

/** restart: この深さまでの段が進んだら、数え直す（0 なら数え直さない）。省くと、上のどの段でも。 */
interface Level { start: number; kind: string; text: string; restart?: number }

const KANA = "アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン", IROHA = "イロハニホヘトチリヌルヲワカヨタレソツネナラムウヰノオクヤマケフコエテアサキユメミシヱヒモセス", KANJI = "〇一二三四五六七八九";
const wide = (s: string) => s.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
const ROMAN: [number, string][] = [[1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"], [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]];
const roman = (n: number) => {
  let s = "";
  for (const [v, t] of ROMAN) for (; n >= v; n -= v) s += t;
  return s;
};
const counting = (n: number): string => (n >= 10000 || n < 1 ? String(n) : [[1000, "千"], [100, "百"], [10, "十"], [1, ""]].map(([v, t]) => {
  const d = Math.floor(n / (v as number)) % 10;
  return d ? (d === 1 && v !== 1 ? "" : KANJI[d]) + t : "";
}).join(""));
const letter = (n: number, first: number) => String.fromCharCode(first + ((n - 1) % 26)).repeat(Math.min(9, Math.floor((n - 1) / 26) + 1));

function written(n: number, kind: string): string {
  if (n < 1) return String(n);
  switch (kind) {
    case "decimalZero": return String(n).padStart(2, "0");
    case "decimalFullWidth": case "decimalFullWidth2": return wide(String(n));
    case "decimalEnclosedCircle": case "decimalEnclosedCircleChinese": return n <= 20 ? String.fromCodePoint(0x2460 + n - 1) : `(${n})`;
    case "aiueo": case "aiueoFullWidth": return KANA[(n - 1) % KANA.length];
    case "iroha": case "irohaFullWidth": return IROHA[(n - 1) % IROHA.length];
    case "upperLetter": return letter(n, 65);
    case "lowerLetter": return letter(n, 97);
    case "upperRoman": return n < 4000 ? roman(n) : String(n);
    case "lowerRoman": return n < 4000 ? roman(n).toLowerCase() : String(n);
    case "ideographDigital": case "japaneseDigitalTenThousand": return [...String(n)].map((d) => KANJI[Number(d)]).join("");
    case "japaneseCounting": case "chineseCounting": case "taiwaneseCounting": case "chineseCountingThousand": return counting(n);
    case "none": return "";
    default: return String(n);
  }
}

const NUM = /<w:numPr\b[^>]*>([\s\S]*?)<\/w:numPr>/;
const val = (xml: string, tag: string) => new RegExp(`<w:${tag}\\b[^>]*?w:val="([^"]*)"`).exec(xml)?.[1];

/** 番号の付いた段落の頭に、番号を文字で入れる。印だけの箇条書き（bullet）は、部品に任せて残す。 */
export function writeNumbers(document: string, numbering: string, styles: string): { document: string; numbering: string } {
  const kinds = new Map<string, Map<number, Level>>(), nums = new Map<string, { of: string; starts: Map<number, number> }>();
  let list: Map<number, Level> | undefined, num: { of: string; starts: Map<number, number> } | undefined, level: Level | undefined, override = 0;
  walk(numbering, ({ name, attrs, close }) => {
    const v = attrs["w:val"];
    if (name === "abstractNum") list = close ? undefined : kinds.set(attrs["w:abstractNumId"], new Map()).get(attrs["w:abstractNumId"]);
    else if (name === "num") {
      num = close ? undefined : { of: "", starts: new Map() };
      if (num) nums.set(attrs["w:numId"], num);
    } else if (close) level = name === "lvl" ? undefined : level;
    else if (name === "lvl") {
      level = { start: 1, kind: "decimal", text: "" };
      list?.set(Number(attrs["w:ilvl"]), level);
    } else if (name === "abstractNumId" && num) num.of = v;
    else if (name === "lvlOverride") override = Number(attrs["w:ilvl"]);
    else if (name === "startOverride") num?.starts.set(override, Number(v));
    else if (level && name === "start") level.start = Number(v);
    else if (level && name === "numFmt") level.kind = v;
    else if (level && name === "lvlText") level.text = v ?? "";
    else if (level && name === "lvlRestart") level.restart = Number(v);
  });
  // 段落の見た目（スタイル）に付いた番号
  const looks = new Map<string, { base?: string; id?: string; level?: string }>();
  for (const m of styles.matchAll(/<w:style\b[^>]*?w:styleId="([^"]*)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
    const n = NUM.exec(m[2])?.[1];
    looks.set(m[1], { base: val(m[2], "basedOn"), ...(n ? { id: val(n, "numId"), level: val(n, "ilvl") } : {}) });
  }
  const styled = (name: string | undefined, seen = 0): { id?: string; level?: string } => {
    const s = name === undefined ? undefined : looks.get(name);
    return !s || seen > 20 ? {} : s.id ? s : { ...styled(s.base, seen + 1), ...(s.level ? { level: s.level } : {}) };
  };
  const counts = new Map<string, number[]>(), begun = new Set<string>();
  const out = document.replace(/<w:pPrChange\b[\s\S]*?<\/w:pPrChange>/g, "").replace(/<w:pPr>([\s\S]*?)<\/w:pPr>/g, (all, inner: string) => {
    const own = NUM.exec(inner)?.[1], look = styled(val(inner, "pStyle")), id = (own && val(own, "numId")) ?? look.id, at = Number((own && val(own, "ilvl")) ?? look.level ?? 0);
    const n = id ? nums.get(id) : undefined, levels = n && kinds.get(n.of), lv = levels?.get(at);
    if (!n || !levels || !lv) return all;
    const c = counts.get(n.of) ?? counts.set(n.of, []).get(n.of)!;
    if (n.starts.size && !begun.has(id!)) for (const [i, s] of n.starts) c[i] = s - 1;
    begun.add(id!);
    c[at] = (c[at] ?? lv.start - 1) + 1;
    for (let i = at + 1; i < c.length; i++) if (at < (levels.get(i)?.restart ?? i)) delete c[i];
    if (lv.kind === "bullet") return all;
    const text = lv.text.replace(/%(\d)/g, (_, d: string) => written(c[Number(d) - 1] ?? levels.get(Number(d) - 1)?.start ?? 1, levels.get(Number(d) - 1)?.kind ?? "decimal"));
    return text ? `${all}<w:r><w:t xml:space="preserve">${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")} </w:t></w:r>` : all;
  });
  // 文字にした段は、部品が重ねて数えないように、数え方の側から外す
  return { document: out, numbering: numbering.replace(/<w:lvl\b[\s\S]*?<\/w:lvl>/g, (l) => (/<w:numFmt\b[^>]*w:val="bullet"/.test(l) ? l : "")) };
}

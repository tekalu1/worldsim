// 課題の題が言う所だけを書いた時間を測る。書いた物に行と切れ目の番号を振って見直しの係に渡し、題が言う所を番号で答えさせ、その所の字の割合だけを、書いた時間から取る。
// 分は AI に答えさせない。記録に無い番号の答えは採らない。
import { z } from "zod";
import { writtenOf, type TrialRecord, type Written } from "./issue-finds.ts";
import { newLines, splitCopied, type Pace } from "./pace.ts";

const MIN = 60_000;

/** 書いた物の中の所。at は書いた物の番号（w3）。lines は「4」「4-12」「4-12.2」（行、行の範囲、その行のそれぞれ 2 番目の切れ目）。unsure は、題が言う物に入れるかが読み方で分かれる所。 */
export interface Spot { at: string; lines: string[]; unsure?: string[] }
/** 1 回の試行で、題が言う所。 */
export interface Wrote { trial: number; spots: Spot[] }
export const SpotsSchema = z.array(z.object({ at: z.string(), lines: z.array(z.string()).default([]), unsure: z.array(z.string()).optional() })).default([]).catch([]);

/** 見直しの係への頼み方。of は、題の呼び名。 */
export const wroteAsk = (of: string) => `wrote には、${of}が「書いた・写した・作った・直した・数えた・決めた」と言う物が、下の書いた物のどこに当たるかを、番号で 1 つ残らず挙げる。分や字の数は答えない（挙げた所の字だけから、道具が時間を出す）。
- ${of}が、書いた物そのもの（「注文書を書き直す」など）か、中身の全体（「資料の中身を写す」「客の情報を写す」など）を言うなら、その物の全部の行。
- ${of}が、物の中の一部の事がら（「名前と番号を写す」のように名指しした欄や値）を言うなら、その事がらを書いた切れ目だけ。同じ行の別の欄・あいさつ・別の事がらは入れない。
- 数や判断を出す話なら、出した数や判断を書いた所だけ。1 つの物を直した・やり直したと言うなら、後の版だけ。
- 「A に書いたことを B にまた書く」のように、もう一度書いた先を言うなら、その先（B）だけ。先を言わず、同じ中身をいくつもの物へ書くと言うなら、初めに書いた物も入れて、その中身を書いた物の全部から挙げる。
- 当たるかどうかが読み方で分かれる所は、lines に入れずに unsure に挙げる。${of}の言う数や判断を後でまとめて書き直した所、その元にしただけの値やわけ、${of}の言う物より別の事がらの方が多い切れ目が、これに当たる。無ければ省く。
- ${of}が、書くことを何も言わない（読む・開く・覚える・待つ だけ）か、どこに当たるか決められなければ、空の []。
書き方は [{"at":"w3","lines":["4","6-12","15-20.2","21.2-3"],"unsure":["22"]}]。「4」は 4 行目の全部、「6-12」は 6〜12 行目の全部、「15-20.2」は 15〜20 行目のそれぞれ [2] の切れ目だけ、「21.2-3」は 21 行目の [2] から [3] まで。`;

/** 1 度に書いた物。lines は、その時に新しく打った行を、句読点と表の区切りで切ったもの。 */
export interface Numbered { id: string; w: Written; lines: string[][] }

const CUT = /(?<=[。、，｜|／；;\t]|,(?!\d{3}(?!\d)))/;
const chars = (s: string) => s.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "").length;
const sum = (xs: number[]) => xs.reduce((n, x) => n + x, 0);
const paceOf = (r: TrialRecord, w: Written): Pace[] => r.steps.filter((s) => w.steps.includes(s.step)).flatMap((s) => s.pace ?? []);

/** その時に新しく打った文。前からあった行と、引用した行は打っていない。 */
function typedText(r: TrialRecord, w: Written): string {
  if (w.place.kind === "mail") return w.text.split("\n").filter((l) => !/^\s*[>＞]/.test(l)).join("\n");
  if (w.place.kind === "app") {
    // 欄に元からあった文も打ち直していれば、打った文の全部
    const all = r.steps.flatMap((s) => (w.steps.includes(s.step) ? (s.action as { text?: string } | null)?.text ?? [] : [])).join("\n");
    return sum(paceOf(r, w).map((p) => p.typed_chars)) >= all.length * 0.9 && all.length > w.text.length ? all : w.text;
  }
  const same = (x: { place: Written["place"]; order: number }) => x.place.object === w.place.object && x.order < w.order;
  const old = r.trace.productions.findLast((p) => p.status === "committed" && same(p))?.text ?? r.trace.exposures.filter(same).map((e) => e.text).join("\n");
  return newLines(old, w.text);
}

/** 書いた物を、書いた順に。番号は、同じ記録からはいつも同じになる。 */
export function numberedOf(r: TrialRecord, actor?: string): Numbered[] {
  return writtenOf(r).map((w, i) => ({ id: `w${i + 1}`, w, lines: typedText(r, w).split("\n").filter((l) => l.trim()).map((l) => l.trim().split(CUT).filter((x) => x.trim())) }))
    .filter(({ w, lines }) => w.min > 0 && lines.length && (!actor || w.actor === actor));
}

/** 番号を付けて並べた文。切れ目が 1 つの行には、切れ目の番号を付けない。 */
export const numberedText = (r: TrialRecord, { id, w, lines }: Numbered): string =>
  `### ${id}: ${w.actor} が手 #${w.steps.join("・#")} で書いた「${r.title(w.place)}」\n${lines.map((l, i) => `${i + 1}: ${l.length > 1 ? l.map((x, k) => `[${k + 1}]${x.trim()}`).join(" ") : l[0].trim()}`).join("\n")}`;

/** 番号の指す切れ目。記録に無い番号が 1 つでもあれば undefined。 */
function pick({ lines }: Numbered, spots: string[]): string[] | undefined {
  const chosen = new Set<string>();
  for (const s of spots) {
    const m = /^(\d+)(?:-(\d+))?(?:\.(\d+)(?:-(\d+))?)?$/.exec(s.trim());
    if (!m) return undefined;
    const [a, b] = [+m[1], +(m[2] ?? m[1])], [c, d] = m[3] ? [+m[3], +(m[4] ?? m[3])] : [1, Infinity];
    if (a < 1 || b > lines.length || a > b || c < 1 || !lines.slice(a - 1, b).some((l) => l.length >= c)) return undefined;
    for (let i = a; i <= b; i++) for (let k = c; k <= Math.min(d, lines[i - 1].length); k++) chosen.add(`${i}.${k}`);
  }
  return lines.flatMap((l, i) => l.filter((_, k) => chosen.has(`${i + 1}.${k + 1}`)));
}

/** 1 つの物のうち、題が言う所を書いた分（type）と、そのうち見て写した分（copy）。more は、読み方で分かれる所まで入れた分。whole は、その物の全部。 */
export interface Part { w: Written; type: number; copy: number; more: { type: number; copy: number }; whole: boolean }

/** 番号の指す所の分を、書いた物ごとに。記録に無い番号があれば undefined。 */
export function minutesOf(r: TrialRecord, spots: Spot[]): Part[] | undefined {
  const all = numberedOf(r), at = (id: string, of: (s: Spot) => string[]) => spots.filter((s) => s.at === id).flatMap(of);
  const picked = all.map((n) => ({ ...n, sure: pick(n, at(n.id, (s) => s.lines)), wide: pick(n, at(n.id, (s) => [...s.lines, ...(s.unsure ?? [])])) }));
  if (spots.some((s) => !all.some((n) => n.id === s.at)) || picked.some((x) => !x.wide)) return undefined;
  return picked.flatMap(({ w, lines, sure, wide }) => {
    if (!wide!.length) return [];
    const copied = sum(paceOf(r, w).map((p) => (p.typed_chars ? (p.type * p.copied_chars) / p.typed_chars : 0))) / MIN;
    const seen = r.trace.exposures.filter((e) => e.actor === w.actor && e.order < w.order).map((e) => e.text).join("\n");
    const taken = (s: string) => chars(splitCopied(s, seen).copied.join(""));
    const part = (mine: string[], of: (s: string) => number) => sum(mine.map(of)) / Math.max(1, sum(lines.flat().map(of)));
    const min = (mine: string[]) => ({ type: w.min * part(mine, chars), copy: copied * part(mine, lines.flat().some(taken) ? taken : chars) });
    return [{ w, ...min(sure!), more: min(wide!), whole: sure!.length === lines.flat().length }];
  });
}
export const spotsHold = (r: TrialRecord, spots: Spot[]) => !!minutesOf(r, spots);

/** 読み方で分かれる所を入れても入れなくても、分がほぼ同じか。違いが 1 分か 1 割の大きい方までなら、分を言える。 */
export const settled = (sure: number, more: number) => more - sure <= Math.max(1, more / 10);

/** 書いた物の全部。時間は、番号の指す所の分だけにする。more なら、読み方で分かれる所も入れる。 */
export function onlySpots(r: TrialRecord, spots: Spot[], more = false): Written[] {
  const parts = minutesOf(r, spots) ?? [];
  return writtenOf(r).map((w) => {
    const x = parts.find((x) => x.w.order === w.order && x.w.actor === w.actor);
    return { ...w, min: (more ? x?.more : x)?.type ?? 0 };
  });
}

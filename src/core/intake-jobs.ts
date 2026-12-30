// 資料にある仕事の一覧と、1 日の選び方。長い書類の分け方と、1 日を組み立てるのに渡す物もここで決める。
// 順番は、資料から数えたこと（関わる人・条件・期限・届いた連絡）だけで決める。題材や職種の言葉は使わない。
import { rankOf } from "./doubts.ts";
import type { Claim, Source } from "./intake.ts";
import { splitRules } from "./rules-text.ts";

/** 仕事 1 件。きっかけが 1 つあり、結果が 1 つ出る一続き。 */
export interface Job {
  id: string;
  name: string;
  /** 資料に出てくる、関わる人・役割。 */
  who: string[];
  /** この仕事について言えること。 */
  claims: string[];
  /** 並べた理由。 */
  counts: { people: number; rules: number; times: number; messages: number };
  /** 入っている 1 日（1 から）。null は、まだ動かしていない。 */
  day: number | null;
  /** 1 日に入れようとしたが、動かせなかった理由。 */
  cannot?: string;
  /** 入れようとした日の曜日・日付に合わず、ほかの 1 日に回した理由。 */
  later?: string;
  /** 別の仕事が混ざっていないかを、見終えた。 */
  checked?: true;
}
/** 言えること → 仕事。空は、どの仕事にも限らないこと。text が同じ間だけ使い回す。 */
export interface Sorted { id: string; text: string; jobs: string[] }

/** 仕事 1 件ずつに言えることを付け、先に動かす順に並べる。 */
export function rankJobs(found: Pick<Job, "id" | "name" | "who" | "checked">[], sorted: Sorted[], claims: Pick<Claim, "id" | "kind">[]): Job[] {
  const kind = new Map(claims.map((c) => [c.id, c.kind]));
  const jobs = found.flatMap(({ id, name, who, checked }): Job[] => {
    const mine = sorted.filter((s) => s.jobs.includes(id) && kind.has(s.id)).map((s) => s.id);
    const n = (k: string) => mine.filter((c) => kind.get(c) === k).length;
    if (!mine.length) return []; // 資料が変わって、仕事の元の文が無くなった
    return [{ id, name, who, claims: mine, counts: { people: who.length, rules: n("rule"), times: n("time"), messages: n("message") }, day: null, ...(checked ? { checked } : {}) }];
  });
  const of = (["people", "rules", "times", "messages"] as const).map((k) => rankOf(jobs.map((j) => j.counts[k])));
  const score = new Map(jobs.map((j, i) => [j.id, of.reduce((a, r) => a + r[i], 0)]));
  return jobs.sort((a, b) => score.get(b.id)! - score.get(a.id)!);
}

/** 次の 1 日に入れる仕事。残りの先頭と、それに一番関わりのある（同じ人・同じ決まりを使う）仕事。 */
export function nextDay(jobs: Job[], size: number): Job[] {
  const [first, ...rest] = jobs.filter((j) => j.day === null && j.cannot === undefined);
  if (!first) return [];
  const near = (j: Job) => j.who.filter((w) => first.who.includes(w)).length + j.claims.filter((c) => first.claims.includes(c)).length;
  return [first, ...rest.map((j) => ({ j, n: near(j) })).sort((a, b) => b.n - a.n).slice(0, size - 1).map((x) => x.j)];
}

// ---- 長い書類 ----

/** 模擬の人が 1 度に読める長さ（字）。actor.ts が人に見せるのは、書類のパスも入れて 2,500 字までで、後ろを読む手は無い。 */
const PAGE_CHARS = 2300;

/** 資料の、続いた一部分。start〜end は、元の文の中の位置。 */
export interface Page { source: Source; path: string; text: string; start: number; end: number }

/** 1 度に読める長さに、見出しの切れ目で分ける。短い物はそのまま 1 枚。中身は落とさない。表の題の行だけは、どの枚にも付ける。 */
export function pagesOf(source: Source, text: string): Page[] {
  if (text.length <= PAGE_CHARS) return [{ source, path: source.title, text, start: 0, end: text.length }];
  const [, stem, ext] = /^(.*?)(\.[^./]+)?$/s.exec(source.title)!;
  const table = ext?.toLowerCase() === ".csv", title = table ? `${text.split("\n", 1)[0]}\n` : "";
  const room = Math.max(PAGE_CHARS / 2, PAGE_CHARS - title.length);
  const units = table ? text.split(/(?<=\n)/).map((t) => ({ text: t, name: "" })) : splitRules([{ path: source.title, content: text }]).map((r) => ({ text: r.source, name: r.heading.split(" > ").pop() || r.text }));
  const cut = units.flatMap((u) => Array.from({ length: Math.ceil(u.text.length / room) }, (_, i) => ({ text: u.text.slice(i * room, (i + 1) * room), name: u.name })));
  const packs: { text: string; name: string }[] = [];
  for (const u of cut) {
    const last = packs.at(-1);
    if (last && last.text.length + u.text.length <= room) last.text += u.text;
    else packs.push({ ...u });
  }
  const digits = String(packs.length).length, names = new Set<string>();
  let at = 0;
  return packs.map((p, i) => {
    const clean = (s: string) => s.replace(/[\\/:*?"<>|\s]+/g, " ").trim().slice(0, 24).replace(/[. ]+$/, "");
    // どの節にも付く同じ見出し（ページの頭の題など）では選べないので、2 枚目からは中身の書き出しを名前にする
    const name = names.has(clean(p.name)) && !table ? clean(p.text.replace(p.name, "")) : clean(p.name);
    names.add(name);
    const start = at;
    at += p.text.length;
    return { source, path: `${stem}/${String(i + 1).padStart(Math.max(2, digits), "0")}${name ? ` ${name}` : ""}${ext ?? ""}`, text: i && title ? title + p.text : p.text, start, end: at };
  });
}

// ---- 1 日を組み立てるのに渡す物 ----

/** 資料と言えることの合計がこれより短ければ、全部を渡す。長ければ、1 日ごとにこの長さまでを選ぶ（字）。 */
export const DAY_CHARS = 24_000;
/** 言えることを入れる順。仕事の中身と人が先。 */
const ORDER: Claim["kind"][] = ["task", "message", "role", "person", "time", "rule", "document", "place"];

/** 今日の仕事に要る言えることと書類。書類は、元になった文の多い順。入りきらない書類は題だけ（named）にする。 */
export function pick(jobs: Job[], claims: Claim[], pages: Page[], sorted: Sorted[]): { claims: Claim[]; pages: Page[]; named: Page[] } {
  const size = (xs: { text: string; from?: { quote: string }[] }[]) => xs.reduce((n, x) => n + x.text.length + (x.from ?? []).reduce((q, f) => q + f.quote.length, 0), 0);
  if (size(claims) + size(pages) <= DAY_CHARS) return { claims, pages, named: [] };
  const fill = <T extends { text: string; from?: { quote: string }[] }>(xs: T[], room: number) => {
    const out: T[] = [];
    for (const x of xs) if (size(out) + size([x]) <= room) out.push(x);
    return out;
  };
  const mine = new Set(jobs.flatMap((j) => j.claims)), loose = new Set(sorted.filter((s) => !s.jobs.length).map((s) => s.id));
  const rank = (c: Claim) => ORDER.indexOf(c.kind) + (mine.has(c.id) ? 0 : ORDER.length);
  // どの仕事にも限らないことは、人と場所に、日付・時刻・期限を決める物。ほかは仕事に付いた物で足りる
  const own = claims.filter((c) => mine.has(c.id) || (loose.has(c.id) && ["person", "role", "place", "time", "rule"].includes(c.kind))).sort((a, b) => rank(a) - rank(b));
  const used = fill(own, DAY_CHARS / 2);
  const hits = new Map<Page, number>();
  for (const q of claims.filter((c) => mine.has(c.id)).flatMap((c) => c.from)) for (const p of pages) if (p.source.id === q.source && p.text.includes(q.quote)) hits.set(p, (hits.get(p) ?? 0) + 1);
  const near = [...hits].sort((a, b) => b[1] - a[1]).map(([p]) => p);
  const full = new Set(fill(near, DAY_CHARS - size(used)));
  return { claims: claims.filter((c) => used.includes(c)), pages: pages.filter((p) => full.has(p)), named: near.filter((p) => !full.has(p)) };
}

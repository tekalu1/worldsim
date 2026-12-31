// 1 回の試行の記録から、課題になりそうな出来事を決まった規則で拾う（AI は使わない）。
// どの仕事にも出る読み書き・返事・忙しさは課題と呼ばない。下の線を越えたものだけを拾う。
import type { Action } from "./actions.ts";
import { BURDENS, dayAsRecorded, readWork, hasPace, type BurdenOf, type Work } from "./burden.ts";
import { awayAt, hhmm, type Claim, type Thing } from "./issue-check.ts";
import type { DayView, Doc, Issue, Lack, Line, Message, Size } from "./issues.ts";
import type { Finding } from "./judge.ts";
import { wordsAt, type Shown } from "./shows.ts";
import { isCode, personOf, staffOf, withoutMail, withOutsiders, type Named } from "./names.ts";
import { noPace, paceMs, splitCopied, type Pace } from "./pace.ts";
import type { ActorStepRecord, FactBase } from "./records.ts";
import { forcedStops, noRest, tightDues } from "./rest.ts";
import { readJson, type RecordStore } from "./store.ts";
import { prose, recordsOf } from "./trace-input.ts";
import { BREAK_MIN } from "./trace-segments.ts";
import { buildWorkTrace, type Exposure, type Place, type Production, type WorkTrace } from "./trace.ts";
import { openable, undoneIn } from "./undone.ts";
import { buildWorkFlow, SLOW_REPLY_MIN, topicOf, unopened, type FlowMessage, type WorkFlow } from "./work-flow.ts";

const MIN = 60_000;
/** 手間は、1 日にこれだけ減らせるときに課題と呼ぶ（分）。 */
export const WORTH_MIN = 10;
/** 同じ中身とみなす、共通の切れ端の数。どちらかの行の半分以上に、それがあることも要る。 */
const SAME_PARTS = 3;
/** 同じことの繰り返しとみなす回数。 */
const AGAIN = 3;
/** 手を止めるしかない回数が、これ以上の日を課題と呼ぶ。 */
export const STOPS = 5;
/** 遅い時刻まで働いたと呼ぶ長さ（分）。 */
const LATE_MIN = 30;

/** 1 つの試行で見つけた出来事。key が同じなら、別の試行でも同じ課題（物の名前は回ごとに変わるので、頼まれた用件で見分ける）。 */
export interface Found extends Pick<Issue, "kind" | "work" | "size" | "counted" | "evidence" | "asks"> {
  key: string;
  trial: number;
  actor: string;
  /** 題が言い切ること。題は、起きた回の全部から作る（titleOf）。 */
  claim: Claim;
  steps: number[];
  facts: string[];
  /** 失った分: その課題が無ければ要らなかった時間（分）。並べるのに使う。 */
  loss: number;
}

export interface TrialRecord {
  trial: number;
  /** 流した Scenario の名前。課題の「n 回中」は、同じ Scenario の回だけで数える。 */
  scenario?: string;
  store: RecordStore;
  steps: ActorStepRecord[];
  facts: FactBase[];
  trace: WorkTrace;
  flow: WorkFlow;
  /** 人の時間が残っている試行だけ。 */
  work?: Work;
  /** 社員と、連絡をくれた職場の外の人。 */
  people: Named[];
  name: (id: string) => string;
  /** 画面に渡す人の指し方。社員は id、職場の外の人は名前。 */
  who: (id: string) => string;
  title: (place: Place) => string;
}

export function readTrial(store: RecordStore, index: number): TrialRecord {
  const input = recordsOf(store);
  const trace = buildWorkTrace(input);
  const pages = new Map<string, string>(); // 画面の題は、手の後に撮った画面の写しの 1 行目
  for (const s of input.steps) {
    const [title, url] = (s.snapshot && store.readText(s.snapshot)?.split("\n", 2)) || [];
    if (title?.trim() && url) pages.set(url.split(/[?#]/)[0].replace(/\/$/, ""), title.trim());
  }
  const subject = new Map(trace.productions.flatMap((p) => (p.place.kind === "mail" ? [[p.place.object, topicOf(p.subject ?? "")]] : p.place.kind === "voice" ? [[p.place.object, p.text]] : [])));
  const scenario = readJson<{ name?: string }>(store, "scenario.json");
  const people = withOutsiders(trace.people.map(({ id, name, mail }) => ({ id, name, ...(mail ? { mail } : {}) })), scenario);
  /** 名前を引けない人は、その人が送った連絡か、その人に宛てた連絡で指す。 */
  const unnamed = (id: string) => {
    if (!isCode(id)) return id;
    const is = (x?: string) => x === id || x?.split("@")[0] === id;
    const [sent, got] = [(p: Production) => is(p.from), (p: Production) => p.to?.some(is)].map((own) => trace.productions.find((p) => p.subject && own(p)));
    const mail = sent ?? got;
    return mail ? `「${short(topicOf(mail.subject!) || mail.subject!)}」${sent ? "を送った人" : "の宛先"}` : "担当の人";
  };
  return {
    trial: trace.trial ?? index + 1, scenario: scenario?.name, store, steps: input.steps, facts: input.facts, trace, flow: buildWorkFlow(trace),
    ...(hasPace(store) ? { work: readWork(store, input, trace) } : {}),
    people,
    name: (id) => personOf(people, id)?.name ?? unnamed(id),
    who: (id) => {
      const p = personOf(people, id);
      return p && !p.outside ? p.id : p?.name ?? unnamed(id);
    },
    title: ({ kind, object }) => short((kind === "file" ? object.split("/").pop()!.replace(/\.[^.]+$/, "") : kind === "mail" || kind === "voice" ? subject.get(object) : pages.get(object)) || object.split("/").filter(Boolean).pop() || object),
  };
}

const short = (s: string) => (s.length > 24 ? `${s.slice(0, 24)}…` : s);

// ---- 手間 ----

const clean = (s: string) => s.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "");
/** 書いた中身を、比べられる切れ端に分ける。字の短いもの・数字だけの短いものは、たまたま同じになるので使わない。 */
const partsOf = (text: string) => new Set(cellsOf(text).filter((s) => s.length >= 4 && /[^\p{N}]/u.test(s)));
/** 文を、区切りの記号で切る。数字にはさまれた「:」は時刻なので切らない。 */
const cellsOf = (text: string) => text.normalize("NFKC").replace(/(\d),(?=\d{3})/g, "$1").split(/(?:[\n\t|、,。/;「」()\[\]]|(?<!\d):|:(?!\d))+/).map(clean).filter(Boolean);
const placeOf = (p: Place): Doc["place"] => (p.kind === "file" || p.kind === "app" ? p.kind : "mail");

/** 行の頭の印を取り、「名前: 中身」に分ける。数字にはさまれた「:」は時刻なので、そこでは分けない。 */
function lineOf(raw: string): { name?: string; text: string } {
  const line = raw.replace(/^[\s\-*・#>|■●]+|[\s|]+$/g, "");
  const m = /^【?((?:[^:：|】]|(?<=\d)[:：](?=\d)){1,16}?)(?:】|(?<!\d)[:：]|[:：](?!\d))\s*(.*)$/.exec(line);
  return m ? { name: m[1].trim(), text: m[2] } : { text: line };
}
const FIELDS = 6;
/** 文を欄の並びにする。only があれば、その切れ端を含む行だけを残す。 */
function fieldsOf(r: TrialRecord, text: string, { only }: { only?: Set<string> } = {}): Doc["fields"] {
  const cut = (s: string) => (s.length > 60 ? `${s.slice(0, 60)}…` : s);
  return withoutMail(r.people, text).split("\n").filter((l) => clean(l) && (!only || [...partsOf(l)].some((x) => only.has(x)))).slice(0, FIELDS).map((raw) => {
    const { name, text } = lineOf(raw);
    return name && text ? { name, text: cut(text) } : { text: cut(name ?? text) };
  });
}
const withoutPath = (s: string) => s.replace(/(?:\w+:)?\/{1,2}(?:[^\s/、。「」()（）]+\/)*(?:[^\s/、。「」()（）]*?\.[a-z0-9]{2,5}|[\w.-]*)/gi, "");

/** 1 人が 1 つの物に 1 度に書いたもの。画面の欄は、同じ画面で続けて書いた分を 1 つにまとめる。 */
export interface Written {
  actor: string;
  place: Place;
  t: number;
  order: number;
  text: string;
  parts: Set<string>;
  steps: number[];
  facts: string[];
  /** 書くのにかかった時間（分）。 */
  min: number;
  case: string | null;
}

export function writtenOf(r: TrialRecord): Written[] {
  const out: Written[] = [];
  const caseOf = new Map(r.trace.segments.flatMap((s) => s.steps.map((n) => [n, s.case] as const)));
  const steps = new Map(r.steps.map((s) => [s.step, s]));
  for (const p of r.trace.productions) {
    // 写しの操作だけで出来た物は、書いた手間が無い
    if (p.status !== "committed" || !p.actor || p.source.step === undefined || p.place.kind === "voice" || p.copyOf) continue;
    const step = p.source.step;
    const min = (steps.get(step)?.pace?.type ?? 0) / MIN;
    const last = out.findLast((x) => x.actor === p.actor);
    const line = p.place.field ? `${p.place.field}: ${p.text}` : p.text;
    if (p.place.kind === "app" && last?.place.kind === "app" && last.place.object === p.place.object) {
      last.text += `\n${line}`;
      last.facts.push(...p.source.facts);
      if (!last.steps.includes(step)) last.steps.push(step);
    } else out.push({ actor: p.actor, place: p.place, t: p.t, order: p.order, text: line, parts: new Set(), steps: [step], facts: [...p.source.facts], min, case: caseOf.get(step) ?? null });
  }
  // 画面の欄に打った時間は、保存より前の手に付いている
  for (const w of out) {
    if (w.place.kind === "app") {
      const facts = new Set(w.facts);
      const typed = r.trace.productions.filter((p) => p.actor === w.actor && p.status === "draft" && p.source.facts.some((f) => facts.has(f))).map((p) => p.source.step!);
      w.steps = [...new Set([...typed, ...w.steps])].sort((a, b) => a - b);
      w.min = w.steps.reduce((n, s) => n + (steps.get(s)?.pace?.type ?? 0), 0) / MIN;
    }
    w.parts = partsOf(w.text);
  }
  return out;
}

const thing = (r: TrialRecord, place: Place): Thing => ({ object: place.object, title: r.title(place) });
const common = (a: Set<string>, b: Set<string>) => new Set([...a].filter((x) => b.has(x)));
/** もう 1 つの文と同じ中身の行が、文のどれだけを占めるか（字の割合）。名前だけが同じで、残りを新しく書いた行は写しではない。 */
function covered(text: string, other: string): number {
  const [shared, cells] = [partsOf(other), new Set(cellsOf(other))];
  const copied = (l: string) => [...partsOf(l)].some((x) => shared.has(x)) && sum(cellsOf(l).filter((x) => cells.has(x)).map((x) => x.length)) * 2 >= clean(l).length;
  const lines = text.split("\n").map((l) => ({ n: clean(l).length, hit: copied(l) }));
  return sum(lines.map((l) => (l.hit ? l.n : 0))) / Math.max(1, sum(lines.map((l) => l.n)));
}
export const caseTitle = (r: TrialRecord, key: string | null) => {
  const c = key === null ? undefined : r.trace.cases.find((x) => x.key === key);
  return c ? short(topicOf(c.title) || c.title) : null;
};
/** 書いた物が属する用件の名前。いくつもの用件にまたがれば、一番時間を使った用件と、残りの数。 */
function workOf(r: TrialRecord, ws: Written[]): string | null {
  const min = new Map<string, number>();
  for (const w of ws) if (w.case !== null) min.set(w.case, (min.get(w.case) ?? 0) + w.min);
  const [top, ...rest] = [...min].sort((a, b) => b[1] - a[1]).map(([key]) => caseTitle(r, key));
  return top ? (rest.length ? `${top} など ${rest.length + 1} 件` : top) : null;
}
/** 一番多く出る値。同じ数なら、先に出た方。 */
export function most(xs: string[]): string | undefined {
  const n = new Map<string, number>();
  for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
}
/** 用件に当たっている手ではないもの。連絡を開く・待つ・終えるだけでは、どの用件のことかを言えない。 */
const IDLE = new Set(["read_mail", "inbox", "wait", "finish"]);
/** 物を見ただけの手。 */
const LOOK = new Set(["read_file", "ls", "look", "gui_look", "gui_shot", "gui_windows"]);
/**
 * 1 つの手が属する用件。書いた・送った手は、その物の用件。見ただけの手は、置き場の名前ではなく、その時に進めていた仕事で決める:
 * 次の連絡を開くまでに書いた物の用件。何も書かずに次へ移ったら、初めて開いた書類はそれを挙げた用件、開き直した書類とフォルダーは、その前から当たっていた用件。
 */
function workAt(r: TrialRecord, all: Written[]): (step: number) => string | undefined {
  const type = (s: ActorStepRecord) => (s.action as { type?: string } | null)?.type ?? "finish";
  const own = (n: number) => r.trace.segments.find((x) => x.steps.includes(n))?.case ?? undefined;
  const made = (actor: string, ns: number[]) => all.find((w) => w.actor === actor && w.case !== null && w.steps.some((n) => ns.includes(n)))?.case ?? undefined;
  const again = (s: ActorStepRecord) => {
    const at = r.trace.exposures.filter((e) => e.actor === s.actor), here = at.filter((e) => e.source.step === s.step).map((e) => e.place.object);
    return type(s) !== "read_file" || at.some((e) => e.source.step !== undefined && e.source.step < s.step && here.includes(e.place.object)) || r.trace.productions.some((p) => p.actor === s.actor && p.source.step !== undefined && p.source.step < s.step && here.includes(p.place.object));
  };
  return (n) => {
    const s = r.steps.find((x) => x.step === n);
    if (!s) return undefined;
    if (made(s.actor, [n]) || IDLE.has(type(s))) return made(s.actor, [n]) ?? own(n);
    const later = r.steps.filter((x) => x.actor === s.actor && x.step >= n), rest = later.findIndex((x) => IDLE.has(type(x)));
    const next = made(s.actor, later.slice(0, rest < 0 ? undefined : rest).map((x) => x.step));
    if (next || !LOOK.has(type(s)) || !again(s)) return next ?? own(n);
    const before = r.steps.findLast((x) => x.actor === s.actor && x.step < n && !LOOK.has(type(x)));
    return before ? made(s.actor, [before.step]) ?? own(before.step) : own(n);
  };
}
/** 挙げられた手が属する用件（手ごとに 1 つ）。書いた・送った手で決め、無ければ、資料や画面を見た手で決める。届いた連絡の用件で決めるのは、そういう手が 1 つも挙がっていないときだけ。 */
export function citedCases(r: TrialRecord, steps: number[], facts: string[]): string[] {
  const near = citedSteps(r, steps, facts), all = writtenOf(r), at = workAt(r, all);
  const wrote = (ns: number[]) => all.flatMap((w) => (w.case !== null && w.steps.some((s) => ns.includes(s)) ? [w.case] : []));
  const did = (ns: number[], any = false) => r.steps.flatMap((s) => (ns.includes(s.step) && (any || !IDLE.has((s.action as { type?: string } | null)?.type ?? "finish")) ? at(s.step) ?? [] : []));
  const told = () => r.trace.productions.filter((p) => p.source.facts.some((x) => facts.includes(x))).flatMap((p) => r.trace.cases.find((c) => c.messages.includes(p.id))?.key ?? []);
  return [() => wrote(steps), () => did(steps), () => wrote(near), () => did(near), () => [...did(near, true), ...told()]].reduce<string[]>((xs, next) => (xs.length ? xs : next()), []);
}
/** 1 人（id）が spans の間にした手を用件ごとに分けて、かけた時間の長い順に並べた用件。手の後で席を離れていた間も、その手の用件に入れる。 */
export function casesByTime(r: TrialRecord, id: string, spans: { from: number; to: number }[]): string[] {
  const at = workAt(r, writtenOf(r)), ms = new Map<string, number>(), mine = r.steps.filter((s) => s.actor === id);
  for (const [i, s] of mine.entries()) {
    const from = s.began ?? s.t, next = mine[i + 1], to = Math.max(s.t, next ? next.began ?? next.t : s.t);
    const spent = sum(spans.map((x) => Math.max(0, Math.min(to, x.to) - Math.max(from, x.from)))), key = spent > 0 ? at(s.step) : undefined;
    if (key !== undefined) ms.set(key, (ms.get(key) ?? 0) + spent);
  }
  return [...ms].sort((a, b) => b[1] - a[1]).map(([key]) => key);
}
const sum = (xs: number[]) => xs.reduce((n, x) => n + x, 0);
const round = (n: number) => Math.round(n);
type Timed = Extract<Size, { unit: "min" | "min_per_day" }>["of"];
/** 失った分と、それを画面に出す大きさ。どちらも同じ測りから出す。 */
export const took = (of: Timed, loss: number) => ({ size: { of, value: round(loss), unit: of === "copy" ? "min_per_day" : "min" } as Size, loss });

/** 挙げられた手と、挙げられた事実を残した手。 */
export const citedSteps = (r: TrialRecord, steps: number[], facts: string[]) =>
  [...new Set([...steps, ...r.facts.flatMap((f) => (f.id && f.step && facts.includes(f.id) ? [f.step] : []))])];
/** 挙げられた手で書いた物。連絡より、ファイルと画面を先に取る。それが無く、事実に同じ物の 2 つの版があればその物、手で何も書いていなければ事実の物。 */
function citedWrites(r: TrialRecord, steps: number[], facts: string[]): Written[] {
  const near = citedSteps(r, steps, facts);
  const all = writtenOf(r).filter((w) => w.steps.some((s) => near.includes(s)));
  const solid = (ws: Written[]) => ws.filter((w) => w.place.kind !== "mail");
  const own = all.filter((w) => w.steps.some((s) => steps.includes(s)));
  const again = solid(all).filter((w) => all.some((x) => x !== w && x.place.object === w.place.object));
  return [solid(own), again, own, solid(all), all].find((ws) => ws.length) ?? [];
}
/** 同じ物を書き直したか、同じ題で送り直したことが記録にあるか。似た物を続けて書いただけでは、繰り返しと呼ばない。 */
export function repeats(r: TrialRecord, steps: number[], facts: string[]): boolean {
  const near = citedSteps(r, steps, facts);
  const all = writtenOf(r).filter((w) => w.steps.some((s) => near.includes(s)));
  return all.some((a, i) => all.slice(i + 1).some((b) => a.place.object === b.place.object || (a.place.kind === "mail" && b.place.kind === "mail" && r.title(a.place) === r.title(b.place))));
}

const actFor = (r: TrialRecord, ws: Written[]) => {
  const pace = r.steps.filter((s) => ws.some((w) => w.steps.includes(s.step))).flatMap((s) => s.pace ?? []);
  return sum(pace.map((p) => p.copied_chars)) * 2 > sum(pace.map((p) => p.typed_chars)) ? "copy" as const : "type" as const;
};
type Docs = Extract<Issue["evidence"], { type: "docs" }>;
type Messages = Extract<Issue["evidence"], { type: "messages" }>;
/** 写した物と呼ぶのは、元が全部、そこから中身を写した物で、絵に出す文（fields）もその元から来ているときだけ。依頼や決まりのように、見ただけの物が元にあれば、書いた物とだけ言う。 */
const outputOf = (r: TrialRecord, w: Written, fields: Doc["fields"], of: Size["of"] | null, sources: Source[]) =>
  ({ doc: { title: r.title(w.place), place: placeOf(w.place), fields }, min: round(w.min), act: sources.every((s) => copiedFrom(w, s).length) && (!sources.length || cameFrom(fields, sources)) ? actFor(r, [w]) : "type" as const, of });
/** 絵に出す文の字の半分以上が、元のどれかに書いてあるか。 */
const cameFrom = (fields: Doc["fields"], sources: Source[]) => {
  const chars = (x: string) => clean(x).length, text = fields.map((l) => l.text).join("\n");
  return sum(splitCopied(text, sources.map((s) => s.text).join("\n")).copied.map(chars)) * 2 >= chars(text);
};
interface Source { place: Place; text: string; lines?: Line[] }
/** 書いた物のうち、元から写した所。日付や名前だけの重なりは、写したとは言わない。絵に文を出す元は、その文を写したときだけ。 */
const copiedFrom = (w: Written, from: Source): string[] => {
  const said = from.lines?.length ? joined(from.lines).text : undefined;
  const text = said ?? (from.place.kind === "app" ? prose(from.text).join("\n") : from.text);
  const runs = splitCopied(w.text, text).copied.map((x) => x.trim()).filter((x) => clean(x).length > 2);
  return sum(runs.map((x) => clean(x).length)) >= (said ? clean(said).length * SAID : clean(w.text).length * PART) ? runs : [];
};
/** 元と呼ぶには、書いた字のこれだけを、そこから写している。 */
const PART = 0.1;
/** 絵に出す文を写したと言うには、その文の字のこれだけが、書いた物にある。 */
const SAID = 0.7;
/** 書いた物の分（書くのにかかった全部の時間）が、課題の大きさのどの量か。 */
type Share = (ws: Written[]) => Size["of"] | null;
const apart: Share = () => null;
/** 大きさが、その人が steps で書いた時間の全部のとき。どれも steps の中で書いた物なら、その分は大きさの一部。絵に入らない残りが、絵のどれか 1 つより長ければ、足しても大きさにならないので、入っていると言わない。 */
export const typedIn = (r: TrialRecord, actor: string, steps: number[]): Share => (ws) => {
  const mine = new Set(ws.flatMap((w) => w.steps));
  const left = sum(r.steps.filter((s) => steps.includes(s.step) && !mine.has(s.step)).map((s) => s.pace?.type ?? 0)) / MIN;
  return ws.length && ws.every((w) => w.actor === actor && w.steps.every((s) => steps.includes(s)) && left < w.min) ? "type" : null;
};

/** 挙げられた手で書いた物と、挙げられた元の資料。どの文が題を示すかは分からないので、名前だけを見せる。 */
export function docsOf(r: TrialRecord, steps: number[], facts: string[], share = apart): Docs | null {
  const all = latest(citedWrites(r, steps, facts)).slice(0, 4);
  if (!all.length) return null;
  const near = citedSteps(r, steps, facts);
  // 元は、どれを書くよりも前に見たか作った物だけ。後で開いた物は、書いた物の元ではない
  const start = Math.min(...all.map((w) => w.order));
  const here = (e: { place: Place; source: { step?: number; facts: string[] }; order: number }) =>
    e.place.kind !== "observation" && e.place.kind !== "voice" && e.order < start &&
    (near.includes(e.source.step ?? -1) || e.source.facts.some((f) => facts.includes(f)));
  const seen = [...r.trace.exposures.filter((e) => e.actor === all[0].actor), ...r.trace.productions.filter((p) => p.status === "committed")].filter(here);
  const sources = seen.filter((e, i) => seen.findIndex((x) => x.place.object === e.place.object) === i).sort((a, b) => Number(a.place.kind === "mail") - Number(b.place.kind === "mail")).slice(0, 3);
  return {
    type: "docs", trial: r.trial, actor: all[0].actor, times: 1,
    sources: sources.map((e) => ({ title: r.title(e.place), place: placeOf(e.place), fields: [] })),
    outputs: all.map((w) => outputOf(r, w, [], share(all), sources)),
  };
}

/** 引用のある物の 1 つの版か、席を離れてした仕事（deed）。書いた記録が残っていれば made、職場に初めからあった物なら、見た記録だけがある。 */
interface Quoted { place: Place; order: number; t: number; text: string; actor?: string; deed?: boolean; made?: Production; written?: Written; lines: Line[]; lacks?: Lack[] }
/** 1 つの物に見せる文の数。 */
const LINES = 3;

/** 引用を記録と 1 字ずつ照らし、合ったものだけを、書いてある物ごとに集める。見せる文は、返事ではなく記録から切り出す。 */
export function quotedIn(r: TrialRecord, shows: Shown[]): { found: Quoted[]; missed: number } {
  const writes = writtenOf(r);
  const made = r.trace.productions.filter((p) => p.status === "committed");
  // 席を離れてした仕事は、記録にある名前を文とみなす。始まりと同じ時刻に書いた・見た物は、その前のこと
  const deeds = r.facts.flatMap((f) => (f.type === "work_time" ? [{ deed: true, place: { kind: "observation", object: f.id! } as Place, source: { step: f.step, facts: [f.id!] }, order: Infinity, t: awayAt(f).from, text: String(f.name), actor: f.actor }] : []));
  const things = [...made, ...r.trace.exposures].filter((e) => e.place.kind !== "observation");
  const inTime = (a: { t: number; order: number }, b: { t: number; order: number }) => a.t - b.t || a.order - b.order;
  const all = [...things, ...deeds].sort(inTime);
  const stepOf = new Map(r.facts.map((f) => [f.id, f.step]));
  /** 事実が指す物。その事実を残した物、同じ手で書いた物、同じ手で見た物の順。 */
  const at = (fact: string) => {
    const same = all.filter((e) => e.source.step !== undefined && e.source.step === stepOf.get(fact));
    return [...all.filter((e) => e.source.facts.includes(fact)), ...same.filter((e) => "status" in e), ...same];
  };
  const has = (quote: string) => (e: { text: string }) => !!wordsAt(e.text, quote);
  const found: Quoted[] = [];
  /** 見た記録は、見た物を書いた記録に置き換える。同じ版の引用は 1 つに集める。 */
  const put = (e: Pick<Exposure, "place" | "order" | "t" | "text"> | (typeof all)[number], quote: string, key = "") => {
    const p = "status" in e ? e : made.findLast((p) => p.place.object === e.place.object && p.order < e.order && (!quote || has(quote)(p)));
    const written = p && writes.find((w) => w.facts.some((f) => p.source.facts.includes(f)) && w.place.object === p.place.object);
    const { place, order, t } = p ?? e, actor = p ? p.actor : "actor" in e ? e.actor : undefined;
    let q = found.find((x) => x.place.object === place.object && (p ? x.made === p || (written && x.written === written) : !x.made));
    if (!q) found.push((q = { place, order, t, ...(actor ? { actor } : {}), ...("deed" in e ? { deed: true } : {}), text: written?.text ?? (p ?? e).text, ...(p ? { made: p } : {}), ...(written ? { written } : {}), lines: [] }));
    if (!quote) return q;
    const { text } = p ?? e;
    for (const line of withoutMail(r.people, text.slice(...wordsAt(text, quote)!)).split("\n").map((x) => x.trim())) {
      const mark = clean(key) ? wordsAt(line, key) : undefined;
      if (clean(line) && !q.lines.some((l) => l.text === line)) q.lines.push({ text: line, ...(mark ? { words: [mark] } : {}) });
    }
    return q;
  };
  let missed = 0;
  /** 事実ごとの、引用で決まった物。 */
  const cited = new Map<string, Quoted>();
  for (const { fact, quote, key } of shows) {
    if (!clean(quote)) continue;
    // 指した行に無ければ、その文が初めに出てくる物から取る
    const near = at(fact).find(has(quote)), e = near ?? all.find(has(quote));
    const q = e && put(e, quote, key);
    if (!q) missed++;
    else if (near && !cited.has(fact)) cited.set(fact, q);
  }
  // 「無い」と言うのは、ほかの引用にある言葉が、名指しされた物に 1 度も出てこないときだけ
  const told = found.map((q) => ({ q, text: q.lines.map((l) => clean(l.text)).join("\n") }));
  const nothing = (q: Quoted, lack: Lack) => (q.lacks ??= []).push(lack);
  for (const { fact, lacks } of shows) {
    if (!lacks || !clean(lacks)) continue;
    const e = at(fact).find((x) => !("deed" in x));
    const q = e && put(e, "");
    if (q && !clean(q.text).includes(clean(lacks)) && told.some((x) => x.q !== q && x.text.includes(clean(lacks)))) nothing(q, { of: "word", word: lacks.trim() });
    else missed++;
  }
  for (const { fact, undone } of shows) {
    if (!undone) continue;
    const e = undone.did === "open" ? openable(r, things, undone.to, at(fact)) : at(fact)[0];
    const until = undone.before ? at(undone.before).find((x): x is Production => "status" in x) : undefined;
    const lack = e && undoneIn(r, undone, e.place, until, (word) => told.some((x) => x.text.includes(clean(word))));
    // 1 つの手で聞いて話すことがある。送らなかったことは、同じ事実からの引用がある物に付ける
    if (lack) nothing((undone.did === "send" && cited.get(fact)) || put(e, ""), lack);
    else missed++;
  }
  return { found: found.map((q) => ({ ...q, lines: q.lines.slice(0, LINES) })).filter((q) => q.lines.length || q.lacks).sort(inTime), missed };
}

/** 何行かを 1 つの文にする。決め手の位置は、つないだ文の中の位置に直す。 */
function joined(lines: Line[]): Line {
  const words = lines.flatMap((l, i) => (l.words ?? []).map(([a, b]): [number, number] => {
    const start = sum(lines.slice(0, i).map((x) => x.text.length + 1));
    return [a + start, b + start];
  }));
  return { text: lines.map((l) => l.text).join("\n"), ...(words.length ? { words } : {}) };
}
const words = (q: Quoted) => q.place.kind === "mail" || q.place.kind === "voice";
/** 引用が連絡だけか、席を離れてした仕事があれば、時刻の順に並べる。書類の文は、書いた・見た時の行動として入れる。 */
export function talkOf(r: TrialRecord, found: Quoted[]): Messages | null {
  return found.some((q) => q.deed) || found.every((q) => q.made && words(q)) ? inOrder(r, found) : null;
}
function inOrder(r: TrialRecord, found: Quoted[]): Messages {
  const list = found.map((q): Messages["list"][number] => {
    const line = { ...(q.lines.length ? joined(q.lines) : { text: r.title(q.place) }), ...(q.lacks && { lacks: q.lacks }) };
    return q.made && words(q) ? { ...messageOf(r, q.made), ...line } : { own: q.actor ?? r.trace.people[0].id, at: q.t, ...line, act: q.deed ? "away" : q.made ? "type" : "read" };
  });
  return { type: "messages", trial: r.trial, people: [...new Set(list.flatMap((m) => ("own" in m ? [m.own] : [m.from, m.to])))], list };
}
/** 引用のある物の絵。席を離れてした仕事の話と、書く前に見ていない物が引用にある話は、時刻の順に見せる。ほかは、元と書いた物に分ける。引用が元だけなら、steps でその後に書いた物を、名前だけ添える。 */
export function pictureOf(r: TrialRecord, found: Quoted[], who?: string, share = apart, steps: number[] = []): Docs | Messages {
  if (found.some((q) => q.deed)) return inOrder(r, found);
  const { docs, sources, outputs } = sorted(r, found, who, share);
  const start = Math.min(Infinity, ...outputs.map((q) => q.written?.order ?? q.order));
  // 同じ画面でも、書いた後に出た文は、元ではない
  const before = (q: Quoted) => r.trace.exposures.filter((e) => e.actor === docs.actor && e.place.object === q.place.object && e.order < start);
  const saw = (q: Quoted) => (q.order < start && q.made?.actor === docs.actor) || (before(q).length > 0 && q.lines.every((l) => before(q).some((e) => clean(e.text).includes(clean(l.text)))));
  if (!sources.every(saw)) return inOrder(r, found);
  if (outputs.length) return docs;
  const first = (q: Quoted) => Math.min(q.made?.actor === docs.actor ? q.order : Infinity, ...r.trace.exposures.filter((e) => e.actor === docs.actor && e.place.object === q.place.object).map((e) => e.order));
  const after = latest(writtenOf(r).filter((w) => w.actor === docs.actor && w.steps.some((s) => steps.includes(s)) && !sources.some((q) => q.place.object === w.place.object || first(q) > w.order)));
  const files = after.filter((w) => w.place.kind !== "mail"), all = (files.length ? files : after).slice(0, 4);
  return { ...docs, outputs: all.map((w) => ({ ...outputOf(r, w, [], share(all), []), act: "type" as const })) };
}
/** 引用のある物を、最後に書類を書いた社員の物と、その元に分ける。書いた物が連絡だけなら、課題の人（who）の物を先に取る。 */
export const sheetsOf = (r: TrialRecord, found: Quoted[], who?: string, share = apart): Docs => sorted(r, found, who, share).docs;
function sorted(r: TrialRecord, found: Quoted[], who?: string, share = apart): { docs: Docs; sources: Quoted[]; outputs: Quoted[] } {
  const made = found.flatMap((q) => (q.made?.actor ? [{ actor: q.made.actor, mail: words(q) }] : []));
  const actor = (made.findLast((x) => !x.mail) ?? made.findLast((x) => x.actor === who) ?? made.at(-1))?.actor;
  const mine = found.filter((q) => q.made?.actor === actor && actor);
  const outputs = mine.filter((q, i) => !mine.slice(i + 1).some((x) => x.place.object === q.place.object)).slice(-4);
  const sources = found.filter((q) => !outputs.includes(q)).slice(0, 3);
  const doc = (q: Quoted): Doc => ({ title: r.title(q.place), place: placeOf(q.place), fields: q.lines, ...(q.lacks && { lacks: q.lacks }) });
  const written = outputs.flatMap((q) => q.written ?? []), of = written.length === outputs.length ? share(written) : null;
  return {
    sources, outputs,
    docs: {
      type: "docs", trial: r.trial, actor: actor ?? who ?? r.trace.people[0].id, times: 1, sources: sources.map(doc),
      outputs: outputs.map((q) => (q.written ? { ...outputOf(r, q.written, q.lines, of, sources), doc: doc(q) } : { doc: doc(q), min: 0, act: "type" as const, of: null })),
    },
  };
}

/** 2 つ目からの元は、初めの元から写した字のこれだけを、ほかの元に無い字として足す。 */
const MORE = 0.2;
/** その人が steps で書いた物と、書く前に自分で開いて（受け取って）、中身を写した元。写した字が無い物は、開いていても元にしない。 */
export function copiedDocs(r: TrialRecord, actor: string, steps: number[], share = apart): Docs | null {
  const all = latest(writtenOf(r).filter((w) => w.actor === actor && w.steps.some((s) => steps.includes(s))));
  if (!all.length) return null;
  // 自分が書き込んだ後の画面と、書き込んだその書類は、元ではない。自分で作った書類も、開き直して別の物へ写せば元になる
  const began = (object: string) => Math.min(Infinity, ...r.trace.productions.filter((p) => p.actor === actor && p.place.object === object).map((p) => p.order));
  const from = (e: Exposure, w: Written) => e.order < w.order && (e.order < began(e.place.object) || (e.place.kind !== "app" && e.place.object !== w.place.object));
  const opened = r.trace.exposures.filter((e) => e.actor === actor && e.place.kind !== "observation")
    .map((e) => ({ ...e, text: e.place.kind === "app" ? prose(e.text).join("\n") : e.text }));
  // 開いた物のどれからも写していない物（元を開く前に書いた物など）は、並べない
  const copied = all.filter((w) => opened.some((e) => from(e, w) && copiedFrom(w, e).length)), made = (copied.length ? copied : all).slice(0, 4);
  const seen = opened.map((e) => ({ e, runs: [...new Set(made.filter((w) => from(e, w)).flatMap((w) => copiedFrom(w, e)))] }));
  const sources: typeof seen = [];
  const chars = (xs: string[]) => sum(xs.map((x) => x.length));
  while (sources.length < 3) {
    const rest = seen.filter(({ e }) => !sources.some((x) => x.e.place.object === e.place.object))
      .map(({ e, runs }) => ({ e, runs: runs.filter((x) => !sources.some((s) => s.e.text.includes(x))) })).sort((a, b) => chars(b.runs) - chars(a.runs))[0];
    if (!rest || !rest.runs.length || (sources.length && chars(rest.runs) < chars(sources[0].runs) * MORE)) break;
    sources.push(rest);
  }
  // 出さなかった元からだけ写した物も、絵には並べない
  const own = made.filter((w) => sources.some(({ e }) => from(e, w) && copiedFrom(w, e).length)), outputs = own.length ? own : made;
  const line = (text: string, run: string) => {
    const at = text.indexOf(run), from = text.lastIndexOf("\n", at) + 1, to = text.indexOf("\n", at + run.length);
    return text.slice(from, to < 0 ? undefined : to).trim();
  };
  return {
    type: "docs", trial: r.trial, actor, times: 1,
    sources: sources.map(({ e, runs }) => ({
      title: r.title(e.place), place: placeOf(e.place),
      fields: [...new Set(runs.filter((x) => e.text.includes(x)).sort((a, b) => b.length - a.length).map((x) => (line(e.text, x).length <= 120 ? line(e.text, x) : x)))].slice(0, LINES).map((text) => ({ text: withoutMail(r.people, text) })),
    })),
    outputs: outputs.map((w) => outputOf(r, w, [], share(outputs), [])),
  };
}

/** 同じ物に 2 度書いたら、後の方だけ。 */
const latest = (ws: Written[]) => ws.filter((w, i) => !ws.slice(i + 1).some((x) => x.place.object === w.place.object));

/** 同じ中身を書いた物の組。outputs は写した物。needed は、そのうちどうしても書く 1 か所（一番長い物。自分で書いた物が元なら、元が要る物なので無い）。減らせる時間は、残りの全部。 */
function copyGroups(r: TrialRecord, all: Written[]) {
  const out: { id: string; first: Written; same: Written[]; shared: Set<string>; source?: Exposure; outputs: { w: Written; min: number }[]; needed?: Written }[] = [];
  for (const { id } of r.trace.people) {
    const left = all.filter((w) => w.actor === id);
    while (left.length) {
      const first = left.shift()!;
      const same = left.filter((w) => {
        const both = common(first.parts, w.parts);
        return w.place.object !== first.place.object && both.size >= SAME_PARTS && Math.max(covered(first.text, w.text), covered(w.text, first.text)) >= 0.5;
      });
      if (!same.length) continue;
      for (const w of same) left.splice(left.indexOf(w), 1);
      const group = latest([first, ...same]); // 同じ物の書き直しは、書いた所の数に入れない
      const shared = new Set(same.flatMap((w) => [...common(first.parts, w.parts)]));
      const seen = r.trace.exposures
        .filter((e) => e.actor === id && e.place.kind !== "observation" && (e.t < first.t || (e.t === first.t && e.order < first.order)) && !group.some((w) => w.place.object === e.place.object))
        .map((e) => ({ e, n: common(partsOf(e.text), shared).size }))
        .sort((a, b) => b.n - a.n)[0];
      // 元が渡された物ならどれも写し、自分で書いた物が元なら 2 つ目からが写し
      const source = seen && seen.n * 2 >= shared.size ? seen.e : undefined;
      const outputs = (source ? group : group.slice(1)).map((w) => ({ w, min: w.min * covered(w.text, [source?.text ?? "", ...group.filter((x) => x !== w).map((x) => x.text)].join("\n")) }));
      out.push({ id, first, same, shared, source, outputs, needed: source && outputs.reduce((a, b) => (b.min > a.min ? b : a)).w });
    }
  }
  return out;
}

/** 同じ中身を、何か所にも書いた。 */
function copies(r: TrialRecord, all: Written[], worth = WORTH_MIN): Found[] {
  return copyGroups(r, all).flatMap(({ id, first, same, shared, source, outputs, needed }) => {
    const min = sum(outputs.map((x) => (x.w === needed ? 0 : x.min)));
    if (min < worth) return [];
    const { place, text } = source ?? first;
    const from = { title: r.title(place), place: placeOf(place), fields: fieldsOf(r, text, { only: shared }) };
    return [{
      key: `copy\n${id}\n${caseTitle(r, same[0].case) ?? from.title}`, trial: r.trial, kind: "effort" as const, actor: id, work: workOf(r, outputs.map((x) => x.w)),
      claim: { says: "copied" as const, about: caseTitle(r, same[0].case), from: thing(r, place), to: outputs.map(({ w }) => thing(r, w.place)) },
      ...took("copy", min),
      evidence: { type: "docs" as const, trial: r.trial, actor: id, sources: [from], outputs: outputs.map(({ w, min }) => ({ doc: { title: r.title(w.place), place: placeOf(w.place), fields: fieldsOf(r, w.text, { only: shared }) }, min: round(min), act: "copy" as const, of: w === needed ? null : "copy" as const })), times: 1 },
      asks: [{ to: id, text: `「${from.title}」の内容は、1 回の仕事で何か所に書いていますか` }, { to: id, text: "写した内容が食い違ったことは、直近 1 か月で何回ありましたか" }],
      steps: outputs.flatMap((x) => x.w.steps), facts: outputs.flatMap((x) => x.w.facts),
    }];
  });
}

/** 前の文に無かった行。 */
function added(before: string, after: string): string {
  const had = new Set(before.split("\n").map(clean));
  return after.split("\n").filter((l) => !had.has(clean(l))).join("\n");
}
/** 同じ人が書いた、同じ物の前の版。画面の欄は、書き足しと書き直しを見分けられないので見ない。 */
const before = (all: Written[], w: Written) => (w.place.kind === "app" ? undefined : all.findLast((x) => x.order < w.order && x.actor === w.actor && x.place.object === w.place.object));
/** 書き直した時間（分）。前の版の行を捨てて打った分だけで、足しただけの行は入れない。 */
function redoMin(old: Written, w: Written): number {
  const [gone, typed] = [clean(added(w.text, old.text)).length, clean(added(old.text, w.text)).length];
  return typed ? w.min * Math.min(1, gone / typed) : 0;
}

/** できた物を、その後に見た連絡のために書き直した。連絡を見ていない書き直しは、書き方の癖なので数えない。 */
function redone(r: TrialRecord, all: Written[]): Found[] {
  const by = new Map<string, { old: Written; w: Written; min: number }[]>();
  const [mails, caseOf] = [new Map(r.trace.productions.filter((p) => p.place.kind === "mail").map((p) => [p.place.object, p])), new Map(r.trace.cases.flatMap((c) => c.messages.map((id) => [id, c.key] as const)))];
  const asks = new Set(r.flow.messages.filter((m) => m.asks).map((m) => m.id));
  for (const w of all) {
    const old = before(all, w);
    const min = old ? redoMin(old, w) : 0;
    if (!old || !min || w.case === null) continue;
    // 同じ用件の中では、頼む形の連絡だけが書き直しの元になる
    const seen = (from: number, to: number) => r.trace.exposures.filter((e) => e.actor === w.actor && e.order > from && e.order < to).flatMap((e) => mails.get(e.place.object) ?? []);
    const known = new Set(seen(-1, old.order)); // 書く前に読んでいた連絡は、読み直しても書き直しの元ではない
    const cause = seen(old.order, w.order).filter((p) => !known.has(p))
      .findLast((p) => p.actor !== w.actor && caseOf.get(p.id) === w.case && (old.case !== w.case || p.source.facts.some((f) => asks.has(f))));
    if (!cause) continue;
    const key = `${w.actor}\n${cause.id}`;
    by.set(key, [...(by.get(key) ?? []), { old, w, min }]);
  }
  return [...by].flatMap(([key, xs]) => {
    const min = sum(xs.map((x) => x.min));
    if (min < WORTH_MIN) return [];
    const { actor } = xs[0].w;
    const things = latest(xs.map(({ w }) => w)).map((w) => thing(r, w.place));
    const from = r.trace.productions.find((p) => p.id === key.split("\n")[1])!;
    const about = caseTitle(r, xs[0].w.case)!;
    const by = from.from ?? from.actor;
    return [{
      key: `redo\n${actor}\n${about}`, trial: r.trial, kind: "effort" as const, actor, work: about,
      claim: { says: "redone" as const, about, things, after: from.source.facts[0] },
      ...took("type", min),
      evidence: {
        type: "docs" as const, trial: r.trial, actor, times: 1,
        sources: [{ title: r.title(from.place), place: placeOf(from.place), fields: fieldsOf(r, from.text) }],
        outputs: xs.map(({ old, w, min }) => ({ doc: { title: r.title(w.place), place: placeOf(w.place), fields: fieldsOf(r, added(old.text, w.text)) }, min: round(min), act: "type" as const, of: "type" as const })),
      },
      asks: [{ to: actor, text: `「${things[0].title}」を書き直すことは、月に何回ありますか` }, ...(by ? [{ to: r.who(by), text: `「${from.subject ?? about}」で伝えたことは、書き始める前に決まっていましたか` }] : [])],
      steps: xs.flatMap(({ w }) => w.steps), facts: [...from.source.facts, ...xs.flatMap(({ w }) => w.facts)],
    }];
  });
}

/** 同じ形とみなした物（書いた順）のうち、前の物を開かずに、はじめから書いたもの。 */
function startedOver(r: TrialRecord, id: string, alike: Written[], worth: number): Found | undefined {
  const group = alike.filter((w, i) => !alike.slice(0, i).some((x) => x.place.object === w.place.object || r.trace.exposures.some((e) => e.actor === id && e.place.object === x.place.object && e.order > x.order && e.order < w.order)));
  const min = sum(group.slice(1).map((w) => w.min));
  if (group.length < AGAIN || min < worth) return undefined;
  const title = r.title(group[0].place);
  return {
    key: `scratch\n${id}\n${title}`, trial: r.trial, kind: "effort", actor: id, work: workOf(r, group),
    claim: { says: "scratch", things: group.map((w) => thing(r, w.place)) },
    ...took("type", min),
    evidence: { type: "docs", trial: r.trial, actor: id, sources: [], outputs: group.map((w, i) => ({ doc: { title: r.title(w.place), place: placeOf(w.place), fields: fieldsOf(r, w.text) }, min: round(w.min), act: "type", of: i ? "type" : null })), times: group.length },
    asks: [{ to: id, text: `「${title}」を書くとき、前に書いた物やひな形を開いていますか` }],
    steps: group.flatMap((w) => w.steps), facts: group.flatMap((w) => w.facts),
  };
}

/** 同じ形の物を、毎回はじめから書いた。前の物を開いてから書いたなら、はじめからではない。 */
function scratch(r: TrialRecord, all: Written[], worth = WORTH_MIN): Found[] {
  const labels = (w: Written) => new Map(w.text.split("\n").flatMap((l) => {
    const { name, text } = lineOf(l);
    return name ? [[name, clean(text)] as const] : [];
  }));
  /** 置き場だけが違う同じ名前の文書か、同じ種類の物で欄の名前の半分より多くが同じ物。中身まで同じなら、同じ物の写し（copies で見る）。 */
  const sameForm = (a: Written, b: Written) => {
    if (a.place.object === b.place.object || covered(b.text, a.text) >= 0.5) return false;
    if (a.place.kind === "file" && b.place.kind === "file" && r.title(a.place) === r.title(b.place)) return true;
    const [x, y] = [labels(a), labels(b)];
    const both = [...x.keys()].filter((k) => y.has(k));
    return a.place.kind === b.place.kind && both.length >= SAME_PARTS && both.length * 2 > Math.max(x.size, y.size) && both.filter((k) => x.get(k) && y.get(k) && !x.get(k)!.includes(y.get(k)!) && !y.get(k)!.includes(x.get(k)!)).length >= 2;
  };
  const out: Found[] = [];
  for (const { id } of r.trace.people) {
    const left = all.filter((w) => w.actor === id && w.min >= 1);
    while (left.length) {
      const first = left.shift()!;
      const alike = [first, ...left.filter((w) => sameForm(first, w))];
      for (const w of alike.slice(1)) left.splice(left.indexOf(w), 1);
      const f = startedOver(r, id, alike, worth);
      if (f) out.push(f);
    }
  }
  return out;
}

/** 開いたが、書いた物のどれにも使わなかった物を読んだ時間。答えの場所が分からずに探したとみなす。 */
function searched(r: TrialRecord, all: Written[]): Found[] {
  const steps = new Map(r.steps.map((s) => [s.step, s]));
  return r.trace.segments.flatMap((seg) => {
    const mine = new Set(seg.steps);
    const used = all.filter((w) => w.actor === seg.actor && w.steps.some((s) => mine.has(s)));
    const wrote = new Set(used.flatMap((w) => [...w.parts]));
    if (!wrote.size) return [];
    const read = r.trace.exposures.filter((e) => e.source.step !== undefined && mine.has(e.source.step) && (e.place.kind === "file" || e.place.kind === "mail" || e.place.kind === "app") && !used.some((w) => w.place.object === e.place.object));
    const byPlace = new Map<string, Exposure[]>();
    for (const e of read) byPlace.set(e.place.object, [...(byPlace.get(e.place.object) ?? []), e]);
    const asked = new Set(r.trace.cases.find((c) => c.key === seg.case)?.messages.map((id) => r.trace.productions.find((p) => p.id === id)!.place.object));
    const vain = [...byPlace].filter(([object, es]) => !asked.has(object) && !es.some((e) => common(partsOf(e.text), wrote).size));
    const readMin = (es: Exposure[]) => sum([...new Set(es.map((e) => e.source.step!))].map((s) => steps.get(s)?.pace?.read ?? 0)) / MIN;
    const min = sum(vain.map(([, es]) => readMin(es)));
    if (vain.length < AGAIN || min < WORTH_MIN) return [];
    const about = caseTitle(r, seg.case) ?? r.title(used[0].place);
    return [{
      key: `find\n${seg.actor}\n${about}`, trial: r.trial, kind: "effort" as const, actor: seg.actor, work: caseTitle(r, seg.case),
      claim: { says: "searched" as const, about, places: vain.map(([, [e]]) => thing(r, e.place)) },
      ...took("find", min),
      evidence: { type: "docs" as const, trial: r.trial, actor: seg.actor, sources: vain.slice(0, 4).map(([, [e]]) => ({ title: r.title(e.place), place: placeOf(e.place), fields: fieldsOf(r, e.text).slice(0, 2) })), outputs: used.slice(0, 1).map((w) => ({ doc: { title: r.title(w.place), place: placeOf(w.place), fields: fieldsOf(r, w.text) }, min: round(min), act: "find" as const, of: "find" as const })), times: 1 },
      asks: [{ to: seg.actor, text: `「${about}」の答えは、最初にどこを見ますか` }],
      steps: [...new Set(vain.flatMap(([, es]) => es.map((e) => e.source.step!)))], facts: vain.flatMap(([, es]) => es.flatMap((e) => e.source.facts)),
    }];
  });
}

// ---- 疲れ ----

/** 席を離れていた間。 */
const awayOf = (r: TrialRecord, id: string) =>
  r.facts.filter((f) => f.type === "work_time" && ((f.people as string[] | undefined) ?? [f.actor]).includes(id)).map((f) => ({ ...awayAt(f), name: String(f.name), steps: f.actor === id && f.step ? [f.step] : [] }));
/** 割り込みの位置。一覧の数・根拠の絵・1 日の線は、どれもここから数える。 */
const interruptsOf = (day: ReturnType<typeof dayAsRecorded>, inside: (at: number) => boolean = () => true) => day.interruptions.filter((x) => inside(x.at)).map(({ at }) => ({ from: at, to: at }));
/** 課題と呼ぶかを決める、手を止めるしかなかった割り込み。 */
const stopsOf = (r: TrialRecord, id: string, day: ReturnType<typeof dayAsRecorded>) =>
  forcedStops(r.work!, day, (at) => r.trace.productions.some((p) => p.place.kind === "voice" && p.t === at && p.to?.includes(id)));

function strains(r: TrialRecord): Found[] {
  const { work } = r;
  if (!work) return [];
  return r.trace.people.flatMap(({ id }) => {
    const day = dayAsRecorded(work, id);
    if (!day.moments.length) return [];
    const out: Found[] = [];
    const [from, to] = [day.slots[0].from, day.slots.at(-1)!.to];
    const extra = (...fs: (keyof (typeof day.moments)[number]["up"])[]) => sum(day.moments.map((m) => sum(fs.map((f) => m.up[f])))) / MIN;
    const add = (claim: Claim, size: Size, span: { from: number; to: number; cases?: string[] }, ask: string, loss: number, counted?: Issue["counted"]) =>
      out.push({
        key: `${claim.says}\n${id}`, trial: r.trial, kind: "strain", actor: id, work: null, claim, size, ...(counted ? { counted } : {}), loss, asks: [{ to: id, text: ask }],
        evidence: { type: "day", trial: r.trial, actor: id, from, to, span },
        steps: r.steps.filter((s) => s.actor === id && s.pace && s.t > span.from && (s.began ?? s.t) < span.to).map((s) => s.step), facts: [],
      });

    const trips = awayOf(r, id);
    const stretch = noRest(work, id, day, trips);
    const inside = (at: number) => !stretch || (at >= stretch.from && at < stretch.to);
    const often = stopsOf(r, id, day).filter((x) => inside(x.at)).length >= STOPS;
    const stops = interruptsOf(day, inside);
    if (stretch) {
      const span = { from: stretch.from, to: stretch.to, cases: stretch.cases.map((x) => caseTitle(r, x)!) };
      const [first] = span.cases;
      const away = sum(trips.map((x) => Math.max(0, Math.min(x.to, span.to) - Math.max(x.from, span.from)))) >= BREAK_MIN * MIN;
      const due = work.cases.get(stretch.cases[0])?.due;
      const min = (span.to - span.from) / MIN;
      const ask = !first ? "席を離れる仕事の途中で、休みを取れる所はありますか" : `「${first}」${due === undefined ? "は、いつまでに要ると言われていますか" : `の ${hhmm(due)} の締め切りは、誰が決めていますか`}`;
      add({ says: "rest", ...span, away, stops: often ? stops.length : 0 }, often ? { of: "interrupt", value: stops.length, unit: "times" } : { of: "stretch", value: round(min), unit: "min" }, span, ask, extra("continuous", "interruption"), often ? stops : undefined);
    } else if (often) {
      const span = { from: stops[0].from, to: stops.at(-1)!.to };
      add({ says: "stops", ...span, stops: stops.length }, { of: "interrupt", value: stops.length, unit: "times" }, span, "手を止めずに作業できる時間は、1 日のいつ、何分ありますか", extra("interruption"), stops);
    }

    const late = day.moments.filter((m) => m.late);
    const lateMin = sum(late.map((m) => m.ms)) / MIN;
    if (lateMin >= LATE_MIN) add({ says: "late", min: lateMin }, { of: "late", value: round(lateMin), unit: "min" }, { from: late[0].t, to: late.at(-1)!.t + late.at(-1)!.ms }, "18:00 を過ぎて働く日は、月に何日ありますか", extra("late"));

    const tight = tightDues(work, day);
    if (tight) {
      const span = { from: tight.from, to: tight.to, cases: tight.cases.map((x) => caseTitle(r, x)!) };
      add({ says: "due", cases: span.cases, dues: tight.dues }, { of: "due", value: span.cases.length, unit: "times" }, span, `${tight.dues.map(hhmm).join("・")} の締め切りは、それぞれ誰が決めていますか`, extra("deadline"));
    }
    return out;
  });
}

// ---- 行き違い ----

/** seen は、社員が見た時刻。最後まで開かなければ null。社員でない人に送ったときなど、見たかどうかが記録に無ければ入れない。 */
export function messageOf(r: TrialRecord, p: Production): Message {
  const to = p.to?.[0] ?? "";
  const seen = r.trace.exposures.find((e) => (p.to ?? []).includes(e.actor) && r.trace.links.some((l) => l.production === p.id && l.exposure === e.id && l.kind === "handoff" && l.strength === "strong"));
  return { from: r.who(p.from ?? p.actor ?? ""), to: r.who(seen?.actor ?? to), at: p.t, text: withoutMail(r.people, p.subject && !p.text.startsWith(p.subject) ? `${p.subject}\n${p.text}` : p.text), ...(seen ? { seen: seen.t } : unopened(r.trace, r.flow, p) ? { seen: null } : {}), place: p.place.kind === "observation" ? "app" : p.place.kind, ref: { trial: r.trial, ...(p.source.step === undefined ? {} : { step: p.source.step }), facts: p.source.facts } };
}

/** 同じ問いとみなす、語の重なり。言い回しの違う同じ問いは 0.5 前後、同じ形で別の物を頼む連絡は 0.45 に届かない。 */
const SAME_WORDS = 0.45;
const WORDS = new Intl.Segmenter("ja", { granularity: "word" });
/** 中身を表す語。ひらがなだけの語は、どの文にも出るので数えない。 */
const wordsOf = (s: string) => [...WORDS.segment(s.normalize("NFKC"))].filter((x) => x.isWordLike && !/^\p{Script=Hiragana}+$/u.test(x.segment)).map((x) => x.segment);
/** 同じことを聞いているか。ファイルの置き場所・人の名前・どちらにもある切れ端（決まり文句）を除いた残りの、語の重なりで見る。 */
function sameQuestion(r: TrialRecord, a: string, b: string): boolean {
  const names = new Set(r.people.flatMap((p) => wordsOf(p.name)));
  const bits = (s: string) => withoutPath(s).split(/[\n。！？!?、,，「」『』()（）]+/).map((x) => x.trim()).filter((x) => clean(x));
  const [x, y] = [bits(a), bits(b)];
  const rest = (own: string[], other: string[]) => new Set(own.filter((l) => !other.includes(l)).flatMap(wordsOf).filter((w) => !names.has(w)));
  const [p, q] = [rest(x, y), rest(y, x)];
  if (!p.size || !q.size) return true;
  const both = common(p, q).size;
  return both / (p.size + q.size - both) >= SAME_WORDS;
}

/** 相手から来た連絡への答えか。返事と分かっているものと、相手が始めた題の続き。 */
const answers = (r: TrialRecord, m: FlowMessage) => {
  const topic = topicOf(m.subject ?? "");
  const opened = topic && r.flow.messages.find((x) => x.subject && topic.startsWith(topicOf(x.subject)));
  return r.flow.messages.some((x) => x.asks && x.reply?.id === m.id) || (!!opened && opened !== m && m.to.includes(opened.from));
};
/** 返事の要る連絡。聞かれたことへの答えは、頼む形の文があっても、返事が来るまでは待っているとみなさない。 */
const asksOf = (r: TrialRecord) => new Set(r.flow.messages.filter((m) => m.asks && (m.reply || !answers(r, m))));
/** 返事を待つ頼みごと。声には題が無いので、相手に声で聞かれた後、その人に初めてかけた声も答えとみなす。 */
const awaitedOf = (r: TrialRecord) => [...asksOf(r)].filter((m) => {
  const past = r.flow.messages.slice(0, r.flow.messages.indexOf(m)).filter((x) => !x.subject);
  return m.subject || !m.to.some((to) => {
    const last = past.findLast((x) => (x.from === to && x.to.includes(m.from)) || (x.from === m.from && x.to.includes(to)));
    return last?.from === to && last.asks;
  });
});
/** 頼みごとの返事が来た時刻。相手の 1 人ずつが、同じ用件で初めに返した時まで（何人にも頼んでいれば、その一番後）。返事か決められない連絡が相手から来ていれば、その時までとし、確かに待っていた分だけを数える。来なければ、限りなく後。 */
function repliedAt({ flow: { messages }, trace }: TrialRecord, m: FlowMessage): number {
  const caseOf = (x: FlowMessage) => {
    const p = trace.productions.find((p) => p.source.facts.includes(x.id));
    return p && trace.cases.find((c) => c.messages.includes(p.id))?.key;
  };
  const back = messages.slice(messages.indexOf(m) + 1).filter((x) => m.to.includes(x.from) && x.to.includes(m.from));
  const own = caseOf(m), sure = messages.find((x) => x.id === m.reply?.id);
  const first = m.to.flatMap((to) => back.find((x) => x.from === to && (x === sure || (own !== undefined && caseOf(x) === own)))?.t ?? []);
  return first.length ? Math.max(...first) : (sure ?? (m.uncertainReply ? back[0] : undefined))?.t ?? Infinity;
}

function gaps(r: TrialRecord): Found[] {
  const { trace, flow } = r;
  const out: Found[] = [];
  const inside = (id: string) => trace.people.some((p) => p.id === id);
  const staff = staffOf(trace.people);
  const production = (fact: string) => trace.productions.find((p) => p.source.facts.includes(fact))!;
  const caseOf = (p: Production) => caseTitle(r, trace.cases.find((c) => c.messages.includes(p.id))?.key ?? null);
  const own = (actor: string, from: number, to: number) => {
    const s = r.steps.find((x) => x.actor === actor && x.t > from && x.t <= to && !["wait", "finish"].includes((x.action as Action | null)?.type ?? "finish"));
    return s ? [{ own: actor, at: s.began ?? s.t, text: actText(r, s), act: actOf(s) }] : [];
  };
  const asking = asksOf(r);
  const about = (m: FlowMessage) => (m.subject && topicOf(m.subject)) || short(m.body);

  for (const d of trace.deliveries) {
    if (d.result !== "not_seen") continue;
    const want = trace.expectations.find((x) => x.id === d.expectation)!;
    const p = trace.productions.find((x) => x.id === want.production)!;
    const from = p.from ?? p.actor;
    // 席に戻ってメールが届いてから、読む間があったときだけ
    const mail = p.place.kind === "mail" && r.facts.find((f) => f.type === "mail_received" && f.actor === want.to && f.mail_id === p.place.object);
    if (!from || !unopened(r.trace, r.flow, p) || d.until - (mail ? mail.t : p.t) < SLOW_REPLY_MIN * MIN) continue;
    // 聞かれてもいないことへの返事（お礼・承知しました）は、見られなくても困らない
    const m = flow.messages.find((x) => p.source.facts.includes(x.id));
    const before = m && flow.messages.find((x) => x.reply?.id === m.id);
    if (m && before && !before.asks && !m.asks) continue;
    const topic = m ? about(m) : r.title(p.place);
    const voice = p.place.kind === "voice";
    out.push({
      key: `unseen\n${from}\n${want.to}\n${topic}`, trial: r.trial, kind: "gap", actor: want.to, work: caseOf(p),
      claim: { says: "unseen", from, fact: p.source.facts[0], voice },
      size: { of: "unseen", value: 1, unit: null }, loss: SLOW_REPLY_MIN,
      evidence: { type: "messages", trial: r.trial, people: [r.who(from), want.to], list: [messageOf(r, p), ...own(want.to, p.t, d.until)] },
      asks: [{ to: want.to, text: `「${topic}」のことは、いつ、どこで知りますか` }, { to: r.who(from), text: `「${topic}」のことを、誰に、どうやって知らせていますか` }],
      steps: p.source.step === undefined ? [] : [p.source.step], facts: p.source.facts,
    });
  }

  for (const m of awaitedOf(r)) {
    if (m.to.length > 2 || !inside(m.from) || m.unknown || m.uncertainReply) continue;
    const to = m.reply?.by ?? m.to.find((x) => inside(x) && x !== m.from);
    if (!to || !inside(to) || !(staff.has(m.from) || staff.has(to))) continue;
    const end = Math.min(repliedAt(r, m), trace.until);
    const inHouse = staff.has(m.from); // 職場の外の人の待ちは、職場が失った時間ではない
    const waited = sum(waitsOf(r, m.from).filter((w) => w.on.has(m.id)).map((w) => Math.max(0, Math.min(end, w.to) - Math.max(m.t, w.from)))) / MIN;
    if (waited < SLOW_REPLY_MIN) continue;
    const p = production(m.id);
    if (!m.reply && p.source.step === undefined) continue; // 台本から届く頼みごとは、頼んだ人が返事を待っているか分からない
    const back = m.reply && production(m.reply.id);
    out.push({
      key: `wait\n${m.from}\n${to}`, trial: r.trial, kind: "gap", actor: m.from, work: caseOf(p),
      claim: { says: "waited", on: to, ask: m.id, ...(m.reply ? { back: m.reply.id } : {}) },
      ...(inHouse ? took("wait", waited) : { size: { of: "blocked", value: 1, unit: "trials" }, loss: WORTH_MIN }),
      evidence: { type: "messages", trial: r.trial, people: [m.from, to], list: [messageOf(r, p), ...(back ? [messageOf(r, back)] : []), ...own(m.from, end, trace.until)], ...(inHouse ? { wait_min: round(waited) } : {}) },
      asks: [{ to, text: `「${about(m)}」のような連絡には、いつ気づきますか` }, ...(inHouse ? [{ to: m.from, text: "返事を待つ間、ほかにどの仕事を進めていますか" }] : [])],
      steps: [p, ...(back ? [back] : [])].flatMap((x) => x.source.step ?? []), facts: [...p.source.facts, ...(back?.source.facts ?? [])],
    });
  }

  // 1 つの用件を進めるのに、何人にも確かめた
  for (const seg of trace.segments) {
    const ms = [...asking].filter((m) => !answers(r, m) && m.to.length === 1 && m.from === seg.actor && m.to[0] !== m.from && seg.steps.includes(production(m.id).source.step!));
    const to = [...new Set(ms.map((m) => m.to[0]))];
    if (to.length < AGAIN) continue;
    const ps = ms.map((m) => production(m.id));
    const work = caseTitle(r, seg.case);
    out.push({
      key: `many\n${seg.actor}\n${work}`, trial: r.trial, kind: "gap", actor: seg.actor, work,
      claim: { says: "many", to, asks: ms.map((m) => m.id) },
      size: { of: "asked", value: ms.length, unit: "times" }, loss: (to.length - 1) * WORTH_MIN,
      evidence: { type: "messages", trial: r.trial, people: [seg.actor, ...to.map(r.who)], list: ps.map((p) => messageOf(r, p)) },
      asks: [{ to: seg.actor, text: `「${work ?? about(ms[0])}」で、確かめる相手と順番は、どこに書いてありますか` }, { to: r.who(to[0]), text: `「${about(ms[0])}」のような確認は、週に何回来ますか` }],
      steps: ps.flatMap((p) => p.source.step ?? []), facts: ps.flatMap((p) => p.source.facts),
    });
  }

  const made = new Set(trace.productions.filter((p) => p.actor && p.status === "committed" && (p.place.kind === "file" || p.place.kind === "app")).map((p) => `${p.actor}\n${trace.segments.find((s) => s.actor === p.actor && s.steps.includes(p.source.step!))?.case}`));
  for (const { id } of trace.people) {
    // 物を作る頼みごとは、問い合わせに数えない
    const left = flow.messages.filter((m) => m.asks && m.to.length === 1 && m.to[0] === id && m.from !== id && !made.has(`${id}\n${trace.cases.find((c) => c.messages.includes(production(m.id).id))?.key}`));
    while (left.length) {
      const first = left.shift()!;
      const same = left.filter((x) => sameQuestion(r, `${about(first)}\n${first.body}`, `${about(x)}\n${x.body}`));
      for (const x of same) left.splice(left.indexOf(x), 1);
      const all = [first, ...same];
      if (all.length < AGAIN) continue;
      const from = [...new Set(all.map((m) => m.from))];
      const ps = all.map((m) => production(m.id));
      out.push({
        key: `asked\n${id}\n${from.length === 1 ? from[0] : ""}`, trial: r.trial, kind: "gap", actor: id, work: caseOf(ps[0]),
        claim: { says: "asked", from, asks: all.map((m) => m.id) },
        size: { of: "asked", value: all.length, unit: "times" }, loss: Math.max(0, all.length - 1) * WORTH_MIN,
        evidence: { type: "messages", trial: r.trial, people: [...from.map(r.who), id], list: ps.map((p) => messageOf(r, p)) },
        asks: [{ to: id, text: `「${about(first)}」と同じ問い合わせは、週に何回来ますか` }],
        steps: ps.flatMap((p) => p.source.step ?? []), facts: ps.flatMap((p) => p.source.facts),
      });
    }
  }
  return out;
}

export function findIn(r: TrialRecord): Found[] {
  const all = writtenOf(r);
  const copied = copies(r, all);
  return [...copied, ...redone(r, all), ...scratch(r, notCopied(all, copied)), ...searched(r, all), ...strains(r), ...gaps(r)];
}
/** 書き写しに数えた物は、「はじめから書いた」とは言わない。 */
function notCopied(all: Written[], copied: Found[]): Written[] {
  const written = new Set(copied.flatMap(({ claim }) => (claim.says === "copied" ? claim.to.map((x) => x.object) : [])));
  return all.filter((w) => !written.has(w.place.object));
}
/** 分の線を外して拾った、書き写しと書き起こし。ほかの回で課題になったものが、この回でも起きたかを見る。 */
export function alsoIn(r: TrialRecord): Found[] {
  const all = writtenOf(r);
  return [...copies(r, all, 0), ...scratch(r, notCopied(all, copies(r, all)), 0)];
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[(xs.length - 1) >> 1];
/** 1 回に何度も起きたら、その中の一番大きいもの。試行の順。 */
export const topOf = (found: Found[]): Found[] => [...new Set(found.map((f) => f.trial))].sort((a, b) => a - b).map((trial) => found.filter((f) => f.trial === trial).reduce((a, b) => (b.loss > a.loss ? b : a)));
/** 大きさが真ん中の回のもの。 */
export const middle = <T extends { size: Size }>(each: T[]): T => each.find((f) => f.size.value === median(each.map((x) => x.size.value)))!;
/** 拾った出来事を、試行をまたいで 1 件にしたもの。more は、拾う線（分）に届かなかった回で、同じ見つけ方で見つかったもの。 */
export interface FoundGroup { key: string; found: Found[]; more: Found[] }
export function groupsOf(records: TrialRecord[], ok: (f: Found) => boolean): FoundGroup[] {
  const groups = new Map<string, Found[]>();
  for (const f of records.flatMap(findIn).filter(ok)) groups.set(f.key, [...(groups.get(f.key) ?? []), f]);
  const more = records.map((r) => ({ trial: r.trial, all: alsoIn(r).filter(ok) }));
  return [...groups].map(([key, found]) => ({ key, found, more: more.flatMap(({ trial, all }) => (found.some((f) => f.trial === trial) ? [] : all.filter((f) => f.key === key))) }));
}
/** 同じ形の物の並び。文書なら、同じフォルダーの別の名前か、別のフォルダーの同じ名前の、どちらか 1 つだけが違う物。件ごとに同じ名前を付けた別の書類（A の確認と A の返事）は、名前が同じでも分ける。1 番多くそろう並びを選び、同じ数なら、規則が拾った物（own）を多く含む方。 */
function oneForm(ws: Written[], own: Set<string>): Written[] {
  const rows = new Map<string, Written[]>();
  for (const w of ws) {
    const at = w.place.object.lastIndexOf("/");
    const keys = w.place.kind === "file" ? [`フォルダー\n${w.place.object.slice(0, at)}`, `名前\n${w.place.object.slice(at + 1)}`] : [w.place.kind];
    for (const k of keys) rows.set(k, [...(rows.get(k) ?? []), w]);
  }
  const score = (xs: Written[]) => [new Set(xs.map((w) => w.place.object)).size, xs.filter((w) => own.has(w.place.object)).length];
  return [...rows.values()].reduce((a, b) => (score(b)[0] - score(a)[0] || score(b)[1] - score(a)[1]) > 0 ? b : a, []);
}
/** どれが同じ形の物かは、欄の名前だけでは決まらない。見直しで挙がった手（facts）から、同じ数え方で数え直す。 */
export function recount(r: TrialRecord, { claim, actor }: Found, facts: string[], own: string[]): Found | undefined {
  if (claim.says !== "scratch") return undefined;
  const steps = citedSteps(r, [], facts);
  return startedOver(r, actor, oneForm(writtenOf(r).filter((w) => w.actor === actor && w.steps.some((s) => steps.includes(s))), new Set(own)), 0);
}
/** 拾った出来事で書いた物の置き場。 */
export const placesIn = (r: TrialRecord, f: Found): string[] => r.trace.productions.filter((p) => f.steps.includes(p.source.step!)).map((p) => p.place.object);
/** 拾った出来事が指す物。見直す人が、題だけでは分からない物を見分けるために渡す。 */
export function thingsIn(r: TrialRecord, f: Found): string {
  const made = r.trace.productions.filter((p) => p.status === "committed" && f.steps.includes(p.source.step!));
  const caseOf = (step: number) => caseTitle(r, r.trace.segments.find((s) => s.steps.includes(step))?.case ?? null);
  return [...new Set(made.map((p) => `「${r.title(p.place)}」${caseOf(p.source.step!) ? `（用件「${caseOf(p.source.step!)}」）` : ""}`))].join("・");
}

// ---- 人ごとの 1 日の線 ----

type Act = DayView["acts"][number]["act"];

/** 1 手の時間を、したことごとに分ける。 */
function split(p: Pace): [Act, number][] {
  const copied = p.typed_chars ? p.copied_chars / p.typed_chars : 0;
  return [["read", p.read], ["think", p.think], ["operate", p.operate], ["speak", p.speak], ["type", p.type * (1 - copied)], ["copy", p.type * copied]];
}
const actOf = (s: ActorStepRecord): Act => split(s.pace ?? noPace()).reduce((a, b) => (b[1] > a[1] ? b : a))[0];

function actText(r: TrialRecord, s: ActorStepRecord): string {
  const made = r.trace.productions.find((p) => p.source.step === s.step);
  const a = s.action as Action | null;
  if (made) return r.title(made.place);
  if (a?.type === "read_file") return r.title({ kind: "file", object: a.path });
  if (a?.type === "read_mail") return r.title({ kind: "mail", object: a.id });
  const seen = r.trace.exposures.find((e) => e.source.step === s.step && e.place.kind === "app");
  return (seen && r.title(seen.place)) ?? caseTitle(r, r.trace.segments.find((x) => x.steps.includes(s.step))?.case ?? null) ?? "";
}

/** この連絡が、どの用件のものか。 */
function caseOfAsk(r: TrialRecord, id: string): string | undefined {
  const p = r.trace.productions.find((x) => x.source.facts.includes(id));
  return p && r.trace.cases.find((c) => c.messages.includes(p.id))?.key;
}

/**
 * 返事などを待っていた間。頼みごとの返事を待っていなければ、休みと区別が付かないので、評価役が課題の手に挙げたもの（cited）だけを入れる。
 * 待っているのは、待つ前に最後にまとめて頼んだ物の返事（on）とみなす。その前に頼んでまだ来ていない物（pending）は、同じ相手に、同じ題か同じ用件で頼んだ物だけを入れる。後から別のことを頼んだら、前の返事のために待っているのか、記録からは決められない。同じ用件で同じ人に後から別の指示を出したときも、待っているのは後の指示の返事とみなす。
 * 次の手が無い最後の待ちは、本人が待つと決めた分まで。その後は、1 日の終わりまで記録が無いだけ。
 */
function waitsOf(r: TrialRecord, actor: string, cited: number[] = []): { from: number; to: number; step: number; on: Set<string>; pending: Set<string> }[] {
  const mine = r.steps.filter((s) => s.actor === actor);
  const rests = mine.filter((s) => (s.action as { type?: string } | null)?.type === "wait").map((s) => s.t);
  const asked = awaitedOf(r).filter((m) => m.from === actor).map((m) => ({ id: m.id, t: m.t, back: repliedAt(r, m), to: m.to.filter((x) => x !== actor).toSorted(), topic: topicOf(m.subject ?? ""), key: caseOfAsk(r, m.id), batch: rests.filter((t) => t < m.t).length }));
  const alike = (a: (typeof asked)[number], b: (typeof asked)[number]) => (a.topic !== "" && a.topic === b.topic) || (a.key !== undefined && a.key === b.key);
  return mine.flatMap((s, i) => {
    const a = s.action as { type?: string; minutes?: number } | null;
    if (a?.type !== "wait") return [];
    const to = mine[i + 1] ? mine[i + 1].began ?? mine[i + 1].t : Math.min(r.trace.until, s.t + (a.minutes ?? Infinity) * MIN);
    const sent = asked.filter((m) => m.t <= s.t), pending = sent.filter((m) => m.back > s.t);
    const last = sent.filter((m) => m.batch === Math.max(...sent.map((x) => x.batch)));
    const on = pending.filter((m) => {
      const later = last.filter((x) => x.t > m.t && alike(x, m));
      return (last.includes(m) && !m.to.every((id) => later.some((x) => x.to.includes(id)))) || later.some((x) => x.to.join() === m.to.join() && pending.includes(x));
    });
    const ids = (ms: typeof asked) => new Set(ms.map((m) => m.id));
    return (pending.length || (mine[i + 1] && cited.includes(s.step))) && to > s.t ? [{ from: s.t, to, step: s.step, on: ids(on), pending: ids(pending) }] : [];
  });
}

type Cited = Pick<Finding, "effect" | "work_process_kind" | "steps" | "evidence">;
/** 1 人（id）が、挙げられた課題の返事を待った時間（分）。数えるのは、挙げられた頼みごとと、挙げられた待ちの間に返事を待っていた同じ用件の頼みごとの、返事が来るまで。ほかの頼みごとの返事を待っていた間と、模擬に居ないので返事の来ない人（comes が false）を待っていた間は数えない。 */
function waitedFor(r: TrialRecord, id: string, { effect, steps, evidence: { facts } }: Cited): number {
  const quiet = effect === "minor" || effect === "left_wrong";
  let cases: Set<string> | undefined;
  const same = (key?: string) => key !== undefined && (cases ??= new Set(citedCases(r, steps, facts))).has(key);
  const mine = awaitedOf(r).filter((m) => m.from === id).map((m) => {
    const p = r.trace.productions.find((x) => x.source.facts.includes(m.id));
    return { id: m.id, from: m.t, to: repliedAt(r, m), comes: m.to.some((x) => x !== id && r.trace.people.some((o) => o.id === x)), cited: facts.includes(m.id) || steps.includes(p?.source.step ?? -1), key: caseOfAsk(r, m.id) };
  });
  return sum(waitsOf(r, id, steps).map((w) => {
    const listed = steps.includes(w.step), open = mine.filter((m) => (listed ? w.pending : w.on).has(m.id));
    if (listed && !open.length) return w.to - w.from;
    const ours = open.filter((m) => m.comes && (listed ? m.cited || same(m.key) : m.cited && !quiet));
    return ours.length ? Math.min(w.to, Math.max(...ours.map((m) => m.to))) - Math.max(w.from, Math.min(...ours.map((m) => m.from))) : 0;
  })) / MIN;
}

/**
 * 評価役が挙げた課題で 1 人（id）が失った時間（分）を、何に使ったかごとに測る。数えるのは、その課題が無ければ要らなかった分だけ。何人もの分を足すと、だれも失っていない長さになる。
 * 間違いのある物をはじめに書いた・読んだ時間は、間違えなくても要るので数えない。小さな引っかかり（minor）と、直されないまま終わった間違い（left_wrong）の課題では、挙げた手そのものが、待った手か、挙げた物の書き直しのときだけ数える。
 */
export function lostIn(r: TrialRecord, f: Cited, id: string, all = writtenOf(r)): Record<"wait" | "type" | "copy" | "find", number> {
  const { steps } = f, [detour, cited] = [f.effect === "detour", (w: Written) => w.steps.some((s) => steps.includes(s))];
  const again = all.filter((w) => w.actor === id && cited(w)).flatMap((w) => {
    const old = before(all, w);
    return old && (detour || cited(old)) ? redoMin(old, w) : [];
  });
  // 同じ中身をもう一度書いた分。規則で拾った書き写しと同じく、どうしても書く 1 か所を除いた残りまで。初めに書いた物だけが挙がっていれば、要らなかった分は無い
  const twice = detour && f.work_process_kind === "duplicate_or_rework" ? copyGroups(r, all).flatMap((g) => {
    const mine = g.outputs.filter((x) => x.w.actor === id && cited(x.w)), spare = sum(g.outputs.map((x) => (x.w === g.needed ? 0 : x.min)));
    return mine.some((x) => x.w.place.object !== g.first.place.object) ? [Math.min(spare, sum(mine.map((x) => x.min)))] : [];
  }) : [];
  const vain = new Set(detour ? searched(r, all).flatMap((x) => x.steps) : []);
  return {
    wait: waitedFor(r, id, f), type: sum(again), copy: sum(twice),
    find: sum(r.steps.map((s) => (s.actor === id && vain.has(s.step) && steps.includes(s.step) ? s.pace?.read ?? 0 : 0))) / MIN,
  };
}

/** 規則が拾わず、見直しで起きたと分かった回の大きさ。見直しが挙げた手（facts）の間に、拾った回と同じ量を測る。書いた分は、題が言う所（written-lines.ts）で測るので、ここでは測らない。測れない量なら無い。 */
export function gauge(r: TrialRecord, id: string, of: Size["of"], facts: string[]): { size: Size; loss: number; counted?: Issue["counted"] } | undefined {
  const steps = citedSteps(r, [], facts);
  if (of === "wait" || of === "find") return took(of, lostIn(r, { effect: "detour", work_process_kind: "duplicate_or_rework", steps, evidence: { facts } as Finding["evidence"] }, id)[of]);
  if (!r.work || !Object.hasOwn(BURDENS, of)) return undefined;
  const { size, ...rest } = measure(r, id, r.steps.filter((s) => s.actor === id && steps.includes(s.step)).map((s) => ({ from: s.began ?? s.t, to: s.t })), of as BurdenOf);
  return size && { size, ...rest };
}

/** 1 人が spans の間に払った、名指しの量と、それで失った分（分）。測れなければ size は無い。位置で数える量には、数えた位置（counted）を添える。 */
export function measure(r: TrialRecord, id: string, spans: { from: number; to: number }[], count: BurdenOf): { size?: Size; counted?: Issue["counted"]; loss: number } {
  const inside = (t: number) => spans.some((s) => s.from <= t && t < s.to);
  const day = dayAsRecorded(r.work!, id);
  const slots = day.slots.filter((s) => inside(s.from));
  // 続きの長さは、挙がった仕事の所で切らずに、その続きの終わりまで
  let going = false;
  const moments = day.moments.filter((m, i, all) => {
    going = inside(m.t) || (going && m.t - (all[i - 1].t + all[i - 1].ms) < BREAK_MIN * MIN);
    return inside(m.t) || (count === "stretch" && going);
  });
  const pace = (of: (p: Pace) => number) => sum(slots.map((s) => of(s.visit.pace))) / MIN;
  const copied = (p: Pace) => (p.typed_chars ? (p.type * p.copied_chars) / p.typed_chars : 0);
  const extra = (f: keyof (typeof moments)[number]["up"]) => sum(moments.map((m) => m.up[f])) / MIN;
  const min = (of: Timed, value: number, loss = value) => (round(value) ? { ...took(of, value), loss } : { loss: 0 });
  const times = (of: "interrupt" | "due", value: number, loss: number) => (value ? { size: { of, value, unit: "times" } as Size, loss } : { loss: 0 });
  if (count === "copy") return min("copy", pace(copied));
  if (count === "read") return min("read", pace((p) => p.read));
  if (count === "type") return min("type", pace((p) => p.type));
  if (count === "away") {
    const trips = awayOf(r, id).filter((x) => slots.some((s) => s.from <= x.from && x.from < s.to)).map(({ from, to }) => ({ from, to }));
    return { ...min("away", sum(trips.map((x) => x.to - x.from)) / MIN), ...(trips.length ? { counted: trips } : {}) };
  }
  if (count === "late") return min("late", sum(moments.filter((m) => m.late).map((m) => m.ms)) / MIN, extra("late"));
  if (count === "interrupt") {
    const counted = interruptsOf(day, inside);
    return { ...times("interrupt", counted.length, extra("interruption")), ...(counted.length ? { counted } : {}) };
  }
  if (count === "due") return times("due", new Set(slots.flatMap((s) => r.work!.cases.get(s.case)?.due ?? [])).size, extra("deadline"));
  if (count === "stretch") return min("stretch", Math.max(0, ...moments.map((m) => m.since)) / MIN, extra("continuous"));
  return { loss: count === "long_day" ? extra("long_day") : pace((p) => p.think + p.operate + p.speak) };
}

export function daysOf(r: TrialRecord): DayView[] {
  const { work } = r;
  if (!work) return [];
  return r.trace.people.flatMap(({ id }) => {
    const day = dayAsRecorded(work, id);
    if (!day.slots.length) return [];
    const acts: DayView["acts"] = [];
    const put = (from: number, to: number, act: Act, title: string | null, steps: number[]) => {
      if (to > from) acts.push({ from, to, act, title, steps });
    };
    for (const s of r.steps) {
      if (s.actor !== id || !s.pace || !paceMs(s.pace) || (s.action as Action | null)?.type === "wait" || (s.action as Action | null)?.type === "finish") continue;
      // 1 分に満たない分は、その手で一番長いことに入れる
      const parts = split(s.pace).filter(([, ms]) => ms > 0);
      const top = parts.reduce((a, b) => (b[1] > a[1] ? b : a));
      const shown = parts.filter((x) => x === top || x[1] >= MIN);
      const scale = (s.t - (s.began ?? s.t)) / sum(shown.map(([, ms]) => ms));
      let t = s.began ?? s.t;
      for (const [act, ms] of shown) put(t, (t += ms * scale), act, actText(r, s), [s.step]);
    }
    for (const { from, to, step } of waitsOf(r, id)) put(from, to, "wait", null, [step]);
    for (const { from, to, name, steps } of awayOf(r, id)) put(from, to, "away", name, steps);
    acts.sort((a, b) => a.from - b.from);
    const line: DayView["acts"] = [];
    let end = acts[0]?.from ?? 0;
    for (const { act, title, steps, ...at } of acts) {
      const [from, to] = [Math.round(at.from), Math.round(at.to)];
      if (from - end >= BREAK_MIN * MIN) line.push({ from: end, to: from, act: "rest", title: null, steps: [] });
      const last = line.at(-1);
      // 1 本にするのは、間に何も無く続いた同じことだけ。席を立つのは、続いていても 1 回ずつ
      if (last && last.act === act && last.title === title && act !== "away") {
        last.to = Math.max(last.to, to);
        last.steps.push(...steps.filter((s) => !last.steps.includes(s)));
      } else line.push({ from, to, act, title, steps: [...steps] });
      end = Math.max(end, to);
    }
    const strain = day.moments.map((m) => ({ t: Math.round(m.t + m.ms / 2), v: Math.round((1 + m.more / m.ms) * 1000) / 1000 }));
    return [{ trial: r.trial, actor: id, acts: line, interrupts: interruptsOf(day).map((x) => x.from), dues: day.dues, strain }];
  });
}

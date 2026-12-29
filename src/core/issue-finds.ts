// 1 回の試行の記録から、課題になりそうな出来事を決まった規則で拾う（AI は使わない）。
// どの仕事にも出る読み書き・返事・忙しさは課題と呼ばない。下の線を越えたものだけを拾う。
import type { Action } from "./actions.ts";
import { dayAsRecorded, readWork, hasPace, type Work } from "./burden.ts";
import type { DayView, Doc, Issue, Message, Size } from "./issues.ts";
import { noPace, paceMs, type Pace } from "./pace.ts";
import type { ActorStepRecord, FactBase } from "./records.ts";
import { forcedStops, noRest, tightDues } from "./rest.ts";
import { formatClock } from "./schema.ts";
import { readJson, type RecordStore } from "./store.ts";
import { recordsOf } from "./trace-input.ts";
import { BREAK_MIN } from "./trace-segments.ts";
import { buildWorkTrace, type Exposure, type Place, type Production, type WorkTrace } from "./trace.ts";
import { buildWorkFlow, similarity, SLOW_REPLY_MIN, topicOf, type FlowMessage, type WorkFlow } from "./work-flow.ts";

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
export interface Found extends Pick<Issue, "kind" | "title" | "actor" | "work" | "size" | "evidence" | "asks"> {
  key: string;
  trial: number;
  steps: number[];
  facts: string[];
  /** 失った分（分）。並べるためだけに使う。 */
  loss: number;
}

export interface TrialRecord {
  trial: number;
  store: RecordStore;
  steps: ActorStepRecord[];
  facts: FactBase[];
  trace: WorkTrace;
  flow: WorkFlow;
  /** 人の時間が残っている試行だけ。 */
  work?: Work;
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
  const subject = new Map(trace.productions.filter((p) => p.place.kind === "mail").map((p) => [p.place.object, topicOf(p.subject ?? "")]));
  // 職場の外の人は、差出人の名前で呼ぶ
  const outside = new Map<string, string>();
  const collect = (v: unknown): void => {
    if (!v || typeof v !== "object") return;
    const { from, from_name } = v as Record<string, unknown>;
    if (typeof from === "string" && typeof from_name === "string") outside.set(from, from_name);
    Object.values(v).forEach(collect);
  };
  collect(readJson(store, "scenario.json"));
  return {
    trial: trace.trial ?? index + 1, store, steps: input.steps, facts: input.facts, trace, flow: buildWorkFlow(trace),
    ...(hasPace(store) ? { work: readWork(store, input, trace) } : {}),
    name: (id) => trace.people.find((p) => p.id === id)?.name ?? outside.get(id) ?? id,
    who: (id) => outside.get(id) ?? id,
    title: ({ kind, object }) => short((kind === "file" ? object.split("/").pop()!.replace(/\.[^.]+$/, "") : kind === "mail" ? subject.get(object) : pages.get(object)) || object.split("/").filter(Boolean).pop() || object),
  };
}

const short = (s: string) => (s.length > 24 ? `${s.slice(0, 24)}…` : s);
export const hhmm = (ms: number) => formatClock(ms).slice(0, 5).replace(/^0/, "");
export const length = (min: number) => {
  const n = Math.round(min);
  return [n >= 60 ? `${Math.floor(n / 60)} 時間` : "", n % 60 || n < 60 ? `${n % 60} 分` : ""].filter(Boolean).join(" ");
};

// ---- 手間 ----

const clean = (s: string) => s.normalize("NFKC").replace(/[\s\p{P}\p{S}]/gu, "");
/** 書いた中身を、比べられる切れ端に分ける。字の短いもの・数字だけの短いものは、たまたま同じになるので使わない。 */
const partsOf = (text: string) => new Set(text.normalize("NFKC").replace(/(\d),(?=\d{3})/g, "$1").split(/[\n\t|、,。/:;「」()\[\]]+/).map(clean).filter((s) => s.length >= 4 && /[^\p{N}]/u.test(s)));
const placeOf = (p: Place): Doc["place"] => (p.kind === "file" || p.kind === "app" ? p.kind : "mail");

/** 文を「名前: 中身」の行に分け、only にある切れ端を含む行だけを残す。 */
function fieldsOf(text: string, only?: Set<string>): Doc["fields"] {
  return text.split("\n").flatMap((raw) => {
    const line = raw.replace(/^[\s\-*・#>|]+|[\s|]+$/g, "");
    if (!line || (only && ![...partsOf(line)].some((x) => only.has(x)))) return [];
    const m = /^([^:：|]{1,16})[:：]\s*(\S.*)$/.exec(line);
    const cut = (s: string) => (s.length > 60 ? `${s.slice(0, 60)}…` : s);
    return [m ? { name: m[1].trim(), text: cut(m[2]) } : { text: cut(line) }];
  }).slice(0, 6);
}

/** 1 人が 1 つの物に 1 度に書いたもの。画面の欄は、同じ画面で続けて書いた分を 1 つにまとめる。 */
interface Written {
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

function writtenOf(r: TrialRecord): Written[] {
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

const common = (a: Set<string>, b: Set<string>) => new Set([...a].filter((x) => b.has(x)));
/** 同じ中身を含む行が、文のどれだけを占めるか（字の割合）。 */
function covered(text: string, shared: Set<string>): number {
  const lines = text.split("\n").map((l) => ({ n: clean(l).length, hit: [...partsOf(l)].some((x) => shared.has(x)) }));
  return sum(lines.map((l) => (l.hit ? l.n : 0))) / Math.max(1, sum(lines.map((l) => l.n)));
}
export const caseTitle = (r: TrialRecord, key: string | null) => {
  const c = key === null ? undefined : r.trace.cases.find((x) => x.key === key);
  return c ? short(topicOf(c.title) || c.title) : null;
};
const sum = (xs: number[]) => xs.reduce((n, x) => n + x, 0);
const round = (n: number) => Math.round(n);

/** 挙げられた手で書いた物を、根拠の形にする。 */
export function docsOf(r: TrialRecord, steps: number[], facts: string[]): Extract<Issue["evidence"], { type: "docs" }> | null {
  const all = writtenOf(r).filter((w) => w.steps.some((s) => steps.includes(s)) || w.facts.some((f) => facts.includes(f)));
  if (!all.length) return null;
  // 2 つ以上の物に同じ中身があれば、その行を見せる
  const shared = new Set(all.flatMap((a) => all.flatMap((b) => (a.place.object === b.place.object ? [] : [...common(a.parts, b.parts)]))));
  const pace = (w: Written) => r.steps.filter((s) => w.steps.includes(s.step)).flatMap((s) => s.pace ?? []);
  return {
    type: "docs", trial: r.trial, actor: all[0].actor, sources: [], times: 1,
    outputs: all.slice(0, 4).map((w) => ({ doc: { title: r.title(w.place), place: placeOf(w.place), fields: fieldsOf(w.text, shared.size ? shared : undefined) }, min: round(w.min), act: sum(pace(w).map((p) => p.copied_chars)) * 2 > sum(pace(w).map((p) => p.typed_chars)) ? "copy" : "type" })),
  };
}

/** 同じ中身を、何か所にも書いた。 */
function copies(r: TrialRecord, all: Written[]): Found[] {
  const out: Found[] = [];
  for (const { id } of r.trace.people) {
    const left = all.filter((w) => w.actor === id);
    while (left.length) {
      const first = left.shift()!;
      const same = left.filter((w) => {
        const both = common(first.parts, w.parts);
        return w.place.object !== first.place.object && both.size >= SAME_PARTS && Math.max(covered(first.text, both), covered(w.text, both)) >= 0.5;
      });
      if (!same.length) continue;
      const group = [first, ...same];
      const shared = new Set(same.flatMap((w) => [...common(first.parts, w.parts)]));
      const seen = r.trace.exposures
        .filter((e) => e.actor === id && e.place.kind !== "observation" && (e.t < first.t || (e.t === first.t && e.order < first.order)) && !group.some((w) => w.place.object === e.place.object))
        .map((e) => ({ e, n: common(partsOf(e.text), shared).size }))
        .sort((a, b) => b.n - a.n)[0];
      // 元が渡された物ならどれも写し、自分で書いた物が元なら 2 つ目からが写し
      const source = seen && seen.n * 2 >= shared.size ? seen.e : undefined;
      const outputs = (source ? group : same).map((w) => ({ w, min: w.min * covered(w.text, shared) }));
      for (const w of same) left.splice(left.indexOf(w), 1);
      // 1 か所には、どうしても書く。減らせるのは残り
      const mins = outputs.map((x) => x.min);
      const spare = sum(mins) - (source ? Math.max(...mins) : 0);
      if (spare < WORTH_MIN) continue;
      const from = source ? { title: r.title(source.place), place: placeOf(source.place), fields: fieldsOf(source.text, shared) } : { title: r.title(first.place), place: placeOf(first.place), fields: fieldsOf(first.text, shared) };
      out.push({
        key: `copy\n${id}\n${caseTitle(r, same[0].case) ?? from.title}`, trial: r.trial, kind: "effort", actor: id, work: caseTitle(r, same[0].case),
        title: outputs.length === 1 ? `「${from.title}」と同じ内容を、「${r.title(outputs[0].w.place)}」にも書いている` : `「${from.title}」の内容を ${outputs.length} か所に書き写している`,
        size: { of: "copy", value: round(sum(mins)), unit: "min_per_day" }, loss: spare,
        evidence: { type: "docs", trial: r.trial, actor: id, sources: [from], outputs: outputs.map(({ w, min }) => ({ doc: { title: r.title(w.place), place: placeOf(w.place), fields: fieldsOf(w.text, shared) }, min: round(min), act: "copy" })), times: 1 },
        asks: [{ to: id, text: `「${from.title}」の内容は、1 回の仕事で何か所に書いていますか` }, { to: id, text: "写した内容が食い違ったのは、最近ではいつですか" }],
        steps: outputs.flatMap((x) => x.w.steps), facts: outputs.flatMap((x) => x.w.facts),
      });
    }
  }
  return out;
}

/** 前の文に無かった行。 */
function added(before: string, after: string): string {
  const had = new Set(before.split("\n").map(clean));
  return after.split("\n").filter((l) => !had.has(clean(l))).join("\n");
}

/** 後から来た 1 つの用件のために、できた物を書き直した。同じ用件の中の書き直しは、書き方の癖なので数えない。 */
function redone(r: TrialRecord, all: Written[]): Found[] {
  const by = new Map<string, { old: Written; w: Written }[]>();
  for (const w of all) {
    const old = all.findLast((x) => x.order < w.order && x.actor === w.actor && x.place.object === w.place.object);
    if (!old || w.case === null || w.place.kind === "app") continue;
    const first = all.find((x) => x.actor === w.actor && x.place.object === w.place.object)!;
    if (first.case === w.case) continue;
    const key = `${w.actor}\n${w.case}`;
    by.set(key, [...(by.get(key) ?? []), { old, w }]);
  }
  return [...by.values()].flatMap((xs) => {
    const min = sum(xs.map(({ w }) => w.min));
    if (min < WORTH_MIN) return [];
    const { actor, case: key } = xs[0].w;
    const names = [...new Set(xs.map(({ w }) => r.title(w.place)))];
    const about = caseTitle(r, key)!;
    const from = r.trace.productions.find((p) => p.id === r.trace.cases.find((c) => c.key === key)!.messages[0])!;
    const by = from.from ?? from.actor;
    return [{
      key: `redo\n${actor}\n${about}`, trial: r.trial, kind: "effort" as const, actor, work: about,
      title: names.length === 1 ? `できた「${names[0]}」を、後から書き直している` : `できた「${names[0]}」など ${names.length} つを、後から書き直している`,
      size: { of: "type" as const, value: round(min), unit: "min" as const }, loss: min,
      evidence: {
        type: "docs" as const, trial: r.trial, actor, times: 1,
        sources: [{ title: r.title(from.place), place: placeOf(from.place), fields: fieldsOf(from.text) }],
        outputs: xs.map(({ old, w }) => ({ doc: { title: r.title(w.place), place: placeOf(w.place), fields: fieldsOf(added(old.text, w.text)) }, min: round(w.min), act: "type" as const })),
      },
      asks: [{ to: actor, text: `「${names[0]}」を書き直すことは、月に何回ありますか` }, ...(by ? [{ to: r.who(by), text: `「${about}」は、いつ決まりましたか` }] : [])],
      steps: xs.flatMap(({ w }) => w.steps), facts: [...from.source.facts, ...xs.flatMap(({ w }) => w.facts)],
    }];
  });
}

/** 同じ形の物を、毎回はじめから書いた。 */
function scratch(r: TrialRecord, all: Written[]): Found[] {
  const labels = (w: Written) => new Map(w.text.split("\n").flatMap((l) => {
    const m = /^[\s\-*・#■●【]*([^:：|】]{2,16})[:：】](.*)$/.exec(l);
    return m ? [[m[1].trim(), clean(m[2])] as const] : [];
  }));
  /** 置き場だけが違う同じ名前の文書か、欄の名前が 3 つ以上同じ物。中身まで同じなら、同じ物の写し（copies で見る）。 */
  const sameForm = (a: Written, b: Written) => {
    if (a.place.object === b.place.object || covered(b.text, common(a.parts, b.parts)) >= 0.5) return false;
    if (a.place.kind === "file" && b.place.kind === "file" && r.title(a.place) === r.title(b.place)) return true;
    const [x, y] = [labels(a), labels(b)];
    const both = [...x.keys()].filter((k) => y.has(k));
    return both.length >= SAME_PARTS && both.filter((k) => x.get(k) && y.get(k) && !x.get(k)!.includes(y.get(k)!) && !y.get(k)!.includes(x.get(k)!)).length >= 2;
  };
  const out: Found[] = [];
  for (const { id } of r.trace.people) {
    const left = all.filter((w) => w.actor === id && w.min >= 1);
    while (left.length) {
      const first = left.shift()!;
      const group = [first, ...left.filter((w) => sameForm(first, w))];
      for (const w of group.slice(1)) left.splice(left.indexOf(w), 1);
      const min = sum(group.slice(1).map((w) => w.min));
      if (group.length < AGAIN || min < WORTH_MIN) continue;
      const title = r.title(first.place);
      out.push({
        key: `scratch\n${id}\n${caseTitle(r, first.case) ?? title}`, trial: r.trial, kind: "effort", actor: id, work: caseTitle(r, first.case),
        title: `「${title}」と同じ形の物を、${group.length} 回はじめから書いている`,
        size: { of: "type", value: round(sum(group.map((w) => w.min))), unit: "min" }, loss: min,
        evidence: { type: "docs", trial: r.trial, actor: id, sources: [], outputs: group.map((w) => ({ doc: { title: r.title(w.place), place: placeOf(w.place), fields: fieldsOf(w.text) }, min: round(w.min), act: "type" })), times: group.length },
        asks: [{ to: id, text: `「${title}」を書くとき、前に書いた物やひな形を開いていますか` }],
        steps: group.flatMap((w) => w.steps), facts: group.flatMap((w) => w.facts),
      });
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
    const took = (es: Exposure[]) => sum([...new Set(es.map((e) => e.source.step!))].map((s) => steps.get(s)?.pace?.read ?? 0)) / MIN;
    const min = sum(vain.map(([, es]) => took(es)));
    if (vain.length < AGAIN || min < WORTH_MIN) return [];
    const about = caseTitle(r, seg.case) ?? r.title(used[0].place);
    return [{
      key: `find\n${seg.actor}\n${about}`, trial: r.trial, kind: "effort" as const, actor: seg.actor, work: caseTitle(r, seg.case),
      title: `「${about}」の答えを、${vain.length} か所から探している`,
      size: { of: "find" as const, value: round(min), unit: "min" as const }, loss: min,
      evidence: { type: "docs" as const, trial: r.trial, actor: seg.actor, sources: vain.slice(0, 4).map(([, [e]]) => ({ title: r.title(e.place), place: placeOf(e.place), fields: fieldsOf(e.text).slice(0, 2) })), outputs: used.slice(0, 1).map((w) => ({ doc: { title: r.title(w.place), place: placeOf(w.place), fields: fieldsOf(w.text) }, min: round(min), act: "find" as const })), times: 1 },
      asks: [{ to: seg.actor, text: `「${about}」の答えは、最初にどこを見ますか` }],
      steps: [...new Set(vain.flatMap(([, es]) => es.map((e) => e.source.step!)))], facts: vain.flatMap(([, es]) => es.flatMap((e) => e.source.facts)),
    }];
  });
}

// ---- 疲れ ----

/** 席を離れていた間。 */
const awayOf = (r: TrialRecord, id: string) =>
  r.facts.filter((f) => f.type === "work_time" && ((f.people as string[] | undefined) ?? [f.actor]).includes(id)).map((f) => ({ from: f.t, to: f.t + Number(f.minutes) * MIN, name: String(f.name), steps: f.actor === id && f.step ? [f.step] : [] }));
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
    const add = (key: string, title: string, size: Size, span: { from: number; to: number }, ask: string, loss: number) =>
      out.push({
        key: `${key}\n${id}`, trial: r.trial, kind: "strain", actor: id, work: null, title, size, loss, asks: [{ to: id, text: ask }],
        evidence: { type: "day", trial: r.trial, actor: id, from, to, span },
        steps: r.steps.filter((s) => s.actor === id && s.pace && s.t > span.from && (s.began ?? s.t) < span.to).map((s) => s.step), facts: [],
      });

    const stretch = noRest(work, id, day, awayOf(r, id));
    const stops = stopsOf(r, id, day).filter((x) => !stretch || (x.at >= stretch.from && x.at < stretch.to));
    const often = stops.length >= STOPS;
    if (stretch) {
      const { cases: [first], cases: { length: n } } = stretch;
      const due = work.cases.get(first)?.due;
      const min = (stretch.to - stretch.from) / MIN;
      const why = n ? `休むと${n > 1 ? ` ${n} 件の仕事` : `「${caseTitle(r, first)}」`}が遅れるので` : "席を離れる仕事が続き";
      const ask = !n ? "席を離れる仕事の途中で、休みを取れる所はありますか" : `「${caseTitle(r, first)}」${due === undefined ? "は、いつまでに要ると言われていますか" : `の ${hhmm(due)} の締め切りは、誰が決めていますか`}`;
      add("stretch", `${why}、${length(min)}休め${often ? `ず、${stops.length} 回手が止まる` : "ない"}`, often ? { of: "interrupt", value: stops.length, unit: "times" } : { of: "stretch", value: round(min), unit: "min" }, stretch, ask, extra("continuous", "interruption"));
    } else if (often) {
      const span = { from: stops[0].at, to: stops.at(-1)!.at };
      add("stretch", `${hhmm(span.from)} から ${hhmm(span.to)} までに、${stops.length} 回手が止まる`, { of: "interrupt", value: stops.length, unit: "times" }, span, "手を止めずに作業できる時間は、1 日のいつ、何分ありますか", extra("interruption"));
    }

    const late = day.moments.filter((m) => m.late);
    const lateMin = sum(late.map((m) => m.ms)) / MIN;
    if (lateMin >= LATE_MIN) add("late", `18:00 を過ぎてから ${length(lateMin)}働いている`, { of: "late", value: round(lateMin), unit: "min" }, { from: late[0].t, to: late.at(-1)!.t + late.at(-1)!.ms }, "18:00 を過ぎて働く日は、月に何日ありますか", extra("late"));

    const tight = tightDues(work, day);
    if (tight) {
      const [n, a, b] = [tight.cases.length, tight.dues[0], tight.dues.at(-1)!];
      add("due", a === b ? `${hhmm(a)} の締め切りが ${n} つ重なる` : `締め切りが ${hhmm(a)} から ${hhmm(b)} までに ${n} つある`, { of: "due", value: n, unit: "times" }, tight, `${tight.dues.map(hhmm).join("・")} の締め切りは、それぞれ誰が決めていますか`, extra("deadline"));
    }
    return out;
  });
}

// ---- 行き違い ----

export function messageOf(r: TrialRecord, p: Production): Message {
  const to = p.to?.[0] ?? "";
  const seen = r.trace.exposures.find((e) => (p.to ?? []).includes(e.actor) && r.trace.links.some((l) => l.production === p.id && l.exposure === e.id && l.kind === "handoff" && l.strength === "strong"));
  return { from: r.who(p.from ?? p.actor ?? ""), to: r.who(seen?.actor ?? to), at: p.t, text: p.subject && !p.text.includes(p.subject) ? `${p.subject}\n${p.text}` : p.text, seen: seen?.t ?? null, place: p.place.kind === "observation" ? "app" : p.place.kind, ref: { trial: r.trial, ...(p.source.step === undefined ? {} : { step: p.source.step }), facts: p.source.facts } };
}

/** 同じことを聞いているか。どちらにもある決まり文句（宛名・資料の場所など）を除いた残りで見る。 */
function sameQuestion(a: string, b: string): boolean {
  const lines = (s: string) => s.split(/(?<=[。！？!?])|\n/).map((x) => x.trim()).filter(Boolean);
  const [x, y] = [lines(a), lines(b)];
  const rest = (own: string[], other: string[]) => own.filter((l) => !other.includes(l)).join("\n");
  const [p, q] = [rest(x, y), rest(y, x)];
  return !p || !q || similarity(p, q) >= 0.3;
}

function gaps(r: TrialRecord): Found[] {
  const { trace, flow, name } = r;
  const out: Found[] = [];
  const inside = (id: string) => trace.people.some((p) => p.id === id);
  const production = (fact: string) => trace.productions.find((p) => p.source.facts.includes(fact))!;
  const caseOf = (p: Production) => caseTitle(r, trace.cases.find((c) => c.messages.includes(p.id))?.key ?? null);
  const own = (actor: string, from: number, to: number) => {
    const s = r.steps.find((x) => x.actor === actor && x.t > from && x.t <= to && !["wait", "finish"].includes((x.action as Action | null)?.type ?? "finish"));
    return s ? [{ own: actor, at: s.began ?? s.t, text: actText(r, s), act: actOf(s) }] : [];
  };
  const about = (m: FlowMessage) => (m.subject && topicOf(m.subject)) || short(m.body);

  for (const d of trace.deliveries) {
    if (d.result !== "not_seen") continue;
    const want = trace.expectations.find((x) => x.id === d.expectation)!;
    const p = trace.productions.find((x) => x.id === want.production)!;
    const from = p.from ?? p.actor;
    if (!from || d.until - p.t < SLOW_REPLY_MIN * MIN) continue;
    // 聞かれてもいないことへの返事（お礼・承知しました）は、見られなくても困らない
    const m = flow.messages.find((x) => p.source.facts.includes(x.id));
    const before = m && flow.messages.find((x) => x.reply?.id === m.id);
    if (m && before && !before.asks && !m.asks) continue;
    const topic = m ? about(m) : r.title(p.place);
    const voice = p.place.kind === "voice";
    out.push({
      key: `unseen\n${from}\n${want.to}\n${topic}`, trial: r.trial, kind: "gap", actor: want.to, work: caseOf(p),
      title: voice ? `${name(from)}の声が、${name(want.to)}に届いていない` : `${name(from)}からの連絡を、${name(want.to)}が最後まで見ていない`,
      size: { of: "unseen", value: 1, unit: null }, loss: SLOW_REPLY_MIN,
      evidence: { type: "messages", trial: r.trial, people: [r.who(from), want.to], list: [{ ...messageOf(r, p), to: want.to, seen: null }, ...own(want.to, p.t, d.until)] },
      asks: [{ to: want.to, text: `「${topic}」のことは、いつ、どこで知りますか` }, { to: r.who(from), text: `「${topic}」のことを、誰に、どうやって知らせていますか` }],
      steps: p.source.step === undefined ? [] : [p.source.step], facts: p.source.facts,
    });
  }

  for (const m of flow.messages) {
    if (!m.asks || m.to.length > 2 || !inside(m.from) || m.unknown || m.uncertainReply) continue;
    const to = m.reply?.by ?? m.to.find((x) => inside(x) && x !== m.from);
    if (!to || !inside(to)) continue;
    const end = m.reply ? m.t + m.reply.after_min * MIN : trace.until;
    const waited = sum(waitsOf(r, m.from).map((w) => Math.max(0, Math.min(end, w.to) - Math.max(m.t, w.from)))) / MIN;
    if (waited < SLOW_REPLY_MIN) continue;
    const p = production(m.id);
    const back = m.reply && production(m.reply.id);
    out.push({
      key: `wait\n${m.from}\n${to}`, trial: r.trial, kind: "gap", actor: m.from, work: caseOf(p),
      title: m.reply ? `${name(to)}の返事が来るまで、${name(m.from)}の仕事が止まる` : `${name(to)}の返事が無く、${name(m.from)}の仕事が止まったまま終わる`,
      size: { of: "wait", value: round(waited), unit: "min" }, loss: waited,
      evidence: { type: "messages", trial: r.trial, people: [m.from, to], list: [messageOf(r, p), ...(back ? [messageOf(r, back)] : []), ...own(m.from, end, trace.until)], wait_min: round(waited) },
      asks: [{ to, text: `「${about(m)}」のような連絡には、いつ気づきますか` }, { to: m.from, text: "返事を待つ間、ほかにどの仕事を進めていますか" }],
      steps: [p, ...(back ? [back] : [])].flatMap((x) => x.source.step ?? []), facts: [...p.source.facts, ...(back?.source.facts ?? [])],
    });
  }

  // 1 つの用件を進めるのに、何人にも確かめた
  for (const seg of trace.segments) {
    const ms = flow.messages.filter((m) => m.asks && m.to.length === 1 && m.from === seg.actor && m.to[0] !== m.from && seg.steps.includes(production(m.id).source.step!));
    const to = [...new Set(ms.map((m) => m.to[0]))];
    if (to.length < AGAIN) continue;
    const ps = ms.map((m) => production(m.id));
    const work = caseTitle(r, seg.case);
    out.push({
      key: `many\n${seg.actor}\n${work}`, trial: r.trial, kind: "gap", actor: seg.actor, work,
      title: `1 つの用件を進めるのに、${name(seg.actor)}が ${to.length} 人に確かめている`,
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
      const same = left.filter((x) => sameQuestion(`${about(first)}\n${first.body}`, `${about(x)}\n${x.body}`));
      for (const x of same) left.splice(left.indexOf(x), 1);
      const all = [first, ...same];
      if (all.length < AGAIN) continue;
      const from = [...new Set(all.map((m) => m.from))];
      const ps = all.map((m) => production(m.id));
      out.push({
        key: `asked\n${id}\n${from.length === 1 ? from[0] : ""}`, trial: r.trial, kind: "gap", actor: id, work: caseOf(ps[0]),
        title: from.length === 1 ? `${name(from[0])}が${name(id)}に、同じことを ${all.length} 回聞いている` : `${name(id)}に、同じことが ${all.length} 回聞かれている`,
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
  return [...copies(r, all), ...redone(r, all), ...scratch(r, all), ...searched(r, all), ...strains(r), ...gaps(r)];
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

/** 返事などを待っていた間。頼みごとの返事を待っていなければ、休みと区別が付かないので入れない。 */
function waitsOf(r: TrialRecord, actor: string): { from: number; to: number; step: number }[] {
  const mine = r.steps.filter((s) => s.actor === actor);
  return mine.flatMap((s, i) => {
    if ((s.action as Action | null)?.type !== "wait") return [];
    const to = mine[i + 1] ? mine[i + 1].began ?? mine[i + 1].t : r.trace.until;
    const pending = r.flow.messages.some((m) => m.from === actor && m.asks && m.t <= s.t && (!m.reply || m.t + m.reply.after_min * MIN > s.t));
    return pending && to > s.t ? [{ from: s.t, to, step: s.step }] : [];
  });
}

/** 挙げられた手と連絡で、待った・打った・読んだ時間（分）。 */
export function spentOn(r: TrialRecord, steps: number[], facts: string[]): { wait: number; type: number; read: number } {
  const mine = r.steps.filter((s) => steps.includes(s.step));
  const asked = r.flow.messages.filter((m) => m.asks && (facts.includes(m.id) || steps.includes(r.trace.productions.find((p) => p.source.facts.includes(m.id))?.source.step ?? -1)));
  const waits = r.trace.people.flatMap(({ id }) => waitsOf(r, id).filter((w) => steps.includes(w.step) || asked.some((m) => m.from === id && w.from >= m.t && (!m.reply || w.from < m.t + m.reply.after_min * MIN))));
  return { wait: sum(waits.map((w) => w.to - w.from)) / MIN, type: sum(mine.map((s) => s.pace?.type ?? 0)) / MIN, read: sum(mine.map((s) => s.pace?.read ?? 0)) / MIN };
}

export function daysOf(r: TrialRecord): DayView[] {
  const { work } = r;
  if (!work) return [];
  return r.trace.people.flatMap(({ id }) => {
    const day = dayAsRecorded(work, id);
    if (!day.slots.length) return [];
    const acts: DayView["acts"] = [];
    const put = (from: number, to: number, act: Act, title: string | null, steps: number[]) => {
      const last = acts.at(-1);
      if (last && last.act === act && last.title === title && from - last.to < BREAK_MIN * MIN) {
        last.to = Math.max(last.to, to);
        last.steps.push(...steps.filter((s) => !last.steps.includes(s)));
      } else if (to > from) acts.push({ from, to, act, title, steps });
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
    for (const a of acts) {
      const last = line.at(-1);
      if (last && a.from - last.to >= BREAK_MIN * MIN) line.push({ from: last.to, to: a.from, act: "rest", title: null, steps: [] });
      line.push({ ...a, from: Math.round(a.from), to: Math.round(a.to) });
    }
    const strain = day.moments.map((m) => ({ t: Math.round(m.t + m.ms / 2), v: Math.round((1 + m.more / m.ms) * 1000) / 1000 }));
    return [{ trial: r.trial, actor: id, acts: line, interrupts: stopsOf(r, id, day).map((x) => x.at), dues: day.dues, strain }];
  });
}

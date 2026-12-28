import { activity, capture, recordsOf, type TraceInput } from "./trace-input.ts";
import type { RecordStore } from "./store.ts";

/** 参照は試行内で一意。時刻は仮想ミリ秒、同時刻は order 順。 */
export const TRACE_VERSION = 1;
export interface Place {
  kind: "app" | "file" | "mail" | "voice" | "observation";
  object: string;
  field?: string;
  version?: string;
}
export type FieldValue =
  | { kind: "text" | "identifier" | "choice" | "date"; value: string }
  | { kind: "number"; value: string; unit?: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "empty" };

export interface Source { facts: string[]; step?: number }
interface Entry {
  id: string;
  t: number;
  tc?: string;
  order: number;
  source: Source;
  place: Place;
  text: string;
  value?: FieldValue;
}
export interface Exposure extends Entry {
  actor: string;
  first: boolean;
  /** 観察全文の中の位置。String.slice と同じ半開区間。 */
  range: [number, number];
  blob: string;
  /** この提示の元になった版を一意に指せるときだけ設定する。 */
  origin?: string;
}
export interface Production extends Entry {
  actor: string | null;
  before?: FieldValue;
  status: "draft" | "committed" | "unknown";
  to?: string[];
  subject?: string;
  /** 根拠付きの宛先だけを到達の判定に使う。 */
  basis?: Expectation["basis"];
  from?: string;
  copyOf?: string;
}
export type Match =
  | { by: "id" | "state" | "file_copy" }
  | { by: "exact"; chars: number }
  | { by: "atoms"; atoms: string[] }
  | { by: "ai"; quotes: [string, string] };
export interface Link {
  production: string;
  exposure: string;
  kind: "handoff" | "reread";
  match: Match;
  strength: "strong" | "weak";
}
export interface Copy { seen: string; written: string; match: Match; chars: number }
export interface Expectation {
  id: string;
  production: string;
  to: string;
  due: number | null;
  basis: "addressed" | "assigned" | "rule" | "asked";
  source: Source;
}
export type Delivery =
  | { expectation: string; result: "seen"; exposure: string; after_ms: number }
  | { expectation: string; result: "not_seen"; until: number }
  | { expectation: string; result: "unknown"; reason: "omitted" | "not_recorded" | "run_ended" | "ambiguous" };
export interface Demand {
  time: Partial<Record<"read" | "type" | "think" | "operate" | "wait" | "work", { ms: number; basis: "measured" | "assumed" }>>;
  chars: { shown: number; repeated: number; typed: number; copied: number };
  counts: { places: number; switches: number; interruptions: number };
}
export interface Segment {
  id: string;
  actor: string;
  steps: number[];
  work: string | null;
  case: string | null;
  assigned_by: "object" | "message" | "none";
  demand: Demand;
}
export interface WorkTrace {
  until: number;
  actions: { actor: string; step: number; t: number; wait: boolean }[];
  version: typeof TRACE_VERSION;
  trial: number | null;
  people: { id: string; name: string; mail?: string }[];
  exposures: Exposure[];
  productions: Production[];
  links: Link[];
  copies: Copy[];
  expectations: Expectation[];
  deliveries: Delivery[];
  segments: Segment[];
  gaps: { actor?: string; from: number; to: number; what: string; step?: number }[];
}

/** 候補の両側に実在する引用を返す。これだけでは到達の根拠にしない。 */
export type ReviewCandidate = (written: Production, shown: Exposure) => Promise<[string, string] | null>;

const clean = (s: string) => s.normalize("NFKC").replace(/[\s\p{P}]/gu, "");
const earlier = (a: Entry, b: Entry) => a.t < b.t || (a.t === b.t && a.order < b.order);
const same = (a: Place, b: Place) => a.kind === b.kind && a.object === b.object;
const comparable = (p: Production, e: Exposure) => p.place.kind !== e.place.kind || same(p.place, e.place);
const distinct = (s: string) => /[^\p{N}\s\p{P}\p{S}]/u.test(s) && !/^\d+[\p{L}]{0,3}$/u.test(s);
const rows = (s: string) => s.split("\n")
  .filter(l => !/^\s*- (option|textbox|combobox|button)\b|…\(.*省略/.test(l))
  .map(l => clean(l.replace(/ \[ref=[^\]]+\]/g, "").replace(/^\s*- (?:text|paragraph|generic|link|strong):? /, "")));

/** 数値を含む識別子・日付・単位付きの値は候補の絞り込みだけに使う。 */
function atoms(s: string) {
  return new Set(s.normalize("NFKC").match(/[A-Za-z]+[-_]\d+|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d+(?:,\d{3})*(?:\.\d+)?[\p{L}]{1,3}|[A-Z]{2,}\d+/gu) ?? []);
}

function connect(trace: WorkTrace) {
  const shown = trace.exposures.filter(e => e.place.kind !== "observation");
  const writes = trace.productions.filter(p => p.status === "committed");
  const content = shown.map(e => ({ e, lines: rows(e.text), atoms: atoms(e.text) }));
  for (const p of writes) {
    const v = clean(p.text);
    const choice = p.value?.kind === "choice";
    const exact = content.filter(({ lines }) => !choice && distinct(v) && lines.some(l =>
      v.length >= 12 ? l.includes(v) : v.length >= 6 && p.place.field && l === clean(p.place.field) + v)).map(x => x.e);
    const common = new Set(exact.map(x => x.place.object)).size >= 3;
    const duplicates = writes.filter(x => x !== p && clean(x.text) === v && (!p.source.step || p.source.step !== x.source.step));
    const overwritten = choice && writes.find(x => earlier(p, x) && same(x.place, p.place) && x.place.field === p.place.field);
    const keys = [...atoms(p.text)].filter(k => writes.filter(w => w.text.normalize("NFKC").includes(k)).length === 1);
    for (const { e, lines, atoms: seen } of content) {
      if (!earlier(p, e) || !comparable(p, e) || (overwritten && earlier(overwritten, e))) continue;
      let match: Match | undefined;
      if (e.origin === p.id) match = { by: "id" };
      else if (e.origin && same(p.place, e.place)) continue;
      else if (choice && p.place.field && (same(p.place, e.place) || e.text.includes(p.place.object))) {
        const field = clean(p.place.field);
        if (lines.some((l, i) => l === field + v || (l === field && lines[i + 1] === v))) match = { by: "state" };
      } else if (exact.includes(e) && !common && !exact.some(x => x.actor === e.actor && earlier(x, p))
        && !duplicates.some(x => earlier(x, e) && (!same(e.place, p.place) || same(x.place, p.place)))) {
        match = { by: "exact", chars: v.length };
      } else if (keys.length >= 2 && keys.every(k => seen.has(k)) && same(e.place, p.place)) {
        match = { by: "atoms", atoms: keys };
      }
      if (match) trace.links.push({ production: p.id, exposure: e.id, kind: e.actor === p.actor ? "reread" : "handoff",
        match, strength: match.by === "atoms" ? "weak" : "strong" });
    }

    if (!p.actor || choice) continue;
    const previous = shown.filter(e => e.actor === p.actor && earlier(e, p) && !same(p.place, e.place));
    const original = p.copyOf && previous.find(e => e.origin === p.copyOf);
    if (original) {
      trace.copies.push({ seen: original.id, written: p.id, chars: 0, match: { by: "file_copy" } });
      continue;
    }
    if (v.length < 12 || common || duplicates.some(x => x.actor === p.actor && earlier(x, p))) continue;
    const candidates = previous.filter(e => exact.includes(e) && !writes.some(x => x.actor === p.actor && x.id === e.origin)
      && (e.place.kind !== p.place.kind || !p.place.field));
    if (new Set(candidates.map(x => x.place.object)).size === 1) {
      trace.copies.push({ seen: candidates[0].id, written: p.id, chars: v.length, match: { by: "exact", chars: v.length } });
    }
  }
}

/** 将来の意味照合用。引用を検査しても弱い候補のままにし、到達判定を変えない。 */
export async function reviewCandidates(trace: WorkTrace, review: ReviewCandidate): Promise<Link[]> {
  const out: Link[] = [];
  for (const link of trace.links.filter(l => l.match.by === "atoms")) {
    const p = trace.productions.find(x => x.id === link.production)!;
    const e = trace.exposures.find(x => x.id === link.exposure)!;
    const quotes = await review(p, e);
    if (quotes && quotes[0].trim() && quotes[1].trim() && p.text.includes(quotes[0]) && e.text.includes(quotes[1]))
      out.push({ ...link, match: { by: "ai", quotes }, strength: "weak" });
  }
  return out;
}

function deliveries(trace: WorkTrace, input: TraceInput) {
  const stop = input.facts.find(f => f.type === "run_finished")?.reason;
  for (const p of trace.productions) {
    if (!p.basis || p.status !== "committed") continue;
    for (const to of p.to ?? []) {
      if (to === p.actor || !trace.people.some(x => x.id === to)) continue;
      const id = "d" + trace.expectations.length;
      trace.expectations.push({ id, production: p.id, to, due: null, source: p.source, basis: p.basis });
      const seen = trace.exposures.find(e => e.actor === to && trace.links.some(l => l.production === p.id && l.exposure === e.id && l.strength === "strong"));
      const gap = trace.gaps.find(g => (!g.actor || g.actor === to) && g.to >= p.t);
      const chance = trace.exposures.some(e => e.actor === to && earlier(p, e));
      const cut = !chance || (stop && !["quiescent", "stop_time"].includes(String(stop)));
      const ambiguous = trace.exposures.some(e => e.actor === to && earlier(p, e) && same(e.place, p.place) && (clean(e.text).includes(clean(p.text)) || trace.links.some(l => l.production === p.id && l.exposure === e.id)));
      trace.deliveries.push(seen ? { expectation: id, result: "seen", exposure: seen.id, after_ms: seen.t - p.t }
        : gap || cut || ambiguous ? { expectation: id, result: "unknown", reason: gap ? gap.what === "omitted" ? "omitted" : "not_recorded" : cut ? "run_ended" : "ambiguous" }
        : { expectation: id, result: "not_seen", until: trace.until });
    }
  }
}

function segments(trace: WorkTrace, input: TraceInput) {
  const last = new Map<string, Segment>();
  for (const s of input.steps) {
    const { actor, step } = s;
    const shown = trace.exposures.filter(x => x.source.step === step);
    const written = trace.productions.filter(x => x.source.step === step && x.actor === actor);
    const place = written.find(x => x.place.field)?.place ?? written[0]?.place ?? shown.at(-1)?.place;
    const { key, message, typed, part, ms: planned } = activity(s, place);
    const previous = last.get(actor);
    let seg = key ? trace.segments.find(x => x.actor === actor && x.case === key) : undefined;
    if (!seg) {
      seg = { id: "s" + trace.segments.length, actor, steps: [], case: key, work: null, assigned_by: !key ? "none" : message ? "message" : "object",
        demand: { time: {}, chars: { shown: 0, repeated: 0, typed: 0, copied: 0 }, counts: { places: key ? 1 : 0, switches: 0, interruptions: 0 } } };
      trace.segments.push(seg);
    }
    const d = seg.demand;
    if (previous && previous !== seg) {
      d.counts.switches++;
      if (seg.steps.length) d.counts.interruptions++;
    }
    last.set(actor, seg);
    seg.steps.push(step);
    d.chars.shown += shown[0]?.text.length ?? 0;
    d.chars.repeated += shown.slice(1).filter(x => !x.first).reduce((n, x) => n + x.text.length, 0);
    d.chars.copied += trace.copies.filter(c => written.some(x => x.id === c.written)).reduce((n, c) => n + c.chars, 0);
    if (planned === null) continue;
    d.chars.typed += typed;
    const next = input.steps.find(x => x.actor === actor && x.step > step);
    const failed = input.facts.some(f => f.step === step && f.type === "action_result" && !f.ok);
    const ms = failed ? 3000 : part === "wait" ? Math.min(planned, (next?.t ?? trace.until) - s.t) : planned;
    const work = input.facts.filter(f => f.type === "work_time" && f.actor === actor && f.t === s.t);
    for (const f of work) {
      seg.work = String(f.name);
      d.time.work = { ms: (d.time.work?.ms ?? 0) + Number(f.minutes) * 60_000, basis: "assumed" };
    }
    d.time[part] = { ms: (d.time[part]?.ms ?? 0) + ms, basis: part === "wait" ? "measured" : "assumed" };
  }
}

export function buildWorkTrace(source: RecordStore | TraceInput): WorkTrace {
  const input = "readText" in source ? recordsOf(source) : source;
  const trace = capture(input);
  connect(trace);
  deliveries(trace, input);
  segments(trace, input);
  return trace;
}

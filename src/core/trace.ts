import { capture, clean, DISTINCT_CHARS, recordsOf, shownRows, type TraceInput } from "./trace-input.ts";
import { segments } from "./trace-segments.ts";
import type { Pace } from "./pace.ts";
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
  value?: FieldValue;
  before?: FieldValue;
  status: "draft" | "committed";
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
  | { by: "atoms"; atoms: string[] };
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
  basis: "addressed" | "assigned" | "rule";
  source: Source;
}
export type Delivery =
  | { expectation: string; result: "seen"; exposure: string; after_ms: number }
  | { expectation: string; result: "not_seen"; until: number }
  | { expectation: string; result: "unknown"; reason: "omitted" | "not_recorded" | "run_ended" | "ambiguous" };
export interface Demand {
  /** 手の時間の内訳と量の合計（pace.ts）。 */
  pace: Pace;
  /** 自分で待った長さと、画面の外の仕事の長さ（ミリ秒）。 */
  wait: number;
  away: number;
  /** ほかの用件をはさんで、戻ってきた回数。 */
  returns: number;
}
/** 用件。きっかけの連絡 1 つと、そこから続いたやり取り。messages は、その連絡（Production の id）。 */
export interface Case { key: string; title: string; messages: string[] }
/** 1 つの用件に、続けて当たった 1 回分。 */
export interface Span {
  from: number;
  to: number;
  pace: Pace;
  /** 画面の外の仕事（分と名前）。 */
  work: { name: string; min: number }[];
  /** この回で初めて当たった連絡が届いた時刻。 */
  arrived?: number;
  /** 何も届かないまま、自分で待って戻った長さ。 */
  waited: number;
}
/** 1 人が、1 つの用件に当たった手の集まり。case が null なら、連絡に始まらない自分の仕事。 */
export interface Segment {
  id: string;
  actor: string;
  case: string | null;
  steps: number[];
  spans: Span[];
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
  cases: Case[];
  segments: Segment[];
  gaps: { actor?: string; from: number; to: number; what: string; step?: number }[];
}

const earlier = (a: Entry, b: Entry) => a.t < b.t || (a.t === b.t && a.order < b.order);
const same = (a: Place, b: Place) => a.kind === b.kind && a.object === b.object;
const comparable = (p: Production, e: Exposure) => p.place.kind !== e.place.kind || same(p.place, e.place);
const distinct = (s: string) => /[^\p{N}\s\p{P}\p{S}]/u.test(s) && !/^\d+[\p{L}]{0,3}$/u.test(s);
const rows = (e: Exposure) => e.place.kind === "app" ? shownRows(e.text) : e.text.split("\n").map(clean);

/** 数値を含む識別子・日付・単位付きの値は候補の絞り込みだけに使う。 */
function atoms(s: string) {
  return new Set(s.normalize("NFKC").match(/[A-Za-z]+[-_]\d+|\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d+(?:,\d{3})*(?:\.\d+)?[\p{L}]{1,3}|[A-Z]{2,}\d+/gu) ?? []);
}

function connect(trace: WorkTrace) {
  const shown = trace.exposures.filter(e => e.place.kind !== "observation");
  const writes = trace.productions.filter(p => p.status === "committed");
  const content = shown.map(e => {
    const lines = rows(e);
    return { e, lines, body: lines.join(""), atoms: atoms(e.text) };
  });
  for (const p of writes) {
    const v = clean(p.text);
    const choice = p.value?.kind === "choice";
    // 途中で改行した文や、中にリンクのある文は、画面では何行にも分かれる。
    const parts = p.text.split("\n").map(clean).filter(l => l.length >= 6);
    const exact = content.filter(({ lines, body }) => !choice && distinct(v) && (v.length >= DISTINCT_CHARS
      ? (parts.length ? parts : [v]).every(l => body.includes(l))
      : v.length >= 6 && p.place.field && lines.includes(clean(p.place.field) + v))).map(x => x.e);
    const common = new Set(exact.map(x => x.place.object)).size >= 3;
    const duplicates = writes.filter(x => x !== p && clean(x.text) === v && (!p.source.step || p.source.step !== x.source.step));
    const overwritten = choice && writes.find(x => earlier(p, x) && same(x.place, p.place) && x.place.field === p.place.field);
    const keys = [...atoms(p.text)].filter(k => writes.filter(w => w.text.normalize("NFKC").includes(k)).length === 1);
    for (const { e, lines, atoms: seen } of content) {
      if (!earlier(p, e) || (overwritten && earlier(overwritten, e))) continue;
      // 書いた文は、一覧や別の URL で開いた同じ物にも出る。文がそのまま一致するときだけ、画面の違いを問わない。
      if (!comparable(p, e) && !(p.place.kind === "app" && exact.includes(e))) continue;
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
    if (v.length < DISTINCT_CHARS || common || duplicates.some(x => x.actor === p.actor && earlier(x, p))) continue;
    const candidates = previous.filter(e => exact.includes(e) && !writes.some(x => x.actor === p.actor && x.id === e.origin)
      && (e.place.kind !== p.place.kind || !p.place.field));
    if (new Set(candidates.map(x => x.place.object)).size === 1) {
      trace.copies.push({ seen: candidates[0].id, written: p.id, chars: v.length, match: { by: "exact", chars: v.length } });
    }
  }
}

function deliveries(trace: WorkTrace, input: TraceInput) {
  const stop = input.facts.find(f => f.type === "run_finished")?.reason;
  for (const p of trace.productions) {
    if (!p.basis || p.status !== "committed") continue;
    for (const to of p.to ?? []) {
      if (to === p.actor || !trace.people.some(x => x.id === to)) continue;
      const id = "d" + trace.expectations.length;
      trace.expectations.push({ id, production: p.id, to, source: p.source, basis: p.basis });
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

export function buildWorkTrace(source: RecordStore | TraceInput): WorkTrace {
  const input = "readText" in source ? recordsOf(source) : source;
  const trace = capture(input);
  connect(trace);
  deliveries(trace, input);
  segments(trace, input);
  return trace;
}

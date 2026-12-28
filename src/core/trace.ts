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
}
export interface Production extends Entry {
  actor: string | null;
  before?: FieldValue;
  status: "draft" | "committed" | "unknown";
  to?: string[];
  subject?: string;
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

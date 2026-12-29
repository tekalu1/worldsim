// 画面と書き出しに出す課題を、記録・評価役のまとまり・決まりの迷いから組み立てる。新しい AI の呼び出しはしない。
// 時刻は仮想ミリ秒、長さは分。
import type { DoubtReport } from "./doubts.ts";
import { caseTitle, daysOf, docsOf, findIn, length, messageOf, type Found, type TrialRecord } from "./issue-finds.ts";
import { SEVERITY_RULES, type Cluster, type Finding, type RunJudgement } from "./judge.ts";
import type { RuleText } from "./rules-text.ts";
import { SLOW_REPLY_MIN } from "./work-flow.ts";

/** 手間・疲れ・迷い・行き違い・アプリ（画面や動きのつまずき）。 */
export type IssueKind = "effort" | "strain" | "doubt" | "gap" | "app";
export type SizeOf = "copy" | "type" | "find" | "read" | "wait" | "away" | "interrupt" | "due" | "late" | "stretch" | "ways" | "unseen" | "asked" | "blocked";
export interface Doc { title: string; place: "file" | "mail" | "app"; fields: { name?: string; text: string }[] }
export interface Message { from: string; to: string; at: number; text: string; seen: number | null; place: "mail" | "voice" | "file" | "app"; ref: { trial: number; step?: number; facts: string[] } }
export type Evidence =
  | { type: "docs"; trial: number; actor: string; sources: Doc[]; outputs: { doc: Doc; min: number; act: "copy" | "type" | "find" }[]; times: number }
  | { type: "messages"; trial: number; people: string[]; list: (Message | { own: string; at: number; text: string; act: string })[]; wait_min?: number }
  | { type: "day"; trial: number; actor: string; from: number; to: number; span: { from: number; to: number } }
  | { type: "rule"; doc: string; clause: string }
  | { type: "screen"; trial: number; shots: string[] };
export interface Issue {
  id: string; kind: IssueKind; title: string;
  /** 困る人・仕事（用件の題）。 */
  actor: string | null; work: string | null;
  size: { of: SizeOf; value: number; unit: "min" | "min_per_day" | "times" | "ways" | null };
  evidence: Evidence | null;
  /** 次に現場で聞くこと。 */
  asks: { to: string; text: string }[];
  /** 起きた回・全部の回。 */
  trials: number[]; n: number;
  refs: { trial: number; steps: number[]; facts: string[] }[];
  /** 評価役のまとまりから来たもの。 */
  cluster?: string;
}
/** 決まりの文書と、迷いの結果。 */
export interface RuleView { doc: string; clauses: { id: string; text: string; words?: [number, number][]; level: 0 | 1 | 2 | 3; scene?: string; ways?: { text: string; who?: string }[]; asks?: { to: string; text: string }[] }[] }
/** 人ごとの 1 日の線（試行ごと）。 */
export interface DayView { trial: number; actor: string; acts: { from: number; to: number; act: "read" | "type" | "copy" | "think" | "operate" | "speak" | "wait" | "away" | "rest"; title: string | null; steps: number[] }[]; interrupts: number[]; dues: number[]; strain: { t: number; v: number }[] }
export interface IssueView { issues: Issue[]; rules: RuleView[]; days: DayView[] }

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[(xs.length - 1) >> 1];

/** 並べる前の課題。loss は、起きた回に失った分（分）。 */
export interface Weighed {
  issue: Omit<Issue, "id">;
  loss: number;
}

/** 並び: 1 回あたりに失う分（起きた割合 × 失った分）の多い順。並べ方を替えるときは、ここだけを替える。 */
export function order(all: Weighed[]): Weighed[] {
  const cost = ({ issue, loss }: Weighed) => (issue.n ? issue.trials.length / issue.n : 0) * loss;
  return [...all].sort((a, b) => cost(b) - cost(a) || b.issue.trials.length - a.issue.trials.length);
}

/** 同じ出来事かを見る印。手の番号と、手から出ていない事実（外から届いた連絡など）の id。 */
type Marks = Map<number, Set<string>>;
function marksOf(records: Map<number, TrialRecord>, refs: Issue["refs"]): Marks {
  return new Map(refs.map(({ trial, steps, facts }) => {
    const stepOf = new Map(records.get(trial)?.facts.map((f) => [f.id, f.step]));
    return [trial, new Set([...steps.map((s) => `手 ${s}`), ...facts.map((id) => (stepOf.get(id) ? `手 ${stepOf.get(id)}` : id))])];
  }));
}
/** 同じ回で、少ない方の印の半分以上が重なるか。 */
function overlap(a: Marks, b: Marks): number {
  return Math.max(0, ...[...a].map(([trial, x]) => {
    const y = b.get(trial);
    return y && x.size && y.size ? [...x].filter((m) => y.has(m)).length / Math.min(x.size, y.size) : 0;
  }));
}
const SAME_EVENT = 0.5;

/** 記録から拾った出来事を、試行をまたいで 1 件にする。 */
function gather(found: Found[], n: number): Weighed[] {
  const groups = new Map<string, Found[]>();
  for (const f of found) groups.set(f.key, [...(groups.get(f.key) ?? []), f]);
  return [...groups.values()].flatMap((all) => {
    const trials = [...new Set(all.map((f) => f.trial))].sort((a, b) => a - b);
    // 1 日の疲れは、その回の並び方の偶然でも出る。半分より多くの回で起きたものだけを言う
    if (all[0].kind === "strain" && trials.length * 2 <= n) return [];
    // 根拠と題は、大きさが真ん中の回のもの
    const mid = median(all.map((f) => f.size.value));
    const { kind, title, actor, work, size, evidence, asks } = all.find((f) => f.size.value === mid)!;
    return [{ issue: { kind, title, actor, work, size, evidence, asks, trials, n, refs: all.map(({ trial, steps, facts }) => ({ trial, steps: [...new Set(steps)], facts: [...new Set(facts)] })) }, loss: median(all.map((f) => f.loss)) }];
  });
}

const KIND_OF: Record<NonNullable<Finding["work_process_kind"]>, [IssueKind, SizeOf]> = {
  miscommunication: ["gap", "unseen"],
  waiting_for_confirmation: ["gap", "wait"],
  person_dependency: ["gap", "asked"],
  workaround: ["gap", "unseen"],
  duplicate_or_rework: ["effort", "type"],
};

/** 評価役のまとまりを課題の形にする。根拠は、まとまりが挙げた手と事実から引く。 */
function fromCluster(c: Cluster, j: RunJudgement, records: Map<number, TrialRecord>): Weighed | undefined {
  const members = c.members.flatMap((m) => {
    const f = j.trials.find((t) => t.trial === m.trial)?.findings[m.index];
    return f ? [{ trial: m.trial, f }] : [];
  });
  if (!members.length) return undefined;
  const work = members.map(({ f }) => f.work_process_kind).find(Boolean);
  const [kind, of] = c.cause === "work_process" ? KIND_OF[work ?? "miscommunication"] : (["app", "blocked"] as const);
  const { trial, f } = members[0];
  const record = records.get(trial);
  const refs = members.map((m) => ({ trial: m.trial, steps: m.f.steps, facts: m.f.evidence.facts }));
  const minutes = Math.round(median(members.map((m) => m.f.detour?.minutes ?? 0)));
  const actor = f.actor && (!record || record.trace.people.some((p) => p.id === f.actor)) ? f.actor : null;
  const seg = record?.trace.segments.find((s) => (!actor || s.actor === actor) && s.steps.some((x) => f.steps.includes(x)));
  const title = record && seg ? caseTitle(record, seg.case) : null;
  return {
    issue: {
      kind, title: c.title, actor, work: title,
      size: of === "unseen" ? { of, value: 1, unit: null } : minutes ? { of, value: minutes, unit: "min" } : { of, value: Math.max(1, f.steps.length), unit: "times" },
      evidence: evidenceOf(kind, f, record),
      asks: f.asks?.length ? f.asks : actor ? [{ to: actor, text: `「${title ?? c.title}」で、同じことがあったのは、最近ではいつですか` }] : [],
      trials: [...c.trials].sort((a, b) => a - b), n: c.n, refs, cluster: c.id,
    },
    loss: Math.max(minutes, { high: SEVERITY_RULES.high_minutes, medium: SEVERITY_RULES.medium_steps, low: 1 }[c.severity]),
  };
}

function evidenceOf(kind: IssueKind, f: Finding, r: TrialRecord | undefined): Evidence | null {
  if (!r) return null;
  const shots = f.evidence.screenshots.length ? f.evidence.screenshots : r.steps.flatMap((s) => (f.steps.includes(s.step) && s.screenshot ? [s.screenshot] : []));
  const screen: Evidence | null = shots.length ? { type: "screen", trial: r.trial, shots: [...new Set(shots)].slice(0, 4) } : null;
  if (kind === "app") return screen;
  const docs = kind === "effort" ? docsOf(r, f.steps, f.evidence.facts) : null;
  if (docs) return docs;
  const list = r.trace.productions
    .filter((p) => p.status === "committed" && p.to?.length && (p.source.facts.some((id) => f.evidence.facts.includes(id)) || f.steps.includes(p.source.step!)))
    .map((p) => messageOf(r, p));
  return list.length ? { type: "messages", trial: r.trial, people: [...new Set(list.flatMap((m) => [m.from, m.to]))], list } : screen;
}

/** 同じ出来事を指すものを 1 件にする。測った値と根拠は記録から、つながりは評価役から取る。 */
function merge(recorded: Weighed[], judged: Weighed[], artifacts: Issue["refs"][], records: Map<number, TrialRecord>): Weighed[] {
  const marks = new Map(recorded.map((w) => [w, marksOf(records, w.issue.refs)]));
  const simulated = artifacts.map((refs) => marksOf(records, refs));
  // 1 日の疲れは多くの手にまたがるので、1 つの出来事とは比べない
  const events = recorded.filter((w) => w.issue.kind !== "strain");
  const real = events.filter((w) => !simulated.some((m) => overlap(marks.get(w)!, m) >= SAME_EVENT));
  const left = new Set(real);
  const out = recorded.filter((w) => w.issue.kind === "strain");
  for (const c of judged) {
    const mine = marksOf(records, c.issue.refs);
    const same = c.issue.kind === "app" ? [] : [...left].map((w) => ({ w, v: overlap(marks.get(w)!, mine) })).filter((x) => x.v >= SAME_EVENT).sort((a, b) => b.v - a.v || b.w.loss - a.w.loss).map((x) => x.w);
    if (!same.length) {
      out.push(c);
      continue;
    }
    for (const w of same) left.delete(w);
    const [{ issue }] = same;
    const refs = new Map(issue.refs.map((x) => [x.trial, x]));
    for (const x of [...same.slice(1).flatMap((w) => w.issue.refs), ...c.issue.refs]) {
      const old = refs.get(x.trial);
      refs.set(x.trial, old ? { trial: x.trial, steps: [...new Set([...old.steps, ...x.steps])], facts: [...new Set([...old.facts, ...x.facts])] } : x);
    }
    const trials = [...new Set([...same.flatMap((w) => w.issue.trials), ...c.issue.trials])].sort((a, b) => a - b);
    out.push({ issue: { ...issue, trials, refs: [...refs.values()].sort((a, b) => a.trial - b.trial), cluster: c.issue.cluster }, loss: Math.max(c.loss, ...same.map((w) => w.loss)) });
  }
  return [...out, ...left];
}

// ---- 決まりの迷い ----

const DOUBTS_SHOWN = 3;

/** 空白と改行の違いを見ずに、文の中の言葉の位置を探す。 */
function wordsAt(text: string, quote: string): [number, number] | undefined {
  const at = [...text].length === text.length ? [...text].flatMap((c, i) => (/\s/.test(c) ? [] : [i])) : Array.from({ length: text.length }, (_, i) => i).filter((i) => !/\s/.test(text[i]));
  const key = quote.replace(/\s+/g, "");
  const i = at.map((k) => text[k]).join("").indexOf(key);
  return key && i >= 0 ? [at[i], at[i + key.length - 1] + 1] : undefined;
}
const docOf = (path: string) => path.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "");

export function rulesOf(report: DoubtReport<RuleText>): RuleView[] {
  const docs = new Map<string, DoubtReport<RuleText>["rules"]>();
  for (const r of report.rules) docs.set(r.path, [...(docs.get(r.path) ?? []), r]);
  // 印の濃さは、理由の付いた上位を 3 つに分ける。点は確率ではないので、順番だけを使う
  const top = report.rules.filter((r) => r.doubt).sort((a, b) => a.rank - b.rank);
  const level = (r: (typeof top)[number]) => (top.includes(r) ? ((3 - Math.floor((top.indexOf(r) * 3) / top.length)) as 1 | 2 | 3) : 0);
  return [...docs].map(([path, rules]) => ({
    doc: docOf(path),
    clauses: rules.sort((a, b) => a.line - b.line || Number(a.id.slice(1)) - Number(b.id.slice(1))).map((r) => {
      const text = (r.text || r.heading).replace(/^\s*(?:[-*+#]+\s+|[・●■○]\s*)/, ""); // 箇条書きと見出しの印は、文の中身ではない
      const words = r.doubt && wordsAt(text, r.doubt.quote);
      return {
        id: r.id, text, level: level(r),
        ...(words ? { words: [words] } : {}),
        ...(r.doubt ? { scene: r.doubt.split.facts, ways: [{ text: r.doubt.split.reading_a }, { text: r.doubt.split.reading_b }], asks: [{ to: r.doubt.ask_whom, text: r.doubt.ask_what }] } : {}),
      };
    }),
  }));
}

/** 上位の迷いを課題にする。答えがほかの文に書いてあるものは、聞かなくても決まるので入れない。 */
function fromDoubts(report: DoubtReport<RuleText>, records: TrialRecord[]): Weighed[] {
  const squeeze = (s: string) => s.replace(/\s+/g, "");
  return report.rules.filter((r) => r.doubt && !r.doubt.settled_by.length).sort((a, b) => a.rank - b.rank).slice(0, DOUBTS_SHOWN).map((r) => {
    const d = r.doubt!;
    const refs = records.flatMap((t) => {
      const met = t.trace.exposures.filter((e) => e.place.kind !== "observation" && squeeze(e.text).includes(squeeze(d.quote)));
      return met.length ? [{ trial: t.trial, steps: [...new Set(met.flatMap((e) => e.source.step ?? []))], facts: [...new Set(met.flatMap((e) => e.source.facts))], actor: met[0].actor }] : [];
    });
    return {
      issue: {
        kind: "doubt" as const, title: `「${d.quote.length > 24 ? `${d.quote.slice(0, 24)}…` : d.quote}」が、2 通りに読める`, actor: refs[0]?.actor ?? null, work: null,
        size: { of: "ways" as const, value: 2, unit: "ways" as const }, evidence: { type: "rule" as const, doc: docOf(r.path), clause: r.id }, asks: [{ to: d.ask_whom, text: d.ask_what }],
        trials: refs.map((x) => x.trial), n: records.length, refs: refs.map(({ trial, steps, facts }) => ({ trial, steps, facts })),
      },
      loss: SLOW_REPLY_MIN * r.score,
    };
  });
}

// ---- 組み立て ----

export function buildIssues(records: TrialRecord[], j: RunJudgement, doubts?: DoubtReport<RuleText>): IssueView {
  const byTrial = new Map(records.map((r) => [r.trial, r]));
  const refsOf = (c: Cluster) => c.members.flatMap((m) => {
    const f = j.trials.find((t) => t.trial === m.trial)?.findings[m.index];
    return f ? [{ trial: m.trial, steps: f.steps, facts: f.evidence.facts }] : [];
  });
  const artifact = (c: Cluster) => c.cause === "simulation_artifact";
  const all = merge(
    gather(records.flatMap(findIn), records.length),
    j.clusters.filter((c) => !artifact(c)).flatMap((c) => fromCluster(c, j, byTrial) ?? []),
    j.clusters.filter(artifact).map(refsOf),
    byTrial,
  );
  return {
    issues: order([...all, ...(doubts ? fromDoubts(doubts, records) : [])]).map(({ issue }, i) => ({ id: `i${i + 1}`, ...issue })),
    rules: doubts ? rulesOf(doubts) : [],
    days: records.flatMap(daysOf),
  };
}

/** 課題の大きさを、人が読む 1 語にする。 */
export function sizeText({ of, value, unit }: Issue["size"]): string {
  if (unit === "min") return length(value);
  if (unit === "min_per_day") return `1 日 ${length(value)}`;
  if (unit === "ways") return `${value} 通り`;
  if (unit === "times") return of === "due" ? `${value} つ` : `${value} 回`;
  return "";
}

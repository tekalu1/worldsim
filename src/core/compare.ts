// 2 つの Run（変える前 A と、変えた後 B）を比べる。1 つの Run の中の試行どうしは比べない（ばらつきは Run の中の k/N で見る）。
// - 課題: A か B の評価役が挙げた課題を、A と B の全部の試行で同じ聞き方で見直し（recheck.ts）、起きた回の割合で比べる
// - 目標・完了した割合・時間・やり直しなど: 試行ごとの記録の数で比べる
// - 差があると言うかは、回数のばらつきを踏まえて決める（verdict.ts）
import { askJson } from "./judge-json.ts";
import { pool } from "./pool.ts";
import { extractJson } from "./actions.ts";
import { computeMetrics, readRunMeta, type Metrics } from "./analyze.ts";
import { burdenLines, hasPace, readWork } from "./burden.ts";
import { compareBurden, type BurdenResult } from "./burden-compare.ts";
import { extractCauseKey, type CauseHints } from "./cause-key.ts";
import { requireJudged, trialStores, type Cluster, type Finding, type RunJudgement } from "./judge.ts";
import type { LlmProvider } from "./llm.ts";
import { createParts, type WorldParts } from "./parts.ts";
import { describeIssue, countChecks, recheckTrial, type IssueCounts, type TrialRecheck } from "./recheck.ts";
import { causeText, occurrenceText, rateDeltaText } from "./human.ts";
import type { ActorStepRecord, FactBase } from "./records.ts";
import type { RunAggregate, RunAnalysis } from "./run-analysis.ts";
import { readJson, readJsonl, writeJson, type RecordStore } from "./store.ts";
import { fisherP, minFisherP, POWER, Q_NUMBERS, Q_RATES, rankTest, rateDecisions, rateVerdict, requiredRuns, significant, type Verdict } from "./verdict.ts";

export interface FrictionDiff {
  status: "resolved" | "new" | "continuing";
  a?: { id: string; title: string; k: number; n: number; rate: number; cause: string; severity: string };
  b?: { id: string; title: string; k: number; n: number; rate: number; cause: string; severity: string };
  rate_change: number;
  match?: { by: "rule" | "llm" | "title"; key?: string; reason: string };
  /** 原因の鍵（A 側の、A に無ければ B 側の代表のもの）。 */
  cause_key?: string;
  /** 同じ原因として 1 行にまとめた、その側のまとまりの id（2 つ以上のときだけ）。k・rate はまとめた全体（試行の和集合）。 */
  a_members?: string[];
  b_members?: string[];
}

export interface MatchDecision {
  a: string;
  b: string;
  by: "rule" | "llm" | "title";
  key?: string;
  reason: string;
}

/** 多いほど良い・少ないほど良いを踏まえた向き。 */
export type Better = "better" | "worse" | "unclear";
/** unchecked = 見直していない（AI を使わない指定）。 */
export type IssueStatus = Verdict | "unchecked" | "scene_gone" | "scene_new";

/** 課題の 1 行。a・b は、その側の評価役の一覧にあったまとまり（無ければ挙がっていない）。 */
export interface IssueRow extends Omit<FrictionDiff, "status"> {
  status: IssueStatus;
  /** 未到達を含めた判定。通常の counts と rate_change は到達ベースのまま。 */
  scene_new?: IssueRow["scene_gone"];
  scene_gone?: { a: number; b: number; p: number; note: string };
  /** 見直しで数えた回。rate_change は、場面まで進んだ回の中で起きた割合の差（B − A）。 */
  counts?: { a: IssueCounts; b: IssueCounts };
  p?: number;
  /** 言い切るまでに片方あたりあと何回流すか。null は見込めない。 */
  more_runs?: number | null;
}

export interface GoalRow {
  name: string;
  a: { k: number; n: number };
  b: { k: number; n: number };
  p: number;
  verdict: Better;
  more_runs?: number | null;
}

export interface MetricDiff {
  name: string;
  a: number | null;
  b: number | null;
  delta: number | null;
  /** 値の小さい・大きいで見た良い方（verdict が unclear なら、差があるとは言えない）。 */
  better: "a" | "b" | "same" | null;
  note?: string;
}

/** 結論の行に並べる 1 件。count（直した後に起きた回数）と severity は「まだ残っている所」にだけ付く。 */
export interface DecisionItem {
  text: string;
  count?: string;
  severity?: string;
}

/** 結論の 1 行。items が空なら「なし」。more は、並べきれなかった件数。 */
export interface DecisionRow {
  label: string;
  items: DecisionItem[];
  more: number;
}

export interface CompareResult {
  /** 事前に指定した A の課題 id。 */
  target?: string;
  a: string;
  b: string;
  trials: { a: number; b: number };
  /** 入れ替えてよいか。text は判定の文、rows はその下に並べる行。ほかの値だけから decide() で作り直せる。 */
  decision: { result: "yes" | "no" | "check" | "unknown"; text: string; rows: DecisionRow[] };
  metrics: (MetricDiff & { verdict: Better; /** 検定しない数（手間と疲れ）には無い。 */ p?: number; more_runs?: number | null })[];
  goals: GoalRow[];
  /** 手間と疲れの判定・理由・数えた量（metrics の burden と同じ判定）。人の時間が記録に無ければ無い。 */
  burden?: BurdenResult;
  frictions: IssueRow[];
  match: { method: MatchOutcome["method"]; model?: string; provider?: string; cost_usd: number; decisions?: MatchDecision[]; groups?: MatchOutcome["groups"] };
  recheck: { model: string; provider: string; calls: number; cost_usd: number; unknown: number } | null;
}

const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;

export class CompareError extends Error {}

function loadAnalysis(store: RecordStore): RunAnalysis {
  if (store.readText("facts.jsonl") !== undefined) throw new CompareError(`${store.label} は 1 試行のフォルダー。compare は Run（runs/<id>/）どうしを比べる`);
  const a = readJson<RunAnalysis>(store, "analysis.json");
  if (!a) throw new CompareError(`${store.label} に analysis.json が無い。先に worldsim analyze ${store.label}`);
  if (!a.aggregate.goals) throw new CompareError(`${store.label} の analysis.json は古い形で読めない。もう一度 worldsim analyze ${store.label}`);
  return a;
}

/** 小さいほど良い数の比較。 */
function metric(name: string, a: number | null, b: number | null, note?: string): MetricDiff {
  const delta = a === null || b === null ? null : round(b - a, 4);
  const better = delta === null ? null : delta === 0 ? "same" : delta < 0 ? "b" : "a";
  return { name, a, b, delta, better, ...(note ? { note } : {}) };
}

export function compareMetrics(a: RunAggregate, b: RunAggregate): MetricDiff[] {
  const m = [
    metric("completion_min_median", a.completion_min_median, b.completion_min_median, "終わりの条件を満たした試行だけの中央値（仮想の分）"),
    metric("app_error_rate", a.app_error_rate, b.app_error_rate, "HTTP/JS のエラー ÷ ブラウザー操作"),
    metric("outside_target_rate", a.outside_target_rate, b.outside_target_rate, "対象外の URL への移動 ÷ ブラウザー操作"),
    metric("retries_total", a.retries_total, b.retries_total, "同じ手を続けて繰り返した回数（wait を除く）"),
  ];
  // 完了率は大きいほど良い（参考として並べる）
  const cr = metric("completion_rate", a.completion_rate, b.completion_rate, "終わりの条件を満たした試行の割合（大きいほど良い）");
  if (cr.better === "a") cr.better = "b";
  else if (cr.better === "b") cr.better = "a";
  m.unshift(cr);
  return m;
}

const MATCH_SYSTEM = `あなたは業務ソフトの使いやすさを調べる評価者です。同じソフトを 2 つの条件（A・B）で使った記録から、それぞれ見つかった摩擦のまとまりの一覧を受け取ります。
A と B の題名・観測した事実（observed）・原因の見立て（root_cause）・修正案（fix）を照らし合わせ、同じ原因で、同じ具体的な修正で両方が解消するときだけ組にしてください。原因の鍵や画面の一致だけでは組にしません。見立てや案は推測なので、観測した事実と矛盾する場合は組にしません。
- 1 つのまとまりは、多くても 1 つの組にしか入らない。
- 似ているだけで原因が違うものは組にしない。迷ったら組にしない。
- 組ごとに、同じ原因と言える理由を短く書く。
答えは JSON だけ: {"pairs":[{"a":"a:c1","b":"b:c3","reason":"..."}]}`;

/** まとまりの原因の鍵（判定に付いていなければ、題名・signature から今の規則で作る）。 */
export function clusterKey(c: Cluster, hints: CauseHints[] = []): string {
  if (c.cause_key?.key) return c.cause_key.key;
  return extractCauseKey({ title: c.title, signature: (c.signatures ?? []).join(" / ") || c.title, cause: c.cause, observed: "", actor_view: "", impact: "", actor: "", steps: [], evidence: { facts: [], screenshots: [] }, severity: c.severity, effect: "detour" } as any, [], hints).key;
}
const isFallbackKey = (k: string) => k.split("|")[1] === "unclassified";

/** 1 つの Run の中で、原因の鍵が同じまとまりを 1 つにまとめたもの（Judge が題名で分けても、原因が同じなら 1 件に数える）。 */
export interface CauseGroup {
  key: string;
  /** 代表（再現率が最も高いまとまり）。 */
  rep: Cluster;
  members: Cluster[];
  k: number;
  n: number;
  rate: number;
}

const sevRank = { high: 3, medium: 2, low: 1 } as const;

export function groupByCause(cs: Cluster[], hints: CauseHints[] = []): CauseGroup[] {
  const by = new Map<string, Cluster[]>();
  for (const c of cs) {
    const k = clusterKey(c, hints);
    by.set(k, [...(by.get(k) ?? []), c]);
  }
  return [...by].map(([key, members]) => {
    const rep = [...members].sort((x, y) => y.rate - x.rate || sevRank[y.severity] - sevRank[x.severity])[0];
    const trials = new Set(members.flatMap((m) => m.trials ?? []));
    const n = groupReached(members, rep);
    const k = members.length === 1 ? rep.k : trials.size || Math.max(...members.map((m) => m.k));
    return { key, rep, members, k, n, rate: n ? round(k / n) : rep.rate };
  });
}

export interface MatchOutcome {
  pairs: [string, string][];
  method: "cause" | "cause+llm" | "llm" | "title";
  cost: number;
  decisions: MatchDecision[];
  /** 片側の中で、同じ原因として 1 つにまとめたまとまり（代表の id → まとめた id の全部）。 */
  groups: { a: Record<string, string[]>; b: Record<string, string[]> };
}

/**
 * AI で見直すときは、原因の鍵で先に組にしたり片側の中でまとめたりせず、全部を LLM に聞く。
 * 鍵は粗く、別の課題が 1 行になると、見直し役に渡す説明が混ざる（見直す比較はこちら。組にし損ねても行が分かれるだけ）。
 */
export async function matchClusters(a: Cluster[], b: Cluster[], llm: LlmProvider | null, method: "cause" | "title" | "llm" = "llm", hints: CauseHints[] = [], evidence = new Map<Cluster, Finding[]>()): Promise<MatchOutcome> {
  const rules = !llm || method !== "llm";
  if (method === "title") {
    const decisions: MatchDecision[] = [];
    const usedB = new Set<string>();
    for (const ca of a) {
      const cb = b.find((x) => !usedB.has(x.id) && x.title === ca.title);
      if (cb) {
        usedB.add(cb.id);
        decisions.push({ a: ca.id, b: cb.id, by: "title", reason: "題名が一致" });
      }
    }
    return { pairs: decisions.map((d) => [d.a, d.b]), method: "title", cost: 0, decisions, groups: { a: {}, b: {} } };
  }
  const single = (cs: Cluster[]): CauseGroup[] => cs.map((c) => ({ key: clusterKey(c, hints), rep: c, members: [c], k: c.k, n: c.n, rate: c.rate }));
  const ga = rules ? groupByCause(a, hints) : single(a);
  const gb = rules ? groupByCause(b, hints) : single(b);
  const groups = {
    a: Object.fromEntries(ga.filter((g) => g.members.length > 1).map((g) => [g.rep.id, g.members.map((m) => m.id)])),
    b: Object.fromEntries(gb.filter((g) => g.members.length > 1).map((g) => [g.rep.id, g.members.map((m) => m.id)])),
  };
  // 1) 決まった規則: 原因の鍵が同じなら組にする（fallback の鍵は題名から作った仮のものなので、規則では組にしない）
  const decisions: MatchDecision[] = [];
  for (const x of rules ? ga : []) {
    if (isFallbackKey(x.key)) continue;
    const y = gb.find((g) => g.key === x.key);
    if (y) decisions.push({ a: x.rep.id, b: y.rep.id, by: "rule", key: x.key, reason: `原因の鍵が一致: ${x.key}` });
  }
  const usedA = new Set(decisions.map((d) => d.a));
  const usedB = new Set(decisions.map((d) => d.b));
  const restA = ga.filter((g) => !usedA.has(g.rep.id));
  const restB = gb.filter((g) => !usedB.has(g.rep.id));
  // 2) 見直す場合は全候補を渡し、同じ直しで消える組の理由を残す
  let cost = 0;
  let usedLlm = false;
  if (llm && method === "llm" && restA.length && restB.length) {
    usedLlm = true;
    const list = (p: string, gs: CauseGroup[]) =>
      gs.map(({ rep }) => {
        const details = evidence.get(rep)?.slice(0, 3).map(({ observed, root_cause, fix }) => ({ observed, root_cause, fix }));
        return `- ${p}:${rep.id} [${rep.cause}/${rep.severity}] 題名=${rep.title}\n${JSON.stringify(details?.length ? details : rep.signatures ?? [])}`;
      }).join("\n");
    const intro = "A と B の摩擦を突き合わせる。";
    const r = await askJson(llm, { actorId: "compare", system: MATCH_SYSTEM, prompt: `${intro}\n\n## A\n${list("a", restA)}\n\n## B\n${list("b", restB)}` }, result => { cost += result.costUsd; });
    if (r.error) throw new CompareError("つまずきの照合に失敗: " + r.error);
    try {
      const raw = extractJson(r.text) as { pairs?: unknown[] };
      if (!Array.isArray(raw.pairs)) throw new Error();
      for (const p of raw.pairs) {
        const [pa, pb, why] = Array.isArray(p) ? [p[0], p[1], p[2]] : [(p as any)?.a, (p as any)?.b, (p as any)?.reason];
        const ia = String(pa ?? "").replace(/^a:/, "");
        const ib = String(pb ?? "").replace(/^b:/, "");
        if (!restA.some((g) => g.rep.id === ia) || !restB.some((g) => g.rep.id === ib) || usedA.has(ia) || usedB.has(ib)) continue;
        usedA.add(ia);
        usedB.add(ib);
        decisions.push({ a: ia, b: ib, by: "llm", reason: `LLM: ${why ? String(why) : "同じ原因と判定（理由なし）"}` });
      }
    } catch {
      throw new CompareError("つまずきの照合結果が読めません");
    }
  }
  return { pairs: decisions.map((d) => [d.a, d.b]), method: usedLlm ? "llm" : "cause", cost, decisions, groups };
}

function groupReached(members: Cluster[], rep: Cluster) {
  if (members.length === 1 || members.some(c => c.not_reached === undefined)) return rep.n;
  return new Set(members.flatMap(c => [...c.trials, ...(c.rechecks ?? []).filter(r => r.result === "not_occurred").map(r => r.trial)])).size;
}

const brief = (c: Cluster) => ({ id: c.id, title: c.title, k: c.k, n: c.n, rate: c.rate, cause: c.cause, severity: c.severity });

/** 同じ原因でまとめたまとまりの代表を、まとめた全体の再現率（試行の和集合）で書く。 */
function briefGroup(c: Cluster, all: Cluster[], ids?: string[]) {
  if (!ids || ids.length < 2) return brief(c);
  const ms = all.filter((x) => ids.includes(x.id));
  const trials = new Set(ms.flatMap((m) => m.trials ?? []));
  const k = trials.size || c.k;
  const severity = ms.map((m) => m.severity).sort((x, y) => sevRank[y] - sevRank[x])[0];
  const n = groupReached(ms, c);
  return { ...brief(c), k, n, rate: n ? round(k / n) : c.rate, severity };
}

export function diffFrictions(a: Cluster[], b: Cluster[], pairs: [string, string][], decisions: MatchDecision[] = [], groups: MatchOutcome["groups"] = { a: {}, b: {} }): FrictionDiff[] {
  const out: FrictionDiff[] = [];
  const pa = new Map(pairs.map(([x, y]) => [x, y]));
  const pb = new Set(pairs.map(([, y]) => y));
  const dec = new Map(decisions.map((d) => [`${d.a}|${d.b}`, d]));
  // 代表でない、まとめられた側のまとまりは、代表の行に入れる（別の行にしない）
  const absorbedA = new Set(Object.entries(groups.a).flatMap(([rep, ids]) => ids.filter((i) => i !== rep)));
  const absorbedB = new Set(Object.entries(groups.b).flatMap(([rep, ids]) => ids.filter((i) => i !== rep)));
  const extra = (side: "a" | "b", id: string) => (groups[side][id]?.length > 1 ? { [`${side}_members`]: groups[side][id] } : {});
  for (const ca of a) {
    if (absorbedA.has(ca.id)) continue;
    const id = pa.get(ca.id);
    const cb = id ? b.find((x) => x.id === id) : undefined;
    const d = id ? dec.get(`${ca.id}|${id}`) : undefined;
    const A = briefGroup(ca, a, groups.a[ca.id]);
    if (cb) {
      const B = briefGroup(cb, b, groups.b[cb.id]);
      out.push({ status: "continuing", a: A, b: B, rate_change: round(B.rate - A.rate), ...(d ? { match: { by: d.by, key: d.key, reason: d.reason } } : {}), ...extra("a", ca.id), ...extra("b", cb.id), ...(ca.cause_key?.key ? { cause_key: ca.cause_key.key } : {}) });
    } else out.push({ status: "resolved", a: A, rate_change: round(-A.rate), ...extra("a", ca.id), ...(ca.cause_key?.key ? { cause_key: ca.cause_key.key } : {}) });
  }
  for (const cb of b) {
    if (pb.has(cb.id) || absorbedB.has(cb.id)) continue;
    const B = briefGroup(cb, b, groups.b[cb.id]);
    out.push({ status: "new", b: B, rate_change: round(B.rate), ...extra("b", cb.id), ...(cb.cause_key?.key ? { cause_key: cb.cause_key.key } : {}) });
  }
  const order = { continuing: 0, resolved: 1, new: 2 } as const;
  return out.sort((x, y) => order[x.status] - order[y.status] || Math.abs(y.rate_change) - Math.abs(x.rate_change));
}

export interface CompareOptions {
  /** 事前に指定した A の課題 id。 */
  target?: string;
  /** 突き合わせと見直しの AI（match が llm のときだけ使う。null なら、見直しをせず、課題の判定を出さない）。使い終わったら閉じる。 */
  llm: () => LlmProvider | null;
  model: string;
  match?: "cause" | "title" | "llm";
  /** 世界の部品（見直し役に伝える対象のアプリの言い方と、原因の鍵の規則）。 */
  parts?: WorldParts;
  /** 同時に見直す試行の数。 */
  concurrency?: number;
  /** 手間と疲れを見比べる AI（match が llm のときだけ使う。省くと見直しと同じ）。使い終わったら閉じる。false なら比べない。 */
  burden?: false | { llm: () => LlmProvider | null; model: string };
  /** 結果の置き場（比べた 2 つの Run の id と、method の添え字から決める）。 */
  out: (aId: string, bId: string, suffix: string) => RecordStore;
}

/** 試行 1 回分の、比べる数。 */
function trialNumbers(store: RecordStore): Metrics {
  return readJson<Metrics>(store, "metrics.json") ?? computeMetrics(readJsonl<FactBase>(store, "facts.jsonl"), readJsonl<ActorStepRecord>(store, "actors.jsonl"), readRunMeta(store));
}

const differs = (k1: number, n1: number, k2: number, n2: number) => n1 > 0 && n2 > 0 && k1 / n1 !== k2 / n2;

/** 割合の行。k は起きた（達した）回、n は判定の分母、trials は流した回。 */
interface RateRow {
  a: { k: number; n: number; trials: number };
  b: { k: number; n: number; trials: number };
}

/** 今の割合のまま起き続けるとき、差を言うまでに片方あたりあと何回要るか。null は見込めない。undefined は問うまでもない。 */
function moreRuns(r: RateRow, alpha: number): number | null | undefined {
  if (!differs(r.a.k, r.a.n, r.b.k, r.b.n)) return undefined;
  const need = requiredRuns(r.a.k / r.a.n, r.b.k / r.b.n, alpha);
  if (need === null) return null;
  // 場面まで進まない回がある分は、多めに流す
  const reach = Math.min(r.a.n / r.a.trials, r.b.n / r.b.trials);
  return Math.max(1, Math.ceil(need / reach) - Math.min(r.a.trials, r.b.trials));
}

/** 2 つの Run の置き場を比べて compare.json・compare.md（見直したら recheck.json も）を書く。 */
export async function compareStores(aStore: RecordStore, bStore: RecordStore, o: CompareOptions): Promise<CompareResult & { out_dir: string }> {
  if (aStore.label === bStore.label) throw new CompareError("同じ Run どうしは比べない（Run の中のばらつきは analyze の k/N で見る）");
  for (const store of [aStore, bStore]) {
    const judged = readJson<RunJudgement>(store, "judge.json");
    if (judged?.trials) requireJudged(judged);
  }
  const A = loadAnalysis(aStore);
  const B = loadAnalysis(bStore);
  const trialsA = trialStores(aStore);
  const trialsB = trialStores(bStore);
  if (!trialsA.length || !trialsB.length) throw new CompareError(`${(trialsA.length ? bStore : aStore).label} に試行の記録（trial-NN/facts.jsonl）が無い`);
  // 模擬の都合で起きたものは、課題として数えない
  const issues = (r: RunAnalysis) => r.clusters.filter((c) => c.cause !== "simulation_artifact");
  if (o.target !== undefined && !issues(A).some((c) => c.id === o.target))
    throw new CompareError(`A に指定したつまずき ${o.target} がありません`);
  const requested = o.match ?? "llm";
  const llm = requested === "llm" ? o.llm() : null;
  if (o.target !== undefined && !llm) throw new CompareError("--target には AI による見直しが必要です");
  const hints = o.parts?.causeHints(null) ?? [];
  const evidence = new Map<Cluster, Finding[]>();
  const collect = (store: RecordStore, clusters: Cluster[]) => {
    const judged = readJson<RunJudgement>(store, "judge.json");
    for (const cluster of clusters) {
      const findings = cluster.members.flatMap((m) => judged?.trials.find((t) => (t.trial ?? 0) === m.trial)?.findings[m.index] ?? []);
      evidence.set(cluster, findings);
    }
  };
  let recheck: CompareResult["recheck"] = null;
  let checksA: TrialRecheck[] = [];
  let checksB: TrialRecheck[] = [];
  let matched: MatchOutcome;
  let listed: FrictionDiff[];
  let burden: BurdenResult | undefined;
  let weigher = llm && { llm, model: o.model };
  try {
    if (llm) {
      collect(aStore, issues(A));
      collect(bStore, issues(B));
    }
    matched = await matchClusters(issues(A), issues(B), llm, requested, hints, evidence);
    listed = diffFrictions(issues(A), issues(B), matched.pairs, matched.decisions, matched.groups);
    // 課題ごとに、A と B の全部の試行を同じ聞き方で見直す
    if (llm && listed.length) {
      const questions = listed.map((f, i) => ({
        key: `r${i}`,
        title: (f.a ?? f.b)!.title,
        description: describeIssue([
          ...[A.clusters.find((c) => c.id === f.a?.id), B.clusters.find((c) => c.id === f.b?.id)]
            .flatMap((cluster) => cluster ? [{ cluster, findings: evidence.get(cluster) ?? [] }] : []),
        ]),
      }));
      // 同じモデルで評価済みの単独のまとまりは、その Run の分子・分母と根拠を使う。
      // 相手側だけにある課題、まとめ直した課題、旧記録は比較時に調べる。
      const tasks = ([["a", A, aStore, trialsA], ["b", B, bStore, trialsB]] as const).flatMap(([side, analysis, store, trials]) => {
        const j = readJson<RunJudgement>(store, "judge.json");
        return trials.map((t, index) => {
          const saved: TrialRecheck["results"] = [];
          const prior = j?.trials[index];
          const trial = prior?.trial;
          const open = questions.filter(({ key }, i) => {
            const id = listed[i][side]?.id;
            const c = analysis.clusters.find(x => x.id === id);
            const original = j?.clusters?.find(x => x.id === id);
            if (!trial || !j || prior.dir?.split(/[\\/]/).pop() !== t.label.split(/[\\/]/).pop() ||
                !original || original.title !== c?.title || original.k !== c.k || original.n !== c.n ||
                j.model !== o.model || j.provider !== llm.name || j.n !== trials.length ||
                c?.not_reached === undefined || (matched.groups[side][c.id]?.length ?? 0) > 1) return true;
            const check = c.rechecks?.find(r => r.trial === trial);
            const member = c.members.find(m => m.trial === trial);
            const facts = member && prior.findings[member.index]?.evidence.facts;
            if (check) saved.push({ ...check, key });
            else if (facts?.length) saved.push({ key, facts, result: "occurred", reason: "初回の判定" });
            else return true;
            return false;
          });
          return { t, open, saved };
        });
      });
      const all = await pool(tasks, o.concurrency ?? 3, async ({ t, open, saved }) => {
        if (!open.length) return { results: saved, llm: { calls: 0, cost_usd: 0, wall_ms: 0, error: undefined } };
        const checked = await recheckTrial(t, open, llm, o.parts ?? createParts());
        checked.results.push(...saved);
        return checked;
      });
      // AI の呼び出しが失敗した見直しでは結論を出さない。答えが揃わなかっただけの課題は unknown として「確かめる」に回す
      const failed = all.filter((t) => t.llm.error);
      if (failed.length) throw new CompareError(`見直しに失敗した試行が ${failed.length} 件あります。比較をやり直してください（${failed[0].llm.error}）`);
      checksA = all.slice(0, trialsA.length);
      checksB = all.slice(trialsA.length);
      recheck = {
        model: o.model,
        provider: llm.name,
        calls: all.reduce((x, t) => x + t.llm.calls, 0),
        cost_usd: round(all.reduce((x, t) => x + t.llm.cost_usd, 0), 5),
        unknown: all.reduce((x, t) => x + t.results.filter((r) => r.result === "unknown").length, 0),
      };
    }
    if (o.burden !== false && [...trialsA, ...trialsB].every(hasPace)) {
      const own = llm && o.burden?.llm();
      if (own) weigher = { llm: own, model: o.burden!.model };
      burden = await compareBurden(trialsA.map((t) => readWork(t)), trialsB.map((t) => readWork(t)), weigher && { ...weigher, concurrency: o.concurrency });
    }
  } finally {
    for (const x of new Set([llm, weigher?.llm])) x?.dispose?.();
  }
  const { pairs: _pairs, method, cost, decisions, groups } = matched;

  // ---- 数える ----
  const numsA = trialsA.map(trialNumbers);
  const numsB = trialsB.map(trialNumbers);
  const rateOf = (nums: Metrics[], hit: (m: Metrics) => boolean) => ({ k: nums.filter(hit).length, n: nums.length, trials: nums.length });
  const goalNames = [...new Set([...A.aggregate.goals, ...B.aggregate.goals].map((g) => g.name))];
  const goalRate = (nums: Metrics[], name: string) => {
    const observed = nums.flatMap((m) => m.goals.filter((g) => g.name === name));
    return { k: observed.filter((g) => g.reached).length, n: observed.length, trials: nums.length };
  };
  const goals = goalNames.map((name) => ({ name, a: goalRate(numsA, name), b: goalRate(numsB, name) }));
  const completion = { a: rateOf(numsA, (m) => m.outcome.completed), b: rateOf(numsB, (m) => m.outcome.completed) };
  const issueRows = recheck ? listed.map((_, i) => ({ a: countChecks(checksA, `r${i}`), b: countChecks(checksB, `r${i}`) })) : [];
  const asRate = (c: IssueCounts) => ({ k: c.k, n: c.reached, trials: c.trials });

  // ---- 割合の行（課題・目標・完了）をまとめて判定する ----
  const rates: RateRow[] = [...issueRows.map((r) => ({ a: asRate(r.a), b: asRate(r.b) })), ...goals, completion];
  // どちら側で未到達だったか、差が出たかを見る前に、分母が異なる検定を補正に含める。
  const owners = rates.map((_, i) => i);
  const tests = [...rates];
  const known = (c: IssueCounts) => ({ ...asRate(c), n: c.trials - c.unknown });
  const fallback = issueRows.map(({ a, b }, i) => {
    if (!a.not_reached && !b.not_reached) return -1;
    owners.push(i);
    return tests.push({ a: known(a), b: known(b) }) - 1;
  });
  const rateTests = tests.map((r) => ({ p: fisherP(r.a.k, r.a.n, r.b.k, r.b.n), minP: minFisherP(r.a.n, r.b.n, r.a.k + r.b.k) }));
  const target = o.target === undefined ? -1 : listed.findIndex((f) => f.a?.id === o.target);
  // 指定した 1 件は別に検定する。残りの行の添字を保ち、補正の件数から外す。
  const rateSig = rateDecisions(rateTests, owners, target);
  const alpha = Q_RATES / Math.max(rateSig.k, rates.filter((r, i) => i !== target && differs(r.a.k, r.a.n, r.b.k, r.b.n)).length);
  const judged = rates.map((r, i) => {
    const verdict = rateVerdict(r.a.k, r.a.n, r.b.k, r.b.n, rateSig.flags[i]);
    const more = verdict === "unclear" ? moreRuns(r, i === target ? rateSig.targetAlpha : alpha) : undefined;
    return { verdict, p: round(rateTests[i].p, 4), ...(more !== undefined ? { more_runs: more } : {}) };
  });
  /** 目標と完了は、多いほど良い。 */
  const upIsGood = (v: Verdict): Better => (v === "increased" || v === "new" ? "better" : v === "unclear" ? "unclear" : "worse");

  // ---- 数の行（時間・やり直しなど） ----
  const values: Record<string, (nums: Metrics[]) => number[]> = {
    completion_min_median: (n) => n.flatMap((m) => (m.outcome.completion_min === null ? [] : [m.outcome.completion_min])),
    app_error_rate: (n) => n.flatMap((m) => m.rates.app_error_rate ?? []),
    outside_target_rate: (n) => n.flatMap((m) => m.rates.outside_target_rate ?? []),
    retries_total: (n) => n.map((m) => m.rates.retries),
  };
  const base = compareMetrics(A.aggregate, B.aggregate);
  const numberRows = base.filter((m) => values[m.name]).map((m) => ({ m, a: values[m.name](numsA), b: values[m.name](numsB) }));
  const numberTests = numberRows.map((r) => rankTest(r.a, r.b));
  const numberSig = significant(numberTests, Q_NUMBERS);
  const metrics: CompareResult["metrics"] = base.map((m) => {
    if (m.name === "completion_rate") {
      const j = judged[judged.length - 1];
      return { ...m, p: j.p, verdict: upIsGood(j.verdict), ...(j.more_runs !== undefined ? { more_runs: j.more_runs } : {}) };
    }
    const i = numberRows.findIndex((r) => r.m.name === m.name);
    // どれも小さいほど良い
    const verdict: Better = !numberSig.flags[i] ? "unclear" : numberTests[i].rankDelta < 0 ? "better" : "worse";
    return { ...m, ...(verdict !== "unclear" ? { better: verdict === "better" ? ("b" as const) : ("a" as const) } : {}), p: round(numberTests[i].p, 4), verdict };
  });

  // 手間と疲れの重さは AI の判断で決まり、数の大小では決めない（burden-compare.ts）
  if (burden) {
    const { verdict, reasons } = burden;
    metrics.push({
      ...metric("burden", burden.a.total, burden.b.total, { a: "", b: "", same: "負担は変わらない", unclear: "見比べるたびに答えが変わる", unchecked: "見比べていない（AI を使わない指定）" }[verdict] || reasons.map((r) => r.title).join(" ／ ")),
      ...(verdict === "a" || verdict === "b" ? { better: verdict === "a" ? ("b" as const) : ("a" as const) } : {}),
      verdict: verdict === "b" ? "worse" : verdict === "a" ? "better" : "unclear",
    });
  }

  // 進み具合は試行数が違っても比べられるよう、実数と割合の向きを示す。
  const progress = (label: string, { a, b }: RateRow) => {
    const change = !a.n || !b.n ? "比較できない" : b.k * a.n < a.k * b.n ? "割合が低下" : "割合は低下なし";
    return `${label} ${a.k}/${a.n} → ${b.k}/${b.n}（${change}）`;
  };
  const note = [progress("完了", completion), ...goals.map(g => progress(`目標「${g.name}」`, g)),
    "直しで場面ごと無くなったなら直っています。仕事が途中で止まっていないかを確かめてください。"].join("。");

  // ---- 行を組み立てる ----
  const frictions: IssueRow[] = listed.map((f, i) => {
    const { status: _listed, ...row } = f;
    if (!recheck) return { ...row, status: "unchecked" };
    const counts = issueRows[i];
    const j = judged[i];
    const rate = (c: IssueCounts) => (c.reached ? c.k / c.reached : null);
    const alt = fallback[i];
    if (j.verdict === "unclear" && counts.a.k && !counts.b.reached && counts.b.not_reached && rateSig.flags[alt]) {
      const { a, b } = tests[alt];
      const scene_gone = { a: a.n, b: b.n, p: round(rateTests[alt].p, 4), note };
      return { ...row, status: "scene_gone", counts, rate_change: 0, p: j.p, scene_gone };
    }
    if (j.verdict === "unclear" && newlyReached(counts) && rateSig.flags[alt]) {
      const { a, b } = tests[alt];
      const scene_new = { a: a.n, b: b.n, p: round(rateTests[alt].p, 4), note: "前はこの場面に来ていなかったため、以前からあった問題が今回初めて表れた可能性があります。" };
      return { ...row, status: "scene_new", counts, rate_change: 0, p: j.p, scene_new };
    }
    const [ra, rb] = [rate(counts.a), rate(counts.b)];
    return { ...row, status: j.verdict, counts, rate_change: ra === null || rb === null ? 0 : round(rb - ra), p: j.p, ...(j.more_runs !== undefined ? { more_runs: j.more_runs } : {}) };
  });
  const selected = frictions[target];
  frictions.sort((x, y) => Number(y === selected) - Number(x === selected) || statusOrder(x) - statusOrder(y) || changeSize(y) - changeSize(x));
  const goalRows: GoalRow[] = goals.map((g, i) => {
    const j = judged[issueRows.length + i];
    return { name: g.name, a: { k: g.a.k, n: g.a.n }, b: { k: g.b.k, n: g.b.n }, p: j.p, verdict: upIsGood(j.verdict), ...(j.more_runs !== undefined ? { more_runs: j.more_runs } : {}) };
  });

  const res: CompareResult = {
    a: A.aggregate.run_id,
    b: B.aggregate.run_id,
    trials: { a: trialsA.length, b: trialsB.length },
    ...(o.target ? { target: o.target } : {}),
    decision: decide({ frictions, goals: goalRows, metrics, recheck, target: o.target }),
    metrics,
    goals: goalRows,
    ...(burden ? { burden } : {}),
    frictions,
    match: { method, ...(method === "cause+llm" || method === "llm" ? { model: o.model, provider: llm?.name } : {}), cost_usd: round(cost, 5), decisions, ...(Object.keys(groups.a).length || Object.keys(groups.b).length ? { groups } : {}) },
    recheck,
  };
  const out = o.out(A.aggregate.run_id, B.aggregate.run_id, requested === "llm" ? "" : `-${requested}`);
  writeJson(out, "compare.json", res);
  if (recheck) {
    const trial = (stores: RecordStore[], checks: TrialRecheck[]) => checks.map((c, i) => ({ trial: stores[i].label.split(/[\\/]/).filter(Boolean).pop(), ...c, results: c.results.map(({ near: _, ...r }) => r) }));
    writeJson(out, "recheck.json", { issues: listed.map((f, i) => ({ key: `r${i}`, title: (f.a ?? f.b)!.title })), a: trial(trialsA, checksA), b: trial(trialsB, checksB) });
  }
  out.write("compare.md", renderCompare(res, A.aggregate, B.aggregate));
  return { ...res, out_dir: out.label };
}

const STATUS_LABEL: Record<IssueStatus, string> = { scene_new: "新しく起きた（前は場面に来ていない）", scene_gone: "起きなくなった（場面に来ていない）", new: "新しく起きた", increased: "増えた", unclear: "差があるとは言えない", resolved: "直った", reduced: "減った", unchecked: "見直していない" };
const BETTER_LABEL: Record<Better, string> = { better: "良くなった", worse: "悪くなった", unclear: "差があるとは言えない" };
const METRIC_LABEL: Record<string, string> = {
  completion_rate: "完了した割合",
  completion_min_median: "完了までの時間（分。中央値）",
  app_error_rate: "アプリのエラーの割合",
  outside_target_rate: "対象の外に出た割合",
  retries_total: "やり直しの回数（合計）",
  burden: "手間と疲れ（分）",
};

const newlyReached = ({ a, b }: NonNullable<IssueRow["counts"]>) => !a.reached && a.not_reached > 0 && b.k > 0;
// A が未到達なら、不明を除いた試行全体での発生割合の差を並べ替えに使う。
const changeSize = (f: IssueRow) => f.counts && newlyReached(f.counts)
  ? f.counts.b.k / (f.counts.b.trials - f.counts.b.unknown) : Math.abs(f.rate_change);

/** 場面まで進んだ回の中で、B の方が多く起きている（偶然かもしれない）。 */
const looksWorse = (f: IssueRow) => f.status === "unclear" && !!f.counts && (newlyReached(f.counts) || f.rate_change > 0);
const statusOrder = (f: IssueRow) => (looksWorse(f) ? 2 : { new: 0, increased: 1, scene_new: 1, scene_gone: 3, resolved: 3, reduced: 4, unclear: 5, unchecked: 6 }[f.status]);
const titleOf = (f: IssueRow) => (f.a ?? f.b)!.title;
const moreText = (more: number | null | undefined) => (more === undefined ? "" : more === null ? "100 回ずつでも言えない見込み" : `あと ${more} 回ずつ流すと言える見込み`);
/** 直した後（B）に起きた回数。見直していなければ、評価役の一覧の回数。 */
const afterCount = (f: IssueRow) => {
  const c = f.counts?.b ?? f.b;
  return c && { k: c.k, total: f.counts ? f.counts.b.trials : f.b!.n, text: occurrenceText(c) };
};

/** 課題を画面に並べる順（frictions の添字）。直ったもの → 直っていないもの（重さ → 直した後に起きた割合）→ 比べられないもの（重さ）。 */
export function displayOrder(frictions: IssueRow[]): number[] {
  const rank = (f: IssueRow, i: number) => {
    const neverReached = f.status === "unclear" && !!f.counts && !(f.counts.a.reached && f.counts.b.reached);
    const group = f.status === "resolved" ? 0 : neverReached || f.status === "scene_gone" ? 2 : 1;
    const after = afterCount(f);
    const severity = ({ high: 0, medium: 1, low: 2 } as Record<string, number>)[(f.b ?? f.a)!.severity] ?? 3;
    return group ? [group, severity, after?.total ? -after.k / after.total : 0, i] : [group, i];
  };
  const ranks = frictions.map(rank);
  const compare = (x: number[], y: number[]) => {
    const at = x.findIndex((v, i) => v !== y[i]);
    return at < 0 ? 0 : x[at] - y[at];
  };
  return frictions.map((_, i) => i).sort((x, y) => compare(ranks[x], ranks[y]));
}

const decisionRow = (label: string, items: DecisionItem[]): DecisionRow => ({ label, items: items.slice(0, 3), more: Math.max(0, items.length - 3) });
const joined = ({ items, more }: Pick<DecisionRow, "items" | "more">) =>
  items.length ? items.map((x) => x.text + (x.count ? `（${x.count}）` : "")).join("、") + (more ? ` ほか ${more} 件` : "") : "なし";

/**
 * 直した後もまだ残っている課題。画面の一覧と同じ順のうち、重いものと毎回起きているものを先に出す（無ければ一覧の先頭から）。
 * 新しく起きた・増えたものは「悪くなったと言える所」に出る。
 */
function remaining(frictions: IssueRow[]): DecisionRow {
  const left = displayOrder(frictions).map((i) => frictions[i]).filter((f) => afterCount(f)?.k && !["new", "increased", "scene_new"].includes(f.status));
  const first = left.filter((f) => (f.b ?? f.a)!.severity === "high" || afterCount(f)!.k === afterCount(f)!.total);
  const shown = (first.length ? first : left).slice(0, 3).map((f) => {
    const { title, severity } = (f.b ?? f.a)!;
    return { text: `「${title}」`, count: afterCount(f)!.text.replace(/（(.+)）$/, "、$1"), severity };
  });
  return { label: "まだ残っている所", items: shown, more: left.length - shown.length };
}

/**
 * 入れ替えてよいかの結論。compare.json のほかの値だけから作るので、前に作った比較も読むたびに今の書き方で出せる。
 * 流した回数と、言い切るのに要る回数は、すぐ下の表にあるので書かない。
 */
export function decide({ frictions, goals, metrics, recheck, target }: Pick<CompareResult, "frictions" | "goals" | "metrics" | "recheck" | "target">): CompareResult["decision"] {
  const checked = recheck?.unknown === 0 || !frictions.length;
  const selected = target === undefined ? undefined : frictions.find((f) => f.a?.id === target);
  const issue = (f: IssueRow) => `「${titleOf(f)}」`;
  const goal = (g: GoalRow) => `目標「${g.name}」の達成`;
  // 手間と疲れの分は、比べるための目安。実際に掛かる時間と読まれるので、向きだけを言う
  const number = (m: CompareResult["metrics"][number]) => m.name === "burden" ? `手間と疲れは ${m.verdict === "worse" ? "B" : "A"} のほうが重い` : `${METRIC_LABEL[m.name] ?? m.name}（${m.a} → ${m.b}）`;
  // 直った・減ったものが続くときは、判定の言葉を先頭にだけ付ける
  const good = [...frictions.filter((f) => f.status === "resolved" || f.status === "reduced").map((f, i, all) => `${all[i - 1]?.status === f.status ? "" : `${STATUS_LABEL[f.status]}: `}${issue(f)}`), ...goals.filter((g) => g.verdict === "better").map(goal), ...metrics.filter((m) => m.verdict === "better").map(number)];
  const badMain = [...frictions.filter((f) => f.status === "new" || f.status === "increased").map((f) => `${STATUS_LABEL[f.status]}: ${issue(f)}`), ...goals.filter((g) => g.verdict === "worse").map(goal)];
  if (metrics.some((m) => m.name === "completion_rate" && m.verdict === "worse") && !badMain.length) badMain.push("完了した割合");
  const badNumbers = metrics.filter((m) => m.verdict === "worse" && m.name !== "completion_rate").map(number);
  const appeared = frictions.filter(f => f.scene_new);
  const gone = frictions.filter(f => f.scene_gone);
  const suspects = [
    ...frictions.filter(looksWorse).sort((a, b) => changeSize(b) - changeSize(a)).map(issue),
    ...goals.filter((g) => g.verdict === "unclear" && g.b.k / g.b.n < g.a.k / g.a.n).map(goal),
  ];
  const result: CompareResult["decision"]["result"] = badMain.length ? "no" : appeared.length || gone.length || badNumbers.length || !checked || suspects.length ? "check" : good.length ? "yes" : "unknown";
  const head = {
    no: "入れ替えないでください。悪くなった所があります。",
    check: appeared.length ? "入れ替える前に、新しく起きたつまずきを確かめてください。" : gone.length ? "入れ替える前に、仕事の進み具合を確かめてください。" : !checked ? "まだ決められません。つまずきの見直しが完了していません。" : good.length ? "入れ替える前に確かめてください。良くなった所はありますが、悪くなったかもしれない所があります。" : "まだ決められません。悪くなったかもしれない所があります。",
    yes: "入れ替えてよいです。良くなった所があり、悪くなったと言える所はありません。",
    unknown: "差があるとは言えません。良くなったとも悪くなったとも言えません。",
  }[result] + (result === "check" ? appeared[0]?.scene_new?.note ?? "" : "");
  const bad = [...badMain, ...appeared.map(f => `${STATUS_LABEL.scene_new}: ${issue(f)}`), ...badNumbers];
  const row = (label: string, texts: string[]) => decisionRow(label, texts.map((text) => ({ text })));
  return {
    result,
    text: [
      selected ? `指定したつまずき${issue(selected)}は「${STATUS_LABEL[selected.status]}」。` : "",
      head,
      gone.length ? `${STATUS_LABEL.scene_gone} ${joined(row("", gone.map(titleOf)))}。${gone[0].scene_gone!.note}` : "",
    ].join(""),
    rows: [
      remaining(frictions),
      row("良くなったと言える所", good),
      row("悪くなったと言える所", bad),
      ...(suspects.length ? [row("言い切れないが確かめたい所", suspects)] : []),
    ],
  };
}

export function renderCompare(r: CompareResult, a: RunAggregate, b: RunAggregate): string {
  const L: string[] = [];
  const fmt = (x: number | null) => (x === null ? "-" : String(x));
  const cell = (s: string) => s.replace(/\|/g, "｜").replace(/\s+/g, " ");
  // 最初の数行だけで、入れ替えてよいかと、まだ残っている所が分かるようにする（行末の空白 2 つは改行）
  const decision = decide(r);
  L.push([`**${decision.text}**`, ...decision.rows.map((row) => `${row.label}: ${joined(row)}`)].join("  \n"));
  L.push("");
  L.push(`# 比較 — A: ${r.a}（${a.scenario}、${r.trials.a} 回） → B: ${r.b}（${b.scenario}、${r.trials.b} 回）`);
  L.push("");
  L.push("## つまずき");
  L.push("");
  L.push("| 判定 | つまずき | 分類 | A で起きた回 | B で起きた回 | 起きた割合の変化 | 言い切るには |");
  L.push("|---|---|---|---|---|---|---|");
  for (const f of r.frictions) {
    const c = f.counts;
    const count = (side: "a" | "b") => (c ? occurrenceText(c[side]) : f[side] ? `評価役の一覧: ${occurrenceText(f[side]!)}` : "評価役の一覧に無い");
    const never = c && !c.a.k && !c.b.k ? "（見直しでは一度も確かめられなかった）" : "";
    L.push(`| ${STATUS_LABEL[f.status]}${never} | ${cell(titleOf(f))} | ${causeText((f.a ?? f.b)!.cause)} | ${count("a")} | ${count("b")} | ${rateDeltaText(f.rate_change, f.counts)} | ${moreText(f.more_runs) || "-"} |`);
  }
  if (!r.frictions.length) L.push("| - | つまずきは見つからなかった | - | - | - | - | - |");
  L.push("");
  L.push("## 目標");
  L.push("");
  L.push("| 判定 | 目標 | A で達した回 | B で達した回 | 言い切るには |");
  L.push("|---|---|---|---|---|");
  const achieved = ({ k, n }: GoalRow["a"]) => n ? `${n} 回中 ${k} 回（${round(100 * k / n, 1)}%）` : "記録なし";
  for (const g of r.goals) L.push(`| ${BETTER_LABEL[g.verdict]} | ${cell(g.name)} | ${achieved(g.a)} | ${achieved(g.b)} | ${moreText(g.more_runs) || "-"} |`);
  L.push("");
  L.push("## 時間・やり直しなどの数");
  L.push("");
  L.push("| 判定 | 数 | A | B | B−A |");
  L.push("|---|---|---|---|---|");
  for (const m of r.metrics) L.push(`| ${BETTER_LABEL[m.verdict]}${m.more_runs !== undefined ? "<br>" + moreText(m.more_runs) : ""} | ${METRIC_LABEL[m.name] ?? m.name}${m.note ? `<br><small>${m.note}</small>` : ""} | ${fmt(m.a)} | ${fmt(m.b)} | ${fmt(m.delta)} |`);
  L.push("");
  if (r.burden) {
    const { verdict, asked } = r.burden;
    L.push("## 手間と疲れ");
    L.push("");
    L.push(`**${{ a: "A の方が重い。", b: "B の方が重い。", same: "差は無い。", unclear: "どちらが重いかは、まだ言えない。", unchecked: "見比べていない（AI を使わない指定）。" }[verdict]}**`);
    L.push("");
    for (const x of r.burden.reasons) L.push(`- **${cell(x.title)}**: ${cell(x.text)}`, ...x.quotes.map((q) => `  - 引用: 「${cell(q)}」`));
    if (asked) L.push("", `見比べた AI: ${asked.model}、${asked.calls} 回、$${asked.cost_usd}（A が重い ${asked.votes.a}、B が重い ${asked.votes.b}、同じ ${asked.votes.same}）`);
    for (const side of ["a", "b"] as const) L.push("", `${side.toUpperCase()} の内訳:`, "", ...burdenLines(r.burden[side]));
    L.push("");
  }
  L.push("## 数え方");
  L.push("");
  L.push(
    r.recheck
      ? `- つまずきは、A か B で挙がったものを 1 件ずつ、各試行の判定を使い、足りない分を見直した（${r.recheck.model}、${r.recheck.calls} 回、$${r.recheck.cost_usd}。見直し役には A か B かを伝えない）。判定の計算では、通常は場面まで進んだ回数を分母にする（表の回数は、流した全部の回が分母）。B が未到達だけなら不明を除く全回でも検定する。分母が異なる検定は補正に含める。`
      : "- つまずきは見直していない（AI を使わない指定）。評価役の一覧の突き合わせだけでは、挙げ忘れと解消を区別できないので、判定を出さない。",
  );
  if (r.target) L.push(`- 指定したつまずき ${r.target} は Fisher の正確な検定で単独判定（基準 ${Q_RATES}）。追加回数も同じ基準で計算する。以下の補正は残りの項目だけに適用する。`);
  L.push(`- 「差がある」は、割合は Fisher の正確な検定、数は順位の和の並べ替え検定で、まとめて比べる分を補正して決める（偶然の差を差と言う割合は、合わせて ${Math.round((Q_RATES + Q_NUMBERS) * 100)}% 以下）。`);
  if (r.burden) L.push("- 手間と疲れは、渡された物の全部・人の 1 日の並び・数えた量を AI に見せ、A と B の並べ方を入れ替えて同じ回数ずつ聞く。入れ替えても同じ答えのときだけ、重い・同じと言う。渡された物が全く同じなら聞かない。渡した中身を引いていない理由は捨てる。");
  L.push(`- 「言い切るには」は、今の割合のまま起き続けるとして、${Math.round(POWER * 100)}% の確からしさで差を言える回数。`);
  const merged = r.frictions.filter((f) => f.match);
  if (merged.length) {
    L.push("");
    L.push(`A と B の一覧で同じつまずきとしてまとめた組（突き合わせ: ${r.match.method}${r.match.model ? ` / ${r.match.model}` : ""}）:`);
    for (const f of merged) L.push(`- ${f.a!.id} ${cell(f.a!.title)} ＝ ${f.b!.id} ${cell(f.b!.title)}（${f.match!.by}: ${cell(f.match!.reason)}）`);
  }
  L.push("");
  return L.join("\n");
}

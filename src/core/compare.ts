// 2 つの Run を比べる（Phase 1 §2 compare）。1 つの Run の中の試行どうしは比べない（ばらつきは Run の中の k/N で見る）。
// - 数: 完了時間の中央値・HTTP/JS エラー率・対象外への逸脱率・やり直しの回数
// - 摩擦: A のまとまりと B のまとまりを突き合わせ、解消（A だけ）・新規（B だけ）・継続（両方。再現率の変化）に分ける
import { extractJson } from "./actions.ts";
import type { Cluster } from "./judge.ts";
import type { RunAggregate, RunAnalysis } from "./run-analysis.ts";
import type { LlmProvider } from "./llm.ts";
import { extractCauseKey, type CauseHints } from "./cause-key.ts";
import { readJson, writeJson, type RecordStore } from "./store.ts";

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

export interface CompareResult {
  a: string;
  b: string;
  metrics: { name: string; a: number | null; b: number | null; delta: number | null; better: "a" | "b" | "same" | null; note?: string }[];
  frictions: FrictionDiff[];
  match: { method: "cause" | "cause+llm" | "title"; model?: string; provider?: string; cost_usd: number; decisions?: MatchDecision[]; groups?: MatchOutcome["groups"] };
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
function metric(name: string, a: number | null, b: number | null, note?: string): CompareResult["metrics"][number] {
  const delta = a === null || b === null ? null : round(b - a, 4);
  const better = delta === null ? null : delta === 0 ? "same" : delta < 0 ? "b" : "a";
  return { name, a, b, delta, better, ...(note ? { note } : {}) };
}

export function compareMetrics(a: RunAggregate, b: RunAggregate): CompareResult["metrics"] {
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
A と B で「同じ摩擦」（同じ画面・同じ原因で同じことが起きたもの）の組を見つけてください。題名の言い回しが違っても、原因が同じなら組にします。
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
    const n = rep.n;
    const k = members.length === 1 ? rep.k : trials.size || Math.max(...members.map((m) => m.k));
    return { key, rep, members, k, n, rate: n ? round(k / n) : rep.rate };
  });
}

export interface MatchOutcome {
  pairs: [string, string][];
  method: "cause" | "cause+llm" | "title";
  cost: number;
  decisions: MatchDecision[];
  /** 片側の中で、同じ原因として 1 つにまとめたまとまり（代表の id → まとめた id の全部）。 */
  groups: { a: Record<string, string[]>; b: Record<string, string[]> };
}

export async function matchClusters(a: Cluster[], b: Cluster[], llm: LlmProvider | null, method: "cause" | "title" | "llm" = "llm", hints: CauseHints[] = []): Promise<MatchOutcome> {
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
  const ga = groupByCause(a, hints);
  const gb = groupByCause(b, hints);
  const groups = {
    a: Object.fromEntries(ga.filter((g) => g.members.length > 1).map((g) => [g.rep.id, g.members.map((m) => m.id)])),
    b: Object.fromEntries(gb.filter((g) => g.members.length > 1).map((g) => [g.rep.id, g.members.map((m) => m.id)])),
  };
  // 1) 決まった規則: 原因の鍵が同じなら組にする（fallback の鍵は題名から作った仮のものなので、規則では組にしない）
  const decisions: MatchDecision[] = [];
  for (const x of ga) {
    if (isFallbackKey(x.key)) continue;
    const y = gb.find((g) => g.key === x.key);
    if (y) decisions.push({ a: x.rep.id, b: y.rep.id, by: "rule", key: x.key, reason: `原因の鍵が一致: ${x.key}` });
  }
  const usedA = new Set(decisions.map((d) => d.a));
  const usedB = new Set(decisions.map((d) => d.b));
  const restA = ga.filter((g) => !usedA.has(g.rep.id));
  const restB = gb.filter((g) => !usedB.has(g.rep.id));
  // 2) 迷うもの（規則で組にならなかった残り）だけ LLM に聞く。理由を残す
  let cost = 0;
  let usedLlm = false;
  if (llm && method === "llm" && restA.length && restB.length) {
    usedLlm = true;
    const list = (p: string, gs: CauseGroup[]) =>
      gs.map((g) => `- ${p}:${g.rep.id} [${g.rep.cause}/${g.rep.severity}] 原因の鍵=${g.key} 題名=${g.members.map((m) => m.title).join(" / ")}${g.rep.signatures?.length ? ` signature=${g.rep.signatures.join(" / ")}` : ""}`).join("\n");
    const r = await llm.complete({ actorId: "compare", system: MATCH_SYSTEM, prompt: `原因の鍵が一致した組は除いた、残りの摩擦だけを突き合わせる。鍵は規則で付けた目安で、粗いことがある。\n\n## A（残り）\n${list("a", restA)}\n\n## B（残り）\n${list("b", restB)}` });
    cost = r.costUsd;
    try {
      const raw = extractJson(r.text) as { pairs?: unknown[] };
      for (const p of raw.pairs ?? []) {
        const [pa, pb, why] = Array.isArray(p) ? [p[0], p[1], p[2]] : [(p as any)?.a, (p as any)?.b, (p as any)?.reason];
        const ia = String(pa ?? "").replace(/^a:/, "");
        const ib = String(pb ?? "").replace(/^b:/, "");
        if (!restA.some((g) => g.rep.id === ia) || !restB.some((g) => g.rep.id === ib) || usedA.has(ia) || usedB.has(ib)) continue;
        usedA.add(ia);
        usedB.add(ib);
        decisions.push({ a: ia, b: ib, by: "llm", reason: `LLM: ${why ? String(why) : "同じ原因と判定（理由なし）"}` });
      }
    } catch {
      /* 読めなければ、残りは組にしない */
    }
  }
  return { pairs: decisions.map((d) => [d.a, d.b]), method: usedLlm ? "cause+llm" : "cause", cost, decisions, groups };
}

const brief = (c: Cluster) => ({ id: c.id, title: c.title, k: c.k, n: c.n, rate: c.rate, cause: c.cause, severity: c.severity });

/** 同じ原因でまとめたまとまりの代表を、まとめた全体の再現率（試行の和集合）で書く。 */
function briefGroup(c: Cluster, all: Cluster[], ids?: string[]) {
  if (!ids || ids.length < 2) return brief(c);
  const ms = all.filter((x) => ids.includes(x.id));
  const trials = new Set(ms.flatMap((m) => m.trials ?? []));
  const k = trials.size || c.k;
  const severity = ms.map((m) => m.severity).sort((x, y) => sevRank[y] - sevRank[x])[0];
  return { ...brief(c), k, rate: c.n ? round(k / c.n) : c.rate, severity };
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
  /** 原因の鍵で合わない残りを突き合わせる AI（match が llm のときだけ使う。null なら使わない）。使い終わったら閉じる。 */
  llm: () => LlmProvider | null;
  model: string;
  match?: "cause" | "title" | "llm";
  causeHints?: CauseHints[];
  /** 結果の置き場（比べた 2 つの Run の id と、method の添え字から決める）。 */
  out: (aId: string, bId: string, suffix: string) => RecordStore;
}

/** 2 つの Run の置き場を比べて compare.json・compare.md を書く。 */
export async function compareStores(aStore: RecordStore, bStore: RecordStore, o: CompareOptions): Promise<CompareResult & { out_dir: string }> {
  if (aStore.label === bStore.label) throw new CompareError("同じ Run どうしは比べない（Run の中のばらつきは analyze の k/N で見る）");
  const A = loadAnalysis(aStore);
  const B = loadAnalysis(bStore);
  // 模擬の都合で起きたものは、課題として数えない
  const issues = (r: RunAnalysis) => r.clusters.filter((c) => c.cause !== "simulation_artifact");
  const requested = o.match ?? "llm";
  const llm = requested === "llm" ? o.llm() : null;
  const { pairs, method, cost, decisions, groups } = await matchClusters(issues(A), issues(B), llm, requested, o.causeHints);
  llm?.dispose?.();
  const res: CompareResult = {
    a: A.aggregate.run_id,
    b: B.aggregate.run_id,
    metrics: compareMetrics(A.aggregate, B.aggregate),
    frictions: diffFrictions(issues(A), issues(B), pairs, decisions, groups),
    match: { method, ...(method === "cause+llm" ? { model: o.model, provider: llm?.name } : {}), cost_usd: round(cost, 5), decisions, ...(Object.keys(groups.a).length || Object.keys(groups.b).length ? { groups } : {}) },
  };
  const out = o.out(A.aggregate.run_id, B.aggregate.run_id, requested === "llm" ? "" : `-${requested}`);
  writeJson(out, "compare.json", res);
  out.write("compare.md", renderCompare(res, A.aggregate, B.aggregate));
  return { ...res, out_dir: out.label };
}

export function renderCompare(r: CompareResult, a: RunAggregate, b: RunAggregate): string {
  const L: string[] = [];
  const fmt = (x: number | null) => (x === null ? "-" : String(x));
  L.push(`# Compare — A: ${r.a}（${a.scenario}、N=${a.n}） vs B: ${r.b}（${b.scenario}、N=${b.n}）`);
  L.push("");
  L.push("| 指標 | A | B | B−A | 良い方 |");
  L.push("|---|---|---|---|---|");
  for (const m of r.metrics) L.push(`| ${m.name}${m.note ? `<br><small>${m.note}</small>` : ""} | ${fmt(m.a)} | ${fmt(m.b)} | ${fmt(m.delta)} | ${m.better ?? "-"} |`);
  L.push("");
  L.push(`## 摩擦（突き合わせ: ${r.match.method}${r.match.model ? ` / ${r.match.model}` : ""}）`);
  L.push("");
  L.push("| 区分 | A | B | 再現率の変化 | 突き合わせの根拠 |");
  L.push("|---|---|---|---|---|");
  const label = { resolved: "解消", new: "新規", continuing: "継続" } as const;
  for (const f of r.frictions) {
    const cell = (c?: FrictionDiff["a"], ms?: string[]) => (c ? `${c.id} ${c.title}（${c.k}/${c.n}、${c.cause}/${c.severity}）${ms ? `<br><small>同じ原因: ${ms.join("・")}</small>` : ""}` : "—");
    const why = f.match ? `${f.match.by}: ${f.match.reason}` : f.cause_key ? `鍵 ${f.cause_key}` : "—";
    L.push(`| ${label[f.status]} | ${cell(f.a, f.a_members)} | ${cell(f.b, f.b_members)} | ${f.rate_change > 0 ? "+" : ""}${f.rate_change} | ${why} |`);
  }
  if (!r.frictions.length) L.push("| — | 摩擦なし | 摩擦なし | 0 | — |");
  L.push("");
  L.push("> N が小さいので、再現率の差は傾きの目安です（有意差の検定はしていない）。");
  L.push("");
  return L.join("\n");
}

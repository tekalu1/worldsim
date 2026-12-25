// Run（runs/<id>/trial-01..）の Analyze: 試行ごとの metrics を作り直し → Judge → 摩擦のまとまり（k/N）→ spec の生成と実行 → digest.md。
import fs from "node:fs";
import path from "node:path";
import { analyzeDir, type Metrics } from "./analyze.ts";
import { judgeRun, trialDirs, type Cluster, type RunJudgement } from "./judge.ts";
import { generateAndRunSpecs, type SpecsReport } from "./specs.ts";
import type { LlmProvider } from "./llm/types.ts";

export interface RunAggregate {
  run_id: string;
  world: string;
  scenario: string;
  n: number;
  completed: number;
  completion_rate: number;
  /** 終わりの条件を満たした試行の完了時間（仮想の分）の中央値。満たさなかった試行は入れない（completion_rate と並べて読む）。 */
  completion_min_median: number | null;
  completion_min: (number | null)[];
  /** HTTP / JS のエラーの数 ÷ ブラウザー操作の数（全試行の合計で割る）。 */
  app_error_rate: number | null;
  app_errors: number;
  browser_ops: number;
  outside_target_rate: number | null;
  retries_total: number;
  retries_per_trial: number[];
  agent_blocked_rate: number | null;
  notes_total: number;
  reread_ratio: number | null;
  /** メール・ファイルを A,B,A,B… と往復して読み直したループの数・その中の読み直しの数（全試行の合計）。 */
  alternation_loops: number;
  alternation_reads: number;
  cost: { actor_usd: number; ai_stand_in_usd: number; judge_usd: number; spec_usd: number; total_usd: number; per_trial_usd: number[] };
  tokens: { actor_input: number; actor_output: number; actor_cache_creation: number; actor_cache_read: number };
  llm_calls: { actor: number; ai_stand_in: number; judge: number; spec: number };
}

export interface RunAnalysis {
  aggregate: RunAggregate;
  clusters: Cluster[];
  specs: Pick<SpecsReport, "convention" | "min_k" | "specs" | "skipped_clusters"> | null;
}

const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : round((s[m - 1] + s[m]) / 2, 2);
}

export function aggregate(runId: string, ms: Metrics[], j: RunJudgement | null, sp: SpecsReport | null): RunAggregate {
  const ops = ms.reduce((a, m) => a + m.browser_ops.total, 0);
  const errs = ms.reduce((a, m) => a + m.rates.app_errors, 0);
  const out = ms.reduce((a, m) => a + m.app_signals.outside_target, 0);
  const steps = ms.reduce((a, m) => a + m.steps.total, 0);
  const blocked = ms.reduce((a, m) => a + m.agent_blocked.count, 0);
  const done = ms.filter((m) => m.outcome.completed && m.outcome.completion_min !== null);
  const rr = ms.reduce((a, m) => a + m.memory.rereads, 0);
  const reads = ms.reduce((a, m) => a + (m.steps.by_action.read_mail ?? 0) + (m.steps.by_action.read_file ?? 0), 0);
  const aiCost = ms.reduce((a, m) => a + Number((m.ai_stand_in as any)?.cost_usd ?? 0), 0);
  const actorCost = ms.reduce((a, m) => a + m.llm.cost_usd, 0);
  // m.llm.cost_usd は試行の合計（Actor + AI の代役）。Actor の分は AI の代役を引く
  const actorOnly = actorCost - aiCost;
  const judgeUsd = j?.llm.cost_usd ?? 0;
  const specUsd = sp?.llm.cost_usd ?? 0;
  return {
    run_id: runId,
    world: ms[0]?.world ?? "",
    scenario: ms[0]?.scenario ?? "",
    n: ms.length,
    completed: done.length,
    completion_rate: ms.length ? round(done.length / ms.length) : 0,
    completion_min_median: median(done.map((m) => m.outcome.completion_min!)),
    completion_min: ms.map((m) => m.outcome.completion_min),
    app_error_rate: ops ? round(errs / ops) : null,
    app_errors: errs,
    browser_ops: ops,
    outside_target_rate: ops ? round(out / ops) : null,
    retries_total: ms.reduce((a, m) => a + m.rates.retries, 0),
    retries_per_trial: ms.map((m) => m.rates.retries),
    agent_blocked_rate: steps ? round(blocked / steps) : null,
    notes_total: ms.reduce((a, m) => a + m.memory.notes, 0),
    reread_ratio: reads ? round(rr / reads) : null,
    alternation_loops: ms.reduce((a, m) => a + (m.memory.alternation_loops ?? 0), 0),
    alternation_reads: ms.reduce((a, m) => a + (m.memory.alternation_reads ?? 0), 0),
    cost: {
      actor_usd: round(actorOnly, 5),
      ai_stand_in_usd: round(aiCost, 5),
      judge_usd: round(judgeUsd, 5),
      spec_usd: round(specUsd, 5),
      total_usd: round(actorCost + judgeUsd + specUsd, 5),
      per_trial_usd: ms.map((m) => m.llm.cost_usd),
    },
    tokens: {
      actor_input: ms.reduce((a, m) => a + m.llm.input_tokens, 0),
      actor_output: ms.reduce((a, m) => a + m.llm.output_tokens, 0),
      actor_cache_creation: ms.reduce((a, m) => a + m.llm.cache_creation_tokens, 0),
      actor_cache_read: ms.reduce((a, m) => a + m.llm.cache_read_tokens, 0),
    },
    llm_calls: {
      actor: ms.reduce((a, m) => a + m.llm.calls, 0),
      ai_stand_in: ms.reduce((a, m) => a + Number((m.ai_stand_in as any)?.calls ?? 0), 0),
      judge: j?.llm.calls ?? 0,
      spec: sp?.llm.calls ?? 0,
    },
  };
}

export interface AnalyzeRunOptions {
  /** judge.json があっても判定し直す。 */
  rejudge?: boolean;
  /** spec を作らない / 作るが走らせない。 */
  specs?: "run" | "write" | "none";
  judgeLlm?: LlmProvider;
  specLlm?: LlmProvider;
  minK?: number;
  log?: (m: string) => void;
}

/** Run を分析して analysis.json・digest.md を書く。 */
export async function analyzeRun(runDir: string, o: AnalyzeRunOptions = {}): Promise<RunAnalysis> {
  const say = o.log ?? ((m: string) => console.error(m));
  const dirs = trialDirs(runDir);
  if (!dirs.length) throw new Error(`試行の記録が無い: ${runDir}`);
  const ms = dirs.map((d) => analyzeDir(d));
  const jf = path.join(runDir, "judge.json");
  const j: RunJudgement = !o.rejudge && fs.existsSync(jf) ? JSON.parse(fs.readFileSync(jf, "utf8")) : await judgeRun(runDir, { llm: o.judgeLlm, log: say });
  let sp: SpecsReport | null = null;
  const mode = o.specs ?? "run";
  if (mode !== "none") sp = await generateAndRunSpecs(runDir, j, { llm: o.specLlm, minK: o.minK, run: mode === "run", log: say });
  const runId = path.basename(path.resolve(runDir));
  const ag = aggregate(runId, ms, j, sp);
  const out: RunAnalysis = { aggregate: ag, clusters: j.clusters, specs: sp ? { convention: sp.convention, min_k: sp.min_k, specs: sp.specs, skipped_clusters: sp.skipped_clusters } : null };
  fs.writeFileSync(path.join(runDir, "analysis.json"), JSON.stringify(out, null, 2));
  fs.writeFileSync(path.join(runDir, "digest.md"), renderRunDigest(runDir, out, j));
  return out;
}

const pct = (x: number | null) => (x === null ? "-" : `${round(x * 100, 1)}%`);

export function renderRunDigest(runDir: string, a: RunAnalysis, j: RunJudgement): string {
  const g = a.aggregate;
  const L: string[] = [];
  L.push(`# Friction Digest — ${g.run_id}（${g.n} 試行）`);
  L.push("");
  L.push(`- World: ${g.world} / Scenario: ${g.scenario}`);
  L.push(`- 完了: ${g.completed}/${g.n}（完了時間の中央値 ${g.completion_min_median ?? "-"} 分。各試行: ${g.completion_min.map((x) => x ?? "未完").join(", ")}）`);
  L.push(`- HTTP/JS エラー率: ${pct(g.app_error_rate)}（${g.app_errors}/${g.browser_ops}）/ 対象外への逸脱率: ${pct(g.outside_target_rate)} / やり直し: ${g.retries_total}（${g.retries_per_trial.join(", ")}）/ agent_blocked: ${pct(g.agent_blocked_rate)}`);
  L.push(`- 読み直し: ${pct(g.reread_ratio)}（読む手のうち、読んだことのあるものをもう一度読んだ割合）/ 往復して読み直したループ: ${g.alternation_loops}（その中の読み直し ${g.alternation_reads}）`);
  L.push(`- 費用: 計 $${g.cost.total_usd}（Actor $${g.cost.actor_usd} / AI の代役 $${g.cost.ai_stand_in_usd} / Judge $${g.cost.judge_usd} / spec $${g.cost.spec_usd}）`);
  L.push(`- Judge: ${j.model}。根拠（facts の id）を確かめられなかった判定は採っていない（${j.trials.reduce((s, t) => s + t.rejected.length, 0)} 件）。`);
  L.push("");
  L.push("> Pleiad の AI は代役です（World の ai_stand_in）。AI の返事の中身は実物の AI ではなく、表示と返事の出どころだけを差し替えています。");
  L.push("");
  L.push(`## 摩擦（再現率の高い順、${a.clusters.length} まとまり）`);
  if (!a.clusters.length) L.push("\nJudge が摩擦を見つけませんでした。");
  for (const c of a.clusters) {
    L.push("");
    L.push(`### ${c.id}. ${c.title} — ${c.k}/${c.n}（${c.cause} / ${c.severity}）`);
    for (const m of c.members) {
      const t = j.trials.find((x) => x.trial === m.trial);
      const f = t?.findings[m.index];
      if (!t || !f) continue;
      const rel = path.relative(runDir, t.dir).replace(/\\/g, "/");
      L.push("");
      L.push(`- **trial ${m.trial}**（${f.actor || "-"}・${f.evidence.time ?? ""}・手 ${f.steps.join(", ") || "-"}）: ${f.observed.replace(/\n/g, " ")}`);
      if (f.actor_view) L.push(`  - 本人の受け取り方（主観）: ${f.actor_view.replace(/\n/g, " ")}`);
      if (f.impact) L.push(`  - 失ったもの: ${f.impact.replace(/\n/g, " ")}`);
      L.push(`  - 根拠: ${f.evidence.facts.map((id) => `${rel}/facts.jsonl#${id}`).join(", ")}${f.evidence.screenshots.length ? ` / 画面: ${f.evidence.screenshots.map((s) => `[${s}](${rel}/${s})`).join(", ")}` : ""}`);
    }
    const s = a.specs?.specs.find((x) => x.cluster === c.id);
    if (s) L.push(`\n- spec: [${s.file}](${s.file}) → **${s.status}**（${s.reproduced ? "摩擦が再現した" : "再現しなかった／spec の誤り"}、${s.attempts.length} 回書いた）`);
  }
  if (a.specs) {
    L.push("");
    L.push("## spec");
    L.push("");
    L.push(`> ${a.specs.convention}（spec にした基準: agent_blocked 以外で k ≥ ${a.specs.min_k}）`);
    L.push("");
    if (!a.specs.specs.length) L.push("基準に合う摩擦がありませんでした。");
    for (const s of a.specs.specs) L.push(`- ${s.cluster} ${s.title}: **${s.status}** ${s.error ? `— ${s.error.split("\n")[0].slice(0, 200)}` : ""}`);
    for (const s of a.specs.skipped_clusters) L.push(`- （作らなかった）${s.cluster} ${s.title}: ${s.reason}`);
  }
  L.push("");
  return L.join("\n");
}

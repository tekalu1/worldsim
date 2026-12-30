// ディスクの Run のフォルダーを分析する（中身は core/run-analysis.ts）。評価役の AI は llm/index.ts が選び、再現の手順は Playwright の spec。
import fs from "node:fs";
import path from "node:path";
import { analyzeRunStore, type RunAnalysis } from "./core/run-analysis.ts";
import { CostBudget, withBudget } from "./core/budget.ts";
import { incomplete, trialStores, type RunJudgement } from "./core/judge.ts";
import type { LlmProvider } from "./core/llm.ts";
import { doubtsInFiles } from "./doubts.ts";
import { gate } from "./gate.ts";
import { matcher } from "./intake.ts";
import { judgeProvider } from "./judge.ts";
import { defaultParts } from "./parts/index.ts";
import { generateAndRunSpecs } from "./specs.ts";
import { readJson, type RecordStore } from "./core/store.ts";
import { fsStore } from "./store-fs.ts";

export * from "./core/run-analysis.ts";

export interface AnalyzeRunOptions {
  /** judge.json があっても判定し直す。 */
  rejudge?: boolean;
  /** spec を作らない / 作るが走らせない。 */
  specs?: "run" | "write" | "none";
  judgeLlm?: LlmProvider;
  specLlm?: LlmProvider;
  /** 職場の決まりの文書（Markdown・テキスト）。渡すと、人が迷いそうな所を調べて課題に足す。 */
  rules?: string[];
  rulesLlm?: (model: string) => LlmProvider;
  /** 資料の困りごとと課題を合わせる AI（省くと、ほかの段と同じ選び方）。 */
  matchLlm?: LlmProvider;
  minK?: number;
  /** まとまりの費用の上限（試行の分も含む）。省くと run のときの指定（summary.json の budget）。 */
  maxRunCostUsd?: number;
  /** 中止の合図。AI の呼び出しを止め、途中の結果を書かずに投げる。 */
  signal?: AbortSignal;
  /** 済んだ数と、全部の数。 */
  onProgress?: (steps: { done: number; total: number }) => void;
  log?: (m: string) => void;
}

/** 試行で使った分から数え始める、まとまりの費用の上限。指定も run のときの記録も無ければ上限なし。 */
export function runBudget(runDir: string, limitUsd?: number, store: RecordStore = fsStore(runDir)): CostBudget | undefined {
  const f = path.join(runDir, "summary.json");
  const prior: { limit_usd: number; spent_usd: number } | undefined = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")).budget : undefined;
  const limit = limitUsd ?? prior?.limit_usd;
  if (limit === undefined) return undefined;
  return new CostBudget(limit, prior?.spent_usd ?? trialStores(store).reduce((a, t) => a + (readJson<{ cost_usd?: number }>(t, "run_meta.json")?.cost_usd ?? 0), 0));
}

/** Run を分析して analysis.json・digest.md を書く。 */
export async function analyzeRun(runDir: string, o: AnalyzeRunOptions = {}): Promise<RunAnalysis> {
  const say = o.log ?? ((m: string) => console.error(m));
  const mode = o.specs ?? "run";
  const model = process.env.WORLDSIM_JUDGE_MODEL || "sonnet";
  const budget = runBudget(runDir, o.maxRunCostUsd);
  let judged = false;
  return analyzeRunStore(fsStore(runDir), {
    parts: defaultParts(),
    rejudge: o.rejudge,
    signal: o.signal,
    onProgress: o.onProgress,
    log: say,
    judge: () => {
      judged = true;
      const prior = budget && readJson<RunJudgement>(fsStore(runDir), "judge.json");
      if (budget && prior && incomplete(prior, trialStores(fsStore(runDir)).length)) budget.spentUsd += prior.llm.cost_usd;
      // 上限に達したら投げる（欠けた判定を judge.json に残さない）
      return { llm: gate(withBudget(o.judgeLlm ?? judgeProvider(model), budget, { throws: true }), { signal: o.signal }), model };
    },
    match: matcher({ provider: o.matchLlm ?? o.judgeLlm, budget, signal: o.signal }),
    doubts: o.rules?.length ? () => doubtsInFiles(o.rules!, { outDir: runDir, budget, provider: o.rulesLlm, log: say }) : undefined,
    specs:
      mode === "none"
        ? undefined
        : (j) => {
            // 前の判定を使い回すときは、その分も使った額に数える
            if (!judged && budget) budget.spentUsd += j.llm.cost_usd;
            return generateAndRunSpecs(runDir, j, { llm: o.specLlm, minK: o.minK, run: mode === "run", budget, log: say });
          },
  });
}

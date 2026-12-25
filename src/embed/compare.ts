// 2 つの simulate の結果を比べる。結果の files だけを読むので、保存しておいた結果どうしでも比べられる。
import { diffFrictions, matchClusters } from "../core/compare.ts";
import { zeroUsage, type LlmProvider } from "../core/llm.ts";
import type { RunAnalysis } from "../core/run-analysis.ts";
import type { Model } from "./models.ts";
import type { Comparison, SimulationResult } from "./types.ts";

export interface CompareOptions {
  /** 原因の鍵で突き合わせられなかった課題を、AI に聞く。省くと聞かない。 */
  model?: Model;
  signal?: AbortSignal;
}

type Compared = Pick<SimulationResult, "goals" | "judge" | "files">;

const clustersOf = (r: Compared) => {
  const text = r.files.find((f) => f.path === "analysis.json")?.content;
  if (!text || r.judge.status !== "done") return null;
  return (JSON.parse(text) as RunAnalysis).clusters.filter((c) => c.cause !== "simulation_artifact");
};

export async function compare(before: Compared, after: Compared, o: CompareOptions = {}): Promise<Comparison> {
  const names = [...new Set([...before.goals, ...after.goals].map((g) => g.name))];
  const goals = names.map((name) => {
    const a = before.goals.find((g) => g.name === name)?.rate ?? null;
    const b = after.goals.find((g) => g.name === name)?.rate ?? null;
    return { name, before: a, after: b, change: a === null || b === null ? null : Math.round((b - a) * 1000) / 1000 };
  });
  const a = clustersOf(before);
  const b = clustersOf(after);
  if (!a || !b) return { goals, issuesCompared: false, issues: [], costUsd: 0 };

  const { model } = o;
  const llm: LlmProvider | null = model
    ? {
        name: model.name,
        async complete(req) {
          const r = await model.complete({ run: "compare", trial: 0, actor: "judge-compare", system: req.system, prompt: req.prompt, signal: o.signal });
          return { text: r.text, usage: zeroUsage(), costUsd: r.costUsd ?? 0, wallMs: 0, error: r.error };
        },
      }
    : null;
  const m = await matchClusters(a, b, llm, model ? "llm" : "cause");
  return {
    goals,
    issuesCompared: true,
    issues: diffFrictions(a, b, m.pairs, m.decisions, m.groups).map((f) => {
      const c = (f.b ?? f.a)!;
      return { status: f.status, title: c.title, cause: c.cause, severity: c.severity, beforeRate: f.a?.rate ?? null, afterRate: f.b?.rate ?? null };
    }),
    costUsd: m.cost,
  };
}

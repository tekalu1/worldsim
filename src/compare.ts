// ディスクの 2 つの Run を比べる（中身は core/compare.ts）。突き合わせと見直しの AI は llm/index.ts が選ぶ。
import path from "node:path";
import { CostBudget, withBudget } from "./core/budget.ts";
import { compareStores, type CompareResult } from "./core/compare.ts";
import type { LlmProvider } from "./core/llm.ts";
import { createProvider } from "./llm/index.ts";
import { defaultParts } from "./parts/index.ts";
import { fsStore } from "./store-fs.ts";

export * from "./core/compare.ts";

export function compareRuns(aDir: string, bDir: string, o: { llm?: LlmProvider | null; model?: string; outDir?: string; target?: string; match?: "cause" | "title" | "llm"; maxCostUsd?: number } = {}): Promise<CompareResult & { out_dir: string }> {
  const asked = o.model ?? process.env.WORLDSIM_JUDGE_MODEL;
  const model = asked ?? "sonnet";
  // 手間と疲れは、小さい差を重いと言わないように、指定が無ければ強いモデルに聞く
  const weigher = asked ?? "opus";
  // 上限に達したら、欠けた結果を書かずに失敗にする
  const budget = o.maxCostUsd === undefined ? undefined : new CostBudget(o.maxCostUsd);
  const use = (model: string) => {
    const llm = o.llm === undefined ? createProvider({ model, profile: "isolated", timeoutMs: 300_000 }) : o.llm;
    return llm && withBudget(llm, budget, { throws: true });
  };
  return compareStores(fsStore(aDir), fsStore(bDir), {
    llm: () => use(model),
    model,
    burden: { llm: () => use(weigher), model: weigher },
    target: o.target,
    match: o.match,
    parts: defaultParts(),
    out: (a, b, suffix) => fsStore(o.outDir ?? path.join(path.dirname(path.resolve(bDir)), `compare-${a}-vs-${b}${suffix}`)),
  });
}

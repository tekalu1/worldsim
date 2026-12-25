// ディスクの 2 つの Run を比べる（中身は core/compare.ts）。突き合わせの AI は llm/index.ts が選ぶ。
import path from "node:path";
import { compareStores, type CompareResult } from "./core/compare.ts";
import type { LlmProvider } from "./core/llm.ts";
import { createProvider } from "./llm/index.ts";
import { defaultParts } from "./parts/index.ts";
import { fsStore } from "./store-fs.ts";

export * from "./core/compare.ts";

export function compareRuns(aDir: string, bDir: string, o: { llm?: LlmProvider | null; model?: string; outDir?: string; match?: "cause" | "title" | "llm" } = {}): Promise<CompareResult & { out_dir: string }> {
  const model = o.model ?? process.env.WORLDSIM_JUDGE_MODEL ?? "sonnet";
  return compareStores(fsStore(aDir), fsStore(bDir), {
    llm: () => (o.llm === undefined ? createProvider({ model, profile: "isolated", timeoutMs: 300_000 }) : o.llm),
    model,
    match: o.match,
    causeHints: [...defaultParts().services.values()].flatMap((s) => (s.causeHints ? [s.causeHints] : [])),
    out: (a, b, suffix) => fsStore(o.outDir ?? path.join(path.dirname(path.resolve(bDir)), `compare-${a}-vs-${b}${suffix}`)),
  });
}

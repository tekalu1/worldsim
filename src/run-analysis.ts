// ディスクの Run のフォルダーを分析する（中身は core/run-analysis.ts）。評価役は Claude の CLI、再現の手順は Playwright の spec。
import { analyzeRunStore, type RunAnalysis } from "./core/run-analysis.ts";
import type { JudgeMode } from "./core/judge.ts";
import type { LlmProvider } from "./core/llm.ts";
import { judgeProvider } from "./judge.ts";
import { defaultParts } from "./parts/index.ts";
import { generateAndRunSpecs } from "./specs.ts";
import { fsStore } from "./store-fs.ts";

export * from "./core/run-analysis.ts";

export interface AnalyzeRunOptions {
  /** judge.json があっても判定し直す。 */
  rejudge?: boolean;
  /** spec を作らない / 作るが走らせない。 */
  specs?: "run" | "write" | "none";
  judgeLlm?: LlmProvider;
  specLlm?: LlmProvider;
  mode?: JudgeMode;
  minK?: number;
  log?: (m: string) => void;
}

/** Run を分析して analysis.json・digest.md を書く。 */
export async function analyzeRun(runDir: string, o: AnalyzeRunOptions = {}): Promise<RunAnalysis> {
  const say = o.log ?? ((m: string) => console.error(m));
  const mode = o.specs ?? "run";
  const model = process.env.WORLDSIM_JUDGE_MODEL || "sonnet";
  return analyzeRunStore(fsStore(runDir), {
    parts: defaultParts(),
    rejudge: o.rejudge,
    mode: o.mode,
    log: say,
    judge: () => ({ llm: o.judgeLlm ?? judgeProvider(model), model }),
    specs: mode === "none" ? undefined : (j) => generateAndRunSpecs(runDir, j, { llm: o.specLlm, minK: o.minK, run: mode === "run", log: say }),
  });
}

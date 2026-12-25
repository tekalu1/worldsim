// ディスクの Run のフォルダーを評価役にかける（中身は core/judge.ts）。評価役の AI は Claude の CLI。
import {
  judgeRun as judgeStores,
  judgeTrial as judgeStore,
  recheckRunVisually as recheckStores,
  refreshCauseKeys as refreshStores,
  trialStores,
  type JudgeOptions as CoreJudgeOptions,
  type RunJudgement,
  type TrialJudgement,
} from "./core/judge.ts";
import type { LlmProvider } from "./core/llm.ts";
import { createProvider } from "./llm/index.ts";
import { defaultParts } from "./parts/index.ts";
import { fsStore } from "./store-fs.ts";

export * from "./core/judge.ts";

export type JudgeOptions = Partial<Omit<CoreJudgeOptions, "outStore">> & {
  /** 結果の出力先（既定は試行のフォルダー。ここを指定すると、元の judge.json は触らない）。 */
  outDir?: string;
};

export function judgeProvider(model = process.env.WORLDSIM_JUDGE_MODEL || "sonnet"): LlmProvider {
  return createProvider({ model, profile: "isolated", timeoutMs: 600_000 });
}

const resolve = ({ outDir, parts, ...o }: JudgeOptions) => ({ ...o, parts: parts ?? defaultParts(), ...(outDir ? { outStore: fsStore(outDir) } : {}) });

export function judgeTrial(dir: string, llm: LlmProvider, modelName = "sonnet", opts: JudgeOptions = {}): Promise<TrialJudgement> {
  return judgeStore(fsStore(dir), llm, modelName, resolve(opts));
}

export function judgeRun(runDir: string, opts: JudgeOptions & { llm?: LlmProvider; model?: string; concurrency?: number; log?: (m: string) => void } = {}): Promise<RunJudgement> {
  const model = opts.model ?? process.env.WORLDSIM_JUDGE_MODEL ?? "sonnet";
  return judgeStores(fsStore(runDir), { ...resolve(opts), model, llm: opts.llm ?? judgeProvider(model), log: opts.log ?? ((m) => console.error(m)) });
}

export function refreshCauseKeys(j: RunJudgement): void {
  refreshStores(j, fsStore, defaultParts());
}

export function recheckRunVisually(j: RunJudgement, llm: LlmProvider, opts: { visualShots?: number; outDir?: string } = {}) {
  return recheckStores(j, llm, { storeOf: fsStore, parts: defaultParts(), visualShots: opts.visualShots, ...(opts.outDir ? { outStore: fsStore(opts.outDir) } : {}) });
}

export function trialDirs(runDir: string): string[] {
  return trialStores(fsStore(runDir)).map((s) => s.label.replace(/\//g, process.platform === "win32" ? "\\" : "/"));
}

// 決まりの文書（Markdown・テキスト）を読み、人が判断に迷いそうな所を書き出す（中身は core/doubts.ts、文の分け方は core/rules-text.ts）。
import fs from "node:fs";
import path from "node:path";
import { CostBudget, withBudget } from "./core/budget.ts";
import { findDoubts, renderDoubts, type DoubtReport } from "./core/doubts.ts";
import type { LlmProvider } from "./core/llm.ts";
import { splitRules, type RuleText } from "./core/rules-text.ts";
import { writeJson } from "./core/store.ts";
import { apiKeyFromEnv } from "./llm/anthropic.ts";
import { createProvider, resolveLlmKind, type ProviderOptions } from "./llm/index.ts";
import { plainText } from "./read-text.ts";
import { fsStore } from "./store-fs.ts";

/** 使い方の誤り（直し方を 1 行で見せる）。 */
export class DoubtsInputError extends Error {}

export interface DoubtsOptions {
  llm?: ProviderOptions["kind"];
  outDir?: string;
  top?: number;
  concurrency?: number;
  maxCostUsd?: number;
  /** ほかの段と合わせて数える上限。maxCostUsd より優先する。 */
  budget?: CostBudget;
  /** AI を差し替える（試験用）。 */
  provider?: (model: string) => LlmProvider;
  log?: (m: string) => void;
}

function readRules(file: string): { path: string; content: string } {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (e) {
    throw new DoubtsInputError(`読めない: ${file}（${(e as NodeJS.ErrnoException).code}）`);
  }
  try {
    return { path: path.basename(file), content: plainText(bytes) };
  } catch (e) {
    throw new DoubtsInputError(`${(e as Error).message}: ${file}（Markdown かテキストに直して渡す）`);
  }
}

export async function doubtsInFiles(files: string[], o: DoubtsOptions = {}): Promise<DoubtReport<RuleText> & { out_dir: string }> {
  const rules = splitRules(files.map(readRules));
  if (!rules.length) throw new DoubtsInputError("決まりの文が見つからない（文書が空）");
  if (!o.provider) {
    const kind = resolveLlmKind(o.llm, "isolated");
    if (kind === "scripted") throw new DoubtsInputError("迷う所は AI が文書を読んで探すので、台本（scripted）では動かない。--llm は api か cli");
    if (kind === "api" && !apiKeyFromEnv()) throw new DoubtsInputError("Claude API の鍵がありません。環境変数 WORLDSIM_ANTHROPIC_API_KEY を設定するか、--llm cli を指定してください。");
  }
  // 上限に達したら、欠けた結果を書かずに失敗にする
  const budget = o.budget ?? (o.maxCostUsd === undefined ? undefined : new CostBudget(o.maxCostUsd));
  const create = o.provider ?? ((model: string) => createProvider({ kind: o.llm, model, profile: "isolated", timeoutMs: 600_000 }));
  const [writer, second] = ["sonnet", "haiku"].map((model) => withBudget(create(model), budget, { throws: true }));
  try {
    const report = await findDoubts(rules, { raters: [writer, second], writer, top: o.top, concurrency: o.concurrency, log: o.log });
    const store = fsStore(o.outDir ?? path.join("runs", `doubts-${path.parse(files[0]).name}`));
    writeJson(store, "doubts.json", report);
    store.write("doubts.md", renderDoubts(report, (r) => `${r.path}:${r.line}`));
    return { ...report, out_dir: store.label };
  } finally {
    writer.dispose?.();
    second.dispose?.();
  }
}

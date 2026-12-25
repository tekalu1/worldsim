// ディスクの Run のフォルダーを分析する（中身は core/analyze.ts）。
import { analyzeStore, type Metrics } from "./core/analyze.ts";
import { fsStore } from "./store-fs.ts";

export * from "./core/analyze.ts";

/** 既存の Run のフォルダー（facts.jsonl / actors.jsonl / run_meta.json）から作り直す。 */
export function analyzeDir(outDir: string): Metrics {
  return analyzeStore(fsStore(outDir));
}

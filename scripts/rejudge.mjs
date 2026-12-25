// 既存の Run（試行の記録）を、元の judge.json を触らずに、別の場所へ判定し直す。
// 使い方: node scripts/rejudge.mjs <runDir> --out <outDir> [--mode full|window] [--no-cause-check] [--concurrency 3]
// 例: node scripts/rejudge.mjs runs/A --out runs/rejudge/A-window --mode window
import { judgeRun } from "../dist/src/judge.js";

const args = process.argv.slice(2);
const opts = { concurrency: 3 };
let runDir = "";
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--out") opts.outDir = args[++i];
  else if (a === "--mode") opts.mode = args[++i];
  else if (a === "--no-cause-check") opts.causeCheck = false;
  else if (a === "--concurrency") opts.concurrency = Number(args[++i]);
  else runDir = a;
}
if (!runDir || !opts.outDir) {
  console.error("使い方: node scripts/rejudge.mjs <runDir> --out <outDir> [--mode full|window] [--no-cause-check]");
  process.exit(2);
}
const j = await judgeRun(runDir, opts);
const n = j.trials.reduce((s, t) => s + t.findings.length, 0);
console.log(JSON.stringify({ out: opts.outDir, mode: opts.mode ?? "window", findings: n, clusters: j.clusters.length, llm: j.llm }));

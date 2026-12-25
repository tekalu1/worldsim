// Run の actors.jsonl から、LLM 呼び出しの内訳（実時間・API 時間・トークン・コスト）を出す。
// 使い方: node scripts/llm-breakdown.mjs runs/real1 [runs/real2 ...]
import fs from "node:fs";
import path from "node:path";

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : 0;
};
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

for (const dir of process.argv.slice(2)) {
  const steps = fs
    .readFileSync(path.join(dir, "actors.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const calls = steps.filter((s) => s.llm);
  const wall = calls.map((s) => s.llm.wall_ms);
  const api = calls.map((s) => s.llm.api_ms ?? 0);
  const out = calls.map((s) => s.llm.output_tokens);
  const cc = calls.map((s) => s.llm.cache_creation_tokens);
  const cr = calls.map((s) => s.llm.cache_read_tokens);
  const cost = calls.map((s) => s.llm.cost_usd);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "run_meta.json"), "utf8"));
  const waitish = steps.filter((s) => ["inbox", "wait", "look"].includes(s.action?.type)).length;
  console.log(`== ${dir}`);
  console.log(`calls ${calls.length}  wall total ${(sum(wall) / 1000).toFixed(1)}s  run wall ${(meta.wall_ms / 1000).toFixed(1)}s  llm share ${((sum(wall) / meta.wall_ms) * 100).toFixed(1)}%`);
  console.log(`call wall ms: avg ${Math.round(sum(wall) / calls.length)}  p50 ${pct(wall, 50)}  p90 ${pct(wall, 90)}  max ${Math.max(...wall)}`);
  console.log(`api ms:       avg ${Math.round(sum(api) / calls.length)}  p50 ${pct(api, 50)}  (wall - api = CLI overhead avg ${Math.round((sum(wall) - sum(api)) / calls.length)} ms)`);
  console.log(`output tokens avg ${Math.round(sum(out) / calls.length)}  cache_creation avg ${Math.round(sum(cc) / calls.length)}  cache_read avg ${Math.round(sum(cr) / calls.length)}`);
  console.log(`cost total $${sum(cost).toFixed(4)}  per call $${(sum(cost) / calls.length).toFixed(5)}`);
  console.log(`steps ${steps.length}  of which inbox/wait/look ${waitish} (${Math.round((waitish / steps.length) * 100)}%)`);
}

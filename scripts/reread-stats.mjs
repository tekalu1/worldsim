// Run の actors.jsonl から「同じメール・同じファイルの読み直し」を数える（Actor の作業記憶が足りないことの目安）。
// 使い方: node scripts/reread-stats.mjs runs/real1 [runs/real2 ...]
// 読み直し = 同じ Actor が、同じ read_mail の id / read_file の path をもう一度読んだ手。
// ただしファイルは、その間に自分が write_file / copy / move した後の読み直し（書いた結果の確認）は数えない。
import fs from "node:fs";
import path from "node:path";

for (const dir of process.argv.slice(2)) {
  const steps = fs
    .readFileSync(path.join(dir, "actors.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const seen = new Map(); // actor|kind|target -> 最後に読んだ手
  const rereads = { read_mail: 0, read_file: 0 };
  const perActor = {};
  const total = {};
  for (const s of steps) {
    const a = s.action;
    if (!a) continue;
    total[s.actor] = (total[s.actor] ?? 0) + 1;
    if (a.type === "write_file" || a.type === "copy_file" || a.type === "move_file") {
      for (const k of [...seen.keys()]) if (k.startsWith(`${s.actor}|read_file|`)) seen.delete(k);
    }
    if (a.type !== "read_mail" && a.type !== "read_file") continue;
    const key = `${s.actor}|${a.type}|${a.type === "read_mail" ? a.id : a.path}`;
    if (seen.has(key)) {
      rereads[a.type]++;
      perActor[s.actor] = (perActor[s.actor] ?? 0) + 1;
    }
    seen.set(key, s.step);
  }
  const n = rereads.read_mail + rereads.read_file;
  const llmMs = steps.reduce((x, s) => x + (s.llm?.wall_ms ?? 0), 0);
  const cost = steps.reduce((x, s) => x + (s.llm?.cost_usd ?? 0), 0);
  console.log(`== ${dir}: steps ${steps.length}  読み直し ${n}（メール ${rereads.read_mail} / ファイル ${rereads.read_file}）= ${((n / steps.length) * 100).toFixed(0)}% of steps  Actor 別 ${JSON.stringify(perActor)} / 手数 ${JSON.stringify(total)}`);
  console.log(`   読み直しの LLM 時間の目安 ${((n * llmMs) / steps.length / 1000).toFixed(0)}s（全 ${(llmMs / 1000).toFixed(0)}s）, コストの目安 $${((n * cost) / steps.length).toFixed(3)}（全 $${cost.toFixed(3)}）`);
}

// Run の actors.jsonl から、LLM 呼び出しの内訳（1 回の時間・待ちの割合・トークン・費用）を出す。
// 使い方: node scripts/llm-breakdown.mjs runs/<id>/trial-01 [ほかのディレクトリ ...]
// 複数を渡すと横に並ぶ（llm-compare.mjs の cli と api、口を変えた 2 回の run など）。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : 0;
};
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const avg = (xs) => (xs.length ? sum(xs) / xs.length : 0);
const int = (x) => String(Math.round(x));
const sec = (ms) => `${(ms / 1000).toFixed(1)}`;

export function summarize(dir) {
  const steps = fs
    .readFileSync(path.join(dir, "actors.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "run_meta.json"), "utf8"));
  const all = steps.filter((s) => s.llm);
  const calls = all.filter((s) => !s.error);
  const of = (k) => calls.map((s) => s.llm[k] ?? 0);
  const wall = of("wall_ms");
  const cost = sum(all.map((s) => s.llm.cost_usd));
  const actions = steps.filter((s) => s.action?.type);
  const idle = actions.filter((s) => ["inbox", "wait", "look"].includes(s.action.type)).length;
  return {
    "呼んだ口": meta.llm_provider ?? "?",
    "呼び出し（うち失敗）": `${all.length}（${all.length - calls.length}）`,
    "1 回の時間 平均 ms": int(avg(wall)),
    "1 回の時間 中央値 / 90% ms": `${int(pct(wall, 50))} / ${int(pct(wall, 90))}`,
    "1 回の時間 最大 ms": int(Math.max(0, ...wall)),
    "読めない返事（JSON・形の誤り）": String(calls.filter((s) => ["llm_parse", "invalid_action"].includes(s.blocked)).length),
    "キャッシュを読んだ呼び出し": `${calls.filter((s) => s.llm.cache_read_tokens > 0).length} / ${calls.length}`,
    "うち API の時間 平均 ms": int(avg(of("api_ms"))),
    "それ以外（起動・再試行の待ちなど）平均 ms": int(avg(wall) - avg(of("api_ms"))),
    "返事待ちの合計 秒": sec(sum(wall)),
    "試行の時間 秒": meta.wall_ms ? sec(meta.wall_ms) : "-",
    "返事待ちの割合": meta.wall_ms ? `${((sum(wall) / meta.wall_ms) * 100).toFixed(1)}%` : "-",
    "入力 / 出力トークン 平均": `${int(avg(of("input_tokens")))} / ${int(avg(of("output_tokens")))}`,
    "キャッシュ 書き込み / 読み出し 平均": `${int(avg(of("cache_creation_tokens")))} / ${int(avg(of("cache_read_tokens")))}`,
    "費用 1 回 $": (all.length ? cost / all.length : 0).toFixed(5),
    "費用 合計 $": cost.toFixed(4),
    "手のうち inbox / wait / look": actions.length ? `${idle} / ${actions.length}` : "-",
  };
}

/** 全角を 2 桁と数えて右を埋める。 */
const pad = (s, n) => s + " ".repeat(Math.max(0, n - width(s)));
const width = (s) => [...s].reduce((a, c) => a + (c.codePointAt(0) > 0x2e7f ? 2 : 1), 0);

export function table(dirs) {
  const cols = dirs.map(summarize);
  const rows = [["", ...dirs.map((d) => path.basename(path.resolve(d)))], ...Object.keys(cols[0]).map((k) => [k, ...cols.map((c) => c[k])])];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => width(r[i]))));
  return rows.map((r) => r.map((c, i) => pad(c, widths[i])).join("  ").trimEnd()).join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dirs = process.argv.slice(2);
  if (!dirs.length) {
    console.error("使い方: node scripts/llm-breakdown.mjs runs/<id>/trial-01 [ほかのディレクトリ ...]");
    process.exit(2);
  }
  console.log(table(dirs));
}

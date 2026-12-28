// 評価役の確かめを 1 つのコマンドで流す: 小さな職場を本物の AI の人物で流し（記録があれば使い回す）、判定し、答え合わせをする。
// 使い方: npm run judge:dev -- [--llm cli|api] [--split dev|held|screens|all] [--case 名前,…] [--repeat 3] [--record|--resume] [--out runs/judge-dev]
//   [--max-cost-usd 3]（このコマンド全体の上限） [--judge-model sonnet] [--actor-model haiku] [--judge-dist dist]
// --judge-dist には、比べたい版を build した dist の置き場を渡せる（同じ記録を、直す前の評価役で判定する）。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { extractJson } from "../dist/src/core/actions.js";
import { CostBudget, withBudget } from "../dist/src/core/budget.js";
import { createProvider } from "../dist/src/llm/index.js";
import { fsStore } from "../dist/src/store-fs.js";
import { caseDir, caseNames, happened, loadCase, runTrial, score } from "./judge-dev-lib.mjs";

const o = { llm: undefined, split: "dev", case: "", repeat: "1", out: "runs/judge-dev", "max-cost-usd": "3", "judge-model": "sonnet", "actor-model": "haiku", "judge-dist": "dist", label: "now" };
let record = false, resume = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--record") record = true;
  else if (args[i] === "--resume") resume = true;
  else if (args[i].startsWith("--") && args[i].slice(2) in o) o[args[i].slice(2)] = args[++i];
  else throw new Error(`知らない引数: ${args[i]}`);
}

if (resume && record) throw new Error("再開と記録の取り直しは同時に指定できません");
const budget = new CostBudget(Number(o["max-cost-usd"]));
const llm = (model, timeoutMs) => withBudget(createProvider({ kind: o.llm, model, profile: "isolated", timeoutMs }), budget);
const judge = await import(pathToFileURL(path.resolve(o["judge-dist"], "src/judge.js")).href);
const names = o.case ? o.case.split(",") : o.split === "screens" ? [] : caseNames();
const cases = names.map((n) => loadCase(n)).filter((c) => o.case || o.split === "all" || c.split === o.split);
if (!o.case && ["screens", "dev", "all"].includes(o.split)) {
  for (const c of JSON.parse(fs.readFileSync("fixtures/judge-dev/screens.json", "utf8"))) {
    cases.push({ ...c, problems: c.problem ? [{ id: "p1", what: c.problem }] : [], notProblems: [] });
  }
}

const GRADER_SYSTEM = `あなたは答え合わせの係です。職場の記録から評価役が挙げた「課題」の一覧と、その職場で実際に起きた「仕込んだ問題」の一覧を受け取ります。
課題ごとに、それがどの仕込んだ問題を言い当てているかを答えます。
- 言い当てたと数えるのは、起きたことと原因の両方が合うときだけ。同じ人・同じ時刻の話でも、原因が別なら当たりにしない。
- 1 つの課題が 2 つの原因をまとめて書いているなら、両方の id を書く。仕込んだ問題の結果や感想を言い換えただけで、原因に触れていないものは当たりにしない。
- どれにも当たらない課題は problems を空にする。「問題ではないもの」に当たる課題も空にする。
答えは JSON だけ: {"matches":[{"cluster":"c1","problems":["p1"],"why":"短い理由"}]}`;

async function recordCase(c) {
  const dir = caseDir(o.out, c.name);
  if (c.screen) {
    const store = fsStore(path.join(dir, "trial-01"));
    const url = "http://portal/";
    const step = { actor: "staff", t: 0, tc: "09:00:00", step: 1 };
    store.write("resolved_world.json", JSON.stringify({ world: { infrastructure: { services: { portal: { kind: "app", description: c.title } } } } }));
    store.write("run_meta.json", JSON.stringify({ trial: 1, stop_reason: "quiescent" }));
    store.write("actors.jsonl", JSON.stringify({ ...step, action: { type: "goto", url }, result: "開きました", thought: "一覧を確認する", snapshot: "snapshots/001-staff.txt" }));
    store.write("facts.jsonl", JSON.stringify({ ...step, type: "action_result", id: "f0001", ok: true }));
    store.write("snapshots/001-staff.txt", [c.title, url, "", c.screen].join("\n"));
    return dir;
  }
  if (!record && fs.existsSync(path.join(dir, "trial-01", "facts.jsonl"))) return dir;
  fs.rmSync(dir, { recursive: true, force: true });
  for (let t = 1; t <= c.trials; t++) {
    const r = await runTrial(c, { llm: llm(o["actor-model"], 120_000), store: fsStore(path.join(dir, `trial-0${t}`)), trial: t });
    console.error(`[記録] ${c.name} 試行 ${t}: ${r.stop_reason}・手 ${r.steps.length}・$${r.meta.cost_usd.toFixed(3)}`);
  }
  return dir;
}

const factsOf = (dir) =>
  fs
    .readdirSync(dir)
    .filter((d) => d.startsWith("trial-"))
    .sort()
    .map((d) => fs.readFileSync(path.join(dir, d, "facts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)));

async function grade(c, problems, j, clusters) {
  if (!problems.length || !clusters.length) return { matches: [], cost: 0 };
  const list = clusters
    .map((x) => {
      const f = j.trials.find((t) => t.trial === x.members[0].trial).findings[x.members[0].index];
      return `- ${x.id}: ${x.title}\n  起きたこと: ${f.observed}\n  影響: ${f.impact}${f.root_cause ? `\n  原因: ${f.root_cause}` : ""}`;
    })
    .join("\n");
  const prompt = `## 仕込んだ問題\n${problems.map((p) => `- ${p.id}: ${p.what}`).join("\n")}\n\n## 問題ではないもの\n${c.notProblems.map((x) => `- ${x}`).join("\n") || "（なし）"}\n\n## 評価役が挙げた課題\n${list}`;
  const r = await llm(o["judge-model"], 600_000).complete({ actorId: "judge-grader", system: GRADER_SYSTEM, prompt });
  if (r.error) throw new Error(`答え合わせに失敗: ${r.error}`);
  return { matches: extractJson(r.text).matches ?? [], cost: r.costUsd };
}

const rows = [];
for (const c of cases) {
  const dir = await recordCase(c);
  const facts = factsOf(dir);
  const problems = c.problems.filter((p) => facts.some((f) => happened(p.happened, f)));
  const unhappened = c.problems.filter((p) => !problems.includes(p)).map((p) => p.id);
  for (let rep = 1; rep <= Number(o.repeat); rep++) {
    const outDir = path.join(o.out, "judged", o.label, c.name, `rep-${rep}`);
    const model = o["judge-model"];
    // 途中で止まった判定は judgeRun が成功分を引き継ぐ。答え合わせ済みの回も呼び直さない。
    if (!resume) fs.rmSync(outDir, { recursive: true, force: true });
    const scoreFile = path.join(outDir, "score.json");
    if (resume && fs.existsSync(scoreFile)) {
      const prior = JSON.parse(fs.readFileSync(path.join(outDir, "judge.json"), "utf8"));
      if (prior.model !== model || prior.run_dir !== fsStore(dir).label) throw new Error("再開する記録の場所かモデルが異なります");
      const { matches, ...s } = JSON.parse(fs.readFileSync(scoreFile, "utf8"));
      rows.push({ case: c.name, rep, ...s, trials: facts.length, judge_usd: prior.llm.cost_usd, judge_calls: prior.llm.calls });
      continue;
    }
    const j = await judge.judgeRun(dir, { concurrency: 1, llm: llm(model, 600_000), model, outDir, log: () => {} });
    const clusters = j.clusters.map((x) => ({ ...x, kinds: x.members.map((m) => j.trials.find((t) => t.trial === m.trial)?.findings[m.index]?.work_process_kind).filter(Boolean) }));
    const shown = clusters.filter((x) => x.cause !== "simulation_artifact");
    const g = await grade(c, problems, j, shown);
    const s = score(problems, clusters, g.matches);
    fs.writeFileSync(scoreFile, JSON.stringify({ ...s, unhappened, matches: g.matches }, null, 2));
    const row = { case: c.name, rep, ...s, unhappened, trials: facts.length, judge_usd: j.llm.cost_usd, judge_calls: j.llm.calls };
    rows.push(row);
    console.error(
      `[判定] ${c.name} #${rep}: 起きた仕込み ${s.planted} 中 ${s.found}${s.missed.length ? `（逃し ${s.missed.join(",")}）` : ""}・余計 ${s.extra.length}・まとめすぎ ${s.over_merged}・分けすぎ ${s.over_split}・種類一致 ${s.kind_ok}${unhappened.length ? `・起きなかった仕込み ${unhappened.join(",")}` : ""}・$${j.llm.cost_usd}・${j.llm.calls} 回`,
    );
  }
}

const sum = (f) => rows.reduce((n, r) => n + f(r), 0);
const trialsJudged = sum((r) => r.trials);
const total = {
  split: o.split,
  label: o.label,
  cases: cases.length,
  repeat: Number(o.repeat),
  planted: sum((r) => r.planted),
  found: sum((r) => r.found),
  extra: sum((r) => r.extra.length),
  over_merged: sum((r) => r.over_merged),
  over_split: sum((r) => r.over_split),
  kind_ok: sum((r) => r.kind_ok),
  judge_usd_per_trial: trialsJudged ? Math.round((sum((r) => r.judge_usd) / trialsJudged) * 1e4) / 1e4 : 0,
  judge_calls_per_trial: trialsJudged ? Math.round((sum((r) => r.judge_calls) / trialsJudged) * 10) / 10 : 0,
  command_usd: Math.round(budget.spentUsd * 1e4) / 1e4,
};
fs.mkdirSync(path.join(o.out, "judged", o.label), { recursive: true });
fs.writeFileSync(path.join(o.out, "judged", o.label, `summary-${o.case || o.split}.json`), JSON.stringify({ total, rows }, null, 2));
console.log(JSON.stringify(total));

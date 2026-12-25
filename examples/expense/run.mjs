// 新しい決まりだけを 1 回試す。鍵が設定済みでも明示しない限り課金しない。
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { aiFromEnv, tryRule } from "./simulation.mjs";

const { values } = parseArgs({
  options: {
    llm: { type: "string", default: "scripted" },
    "max-cost-usd": { type: "string", default: "0.4" },
    "max-run-cost-usd": { type: "string", default: "0.6" },
  },
});

function fail(message) {
  console.error(message);
  process.exit(1);
}

let ai = null;
if (values.llm === "api") {
  const apiKey = process.env.WORLDSIM_ANTHROPIC_API_KEY?.trim();
  if (!apiKey) fail("環境変数 WORLDSIM_ANTHROPIC_API_KEY に Claude API の鍵を設定してください。台本なら npm run demo だけで動きます。");
  ai = aiFromEnv({ WORLDSIM_ANTHROPIC_API_KEY: apiKey });
  ai.maxCostUsd = Number(values["max-run-cost-usd"]);
  ai.maxCostUsdPerTrial = Number(values["max-cost-usd"]);
  if (![ai.maxCostUsd, ai.maxCostUsdPerTrial].every((n) => Number.isFinite(n) && n > 0)) {
    fail("--max-cost-usd と --max-run-cost-usd は正の数で指定してください。");
  }
} else if (values.llm !== "scripted") fail("--llm は scripted または api を指定してください。");

fs.mkdirSync("runs", { recursive: true });
const dir = fs.mkdtempSync("runs/expense-");
console.log(ai ? "Claude API で経費を申請し、支払いまでの記録を評価します…" : "台本で経費を申請します（無料）。");
const result = await tryRule({ approvalOver: 5000, receiptOver: 500 }, {
  ai,
  onProgress(event) {
    if (event.type === "judging") console.log("評価役が記録を読んでいます…");
  },
});
for (const file of result.files) {
  const target = path.join(dir, file.path);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, file.content);
}
const failed = result.trials[0].timeline.filter((s) => !s.ok);
if (failed.length) console.log("見つかった困りごと（失敗した操作）");
for (const step of failed) console.log(`${step.time} ${step.action} — ${step.result}`);
for (const goal of result.goals) console.log(`${goal.reached ? "達成" : "未達"}　${goal.name}`);
if (ai) {
  console.log(`評価役の指摘 ${result.issues.length} 件、費用 $${result.costUsd.toFixed(4)}`);
  for (const issue of result.issues) console.log(issue.title);
}
console.log(`記録は ${dir} にあります。画面で見るには npm run studio を実行してください。`);
if (result.modelErrors.length) fail(result.modelErrors.join("\n"));
if (result.status !== "finished") fail(`試行が途中で止まりました（${result.trials[0].stopReason}）。費用と時間の上限を確認してください。`);
if (ai && result.judge.status !== "done") fail(`評価できませんでした。\n${result.judge.message}`);

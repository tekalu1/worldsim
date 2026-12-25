// npm run build 後に node test/actor-study/run.mjs --llm api --max-cost-usd 0.12 --max-run-cost-usd 1.4
import { parseArgs } from "node:util";
import { loadCase, runTrial, happened } from "../../scripts/judge-dev-lib.mjs";
import { createProvider } from "../../dist/src/llm/index.js";
import { CostBudget, withBudget } from "../../dist/src/core/budget.js";
import { MemoryStore } from "../../dist/src/core/store.js";

const { values } = parseArgs({ options: {
  llm: { type: "string" }, "max-cost-usd": { type: "string" }, "max-run-cost-usd": { type: "string" },
} });
if (values.llm !== "api" || !process.env.WORLDSIM_ANTHROPIC_API_KEY?.trim()) throw Error("API の指定と鍵が必要です");
const total = new CostBudget(Number(values["max-run-cost-usd"]));
const provider = withBudget(createProvider({ kind: values.llm, model: "haiku", profile: "isolated" }), total);
const cases = ["desk", "dates", "sales-inquiry"];
const queue = Array.from({ length: 8 }, (_, i) => cases.map(name => ({ name, trial: i + 1 }))).flat();

async function measure({ name, trial }) {
  const c = loadCase(name, name === "sales-inquiry" ? undefined : new URL("./", import.meta.url));
  if (name === "dates") c.scenario.date = "2026-12-30";
  const budget = new CostBudget(Number(values["max-cost-usd"]));
  c.scenario.limits.max_cost_usd = budget.limitUsd;
  let tokens = 0, calls = 0, errors = 0;
  const llm = withBudget({
    name: provider.name,
    async complete(req) {
      const r = await provider.complete(req);
      calls++;
      if (r.error) errors++;
      tokens += r.usage.inputTokens + r.usage.cacheCreationTokens + r.usage.cacheReadTokens;
      return r;
    },
  }, budget);
  const start = Date.now();
  const r = await runTrial(c, { llm, store: new MemoryStore(), trial });
  const ms = Date.now() - start;
  const sends = r.facts.filter(f => f.type === "mail_sent" && f.actor === "clerk");
  const result = {};
  if (name === "desk") {
    const replies = sends.flatMap(f => f.to).filter(a => /^guest[1-7]@visit\.example\.test$/.test(a));
    result.served = new Set(replies).size;
    result.duplicates = replies.length - result.served;
  } else if (name === "dates") {
    const expected = ["1/1金", "1/5火", "1/7木", "1/10日"];
    const seen = new Set();
    result.wrong = result.checked = result.unparsed = 0;
    for (const f of sends) {
      const { body } = r.steps.find(s => s.step === f.step).action;
      const match = body.normalize("NFKC").replace(/\s/g, "").match(/(\d{1,2})[月/](\d{1,2})日?\(?([月火水木金土日])/);
      for (const to of f.to) {
        const team = /^team([0-3])@event\.example\.test$/.exec(to);
        if (!team || !match) { result.unparsed++; continue; }
        seen.add(to);
        result.checked++;
        if (+match[1] + "/" + +match[2] + match[3] !== expected[team[1]]) result.wrong++;
      }
    }
    result.served = seen.size;
    result.duplicates = result.checked - result.served;
  } else {
    for (const p of c.problems) result[p.id] = Number(happened(p.happened, r.facts));
  }
  console.log(JSON.stringify({ name, trial, steps: r.steps.length, ms, tokens, calls, errors, usd: budget.spentUsd, stop: r.stop_reason, ...result }));
}

async function worker() {
  while (queue.length && !total.exceeded) await measure(queue.shift());
}
await Promise.all(Array.from({ length: 4 }, worker));

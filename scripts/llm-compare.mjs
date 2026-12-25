// claude CLI と Claude API に、同じ指示文を同じ回数ずつ送って、時間・費用・キャッシュ・返事の読めなさを比べる。
// 使い方: npm run llm:compare -- [--from runs/<id>/trial-01] [--calls 20] [--model haiku] [--only api|cli]
//                                [--concurrency 1,5,20] [--effort low] [--thinking off] [--max-cost-usd 1]
//   --from         その試行の記録から、実走と同じ長さの指示文を組み直して使う（省くと人物の設定と短い観察）
//   --concurrency  API だけを、同時に送る数を変えて流し、並べて比べる（数ごとに --calls 回）
//   --plan         呼ばずに費用の見込みだけ出す
//   API の鍵は WORLDSIM_ANTHROPIC_API_KEY（無ければ ANTHROPIC_API_KEY）。CLI はログイン済みの claude を使う。
// 結果は runs/llm-compare-<時刻>/<口か並列の数>/ に、run の試行と同じ形（actors.jsonl・run_meta.json）で残す。
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { parseDecision } from "../dist/src/core/actions.js";
import { describeAction } from "../dist/src/core/actor.js";
import { apiCostUsd, EFFORTS, resolveModel } from "../dist/src/llm/anthropic.js";
import { CostBudget, withBudget } from "../dist/src/core/budget.js";
import { createProvider } from "../dist/src/llm/index.js";
import { loadWorld } from "../dist/src/load.js";
import { upsertReadMemory } from "../dist/src/core/memory.js";
import { buildPrompt, buildSystem } from "../dist/src/core/prompt.js";
import { DEFAULT_DATE } from "../dist/src/core/schema.js";
import { table } from "./llm-breakdown.mjs";

const { values: v } = parseArgs({
  options: {
    calls: { type: "string", default: "20" },
    model: { type: "string", default: "haiku" },
    effort: { type: "string" },
    thinking: { type: "string" },
    from: { type: "string" },
    only: { type: "string" },
    concurrency: { type: "string" },
    world: { type: "string", default: "worlds/control_office.yaml" },
    "max-cost-usd": { type: "string", default: "1" },
    plan: { type: "boolean", default: false },
  },
});
const calls = Number(v.calls);
if (!Number.isInteger(calls) || calls < 1) throw new Error(`--calls は 1 以上の整数: ${v.calls}`);
if (v.effort && !EFFORTS.includes(v.effort)) throw new Error(`--effort は ${EFFORTS.join(" / ")}: ${v.effort}`);
if (v.thinking && v.thinking !== "off") throw new Error(`--thinking は off だけ: ${v.thinking}`);
if (v.only && !["api", "cli"].includes(v.only)) throw new Error(`--only は api / cli: ${v.only}`);
const levels = v.concurrency?.split(",").map(Number);
if (levels && !levels.every((n) => Number.isInteger(n) && n >= 1)) throw new Error(`--concurrency は 1 以上の整数を , で並べる: ${v.concurrency}`);

const readJsonl = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** 記録の手を順にたどり、手ごとの指示文を実走と同じ組み立てで作り直す（記録に残らない部分はおおよそ）。 */
function fromRecord(dir) {
  const { world } = JSON.parse(fs.readFileSync(path.join(dir, "resolved_world.json"), "utf8"));
  const mails = JSON.parse(fs.readFileSync(path.join(dir, "mails.json"), "utf8"));
  const date = JSON.parse(fs.readFileSync(path.join(dir, "run_meta.json"), "utf8")).date ?? DEFAULT_DATE;
  const state = new Map();
  const out = [];
  for (const s of readJsonl(path.join(dir, "actors.jsonl"))) {
    const actor = world.actors.find((a) => a.id === s.actor);
    const st = state.get(s.actor) ?? { system: buildSystem(actor, world), history: [], lastResult: null, browser: null, wasBrowser: false, notes: [], readMemory: [] };
    state.set(s.actor, st);
    if (s.llm) {
      const browser = st.browser && { ...st.browser, snapshot: st.wasBrowser ? st.browser.snapshot : null };
      const { prompt } = buildPrompt({ date, now: s.t, history: st.history.slice(-12), newMailCount: 0, heard: [], lastResult: st.lastResult, browser, notes: st.notes, readMemory: st.readMemory });
      out.push({ actorId: s.actor, system: st.system, prompt });
    }
    if (!s.action) continue;
    st.lastResult = s.result;
    st.history.push({ t: s.t, line: `${describeAction(s.action)} → うまくいった${s.thought ? `（考え: ${s.thought.slice(0, 80)}）` : ""}` });
    st.wasBrowser = Boolean(s.snapshot);
    if (s.snapshot) {
      const [title, url, , ...tree] = fs.readFileSync(path.join(dir, s.snapshot), "utf8").split("\n");
      st.browser = { title, url, snapshot: tree.join("\n") };
    }
    if (s.action.type === "note") st.notes.push(s.action.text);
    const mail = s.action.type === "read_mail" && mails.find((m) => m.id === s.action.id);
    if (mail) st.readMemory = upsertReadMemory(st.readMemory, { kind: "mail", key: mail.id, label: `差出人: ${mail.from} / 宛先: ${mail.to.join(", ")} / 件名: ${mail.subject}`, t: s.t, content: mail.text });
  }
  return out;
}

function fromPersona() {
  const { world } = loadWorld(v.world);
  const actor = world.actors[0];
  const system = buildSystem(actor, world);
  // 変わる部分は、実走と同じく呼ぶたびに少し違う（時刻が進む）。
  return Array.from({ length: calls }, (_, i) => ({
    actorId: actor.id,
    system,
    prompt: buildPrompt({ date: DEFAULT_DATE, now: (9 * 60 + i) * 60_000, history: [], newMailCount: 1, newMail: [{ from: "mori@example.test", subject: "備品申請のお願い" }], heard: [], lastResult: null, browser: null }).prompt,
  }));
}

const source = v.from ? fromRecord(v.from) : fromPersona();
if (!source.length) throw new Error(`指示文を作れる手が無い: ${v.from}`);
// 記録の全体からまんべんなく取る（始めの短い手に偏らせない）
const requests = Array.from({ length: calls }, (_, i) => source[Math.floor((i * source.length) / calls) % source.length]);

// 見込み。日本語は 1 文字 1 トークンを超えないとみて文字数をそのまま数え、キャッシュは効かず、出力は実走の上の方の 500 とする。
const chars = Math.round(requests.reduce((n, r) => n + r.system.length + r.prompt.length, 0) / requests.length);
const perCall = apiCostUsd(resolveModel(v.model), { cache_creation_input_tokens: chars, output_tokens: 500 });
const kinds = levels ? levels.map((n) => ({ label: `並列${n}`, kind: "api", parallel: n })) : (v.only ? [v.only] : ["cli", "api"]).map((kind) => ({ label: kind, kind, parallel: 1 }));
const apiCalls = calls * kinds.filter((k) => k.kind === "api").length;
console.log(`指示文: ${v.from ?? v.world}  平均 約 ${chars} 文字  モデル: ${resolveModel(v.model)}`);
console.log(`呼ぶ回数: ${kinds.map((k) => k.label).join("・")} を ${calls} 回ずつ`);
console.log(`費用の見込み: API ${apiCalls} 回で約 $${(perCall * apiCalls).toFixed(4)}（1 回 約 $${perCall.toFixed(5)}）。CLI は契約の利用枠を使う（表示の費用は claude が返す換算額）`);
console.log(`合計の上限: $${v["max-cost-usd"]}（--max-cost-usd。CLI の換算額も数える）`);
if (v.plan) process.exit(0);

const budget = new CostBudget(Number(v["max-cost-usd"]));
// 鍵が無いなど、呼べない事情は CLI を呼び始める前に出る。
const sides = kinds.map((k) => ({
  ...k,
  provider: withBudget(createProvider({ kind: k.kind, model: resolveModel(v.model), profile: "isolated", effort: v.effort, thinking: v.thinking }), budget),
}));
const out = path.join("runs", `llm-compare-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`);
for (const s of sides) {
  fs.mkdirSync(path.join(out, s.label), { recursive: true });
  fs.writeFileSync(path.join(out, s.label, "run_meta.json"), JSON.stringify({ llm_provider: s.provider.name }));
}

async function one(s, i) {
  if (budget.exceeded) return;
  const req = requests[i];
  const r = await s.provider.complete(req);
  const llm = {
    wall_ms: r.wallMs,
    api_ms: r.apiMs,
    input_tokens: r.usage.inputTokens,
    output_tokens: r.usage.outputTokens,
    cache_creation_tokens: r.usage.cacheCreationTokens,
    cache_read_tokens: r.usage.cacheReadTokens,
    cost_usd: r.costUsd,
  };
  const parsed = r.error ? null : parseDecision(r.text);
  const blocked = parsed && !parsed.ok ? (parsed.reason === "parse" ? "llm_parse" : "invalid_action") : undefined;
  fs.appendFileSync(path.join(out, s.label, "actors.jsonl"), JSON.stringify({ actor: req.actorId, llm, text: r.text, error: r.error, blocked }) + "\n");
  console.log(`${i + 1}/${calls} ${s.label} ${r.wallMs}ms${blocked ? "  返事が読めない" : ""}${r.error ? `  失敗: ${r.error}` : ""}`);
}

if (levels) {
  for (const s of sides) {
    let next = 0;
    const t0 = Date.now();
    await Promise.all(Array.from({ length: s.parallel }, async () => {
      while (next < calls) await one(s, next++);
    }));
    console.log(`${s.label}: ${calls} 回を ${((Date.now() - t0) / 1000).toFixed(1)} 秒で`);
  }
} else {
  // 時間帯の偏りを避けるため、口を交互に呼ぶ
  for (let i = 0; i < calls; i++) for (const s of sides) await one(s, i);
}
for (const s of sides) s.provider.dispose?.();
if (budget.exceeded) console.log(budget.message);
console.log(`\n${table(sides.map((s) => path.join(out, s.label)))}\n\n使った額（CLI の換算額を含む）: $${budget.spentUsd.toFixed(4)}\n記録: ${out}`);

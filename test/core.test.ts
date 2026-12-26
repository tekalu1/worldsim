// 中核だけ（コンテナも AI も使わない）で、世界を最後まで流す。
import assert from "node:assert/strict";
import test from "node:test";
import { readRunMeta } from "../src/core/analyze.ts";
import { CostBudget, withBudget } from "../src/core/budget.ts";
import { zeroUsage, type LlmProvider } from "../src/core/llm.ts";
import { MemoryEnvironment } from "../src/core/memory-env.ts";
import { createParts } from "../src/core/parts.ts";
import { runWorld, unsupportedEvents } from "../src/core/run.ts";
import { MemoryStore, readJson, readJsonl } from "../src/core/store.ts";
import { formatDateClock } from "../src/core/schema.ts";
import { parseScenario, parseWorld } from "../src/core/validate.ts";
import { analyzeRunStore } from "../src/core/run-analysis.ts";
import { ScriptedProvider } from "../src/llm/scripted.ts";

const parts = createParts();

const world = () =>
  parseWorld(
    {
      name: "small_office",
      infrastructure: {
        services: {},
        workstations: {
          "ws-a": { location: "room", mail: "a@example.test" },
          "ws-b": { location: "room", mail: "b@example.test" },
        },
      },
      actors: [
        { id: "aoki", name: "青木 花", role: "担当", goal: "依頼を片付ける", tool_proficiency: { browser: "mid", files: "mid", mail: "mid" }, workstation: "ws-a" },
        { id: "baba", name: "馬場 学", role: "承認", goal: "承認する", tool_proficiency: { browser: "mid", files: "mid", mail: "mid" }, workstation: "ws-b", behavior: "reactive" },
      ],
      topology: { locations: [{ id: "room", name: "事務室" }] },
    },
    parts,
  );

const rawScenario = (extra: object[] = []) => ({
  name: "request",
  start: "09:00",
  events: [{ id: "req", type: "external", at: "09:00", action: { kind: "mail", from: "boss@example.test", to: ["a@example.test"], subject: "依頼", body: "案を作って承認を取ってください" } }, ...extra],
  goals: [
    { name: "依頼を出した", when: { mail_exists: { from: "a@example.test", to: "b@example.test" } } },
    { name: "承認まで済んだ", when: { mail_exists: { from: "b@example.test", to: "a@example.test", subject: "承認" } } },
    { name: "経理に送った", when: { mail_exists: { to: "a@example.test", subject: "経理" } } },
  ],
  stop: { at: "10:00", when: { new_files: { dir: "/mnt/shared", min: 1 } } },
});

const step = (action: object, thought = "") => ({ thought, action });

const script = () =>
  new ScriptedProvider({
    aoki: [
      step({ type: "say", to: "馬場さん", text: "あとで案を送ります" }),
      step({ type: "send_mail", to: ["b@example.test"], subject: "確認のお願い", body: "この案で進めてよいですか" }),
      step({ type: "wait", seconds: 120 }),
      step({ type: "write_file", path: "/mnt/shared/plan.md", content: "# 案" }),
      step({ type: "finish" }),
    ],
    baba: [step({ type: "send_mail", to: ["a@example.test"], subject: "承認します", body: "進めてください" }), step({ type: "finish" })],
  });

test("台本どおりに 1 つの世界を最後まで流し、記録と目標ごとの達成が出る", async () => {
  const w = world();
  const scenario = parseScenario(rawScenario(), w, parts);
  const store = new MemoryStore();
  const env = new MemoryEnvironment(w);
  const r = await runWorld({ world: w, scenario, env, store, llm: script(), runId: "t1" });

  assert.equal(r.stop_reason, "stop_condition");
  assert.equal(r.metrics.outcome.completed, true);
  assert.deepEqual(r.metrics.goals.map((g) => [g.name, g.reached]), [["依頼を出した", true], ["承認まで済んだ", true], ["経理に送った", false]]);
  assert.equal(env.fileMap.get("/mnt/shared/plan.md"), "# 案");

  const facts = readJsonl<any>(store, "facts.jsonl");
  const said = facts.find((f) => f.type === "say");
  assert.equal(said.to, "baba");
  assert.deepEqual(said.heard_by, ["baba"]);
  assert.equal(facts.filter((f) => f.type === "goal_reached").length, 2);
  // 人と Scenario が送ったメールは、アプリからの知らせとして数え直さない
  assert.equal(facts.filter((f) => f.type === "mail_sent").length, 3);
  assert.ok(readJsonl(store, "actors.jsonl").length >= 4);
  assert.equal(readRunMeta(store).app_commit, null);
  assert.equal(readJson<any>(store, "metrics.json").goals.length, 3);
  assert.match(store.readText("digest.md")!, /依頼を出した ○/);

  // 評価役と集計まで、置き場の口だけで通る
  const judge = new ScriptedProvider({ judge: [{ findings: [] }], "judge-work": [{ findings: [] }] });
  const a = await analyzeRunStore(store, { parts, judge: () => ({ llm: judge, model: "scripted" }) });
  assert.deepEqual(a.aggregate.goals.map((g) => [g.name, g.reached, g.n]), [["依頼を出した", 1, 1], ["承認まで済んだ", 1, 1], ["経理に送った", 0, 1]]);
  assert.match(store.readText("digest.md")!, /目標に達した試行: 依頼を出した 1 回中 1 回/);
});

test("アプリが自分で送ったメールが届くと、宛先の人が起きる", async () => {
  const w = world();
  const scenario = parseScenario(
    { name: "notice", start: "09:00", events: [], goals: [{ name: "知らせを受けて返した", when: { mail_exists: { from: "b@example.test", to: "a@example.test" } } }], stop: { at: "10:00" } },
    w,
    parts,
  );
  const store = new MemoryStore();
  // 画面の「申請」を押すと、アプリが承認者にメールを送る
  const env: MemoryEnvironment = new MemoryEnvironment(w, {
    screen: async (_ws, op) => {
      if (op === "browser.click") await env.deliverMail({ from: "app@example.test", to: ["b@example.test"], subject: "申請が届きました", body: "確認してください" });
      return { ok: true, result: { url: "http://app/", title: "申請", snapshot: '- button "申請" [ref=e1]' } };
    },
  });
  const llm = new ScriptedProvider({
    aoki: [step({ type: "look" }), step({ type: "click", ref: "e1" }), step({ type: "finish" })],
    baba: [step({ type: "send_mail", to: ["a@example.test"], subject: "承認します", body: "進めてください" }), step({ type: "finish" })],
  });
  const r = await runWorld({ world: w, scenario, env, store, llm, runId: "t-notice" });
  assert.deepEqual(r.metrics.goals.map((g) => [g.name, g.reached]), [["知らせを受けて返した", true]]);
  const sent = readJsonl<any>(store, "facts.jsonl").filter((f) => f.type === "mail_sent");
  assert.deepEqual(sent.map((f) => [f.by ?? f.actor, f.from]), [["app", "app@example.test"], ["baba", "b@example.test"]]);
});

test("変化の種類は形を検証し、実行環境が起こせないものは始める前に誤りになる", async () => {
  const w = world();
  const changes = [
    { kind: "absence", actor: "baba" },
    { kind: "return", actor: "baba" },
    { kind: "permission_change", actor: "aoki", revoke: ["send"] },
    { kind: "request_burst", from: "boss@example.test", to: ["a@example.test"], requests: [{ subject: "1", body: "1" }] },
    { kind: "rule_change", notice: { from: "boss@example.test", to: ["a@example.test"], subject: "決まり", body: "変わります" } },
  ];
  const events = changes.map((action, i) => ({ id: `c${i}`, type: "state_change", at: "09:30", action }));
  const scenario = parseScenario(rawScenario(events), w, parts);
  const env = new MemoryEnvironment(w);
  // 欠勤・復帰・依頼の集中・決まりの変更は中核が起こすので、実行環境が持っていなくてよい
  assert.deepEqual(unsupportedEvents(scenario, env).map((u) => u.kind), ["permission_change"]);
  const store = new MemoryStore();
  await assert.rejects(runWorld({ world: w, scenario, env, store, llm: script(), runId: "t2" }), /起こせない出来事.*permission_change/);
  assert.equal(store.files.size, 0, "始める前に止まる");

  const bad = (action: object) => () => parseScenario(rawScenario([{ id: "bad", type: "state_change", at: "09:30", action }]), w, parts);
  assert.throws(bad({ kind: "absence", actor: "nobody" }), /未定義の actor nobody/);
  assert.throws(bad({ kind: "permission_change", actor: "aoki" }), /grant か revoke/);
  assert.throws(bad({ kind: "app_version", service: "app", ref: "v2" }), /未定義の service app/);
  assert.throws(bad({ kind: "rule_change" }), /notice か files/);
  assert.throws(bad({ kind: "earthquake" }), /知らない種類 earthquake/);
});

test("環境に出来事の起こし方を足すと、その種類を使える", async () => {
  const w = world();
  const scenario = parseScenario(rawScenario([{ id: "off", type: "state_change", at: "09:00", action: { kind: "permission_change", actor: "baba", revoke: ["approve"] } }]), w, parts);
  const fired: string[] = [];
  const env = new MemoryEnvironment(w, { events: { permission_change: async (e) => (fired.push(e.id), { ok: true, actor: "baba" }) } });
  const store = new MemoryStore();
  await runWorld({ world: w, scenario, env, store, llm: script(), runId: "t3" });
  assert.deepEqual(fired, ["off"]);
  const fact = readJsonl<any>(store, "facts.jsonl").find((f) => f.event_id === "off");
  assert.equal(fact.kind, "permission_change");
  assert.equal(fact.actor, "baba");
});

test("古い形の記録は、読めないと分かる誤りになる", () => {
  const store = new MemoryStore("old-run");
  store.write("run_meta.json", JSON.stringify({ run_id: "old" }));
  assert.throws(() => readRunMeta(store), /古い形/);
});

test("まとまりの費用の上限に達すると止まり、呼んだ口の名前が記録に残る", async () => {
  const w = world();
  const scenario = parseScenario(rawScenario(), w, parts);
  const paid: LlmProvider = { name: "paid", complete: async () => ({ text: '{"thought":"","action":{"type":"wait","minutes":1}}', usage: zeroUsage(), costUsd: 0.6, wallMs: 0 }) };
  const budget = new CostBudget(1);
  const r = await runWorld({ world: w, scenario, env: new MemoryEnvironment(w), store: new MemoryStore(), llm: withBudget(paid, budget), runId: "t4", budget });
  assert.equal(r.stop_reason, "limit:max_run_cost_usd");
  assert.equal(r.meta.llm_provider, "paid");
  assert.equal(budget.spentUsd, 1.2);
});

test("開けなかった画面（HTTP 400 以上・接続の失敗）への移動は、失敗した操作になる", async () => {
  const w = world();
  const scenario = parseScenario({ ...rawScenario(), goals: [] }, w, parts);
  const pages: Record<string, object> = { "http://app/missing": { status: 404 }, "http://down/": { status: null, nav_error: "net::ERR_CONNECTION_REFUSED" }, "http://app/": { status: 200 } };
  const env = new MemoryEnvironment(w, { screen: async (_ws, _op, args) => ({ ok: true, result: { url: args.url, title: "", snapshot: "", ...pages[args.url] } }) });
  const store = new MemoryStore();
  const llm = new ScriptedProvider({ aoki: [...Object.keys(pages).map((url) => step({ type: "goto", url })), step({ type: "finish" })], baba: [step({ type: "finish" })] });
  await runWorld({ world: w, scenario, env, store, llm, runId: "t-goto" });
  const gotos = readJsonl<any>(store, "facts.jsonl").filter((f) => f.type === "action_result" && f.action === "goto");
  assert.deepEqual(gotos.map((f) => [f.ok, f.error_code]), [[false, "HTTP_ERROR"], [false, "NAV_FAILED"], [true, undefined]]);
});

/** 台本の AI に、渡された指示文を控えさせる。 */
function recording(inner: LlmProvider, prompts: string[]): LlmProvider {
  return { name: inner.name, complete: (req) => (prompts.push(req.prompt), inner.complete(req)) };
}

async function runDated(extra: object, resume?: Parameters<typeof runWorld>[0]["resume"]) {
  const w = world();
  const store = new MemoryStore();
  const prompts: string[] = [];
  const scenario = parseScenario({ ...rawScenario(), ...extra }, w, parts);
  await runWorld({ world: w, scenario, env: new MemoryEnvironment(w), store, llm: recording(script(), prompts), runId: "d", resume });
  return { store, prompts };
}

test("人に見える時刻には世界の日付と曜日が付き、記録にも同じ日付が残る（省くと月曜の既定）", async () => {
  const { store, prompts } = await runDated({});
  assert.match(prompts[0], /## いまの時刻\n2026 年 10 月 19 日（月）09:00/);
  assert.match(prompts.at(-1)!, /## これまでの操作（古い順）\n\[10 月 19 日（月）09:\d\d\] /);
  assert.equal(readRunMeta(store).date, "2026-10-19");
  assert.equal(readJson<any>(store, "scenario.json").date, "2026-10-19");
  assert.equal(readJson<any>(store, "metrics.json").virtual.date, "2026-10-19");
  assert.equal(readJsonl<any>(store, "facts.jsonl")[0].date, "2026-10-19");
  assert.match(store.readText("digest.md")!, /仮想 2026 年 10 月 19 日（月） 09:00:00 → /);

  // 評価役には世界の日付を伝え、本物の時計の時刻（browser_ts）は渡さない
  const facts = readJsonl<any>(store, "facts.jsonl");
  store.append("facts.jsonl", JSON.stringify({ ...facts.at(-1), id: "f9999", type: "http_error", browser_ts: "2001-02-03T04:05:06Z" }) + "\n");
  const seen: string[] = [];
  const judge = recording(new ScriptedProvider({ judge: [{ findings: [] }], "judge-work": [{ findings: [] }] }), seen);
  await analyzeRunStore(store, { parts, judge: () => ({ llm: judge, model: "scripted" }) });
  assert.match(seen[0], /## 世界の日付\n2026 年 10 月 19 日（月）/);
  assert.match(seen[0], /f9999 http_error/);
  assert.doesNotMatch(seen[0], /2001-02-03/);
});

test("date を書くとその日になる（暦にない日付は誤り）", async () => {
  const { prompts, store } = await runDated({ date: "2026-12-31" });
  assert.match(prompts[0], /2026 年 12 月 31 日（木）09:00/);
  assert.equal(readRunMeta(store).date, "2026-12-31");
  for (const date of ["2026-02-30", "2026/10/05", "10 月 5 日"]) {
    assert.throws(() => parseScenario({ ...rawScenario(), date }, world(), parts), /date/);
  }
  assert.equal(formatDateClock("2026-12-31", 24 * 3600_000 + 9 * 3600_000), "1 月 1 日（金）09:00");
});

test("分岐は分岐元の日付で続ける（違う日付の Scenario は始める前に誤り）", async () => {
  const resume = {
    startMs: 9 * 3600_000,
    date: "2026-10-05",
    baselineFiles: [],
    firedEvents: [],
    timedEvents: [],
    pendingEvents: [],
    actors: {},
    engineActors: {},
    actorOrder: [],
    heard: {},
  };
  const { prompts, store } = await runDated({}, resume);
  assert.match(prompts[0], /2026 年 10 月 5 日（月）09:00/);
  assert.equal(readRunMeta(store).date, "2026-10-05");
  assert.equal(readJson<any>(store, "scenario.json").date, "2026-10-05");
  await assert.rejects(runDated({ date: "2026-10-06" }, resume), /分岐元の日付 2026-10-05/);
});

// 中核だけ（コンテナも AI も使わない）で、世界を最後まで流す。
import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkTrace } from "../src/core/trace.ts";
import { edited } from "../src/core/trace-input.ts";
import { buildWorkFlow, hasExchange, renderWorkFlow } from "../src/core/work-flow.ts";
import { readBlob, RunLog, type ActorStepRecord, type FactBase } from "../src/core/records.ts";
import { buildTimeline, judgeTrial } from "../src/core/judge.ts";
import { readRunMeta } from "../src/core/analyze.ts";
import { CostBudget, withBudget } from "../src/core/budget.ts";
import { zeroUsage, type LlmProvider } from "../src/core/llm.ts";
import { MemoryEnvironment } from "../src/core/memory-env.ts";
import { addPace, noPace } from "../src/core/pace.ts";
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
  const judge = new ScriptedProvider({ judge: [{ findings: [] }], "judge-work": [{ findings: [] }], "burden-find": [{ burdens: [] }] });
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
  assert.equal(sent[0].body, "確認してください");
  assert.deepEqual(sent.map((f) => [f.by ?? f.actor, f.from]), [["app", "app@example.test"], ["baba", "b@example.test"]]);
});

/** 同じ部屋の 3 人。青木だけが自分から動き、ほかの 2 人はメールか声で起きる。 */
async function voices(to: string | undefined, text: string, extra: object[] = [], third = "千葉 実") {
  const w = world();
  w.actors.push({ ...structuredClone(w.actors[1]), id: "chiba", name: third, workstation: "ws-c" });
  w.infrastructure.workstations["ws-c"] = { ...structuredClone(w.infrastructure.workstations["ws-b"]), mail: "c@example.test" };
  const scenario = parseScenario({ name: "voices", start: "09:00", events: extra, goals: [], stop: { at: "10:00" } }, w, parts);
  const store = new MemoryStore();
  const prompts: Record<string, string[]> = {};
  const llm = new ScriptedProvider({ aoki: [step({ type: "say", ...(to ? { to } : {}), text }), step({ type: "finish" })], baba: [step({ type: "finish" })], chiba: [step({ type: "finish" })] });
  await runWorld({ world: w, scenario, env: new MemoryEnvironment(w), store, llm: { name: "s", complete: (req) => ((prompts[req.actorId] ??= []).push(req.prompt), llm.complete(req)) }, runId: "voices" });
  const facts = readJsonl<any>(store, "facts.jsonl");
  return { prompts, woke: facts.filter((f) => f.type === "actor_woke").map((f) => f.actor).sort(), said: facts.find((f) => f.type === "say") };
}

test("人あての声で手を止めるのは、その人と、名前の出た人だけ。決まった相手がいなければ、聞こえた全員", async () => {
  const one = await voices("馬場さん", "あとで案を送ります");
  assert.deepEqual(one.woke, ["baba"]);
  assert.deepEqual([...one.said.heard_by].sort(), ["baba", "chiba"], "声が届いた人の記録は変わらない");
  assert.deepEqual((await voices("馬場さん", "千葉さんの分も一緒に送ります")).woke, ["baba", "chiba"]);
  assert.deepEqual((await voices(undefined, "あとで案を送ります")).woke, ["baba", "chiba"]);
  assert.deepEqual((await voices("経理の人", "あとで案を送ります")).woke, ["baba", "chiba"], "誰のことか決まらない声は、全員が気にする");
});

test("1 文字の名字は、敬称か役職が付いていれば呼ばれたと分かり、ほかの語の中の 1 文字では手を止めない", async () => {
  const woke = async (text: string, name = "林 健太") => (await voices("馬場さん", text, [], name)).woke;
  for (const text of ["林さんの分も一緒に送ります", "これは林課長に見せます", "林 健太の分です"]) assert.deepEqual(await woke(text), ["baba", "chiba"], text);
  for (const text of ["山林の地図を送ります", "小林さんの分も送ります", "林の写真を送ります"]) assert.deepEqual(await woke(text), ["baba"], text);
  assert.deepEqual(await woke("森さんにも送ります", "森"), ["baba", "chiba"]);
  assert.deepEqual(await woke("森林の写真を送ります", "森"), ["baba"]);
});

test("ほかの人あての声は、次に手を打つときに、いつ・誰への声だったかと一緒に見る", async () => {
  const { woke, prompts } = await voices("馬場さん", "大会議室は 14 時に変わりました", [
    { id: "ask", type: "external", at: "09:30", action: { kind: "mail", from: "boss@example.test", to: ["c@example.test"], subject: "部屋", body: "何時からですか" } },
  ]);
  assert.deepEqual(woke, ["baba", "chiba"]);
  assert.match(prompts.chiba[0], /09:30/);
  assert.match(prompts.chiba[0], /09:0\d に、青木 花が馬場 学に話しているのが聞こえました: 「大会議室は 14 時に変わりました」/);
  assert.match(prompts.baba[0], /青木 花があなたに話しかけてきました: 「大会議室は 14 時に変わりました」/);
});

const later = (id: string, at: string, subject: string) => ({ id, type: "external", at, action: { kind: "mail", from: "boss@example.test", to: ["a@example.test"], subject, body: "変わりました" } });

test("上限で止まった 1 日は、止まった所と届かなかった出来事が記録に残り、しなかったことにしない", async () => {
  const w = world();
  const scenario = parseScenario({ ...rawScenario([later("fix", "09:40", "直した版"), later("soon", "09:01", "追伸")]), limits: { max_llm_calls: 6 } }, w, parts);
  const store = new MemoryStore();
  const wait = new ScriptedProvider({ aoki: [step({ type: "wait", minutes: 2 })], baba: [step({ type: "finish" })] });
  const r = await runWorld({ world: w, scenario, env: new MemoryEnvironment(w), store, llm: wait, runId: "cut" });
  assert.equal(r.stop_reason, "limit:max_llm_calls");
  assert.deepEqual(r.metrics.cut, { until: "10:00", missed: [{ id: "fix", at: "09:40", kind: "mail", to: ["a@example.test"], subject: "直した版" }], people: [] });
  const at = r.metrics.virtual.end.slice(0, 5);
  assert.match(store.readText("digest.md")!, new RegExp(`${at} で止まった（予定は 10:00 まで。AI の呼び出しの上限）。届かなかった出来事: 09:40 「直した版」`));
  assert.match(store.readText("digest.md")!, /依頼を出した —（途中で止まり、分からない）/);

  const judge = new ScriptedProvider({ judge: [{ findings: [] }], "judge-work": [{ findings: [] }], "burden-find": [{ burdens: [] }] });
  const a = await analyzeRunStore(store, { parts, judge: () => ({ llm: judge, model: "scripted" }) });
  assert.match(judge.calls.find((c) => c.actorId.startsWith("judge"))!.prompt, /途中で打ち切られた[^\n]*\nまだ届いていない予定の出来事: 09:40「直した版」/);
  assert.deepEqual(a.aggregate.cuts, [{ trial: 1, at, stop_reason: "limit:max_llm_calls", ...r.metrics.cut }]);
  assert.deepEqual(a.aggregate.goals[0], { name: "依頼を出した", reached: 0, n: 1, rate: 0, cut: 1 });
  assert.match(store.readText("digest.md")!, /依頼を出した 1 回中 0 回（1 回は途中で止まり、分からない）/);
});

test("最後まで動いた 1 日には、止まった記録が付かない。1 人だけ先に止まったら、その人が分かる", async () => {
  const run = async (cap: object, aoki: object[]) => {
    const w = world();
    const scenario = parseScenario({ ...rawScenario(), stop: { at: "09:10" }, limits: cap }, w, parts);
    return runWorld({ world: w, scenario, env: new MemoryEnvironment(w), store: new MemoryStore(), llm: new ScriptedProvider({ aoki, baba: [step({ type: "finish" })] }), runId: "whole" });
  };
  const whole = await run({}, [step({ type: "wait", minutes: 4 })]);
  assert.equal(whole.stop_reason, "stop_time");
  assert.equal(whole.metrics.cut, undefined);
  const capped = await run({ max_steps_per_actor: 2 }, [step({ type: "wait", minutes: 1 })]);
  assert.deepEqual(capped.metrics.cut?.people.map((p) => p.actor), ["aoki"]);
  assert.deepEqual(capped.metrics.cut?.missed, []);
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
  const judge = recording(new ScriptedProvider({ judge: [{ findings: [] }], "judge-work": [{ findings: [] }], "burden-find": [{ burdens: [] }] }), seen);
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
  const first = readJsonl(store, "actors.jsonl")[0];
  assert.ok(prompts[0].includes(readBlob(store, first.observation.blob)!));
  assert.match(prompts[0], /2026 年 10 月 5 日（月）09:00/);
  assert.equal(readRunMeta(store).date, "2026-10-05");
  assert.equal(readJson<any>(store, "scenario.json").date, "2026-10-05");
  await assert.rejects(runDated({ date: "2026-10-06" }, resume), /分岐元の日付 2026-10-05/);
});

async function booking(mode: "seen" | "missed" | "assigned" | "notice" | "other" | "omitted" | "draft" | "paraphrase" | "assigned_seen" | "list" | "template" | "number" | "atoms") {
  const w = world();
  w.actors[1].app_check_minutes = 3;
  const scenario = parseScenario({ name: "booking", start: "09:00", events: [], goals: [], stop: { at: "09:05" } }, w, parts);
  const store = new MemoryStore();
  const pick = mode === "assigned" || mode === "assigned_seen" || mode === "list";
  const text = pick ? "馬場 学" : mode === "template" ? "完了しました" : mode === "number" ? "123456789012" :
    mode === "atoms" ? "予約 AB-504 は 2026-10-20 に決まりました" : (mode === "notice" ? "" : "@baba ") + "大会議室の予約を金曜までに確定してください";
  const url = "http://office/booking/8";
  let saved = false;
  const env = new MemoryEnvironment(w, { screen: async (id, op) => {
    if (op === "browser.click") saved = true;
    const other = id === "ws-b";
    return { ok: true, result: {
      title: "会議室の予約", url: other && mode === "other" ? url + "0" : url, committed: op === "browser.click",
      omitted: other && mode === "omitted" ? [{ unit: "line", start: 1, end: 28 }] : [],
      snapshot: other ? mode === "omitted" ? "一覧" : mode === "paraphrase" ? "金曜日までに大会議室を押さえる" :
          mode === "assigned_seen" ? "担当: 馬場 学" : mode === "list" ? '- option "馬場 学"' :
          mode === "atoms" ? "AB-504 を 2026-10-20 に利用" : text :
        saved ? text : (pick ? '- combobox "担当" [ref=e1]: 青木 花' : '- textbox "コメント" [ref=e1]') + '\n- button "送信" [ref=e2]',
    } };
  } });
  const llm = new ScriptedProvider({
    aoki: [step({ type: "goto", url }), step(pick ? { type: "select", ref: "e1", option: text } : { type: "fill", ref: "e1", text }),
      ...(mode === "draft" ? [] : [step({ type: "click", ref: "e2" })]), step({ type: "finish" })],
    baba: [...(mode === "missed" || mode === "assigned" ? [] : [step({ type: "goto", url })]), step({ type: "finish" })],
  });
  await runWorld({ world: w, scenario, env, store, llm, runId: "booking" });
  if (mode === "missed") {
    const prompts: string[] = [];
    await judgeTrial(store, recording(new ScriptedProvider({ "judge-work": [{ findings: [] }] }), prompts), "scripted", { parts });
    assert.ok(prompts.some(p => p.includes("提示なし") && p.includes("大会議室の予約")));
  }
  return buildWorkTrace(store);
}

test("アプリのコメント・担当の変更は、宛先に提示する機会があったかで区別する", async () => {
  for (const mode of ["seen", "missed", "assigned", "notice", "draft", "omitted", "other", "paraphrase"] as const) {
    const trace = await booking(mode);
    const flow = buildWorkFlow(trace);
    assert.ok(trace.actions.some(s => s.actor === "baba"), mode);
    assert.equal(hasExchange(flow), mode !== "draft", mode);
    const missed = mode === "missed" || mode === "assigned";
    assert.equal(flow.signals.some(x => x.kind === "not_seen"), missed || mode === "paraphrase", mode);
    // 一覧など、書いた画面とは別の画面で同じ文を見ても、見たことになる。
    if (mode === "seen" || mode === "other") assert.equal(trace.deliveries[0]?.result, "seen");
    if (mode === "omitted") assert.equal(trace.deliveries[0]?.result, "unknown");
    if (mode === "notice" || mode === "draft") assert.equal(trace.expectations.length, 0);
    if (mode === "assigned") assert.deepEqual(trace.productions.at(-1)?.before, { kind: "choice", value: "青木 花" });
  }
});

test("観察全文の重複と秘密を除き、欠けた記録を検出する", () => {
  const store = new MemoryStore();
  const log = new RunLog(store);
  const text = "予約".repeat(5000) + "?token=hidden";
  const key = log.blob(text);
  assert.equal(log.blob(text), key);
  assert.equal(store.list("blobs").length, 1);
  assert.equal(readBlob(store, key), text.replace("hidden", "***"));
  store.write("blobs/" + key, "broken");
  assert.equal(readBlob(store, key), undefined);
});

test("名前が一覧に並ぶだけでは引き取りを確認できない。文の一致と候補を区別する", async () => {
  assert.equal((await booking("assigned_seen")).deliveries[0].result, "seen");
  for (const mode of ["list", "template", "number", "paraphrase"] as const) {
    const trace = await booking(mode);
    assert.equal(trace.links.filter(l => l.kind === "handoff").length, 0, mode);
    assert.equal(trace.copies.length, 0);
  }
  const trace = await booking("atoms");
  assert.ok(trace.links.some(l => l.match.by === "atoms" && l.strength === "weak"));
  assert.ok(!renderWorkFlow(buildWorkFlow(trace)).includes("見た"));
});

test("文書を丸ごと入れ直す保存は、加えた文と消した文だけを変更とし、見た人と次に書いた人をつなぐ", async () => {
  const w = world();
  w.actors[1].app_check_minutes = 40;
  const scenario = parseScenario({ name: "supplies", start: "09:00", events: [], goals: [], stop: { at: "11:00" } }, w, parts);
  const store = new MemoryStore();
  const view = "http://office/page?id=supplies", save = "http://office/supplies", rules = "http://office/page?id=rules";
  const rule = "備品の注文は、月末の締めより前に台帳へ書く。";
  let page = rule;
  const typed = new Map<string, string>();
  const field = (id: string) => '- textbox [ref=e3]: "' + (typed.get(id) ?? page).replace(/\n/g, " ") + '"\n- button "確認" [ref=e4]\n- button "保存" [ref=e5]';
  const shown = (text: string) => '- link "一覧" [ref=e1]:\n  - text: 一覧\n- link "編集" [ref=e2]\n' + text.split("\n").map(l => "- paragraph [ref=e9]: " + l).join("\n");
  const env = new MemoryEnvironment(w, { screen: async (id, op, a: any) => {
    const at = (url: string, snapshot: string, extra = {}) => ({ ok: true, result: { title: "備品", url, snapshot, ...extra } });
    if (op === "browser.goto") return a.url === rules ? at(rules, shown("保存する前に、係の確認を受ける。")) : at(view, shown(page));
    if (op === "browser.fill") {
      const before = page;
      typed.set(id, a.text);
      return at(save, field(id), { field: { name: "本文", before, after: a.text, type: "textarea" } });
    }
    if (a.ref === "e2") return at(save, field(id));
    // 確かめの表示は、本文と入力欄の両方に同じ文が出る。
    if (a.ref === "e4") return at(save, shown(typed.get(id)!) + "\n" + field(id), { committed: true });
    page = typed.get(id)!;
    return at(save, shown(page), { committed: true });
  } });
  const first = "封筒の追加を依頼します。\n数は 20 束でお願いします。", second = "封筒は 20 束で注文しました。";
  const write = (text: string) => [step({ type: "goto", url: view }), step({ type: "click", ref: "e2" }), step({ type: "fill", ref: "e3", text }),
    step({ type: "click", ref: "e4" }), step({ type: "click", ref: "e5" }), step({ type: "finish" })];
  const llm = new ScriptedProvider({
    aoki: write(rule + "\n\n" + first),
    // 前の人の改行を詰めて入れ直しても、前の人の文を自分の文にしない。
    baba: [...write(rule + " " + first.replace("\n", " ") + "\n" + second).slice(0, -1), step({ type: "goto", url: rules }), step({ type: "finish" })],
  });
  await runWorld({ world: w, scenario, env, store, llm, runId: "supplies" });
  // 実際のアプリは、確かめの表示にも保存にも 200 番台の本文付きで答える。
  store.write("facts.jsonl", store.readText("facts.jsonl")!.replaceAll('"status":204', '"status":200'));
  const trace = buildWorkTrace(store);
  const saved = trace.productions.filter(p => p.status === "committed");
  assert.deepEqual(saved.map(p => p.text), [first, second], "確かめの表示では保存と数えない");
  const flow = buildWorkFlow(trace);
  assert.deepEqual(flow.messages.map(m => [m.from, m.read.map(r => r.by), m.reply?.by]), [["aoki", ["baba"], "baba"], ["baba", [], undefined]]);
  assert.ok(flow.messages[0].reply!.after_min >= 40);
  assert.deepEqual(flow.signals.map(s => s.kind), ["slow_reply"]);
  const text = renderWorkFlow(flow);
  assert.match(text, /中身: [^\n]*月末の締めより前に台帳へ書く/, "画面にもとからある決まりを渡す");
  assert.match(text, /中身: [^\n]*係の確認を受ける/, "1 人しか開いていない画面の決まりも渡す");
  assert.doesNotMatch(text, /中身: [^\n]*(?:一覧|封筒)/, "移動の部品と、人が書いた文は本文に重ねない");
});

test("前の文に書き足した編集は、合成文字や 2 単位の漢字があっても、足した文だけを取り出す", () => {
  const old = "𠮷野さんへ、ﾊﾞｲﾝﾀﾞｰの在庫を確認してください。";
  assert.deepEqual(edited(old, old + "\n5 冊あります。"), { added: "5 冊あります。", removed: "" });
});

test("書いている間に届いた物は、書き終えた次の手で初めて見たことになる", async () => {
  const w = world();
  w.actors[1].behavior = "active";
  const scenario = parseScenario({ name: "request", start: "09:00", stop: { at: "11:00" } }, w, parts);
  const note = "大会議室の予約は火曜の午後へ動かしました";
  const go = async (extra: object) => {
    const store = new MemoryStore();
    const prompts: string[] = [];
    const llm = new ScriptedProvider({
      aoki: [step({ type: "write_file", path: "/mnt/shared/plan.txt", content: "備品の置き場をまとめる。".repeat(60) }), step({ type: "read_mail", id: "m1" }), step({ type: "finish" })],
      baba: [step({ type: "send_mail", to: ["a@example.test"], subject: "予約の変更", body: note }), step({ type: "finish" })],
    });
    const r = await runWorld({ world: w, scenario, env: new MemoryEnvironment(w), store, llm: recording(llm, prompts), runId: "r", ...extra });
    return { r, store, prompts, trace: buildWorkTrace(store) };
  };
  const { r, store, prompts, trace } = await go({});
  const write = r.steps.find(s => (s.action as { type: string } | null)?.type === "write_file")!;
  const mail = trace.productions.find(p => p.place.kind === "mail")!;
  assert.ok(write.began! < mail.t && mail.t < write.t);
  // 書いた物は書き終わりの時刻、見た物は取りかかった時刻
  assert.equal(trace.productions.find(p => p.place.kind === "file")!.t, write.t);
  assert.ok(trace.exposures.filter(e => e.source.step === write.step).every(e => e.t === write.began));
  // 記録に残る観察は、決めたときに渡した物で、途中に届いたメールを含まない。返事は、終えたときの物
  const seen = readBlob(store, write.observation!.blob)!;
  assert.ok(prompts[0].includes(seen));
  assert.ok(!seen.includes("予約の変更"));
  assert.match(readBlob(store, write.response!)!, /plan\.txt/);
  const delivery = trace.deliveries[0];
  assert.ok(delivery.result === "seen" && delivery.after_ms >= write.t - mail.t);
  assert.ok(trace.exposures.find(e => delivery.result === "seen" && e.id === delivery.exposure)!.source.step! > write.step);
  // 書き終えたところで終われば、見る機会は無かった（見なかった、ではない）
  const cut = await go({ limits: { max_steps_per_actor: 1 } });
  assert.deepEqual(cut.trace.deliveries.map(d => [d.result, "reason" in d && d.reason]), [["unknown", "run_ended"]]);
});

test("用件ごとの時間と量は、手の記録の内訳の合計と同じ", async () => {
  const w = world();
  const scenario = parseScenario({ name: "supplies", start: "09:00", stop: { at: "11:00" } }, w, parts);
  const store = new MemoryStore();
  const write = (path: string, content: string) => step({ type: "write_file", path, content });
  const llm = new ScriptedProvider({ aoki: [write("/mnt/shared/a.txt", "備品の一覧".repeat(20)), write("/mnt/shared/b.txt", "会議室の予約".repeat(20)), step({ type: "wait", minutes: 10 }), write("/mnt/shared/a.txt", "棚の場所".repeat(20)), step({ type: "finish" })] });
  const r = await runWorld({ world: w, scenario, env: new MemoryEnvironment(w), store, llm, runId: "r" });
  const { segments } = buildWorkTrace(store);
  const sum = segments.map(x => x.demand.pace).reduce(addPace, noPace());
  assert.deepEqual(sum, r.steps.map(s => s.pace ?? noPace()).reduce(addPace, noPace()));
  assert.equal(segments.reduce((n, x) => n + x.demand.wait, 0), 10 * 60_000);
});

test("待機明けに変わった画面と、追加した操作の返事を実際に提示した範囲で残す", async () => {
  const w = world();
  const scenario = parseScenario({ name: "booking", start: "09:00", stop: { at: "09:30" } }, w, parts);
  const store = new MemoryStore();
  const url = "http://office/8";
  const updated = "予約の変更".repeat(350);
  const reply = "会議室".repeat(1000) + "末尾";
  const env = new MemoryEnvironment(w, { screen: async (_id, op) => ({
    ok: true, result: { url, title: "予約", snapshot: op === "browser.goto" ? "予約なし" : updated },
  }) });
  const actions = [{ name: "reserve", description: "予約", run: () => ({ message: reply, events: [
    { name: "reserved", change: { object: url, field: "人数", before: "３人", after: "４人" } },
  ] }) }];
  const llm = new ScriptedProvider({ aoki: [step({ type: "goto", url }), step({ type: "wait", minutes: 1 }), step({ type: "reserve" }), step({ type: "finish" })] });
  const prompts: string[] = [];
  const r = await runWorld({ world: w, scenario, actions, env, store, llm: recording(llm, prompts), runId: "booking" });
  const changed = r.facts.find(f => f.type === "screen_changed_while_waiting")!;
  assert.equal(readBlob(store, String(changed.snapshot)), updated);
  assert.equal(readBlob(store, r.steps[2].response!), reply);
  assert.deepEqual(r.steps[3].observation?.omitted, [{ unit: "char", start: 2500, end: reply.length }]);
  for (const [i, s] of r.steps.entries()) assert.ok(prompts[i].includes(readBlob(store, s.observation!.blob)!));
  const trace = buildWorkTrace(store);
  assert.ok(trace.exposures.some(e => e.text === updated && e.source.step === 3));
  assert.ok(!trace.exposures.some(e => e.text.includes("末尾")));
  assert.deepEqual(trace.productions[0].value, { kind: "number", value: "4", unit: "人" });
});

test("転記は別の物に書いたときだけ。数字だけの一致、同じ人の読み返し、失敗した読み出しは除く", async () => {
  const w = world();
  const scenario = parseScenario({ name: "supplies", start: "09:00", stop: { at: "10:00" } }, w, parts);
  const store = new MemoryStore();
  const path = "/mnt/shared/order.txt";
  const text = "大会議室の映像ケーブルは金曜までに納品";
  const number = "１２３４５６７８９０１２３４";
  const dest = "/mnt/shared/request.txt";
  const env = new MemoryEnvironment(w, { files: { [path]: text + "\n" + number } });
  const llm = new ScriptedProvider({ aoki: [
    step({ type: "read_file", path }),
    step({ type: "write_file", path: dest, content: text }),
    step({ type: "read_file", path: dest }),
    step({ type: "write_file", path: "/mnt/shared/number.txt", content: number }),
    step({ type: "read_file", path: "/mnt/shared/missing.txt" }),
    step({ type: "finish" }),
  ] });
  await runWorld({ world: w, scenario, env, store, llm, runId: "supplies" });
  const trace = buildWorkTrace(store);
  assert.equal(trace.copies.length, 1);
  assert.equal(trace.links.filter(l => l.kind === "reread").length, 1);
  assert.equal(trace.exposures.filter(e => e.place.kind === "file").length, 2);
  assert.ok(renderWorkFlow(buildWorkFlow(trace)).includes("転記"));
});

test("ファイルを選ぶ窓で選んだ物が、手・事実・評価役の時系列に残る。選び間違いはアプリの失敗にしない", async () => {
  const w = world();
  const scenario = parseScenario({ name: "picker", start: "09:00", events: [], goals: [], stop: { at: "10:00" } }, w, parts);
  const store = new MemoryStore();
  const asked: [string, Record<string, unknown>][] = [];
  const env = new MemoryEnvironment(w, { screen: async (_id, op, args) => {
    asked.push([op, args]);
    if (op === "browser.pick_files" && String(args.paths).includes("無い")) return { ok: false, error: { code: "PICK_NOT_FOUND", message: "見つかりません" } };
    if (op === "browser.pick_files" && [args.paths].flat().length > 1) return { ok: false, error: { code: "PICK_ONLY_ONE", message: "1 つだけです" } };
    return { ok: true, result: { title: "取り込み", url: "http://office/import", omitted: [], snapshot: '- button "取り込む" [ref=e1]' + "\n- text: " + asked.length, action_note: op === "browser.pick_files" ? "ファイル「名簿.csv」を選びました。" : "" } };
  } });
  const pick = (paths: string | string[]) => step({ type: "pick_files", paths });
  await runWorld({ world: w, scenario, env, store, runId: "picker", llm: new ScriptedProvider({
    aoki: [step({ type: "goto", url: "http://office/import" }), step({ type: "click", ref: "e1" }), pick("/mnt/shared/無い.csv"), pick(["/mnt/shared/a.csv", "/mnt/shared/b.csv"]), pick("/mnt/shared/名簿.csv"),
      step({ type: "cancel_pick" }), step({ type: "finish" })],
    baba: [step({ type: "finish" })],
  }) });
  assert.deepEqual(asked.filter(([op]) => op.includes("pick")).map(([op, a]) => [op, a.paths]), [
    ["browser.pick_files", "/mnt/shared/無い.csv"], ["browser.pick_files", ["/mnt/shared/a.csv", "/mnt/shared/b.csv"]], ["browser.pick_files", "/mnt/shared/名簿.csv"], ["browser.cancel_pick", undefined]]);
  const facts = readJsonl<FactBase>(store, "facts.jsonl"), all = readJsonl<ActorStepRecord>(store, "actors.jsonl");
  const steps = all.filter((s) => (s.action as { type?: string } | null)?.type === "pick_files");
  const results = facts.filter((f) => f.type === "action_result" && f.action === "pick_files");
  assert.deepEqual(results.map((f) => [f.desc, f.ok, f.error_code]), [
    ["pick_files /mnt/shared/無い.csv", false, "PICK_NOT_FOUND"],
    ["pick_files /mnt/shared/a.csv、/mnt/shared/b.csv", false, "PICK_ONLY_ONE"],
    ["pick_files /mnt/shared/名簿.csv", true, undefined],
  ]);
  assert.deepEqual(steps.map((s) => s.blocked), ["invalid_action", undefined, undefined]);
  assert.ok(steps.at(-1)!.pace!.operate > 0);
  const timeline = buildTimeline(facts, all);
  assert.match(timeline, /"type":"pick_files","paths":"\/mnt\/shared\/名簿\.csv"/);
  assert.match(timeline, /ファイル「名簿\.csv」を選びました。/);
});

// 組み込みの口（src/index.ts）。AI は台本か、手元に立てた偽の API。
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { readBlob } from "../src/core/records.ts";
import { MemoryStore, readJsonl } from "../src/core/store.ts";
import { buildWorkTrace } from "../src/core/trace.ts";
import {
  claudeApi,
  compare,
  ModelError,
  office,
  scripted,
  simulate,
  ValidationError,
  type AppDefinition,
  type Model,
  type Progress,
  type ScenarioDefinition,
  type ScriptStep,
  type SimulateOptions,
} from "../src/index.ts";

const act = (action: object): object => ({ thought: "", action });

const world = office({
  name: "経費の係",
  people: [
    { id: "sato", name: "佐藤", role: "担当", goal: "経費を申請する" },
    { id: "suzuki", name: "鈴木", role: "課長", goal: "届いた申請を承認する", behavior: "reactive" },
  ],
});

const scenario: ScenarioDefinition = {
  name: "申請",
  start: "09:00",
  stop: { at: "12:00", when: { app_event: { name: "approved" } } },
  goals: [
    { name: "申請した", when: { app_event: { name: "submitted", actor: "sato", data: { amount: 1200 } } } },
    { name: "承認した", when: { app_event: { name: "approved" } } },
  ],
};

/** limit 以下の申請は通るアプリ。状態は、呼ぶたびに作る。 */
function expenseApp(limit: number, seen: { amount: number }[] = []): () => AppDefinition {
  return () => {
    let pending = 0;
    return {
      description: "経費の申請と承認のアプリ",
      actions: [
        {
          name: "submit_expense",
          description: "経費を申請する",
          params: { amount: { type: "number", description: "金額（円）" }, memo: { type: "string", optional: true } },
          seconds: 60,
          people: ["sato"],
          async run(args, ctx) {
            seen.push({ amount: args.amount });
            if (args.amount > limit) return { ok: false, message: `${limit} 円を超える申請は受け付けません` };
            pending = args.amount;
            await ctx.notify("suzuki", "承認の依頼", `${ctx.actor.name}さんから ${args.amount} 円の申請があります`);
            return { message: "申請しました", events: [{ name: "submitted", data: { amount: args.amount } }] };
          },
        },
        {
          name: "approve",
          description: "届いた申請を承認する",
          people: ["suzuki"],
          run() {
            if (!pending) throw new Error("承認する申請がありません");
            pending = 0;
            return { message: "承認しました", events: [{ name: "approved" }] };
          },
        },
      ],
    };
  };
}

const people: Record<string, ScriptStep[]> = {
  sato: [act({ type: "submit_expense", amount: "1200" }), act({ type: "wait", minutes: 30 })],
  // 知らせが届くまで suzuki は動かない
  suzuki: [act({ type: "approve" }), act({ type: "finish" })],
};

/** 評価役の台本: 時系列に断られた手があれば、それを根拠に 1 件挙げる。 */
const judge: ScriptStep[] = [
  (req) => {
    const m = /事実 (f\d+) 失敗 APP_REJECTED/.exec(req.prompt) ?? /(f\d+)[^\n]*APP_REJECTED/.exec(req.prompt);
    return {
      findings: m
        ? [{ title: "上限で断られる", signature: "submit: 上限で断られる", cause: "app_ux", effect: "goal_not_reached", actor: "sato", evidence: { facts: [m[1]] }, observed: "申請が断られた", impact: "承認まで進まない", root_cause: "入力時に上限が見えない", fix: "入力欄に上限を示す" }]
        : [],
    };
  },
];

/** 見直し役の台本: 記録に断られた手があれば、課題が題のとおり起きたと答える。 */
const recheck: ScriptStep[] = [
  (req) => {
    const fact = /(f\d+)[^\n]*APP_REJECTED/.exec(req.prompt)?.[1];
    return { results: [{ id: "p1", reached: true, occurred: Boolean(fact), facts: fact ? [fact] : [], parts: [{ say: "題", facts: ["f0001"], ok: true }] }] };
  },
];
const rechecker = scripted({ recheck });

const base = (limit: number): SimulateOptions => ({ world, scenario, app: expenseApp(limit), model: scripted({ ...people, judge, "judge-work": [{ findings: [] }], recheck, "burden-find": [{ burdens: [] }] }) });

test("結果: 目標ごとの割合・時系列・記録が、オブジェクトで返る。足した手の知らせで、待っている人が動く", async () => {
  const prompts: Record<string, string> = {};
  const inner = scripted({ ...people, judge, "judge-work": [{ findings: [] }], "burden-find": [{ burdens: [] }] });
  const model: Model = {
    name: "spy",
    complete: (req) => {
      prompts[req.actor] ??= req.system;
      prompts[req.actor + "-input"] ??= req.prompt;
      return inner.complete(req);
    },
  };
  const events: Progress[] = [];
  const r = await simulate({ ...base(5000), model, trials: 2, onProgress: (p) => events.push(p) });
  assert.equal(r.status, "finished", JSON.stringify(r.modelErrors));
  assert.deepEqual(r.goals, [
    { name: "申請した", reached: 2, trials: 2, rate: 1 },
    { name: "承認した", reached: 2, trials: 2, rate: 1 },
  ]);
  assert.equal(r.judge.status, "done");
  assert.deepEqual(r.issues, []);
  assert.equal(r.trials[0].stopReason, "stop_condition");
  assert.ok(r.trials[0].completed);
  assert.deepEqual(r.trials[0].timeline.map((e) => [e.actor, e.action.split(" ")[0], e.ok]).filter(([, action]) => action !== "wait"), [
    ["sato", "submit_expense", true],
    ["suzuki", "approve", true],
  ]);
  for (const type of ["trial_started", "step", "goal_reached", "trial_finished", "judging"]) assert.ok(events.some((e) => e.type === type), type);
  for (const path of ["trial-1/facts.jsonl", "trial-2/facts.jsonl", "analysis.json", "digest.md"]) assert.ok(r.files.some((f) => f.path === path), path);
  const store = new MemoryStore();
  for (const f of r.files) if (f.path.startsWith("trial-1/")) store.write(f.path.slice(8), f.content);
  const [first] = readJsonl(store, "actors.jsonl");
  assert.ok(prompts["sato-input"].includes(readBlob(store, first.observation.blob)!));
  assert.equal(readBlob(store, first.response), "申請しました");
  const notification = buildWorkTrace(store).productions.find(p => p.subject === "承認の依頼")!;
  assert.equal(notification.actor, "sato");
  assert.match(notification.text, /1200 円の申請/);
  // 画面の無い世界ではブラウザーの手を出さず、自分が使える手だけを出す
  assert.match(prompts.sato, /"type":"submit_expense","amount":0,"memo":"\.\.\."/);
  assert.doesNotMatch(prompts.sato, /"type":"approve"|"type":"goto"|"type":"pick_files"/);
  assert.match(prompts.suzuki, /"type":"approve"/);
  assert.doesNotMatch(prompts.suzuki, /"type":"submit_expense"/);
  // 結果はそのまま JSON にできる
  assert.deepEqual(JSON.parse(JSON.stringify(r)).goals, r.goals);
});

test("比較: 決まりを変えた前後で、目標と課題の違いが出る", async () => {
  const before = await simulate(base(1000));
  const after = await simulate(base(5000));
  assert.equal(before.issues.length, 1);
  assert.equal(before.issues[0].examples[0].actor, "sato");
  assert.equal(before.issues[0].examples[0].rootCause, "入力時に上限が見えない");
  assert.equal(before.issues[0].examples[0].fix, "入力欄に上限を示す");
  assert.equal(before.trials[0].timeline[0].ok, false);
  assert.match(before.trials[0].timeline[0].result, /受け付けません/);
  const d = await compare(JSON.parse(JSON.stringify(before)), after);
  assert.deepEqual(d.goals.map((g) => [g.name, g.before, g.after, g.change]), [
    ["申請した", 0, 1, 1],
    ["承認した", 0, 1, 1],
  ]);
  assert.ok(d.issuesCompared);
  // 見直す AI が無ければ、片方の一覧にしか無くても「直った」と言わない。1 回ずつでは、目標の違いも言えない
  assert.deepEqual(d.issues.map((i) => [i.status, i.title, i.beforeRate, i.afterRate, i.before]), [["unclear", "上限で断られる", 1, null, null]]);
  assert.ok(d.goals.every((g) => g.verdict === "unclear" && g.moreRuns! > 0), JSON.stringify(d.goals));
  // 評価役を使わない結果どうしは、課題を比べない（目標は比べる）
  const none = await simulate({ ...base(5000), judge: false });
  assert.equal(none.judge.status, "skipped");
  const goalsOnly = await compare(before, none);
  assert.deepEqual([goalsOnly.issuesCompared, goalsOnly.issues, goalsOnly.goals.map((g) => g.change)], [false, [], [1, 1]]);
});

test("比較: 見直す AI を渡すと、回数が足りなければ「まだ分からない」、足りれば直ったと言う", async () => {
  const one = await compare(await simulate(base(1000)), await simulate(base(5000)), { model: rechecker });
  assert.deepEqual(one.issues.map((i) => [i.status, i.before, i.after]), [["unclear", { happened: 1, reached: 1 }, { happened: 0, reached: 1 }]]);
  assert.ok(one.issues[0].moreRuns! > 0);

  const six = async (limit: number) => simulate({ ...base(limit), trials: 6 });
  const many = await compare(await six(1000), await six(5000), { model: rechecker });
  assert.deepEqual(many.issues.map((i) => [i.status, i.beforeRate, i.afterRate, i.moreRuns]), [["resolved", 1, 0, undefined]]);
  assert.deepEqual(many.goals.map((g) => g.verdict), ["better", "better"]);
});

test("足した手: 引数の誤りはやり直し、投げた誤りはその手の失敗になる", async () => {
  const r = await simulate({
    ...base(5000),
    judge: false,
    model: scripted({
      sato: [act({ type: "submit_expense", amount: "たくさん" }), act({ type: "submit_expense", amount: 1200 }), act({ type: "finish" })],
      suzuki: [act({ type: "approve" }), act({ type: "approve" }), act({ type: "finish" })],
    }),
    scenario: { ...scenario, stop: { at: "12:00" } },
  });
  const facts = r.files.find((f) => f.path === "trial-1/facts.jsonl")!.content.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(facts.some((f) => f.type === "llm_retry" && /amount/.test(JSON.stringify(f))), "引数の誤りで聞き直す");
  assert.equal(facts.find((f) => f.type === "action_result" && !f.ok)?.error_code, "APP_ERROR");
  assert.ok(facts.some((f) => f.type === "app_event" && f.event === "submitted" && f.data.amount === 1200));
});

test("中止: 進行中の手の後で止まり、評価役は呼ばない", async () => {
  const stop = new AbortController();
  let calls = 0;
  const inner = scripted(people);
  const r = await simulate({
    ...base(5000),
    model: {
      name: "count",
      complete: (req) => {
        calls++;
        return inner.complete(req);
      },
    },
    signal: stop.signal,
    onProgress: (p) => {
      if (p.type === "step") stop.abort();
    },
  });
  assert.equal(r.status, "aborted");
  assert.equal(r.trials[0].stopReason, "aborted");
  assert.equal(r.trials[0].timeline.length, 1);
  assert.equal(r.judge.status, "skipped");
  assert.equal(calls, 1);
});

test("上限: 費用（全体）と AI の呼び出しの回数で止まる", async () => {
  const forever: Model = { name: "paid", complete: async () => ({ text: JSON.stringify(act({ type: "wait", minutes: 1 })), costUsd: 0.4 }) };
  const cost = await simulate({ ...base(5000), model: forever, trials: 3, concurrency: 1, limits: { maxCostUsd: 1 } });
  assert.equal(cost.status, "limit");
  assert.equal(cost.judge.status, "skipped");
  // 超えるのは、上限に届いた 1 回ぶんまで
  assert.ok(cost.costUsd >= 1 && cost.costUsd <= 1.21, String(cost.costUsd));

  const calls = await simulate({ ...base(5000), model: forever, judge: false, limits: { maxModelCalls: 3 } });
  assert.equal(calls.status, "limit");
  assert.equal(calls.trials[0].stopReason, "limit:max_llm_calls");

  const steps = await simulate({ ...base(5000), model: forever, judge: false, limits: { maxStepsPerPerson: 2 } });
  assert.ok(steps.trials[0].timeline.length <= 4);
});

test("並行: 同じプロセスで何本流しても、アプリの状態も結果も混ざらない", async () => {
  const slow = (inner: Model): Model => ({
    name: "slow",
    complete: async (req) => {
      await new Promise((r) => setTimeout(r, Math.random() * 5));
      return inner.complete(req);
    },
  });
  // 台本の AI は 1 つを使い回す。進み具合は試行ごとに分かれる
  const model = slow(scripted({ ...people, judge, "judge-work": [{ findings: [] }], recheck, "burden-find": [{ burdens: [] }] }));
  const seen: { amount: number }[][] = [[], [], [], []];
  const limits = [1000, 5000, 1000, 5000];
  const rs = await Promise.all(limits.map((limit, i) => simulate({ ...base(limit), app: expenseApp(limit, seen[i]), model, trials: 2 })));
  rs.forEach((r, i) => {
    assert.equal(r.goals[1].reached, limits[i] >= 1200 ? 2 : 0, `${i}: ${JSON.stringify(r.goals)}`);
    assert.equal(r.issues.length, limits[i] >= 1200 ? 0 : 1);
    assert.equal(seen[i].length, 2);
  });
  assert.equal(new Set(rs.map((r) => JSON.parse(r.files.find((f) => f.path === "analysis.json")!.content).aggregate.run_id)).size, 4);
});

test("誤り: 入力の誤りは始める前に、AI が 1 回も成功しなければ投げる", async () => {
  await assert.rejects(() => simulate({ ...base(5000), world: { ...world, actors: [] } }), ValidationError);
  await assert.rejects(() => simulate({ ...base(5000), app: () => ({ actions: [{ name: "wait", description: "", run: () => "" }] }) }), /もともとある手と重なる/);
  await assert.rejects(() => simulate({ ...base(5000), app: () => ({ actions: [{ name: "x", description: "", people: ["nobody"], run: () => "" }] }) }), /世界の誰でもない/);
  await assert.rejects(
    () => simulate({ ...base(5000), trials: 2, model: { name: "broken", complete: async () => Promise.reject(new Error("鍵が違う")) } }),
    (e) => e instanceof ModelError && /鍵が違う/.test(e.message),
  );
});

test("Claude API の口: 渡した鍵だけを使い（環境変数は読まない）、記録にも結果にも残さない", async () => {
  const key = "test-key-DO-NOT-RECORD";
  // 環境に別の鍵・別の接続先・評価役の設定があっても、読みもしないこと
  const original = process.env;
  const readFromEnv: string[] = [];
  const other = "from-the-environment";
  const decoys = { WORLDSIM_ANTHROPIC_API_KEY: other, ANTHROPIC_API_KEY: other, WORLDSIM_ANTHROPIC_BASE_URL: "http://127.0.0.1:1", WORLDSIM_JUDGE_MODEL: "opus" };
  process.env = new Proxy({ ...original, ...decoys } as NodeJS.ProcessEnv, {
    get(env, name) {
      if (typeof name === "string" && /^(WORLDSIM_|ANTHROPIC_|CLAUDE)/.test(name)) readFromEnv.push(name);
      return Reflect.get(env, name);
    },
  });
  const sent: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    sent.push(req.headers.authorization);
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      // 誤りの本文に鍵をそのまま返しても、残らないこと
      if (body.includes("あなたは「鈴木」")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `bad key ${key}` } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(act({ type: "finish" })) }], usage: { input_tokens: 100, output_tokens: 10 }, stop_reason: "end_turn" }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { port } = server.address() as { port: number };
    const model = claudeApi({ apiKey: key, baseUrl: `http://127.0.0.1:${port}` });
    const r = await simulate({ ...base(5000), model, scenario: { ...scenario, events: [{ id: "hello", at: "09:05", action: { kind: "mail", from: "boss@example.test", to: ["suzuki@example.test"], subject: "確認", body: "お願いします" } }] } });
    assert.deepEqual(readFromEnv, []);
    assert.ok(sent.length >= 2 && sent.every((k) => k === `Bearer ${key}`));
    assert.ok(r.costUsd > 0);
    assert.ok(r.modelErrors.length > 0, "鈴木の呼び出しは失敗する");
    assert.ok(!JSON.stringify(r).includes(key));
    assert.throws(() => claudeApi({ apiKey: "" }), /apiKey/);
  } finally {
    process.env = original;
    server.close();
    server.closeAllConnections();
  }
});

test("途中の変化: 組み込みの口でも、世界の日付と欠勤・復帰が効く", async () => {
  const prompts: string[] = [];
  const away: ScenarioDefinition = {
    ...scenario,
    date: "2026-12-25",
    events: [
      { id: "leave", at: "09:00", action: { kind: "absence", actor: "suzuki" } },
      { id: "back", at: "11:00", action: { kind: "return", actor: "suzuki" } },
    ],
  };
  const inner = scripted({ sato: [act({ type: "submit_expense", amount: 1200 }), act({ type: "finish" })], suzuki: [act({ type: "approve" })] });
  const model: Model = { name: "scripted", complete: (r) => (prompts.push(r.prompt), inner.complete(r)) };
  const r = await simulate({ world, scenario: away, app: expenseApp(5000), model, judge: false });
  assert.match(prompts[0], /2026 年 12 月 25 日（金）09:00/);
  // 新着の知らせには、そのまま read_mail で開ける番号が付く
  assert.ok(prompts.some((p) => /新着: id "\S+" 差出人 .+承認の依頼/.test(p)));
  const [submitted, approved] = r.trials[0].goals;
  assert.ok(submitted.atMinutes! < 5);
  assert.ok(approved.atMinutes! >= 120, `承認は復帰（11:00）の後: ${approved.atMinutes}`);
});

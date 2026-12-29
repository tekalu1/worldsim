// Claude API の口。本物には送らず、手元に立てた偽の HTTP サーバーで確かめる。
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { test, type TestContext } from "node:test";
import { AnthropicProvider, apiCostUsd, buildRequestBody, resolveModel, type AnthropicOptions } from "../src/llm/anthropic.ts";
import { CostBudget, withBudget } from "../src/core/budget.ts";
import { scrubbedEnv } from "../src/llm/claude.ts";
import { actorTuning, createProvider, resolveLlmKind } from "../src/llm/index.ts";
import { ScriptedProvider } from "../src/llm/scripted.ts";
import { runBudget } from "../src/run-analysis.ts";

const KEY = "fake-TESTKEY_do_not_leak-0123456789";
const PNG = "iVBORw0KGgo=";

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}
type Reply = { status?: number; headers?: Record<string, string>; body?: unknown; hang?: boolean };

/** 返事を順に返す偽の API。尽きたら最後を繰り返す。 */
async function fakeApi(t: TestContext, replies: Reply[], maxActive = Infinity) {
  const seen: Seen[] = [];
  let connections = 0, active = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      seen.push({ url: req.url ?? "", headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      if (active >= maxActive) {
        res.writeHead(429);
        res.end(JSON.stringify(concurrent.body));
        return;
      }
      active++;
      res.once("close", () => active--);
      const r = replies[Math.min(seen.length - 1, replies.length - 1)];
      if (r.hang) return;
      res.writeHead(r.status ?? 200, { "content-type": "application/json", "request-id": "req_test", ...r.headers });
      const finish = () => res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? ok("{}")));
      if (Number.isFinite(maxActive)) setTimeout(finish, 12);
      else finish();
    });
  });
  server.on("connection", () => connections++);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const waits: number[] = [];
  const provider = (o: Partial<AnthropicOptions> = {}) =>
    new AnthropicProvider({ apiKey: KEY, model: "haiku", baseUrl, timeoutMs: 5000, maxTokens: 100, maxRetries: 3, sleep: async (ms) => void waits.push(ms), ...o });
  return { seen, waits, baseUrl, provider, connections: () => connections };
}

const ok = (text: string, extra: Record<string, unknown> = {}) => ({
  type: "message",
  content: [{ type: "thinking", thinking: "", signature: "x" }, { type: "text", text }],
  stop_reason: "end_turn",
  usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 400, cache_read_input_tokens: 600 },
  ...extra,
});
const apiError = (type: string, message: string, details?: unknown) => ({ type: "error", error: { type, message, details }, request_id: "req_test" });
const ask = { actorId: "a", system: "SYS", prompt: "PROMPT" };
const concurrent = { status: 429, body: apiError("rate_limit_error", "Number of concurrent requests across all models has exceeded your organization's limit") };

test("同時 3 本までのサーバーへ複数の口から 40 本同時に頼んでも全部通る", async t => {
  const api = await fakeApi(t, [{}], 3);
  const replies = await Promise.all(Array.from({ length: 40 }, () =>
    api.provider({ sleep: async () => new Promise(resolve => setTimeout(resolve, 15)) }).complete(ask)));
  assert.ok(api.seen.length > 40);
  for (const r of replies) assert.equal(r.error, undefined);
});

test("同時数の制限が続けば数分待って失敗を返す", async t => {
  const api = await fakeApi(t, [concurrent]);
  assert.match((await api.provider().complete(ask)).error!, /429/);
  const waited = api.waits.reduce((s, v) => s + v, 0);
  assert.ok(waited > 200_000 && waited <= 240_000);
});

test("analyze は 429 の試行を分母に入れず失敗で終了し、次は残りだけ判定する", async t => {
  const replies: Reply[] = [{ body: ok('{"findings":[]}') }, { ...concurrent, headers: { "x-should-retry": "false" } }];
  const api = await fakeApi(t, replies);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-limit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const trial of [1, 2]) {
    const d = path.join(dir, "trial-0" + trial);
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, "facts.jsonl"), JSON.stringify({ id: "f1", type: "run_started", t: 0 }));
    fs.writeFileSync(path.join(d, "actors.jsonl"), "");
    fs.writeFileSync(path.join(d, "run_meta.json"), JSON.stringify({ record_version: 2, trial, goals: [], run_id: "example", virtual_start_ms: 0, virtual_end_ms: 0, cost_usd: 0 }));
  }
  const analyze = () => promisify(execFile)(process.execPath, [fileURLToPath(new URL("../src/cli.js", import.meta.url)), "analyze", dir, "--specs", "none"], {
    env: { ...process.env, WORLDSIM_LLM: "api", WORLDSIM_ANTHROPIC_API_KEY: KEY, WORLDSIM_ANTHROPIC_BASE_URL: api.baseUrl },
  });
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, "judge.json"), "utf8"));
  await assert.rejects(analyze, { code: 1, stderr: /判定できなかった/ });
  assert.equal(read().n, 1);
  assert.equal(read().trials.filter((x: any) => x.status === "failed").length, 1);
  const before = api.seen.length;
  replies.push(replies[0]);
  await analyze();
  assert.equal(api.seen.length, before + 1);
  assert.equal(read().n, 2);
});

test("api: 文を送り、考えは読み飛ばして文だけ返し、使用量と費用を記録する", async (t) => {
  const api = await fakeApi(t, [{ body: ok('{"action":1}') }]);
  const r = await api.provider().complete(ask);
  assert.equal(r.error, undefined);
  assert.equal(r.text, '{"action":1}');
  assert.deepEqual(r.usage, { inputTokens: 1000, outputTokens: 200, cacheCreationTokens: 400, cacheReadTokens: 600 });
  // haiku 5.5: 入力 0.10 / 書き込み 0.125 / 読み出し 0.01 / 出力 0.50（100 万トークンあたり）
  assert.ok(Math.abs(r.costUsd - (1000 * 0.1 + 400 * 0.125 + 600 * 0.01 + 200 * 0.5) / 1e6) < 1e-12);
  assert.ok(typeof r.apiMs === "number" && r.apiMs <= r.wallMs);
  const [s] = api.seen;
  assert.equal(s.url, "/v1/messages");
  assert.equal(s.headers.authorization, `Bearer ${KEY}`);
  assert.equal(s.headers["anthropic-version"], "2026-10-21");
  assert.equal(s.body.model, "claude-haiku-5-5");
  // 変わらない system にだけキャッシュの区切り。変わる prompt はその後ろ。指示文の中身は足しも削りもしない
  assert.deepEqual(s.body.system, [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]);
  assert.deepEqual(s.body.messages, [{ role: "user", content: [{ type: "text", text: "PROMPT" }] }]);
  assert.ok(!("thinking" in s.body) && !("output_config" in s.body) && !("temperature" in s.body));
});

test("api: 画像は文の後ろに base64 で送る（claude CLI と同じ順）", async (t) => {
  const api = await fakeApi(t, [{ body: ok("ok") }]);
  await api.provider().complete({ ...ask, images: [{ mediaType: "image/png", data: PNG }] });
  assert.deepEqual(api.seen[0].body.messages[0].content, [
    { type: "text", text: "PROMPT" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
  ]);
});

test("api: 429 は retry-after を待ち、529・5xx は間を広げて送り直す。接続は使い回す", async (t) => {
  const api = await fakeApi(t, [
    { status: 429, headers: { "retry-after": "7" }, body: apiError("rate_limit_error", "slow down") },
    { status: 529, body: apiError("overloaded_error", "overloaded") },
    { status: 500, body: apiError("api_error", "boom") },
    { body: ok("done") },
  ]);
  const r = await api.provider().complete(ask);
  assert.equal(r.text, "done");
  assert.equal(api.seen.length, 4);
  assert.equal(api.waits[0], 7000);
  assert.ok(api.waits[1] >= 750 && api.waits[1] <= 1000 && api.waits[2] >= 1500 && api.waits[2] <= 2000, String(api.waits));
  await api.provider().complete(ask);
  assert.equal(api.connections(), 1);
});

test("api: 送り直しを使い切ったら誤り。直らないもの（400・月の上限・長すぎる retry-after・x-should-retry: false）は送り直さない", async (t) => {
  const busy = await fakeApi(t, [{ status: 529, body: apiError("overloaded_error", "overloaded") }]);
  const r = await busy.provider().complete(ask);
  assert.equal(busy.seen.length, 4);
  assert.match(r.error!, /Claude API 529 overloaded_error: overloaded \(request-id: req_test\)（4 回送った）/);
  assert.equal(r.costUsd, 0);

  const fatal: Reply[] = [
    { status: 400, body: apiError("invalid_request_error", "bad") },
    { status: 429, body: apiError("rate_limit_error", "limit", { error_code: "enforced_spend_limit_reached" }) },
    { status: 429, headers: { "retry-after": "3600" }, body: apiError("rate_limit_error", "later") },
    { status: 500, headers: { "x-should-retry": "false" }, body: apiError("api_error", "no") },
  ];
  for (const reply of fatal) {
    const api = await fakeApi(t, [reply]);
    assert.match((await api.provider().complete(ask)).error!, /Claude API (400|429|500)/);
    assert.equal(api.seen.length, 1, JSON.stringify(reply));
  }
});

test("api: 時間切れは送り直さずに誤りにする", async (t) => {
  const api = await fakeApi(t, [{ hang: true }]);
  const r = await api.provider({ timeoutMs: 500 }).complete(ask);
  assert.match(r.error!, /500ms で返事をしない/);
  assert.equal(api.seen.length, 1);
});

test("api: 接続できないときは送り直してから誤りにする", async () => {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  const p = new AnthropicProvider({ apiKey: KEY, model: "haiku", baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 5000, maxTokens: 10, maxRetries: 2, sleep: async () => {} });
  const r = await p.complete(ask);
  assert.match(r.error!, /接続できない.*3 回送った/);
  assert.ok(!r.error!.includes(KEY));
});

test("api: 壊れた返事・断り・途中で切れた返事は誤りにする", async (t) => {
  for (const body of ["<html>bad gateway</html>", { type: "message" }]) {
    const api = await fakeApi(t, [{ body }]);
    assert.match((await api.provider().complete(ask)).error!, /返事が読めない/);
  }
  for (const [stop, re] of [["refusal", /断った/], ["max_tokens", /途中で切れた/]] as const) {
    const api = await fakeApi(t, [{ body: ok("part", { stop_reason: stop }) }]);
    const r = await api.provider().complete(ask);
    assert.match(r.error!, re);
    assert.ok(r.costUsd > 0, "途中で切れた返事にも払っている");
  }
});

test("api: 鍵は誤りの文にも、口の中身の表示にも出ない", async (t) => {
  const echo = `bad key ${KEY} ${"x".repeat(500)}`;
  for (const reply of [{ status: 401, body: apiError("authentication_error", echo) }, { status: 403, body: `proxy says ${KEY}` }, { body: `not json ${KEY}` }]) {
    const api = await fakeApi(t, [reply]);
    const p = api.provider();
    const r = await p.complete(ask);
    assert.ok(r.error && !r.error.includes(KEY) && !r.error.includes(KEY.slice(0, 16)), r.error);
    for (const shown of [inspect(p, { showHidden: true, depth: 5 }), JSON.stringify(p), p.name, JSON.stringify(r)]) assert.ok(!shown.includes("TESTKEY"), shown);
  }
  // 改行が混じった鍵は、Node の誤りの文に値が出る前に断る
  assert.throws(
    () => new AnthropicProvider({ apiKey: `${KEY}\nx`, model: "haiku", baseUrl: "http://127.0.0.1:1", timeoutMs: 1, maxTokens: 1, maxRetries: 0 }),
    (e: Error) => /使えない文字/.test(e.message) && !e.message.includes("TESTKEY"),
  );
  assert.equal(scrubbedEnv({ WORLDSIM_ANTHROPIC_API_KEY: KEY, HOME: "/h" }).WORLDSIM_ANTHROPIC_API_KEY, undefined);
});

test("api: 費用は単価の表から。10 万トークンを超える haiku は高い単価、1 時間のキャッシュと米国内の処理も数える", () => {
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
  near(apiCostUsd("claude-sonnet-5-6", { input_tokens: 1e6, output_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6 }), 2 + 10 + 2.5 + 0.1);
  near(apiCostUsd("claude-haiku-5-5", { input_tokens: 50_000, cache_read_input_tokens: 60_000, output_tokens: 1000 }), (50_000 * 0.5 + 60_000 * 0.05 + 1000 * 2.5) / 1e6);
  near(apiCostUsd("claude-sonnet-5-6", { cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 400 } }), (600 * 2.5 + 400 * 4) / 1e6);
  near(apiCostUsd("claude-haiku-4-5-20251001", { input_tokens: 1e6, inference_geo: "us" }), 1.1);
  assert.throws(() => apiCostUsd("claude-unknown-9", {}), /単価が分からない/);
  assert.equal(resolveModel("sonnet"), "claude-sonnet-5-6");
  assert.equal(resolveModel("claude-opus-5-5"), "claude-opus-5-5");
});

test("api: 考えの深さと考えない指定は、頼んだときだけ。考えを止められないモデルには送らない", () => {
  const body = (model: string) => buildRequestBody({ model, maxTokens: 10, effort: "low", thinking: "off" }, ask);
  assert.deepEqual(body("claude-haiku-5-5").thinking, { type: "disabled" });
  assert.deepEqual(body("claude-haiku-5-5").output_config, { effort: "low" });
  assert.equal(body("claude-sonnet-5-6").thinking, undefined);
  assert.deepEqual(actorTuning({ WORLDSIM_LLM_EFFORT: "low", WORLDSIM_LLM_THINKING: "off" }), { effort: "low", thinking: "off" });
  assert.throws(() => actorTuning({ WORLDSIM_LLM_EFFORT: "tiny" }), /WORLDSIM_LLM_EFFORT/);
});

test("口の選び方: 指定が無ければ、鍵があれば api・無ければ cli。名前と WORLDSIM_LLM で選べる", () => {
  assert.equal(resolveLlmKind(undefined, "isolated", { ANTHROPIC_API_KEY: "k" }), "api");
  assert.equal(resolveLlmKind("claude", "isolated", { WORLDSIM_ANTHROPIC_API_KEY: "k" }), "api");
  assert.equal(resolveLlmKind(undefined, "isolated", {}), "cli");
  assert.equal(resolveLlmKind(undefined, "inherit", { ANTHROPIC_API_KEY: "k" }), "cli");
  assert.equal(resolveLlmKind(undefined, "isolated", { ANTHROPIC_API_KEY: "k", WORLDSIM_LLM: "cli" }), "cli");
  assert.equal(resolveLlmKind("scripted", "isolated", { WORLDSIM_LLM: "cli" }), "scripted");
  assert.throws(() => resolveLlmKind("gpt", "isolated", {}), /api \/ cli \/ scripted/);
  assert.throws(() => resolveLlmKind("api", "inherit", { ANTHROPIC_API_KEY: "k" }), /cli だけ/);
});

test("createProvider: 環境変数の鍵と宛先で api の口ができる。鍵が無いのに api は作らない", async (t) => {
  const api = await fakeApi(t, [{ body: ok("via env") }]);
  const keep = { ...process.env };
  t.after(() => {
    process.env = keep;
  });
  process.env = { ...keep, WORLDSIM_ANTHROPIC_API_KEY: KEY, ANTHROPIC_API_KEY: "other", WORLDSIM_ANTHROPIC_BASE_URL: api.baseUrl, WORLDSIM_LLM: "" };
  const p = createProvider({ model: "sonnet", profile: "isolated" });
  assert.equal(p.name, "claude-api:claude-sonnet-5-6");
  assert.equal((await p.complete(ask)).text, "via env");
  assert.equal(api.seen[0].headers.authorization, `Bearer ${KEY}`, "WORLDSIM_ANTHROPIC_API_KEY を先に使う");
  assert.equal(createProvider({ kind: "scripted" }).name, "scripted");
  delete process.env.WORLDSIM_ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  assert.throws(() => createProvider({ kind: "api", model: "haiku", profile: "isolated" }), /鍵が無い/);
});

test("まとまりの費用の上限: 使った分を数え、達した後は呼ばない（評価役は投げる）", async () => {
  const inner = new ScriptedProvider({ a: ["x"] });
  const paid = { name: inner.name, complete: async (r: typeof ask) => ({ ...(await inner.complete(r)), costUsd: 0.6 }) };
  const budget = new CostBudget(1);
  const p = withBudget(paid, budget);
  assert.equal((await p.complete(ask)).text, "x");
  assert.equal((await p.complete(ask)).text, "x");
  assert.ok(budget.exceeded);
  const r = await p.complete(ask);
  assert.match(r.error!, /まとまりの費用の上限 \$1 に達した（使った額 \$1\.2000）/);
  assert.equal(inner.calls.length, 2);
  await assert.rejects(withBudget(paid, budget, { throws: true }).complete(ask), /まとまりの費用の上限/);
  assert.equal(withBudget(paid, undefined), paid);
  assert.throws(() => new CostBudget(Number("abc")), /0 以上の数/);
});

test("analyze の上限は、run のときの指定と使った額（summary.json）の続きから数える", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-budget-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [i, cost] of [0.25, 0.5].entries()) {
    const trial = path.join(dir, `trial-0${i + 1}`);
    fs.mkdirSync(trial);
    fs.writeFileSync(path.join(trial, "facts.jsonl"), "");
    fs.writeFileSync(path.join(trial, "run_meta.json"), JSON.stringify({ cost_usd: cost }));
  }
  assert.equal(runBudget(dir), undefined);
  assert.equal(runBudget(dir, 2)!.spentUsd, 0.75);
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ budget: { limit_usd: 1, spent_usd: 0.9 } }));
  const b = runBudget(dir)!;
  assert.deepEqual([b.limitUsd, b.spentUsd], [1, 0.9]);
  assert.equal(runBudget(dir, 3)!.limitUsd, 3);
});

test("構造化出力は指定した依頼だけに付け、考える量の設定を残す", () => {
  const opts = { model: "claude-sonnet-5-6", maxTokens: 128, effort: "low" as const };
  const schema = { type: "object", properties: {}, additionalProperties: false };
  assert.deepEqual(buildRequestBody(opts, ask).output_config, { effort: "low" });
  assert.deepEqual(buildRequestBody(opts, { ...ask, responseSchema: schema }).output_config,
    { effort: "low", format: { type: "json_schema", schema } });
});

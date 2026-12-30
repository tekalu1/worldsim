// 流している Run を途中で止める。記録は残り、起こした処理と AI の呼び出しは残らない。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { zeroUsage, type LlmProvider } from "../src/core/llm.ts";
import { MemoryEnvironment } from "../src/core/memory-env.ts";
import { runWorld } from "../src/core/run.ts";
import { MemoryStore } from "../src/core/store.ts";
import { office } from "../src/embed/office.ts";
import { exec } from "../src/infra/docker.ts";
import { AnthropicProvider } from "../src/llm/anthropic.ts";
import { ClaudeCliProvider } from "../src/llm/claude.ts";
import { parseScenario, parseWorld } from "../src/load.ts";
import { serveStudio } from "../src/studio.ts";
import { runTrials } from "../src/trials.ts";

const definition = office({ name: "desk", people: [{ id: "mori", name: "森", role: "受付", goal: "返事をする" }] });
const day = { name: "morning", start: "09:00", stop: { at: "09:30" }, events: [{ id: "e1", type: "external", at: "09:01", action: { kind: "mail", from: "guest@guest.example.test", to: ["mori@example.test"], subject: "質問", body: "開いていますか。" } }] };
const world = parseWorld(definition);
const scenario = parseScenario(day, world);

const tmp = (t: TestContext) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-stop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until<T>(read: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
  for (let i = 0; i < 300; i++) {
    const v = await read();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`待っても来ない: ${what}`);
}

/** 返事をしない Claude API。open は、つながったまま待っている呼び出しの数。 */
async function silentApi(t: TestContext) {
  const api = { url: "", open: 0, seen: 0 };
  const server = http.createServer((req, res) => {
    api.open++;
    api.seen++;
    req.resume();
    res.on("close", () => api.open--);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  api.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return api;
}

test("コマンドの中止は、下で動いている処理まで終わらせてから返る", async (t) => {
  const file = path.join(tmp(t), "pid");
  const inner = `require("fs").writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const outer = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(inner)}], { stdio: "inherit" }); setInterval(() => {}, 1000)`;
  const stop = new AbortController();
  const running = exec(process.execPath, ["-e", outer], { signal: stop.signal });
  const pid = Number(await until(() => fs.existsSync(file) && fs.readFileSync(file, "utf8"), "下の処理"));
  assert.ok(alive(pid));
  stop.abort();
  assert.notEqual((await running).code, 0);
  await until(() => !alive(pid), "下の処理の終わり");
});

test("api: 中止は、返事を待っている呼び出しを切り、送り直しの待ちも打ち切る", async (t) => {
  const api = await silentApi(t);
  const llm = (o = {}) => new AnthropicProvider({ apiKey: "test-key", model: "haiku", baseUrl: api.url, timeoutMs: 60_000, maxTokens: 10, maxRetries: 4, ...o });
  const stop = new AbortController();
  const waiting = llm().complete({ actorId: "a", system: "", prompt: "x", signal: stop.signal });
  await until(() => api.open, "呼び出し");
  stop.abort();
  assert.match((await waiting).error!, /中止/);
  await until(() => api.open === 0, "接続の終わり");

  const again = new AbortController();
  const sleeping = llm({ baseUrl: "http://127.0.0.1:1", sleep: () => (again.abort(), new Promise<void>(() => {})) }).complete({ actorId: "a", system: "", prompt: "x", signal: again.signal });
  assert.match((await sleeping).error!, /中止/);
});

test("claude: 止めた処理がまだ使っている一時フォルダーも、待って消す", async (t) => {
  const llm = new ClaudeCliProvider();
  const { cwd } = llm as unknown as { cwd: string };
  const holder = spawn(process.execPath, ["-e", "console.log(1); setTimeout(() => {}, 1000)"], { cwd, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => holder.kill());
  await once(holder.stdout, "data");
  llm.dispose();
  assert.equal(fs.existsSync(cwd), false);
});

test("立ち上げの途中で中止されたら、誤りにせず、片付けて記録を残す", async () => {
  const stop = new AbortController();
  let cleaned = 0;
  class SlowStart extends MemoryEnvironment {
    override async start() {
      stop.abort();
      stop.signal.throwIfAborted();
    }
    override async stop() {
      cleaned++;
    }
  }
  const store = new MemoryStore();
  const llm: LlmProvider = { name: "fake", complete: async () => assert.fail("AI を呼んだ") };
  const r = await runWorld({ world, scenario, env: new SlowStart(world), store, llm, runId: "r", signal: stop.signal });
  assert.equal(r.stop_reason, "aborted");
  assert.equal(cleaned, 1);
  assert.deepEqual(r.facts.map((f) => f.type), ["run_started", "run_finished"]);
  assert.equal(JSON.parse(store.readText("run_meta.json")!).stop_reason, "aborted");
});

test("試行の途中で止めたら、残りの試行は始めず、summary.json に stopped が付く", async (t) => {
  const out = tmp(t);
  const stop = new AbortController();
  const provider: LlmProvider = { name: "fake", complete: async () => (stop.abort(), { text: "", usage: zeroUsage(), costUsd: 0, wallMs: 0, error: "中止された" }) };
  const run = (name: string) => runTrials({ world, baseDir: out, scenario, outDir: path.join(out, name), runs: 3, concurrency: 1, provider, signal: stop.signal, log: () => {} });
  const s = await run("mid");
  assert.equal(s.stopped, true);
  assert.deepEqual(s.trials.map((x) => [x.trial, x.stop_reason, x.status, x.completed]), [[1, "aborted", "ok", false]]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, "mid", "summary.json"), "utf8")).stopped, true);
  assert.doesNotMatch(fs.readFileSync(path.join(out, "mid", "trial-01", "facts.jsonl"), "utf8"), /llm_retry/, "中止は AI の失敗ではない");
  await assert.rejects(runTrials({ world, baseDir: out, scenario, outDir: path.join(out, "mid"), runs: 1, append: true, provider, log: () => {} }), /止めた Run には足せない/);
  assert.ok(fs.existsSync(path.join(out, "mid", "trial-01", "facts.jsonl")));
  // 始める前に中止されていても、Run として開ける記録が 1 本残る
  assert.deepEqual((await run("before")).trials.map((x) => x.stop_reason), ["aborted"]);
});

test("Studio: 止めると、処理と AI の呼び出しが終わり、そこまでの Run が開ける。すぐ次を流せる", async (t) => {
  const root = tmp(t);
  const api = await silentApi(t);
  for (const [dir, name, body] of [["worlds", "desk", definition], ["scenarios", "morning", day]] as const) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, `${name}.yaml`), JSON.stringify(body));
  }
  const env = { WORLDSIM_LLM: "api", WORLDSIM_ANTHROPIC_API_KEY: "test-key", WORLDSIM_ANTHROPIC_BASE_URL: api.url };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });

  for (const stopTimeoutMs of [undefined, 1]) {
    const srv = await serveStudio({ port: 0, root, token: "t", stopTimeoutMs });
    const call = async (p: string, body?: unknown) => {
      const r = await fetch(`${srv.origin}/api${p}`, { headers: { "x-studio-token": "t" }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: (await r.json()) as any };
    };
    try {
      const seen = api.seen;
      const job = (await call("/run", { world: "desk", scenario: "morning", n: 2, llm: "claude" })).body;
      await until(() => api.seen > seen, "AI の呼び出し");
      assert.equal((await call("/run", { world: "desk", scenario: "morning", llm: "claude" })).status, 409);
      const live = (await call("/index")).body.runs.find((r: any) => r.id === job.run_id);
      assert.deepEqual([live.running, live.stopped, live.world, live.scenario], [true, false, "desk", "morning"]);
      const asked = await call(`/job/${job.id}/stop`, {});
      assert.deepEqual([asked.status, asked.body.stopping], [202, true]);
      assert.equal((await call(`/job/${job.id}/stop`, {})).status, 202, "2 度押しても同じ");
      const done = await until(async () => ((j) => j.status !== "running" && j)((await call(`/job/${job.id}`)).body), "終わり");
      assert.equal(done.status, "stopped", done.log_tail.join("\n"));
      await until(() => api.open === 0, "呼び出しの終わり");
      const entry = (await call("/index")).body.runs.find((r: any) => r.id === job.run_id);
      assert.deepEqual([entry.stopped, entry.running, entry.world, entry.scenario, entry.n, entry.wall_ms], [true, false, "desk", "morning", 2, null]);
      const trial = (await call(`/run/${job.run_id}/trial/1`)).body;
      assert.match(trial.facts, /"run_started"/);
      if (!stopTimeoutMs) assert.equal(trial.run_meta.stop_reason, "aborted");
      assert.equal((await call(`/job/${job.id}/stop`, {})).body.status, "stopped", "終わった後に押しても変わらない");
    } finally {
      await srv.close();
    }
  }
});

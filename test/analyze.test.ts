import assert from "node:assert/strict";
import { fsStore } from "../src/store-fs.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { analyzeDir, computeMetrics, renderDigest, type RunMeta } from "../src/analyze.ts";
import { RunLog, type ActorStepRecord, type FactBase } from "../src/core/records.ts";

const meta = (over: Partial<RunMeta> = {}): RunMeta => ({
  run_id: "r1",
  world: "w",
  scenario: "s",
  stop_reason: "stop_time",
  virtual_start_ms: 9 * 3600_000,
  virtual_end_ms: 10 * 3600_000,
  wall_start_iso: "2026-01-01T00:00:00Z",
  wall_ms: 100_000,
  llm_provider: "test",
  llm_calls: 4,
  llm_wall_ms: 60_000,
  cost_usd: 0.004,
  limits: {},
  app_commit: "0123456789abcdef",
  record_version: 2,
  goals: [],
  infra: { up_to_ready_ms: 3000 },
  ...over,
});

const llm = (wall_ms: number, cost_usd: number) => ({ wall_ms, input_tokens: 3, output_tokens: 30, cache_creation_tokens: 100, cache_read_tokens: 1000, cost_usd });
const step = (n: number, actor: string, action: unknown, over: Partial<ActorStepRecord> = {}): ActorStepRecord =>
  ({ step: n, t: 9 * 3600_000 + n * 1000, w: "", actor, observation_excerpt: "", thought: "", action, result: "ok", llm: llm(1000, 0.001), ...over }) as ActorStepRecord;
const fact = (type: string, over: Record<string, unknown> = {}): FactBase => ({ t: 9 * 3600_000, tc: "09:00:00", w: "", type, ...over }) as FactBase;

test("computeMetrics: ブラウザー操作の成功率・actor_blocked・トークン・LLM の待ち割合", () => {
  const steps = [
    step(1, "tanaka", { type: "goto" }),
    step(2, "tanaka", { type: "click" }),
    step(3, "tanaka", { type: "click" }, { blocked: "bad_ref" }),
    step(4, "sato", null, { blocked: "llm_parse", llm: llm(2000, 0.002) }),
  ];
  const facts = [
    fact("action_result", { kind: "browser", ok: true, rtt: 100 }),
    fact("action_result", { kind: "browser", ok: false, error_code: "ELEMENT_TIMEOUT", rtt: 300 }),
    fact("action_result", { kind: "mail", ok: true }),
    fact("http_error", { status: 404, method: "GET", url: "http://pleiad:7420/api/x?y=1" }),
    fact("http_error", { status: 404, method: "GET", url: "http://pleiad:7420/api/x?y=2" }),
    fact("llm_retry"),
    fact("same_screen_dwell", { count: 5 }),
    fact("same_screen_dwell", { count: 8 }),
    fact("mail_sent"),
    fact("file_created"),
    fact("ref_recovered", { ref: "e9", role: "button", name: "ログイン", matches: 1, nth: 0 }),
    fact("ref_recovered", { ref: "e9", role: "button", name: "ログイン", matches: 1, nth: 0 }),
    fact("ref_gone", { ref: "e12", role: "button", name: "会話を始める" }),
  ];
  const m = computeMetrics(facts, steps, meta());
  assert.deepEqual(m.driver_signals, { ref_recovered: 2, ref_gone: 1 });
  assert.equal(m.browser_ops.total, 2);
  assert.equal(m.browser_ops.success_rate, 0.5);
  assert.deepEqual(m.browser_ops.failed_by_code, { ELEMENT_TIMEOUT: 1 });
  assert.equal(m.browser_ops.avg_rtt_ms, 200);
  assert.equal(m.actor_blocked.count, 2);
  assert.equal(m.actor_blocked.rate, 0.5);
  assert.deepEqual(m.actor_blocked.by_reason, { bad_ref: 1, llm_parse: 1 });
  assert.equal(m.steps.by_action["(決められなかった)"], 1);
  assert.equal(m.steps.per_actor.sato.blocked, 1);
  assert.equal(m.llm.input_tokens, 12);
  assert.equal(m.llm.cache_read_tokens, 4000);
  assert.equal(m.llm.retries, 1);
  assert.equal(m.wall.llm_share, 0.6);
  assert.equal(m.wall.non_llm_ms, 40_000);
  assert.equal(m.app_signals.http_error, 2);
  assert.deepEqual(m.app_signals.http_error_by_key, { "404 GET pleiad:7420/api/x": 2 });
  assert.equal(m.friction_signals.same_screen_dwell_max, 8);
  assert.equal(m.mails.sent, 1);
  assert.equal(m.files.created, 1);
  assert.equal(m.virtual.elapsed_min, 60);
  assert.equal(m.virtual.start, "09:00:00");
});

test("computeMetrics: 何も無い Run でも壊れない（率は null）", () => {
  const m = computeMetrics([], [], meta({ llm_calls: 0, llm_wall_ms: 0, wall_ms: 0 }));
  assert.equal(m.browser_ops.success_rate, null);
  assert.equal(m.actor_blocked.rate, null);
  assert.equal(m.wall.llm_share, 0);
  assert.equal(m.friction_signals.same_screen_dwell_max, 0);
});

test("computeMetrics: デスクトップ（GUI）操作は browser_ops と別に、手の種類ごとに数える。無ければ total 0", () => {
  const facts = [
    fact("action_result", { kind: "desktop", action: "gui_open", ok: true, rtt: 4000 }),
    fact("action_result", { kind: "desktop", action: "gui_click", ok: true, rtt: 200 }),
    fact("action_result", { kind: "desktop", action: "gui_click", ok: false, error_code: "GUI_ERROR", rtt: 600 }),
    fact("action_result", { kind: "browser", ok: true, rtt: 100 }),
  ];
  const m = computeMetrics(facts, [], meta());
  assert.equal(m.browser_ops.total, 1);
  assert.equal(m.desktop_ops.total, 3);
  assert.equal(m.desktop_ops.ok, 2);
  assert.equal(m.desktop_ops.success_rate, 0.667);
  assert.deepEqual(m.desktop_ops.failed_by_code, { GUI_ERROR: 1 });
  assert.equal(m.desktop_ops.avg_rtt_ms, 1600);
  assert.deepEqual(m.desktop_ops.by_action, { gui_open: { total: 1, ok: 1 }, gui_click: { total: 2, ok: 1 } });
  assert.match(renderDigest(facts, [], m), /デスクトップ（GUI）操作の成功率: 67%（2\/3）\/ gui_open 1\/1, gui_click 1\/2/);
  const none = computeMetrics([], [], meta());
  assert.equal(none.desktop_ops.total, 0);
  assert.equal(none.desktop_ops.success_rate, null);
  assert.ok(!/デスクトップ（GUI）操作/.test(renderDigest([], [], none)));
});

test("renderDigest: 摩擦の候補に、その手の Actor の考えと画面を並べる。actor_blocked は別の節", () => {
  const steps = [
    step(1, "tanaka", { type: "click", ref: "e3" }, { thought: "送信ボタンを押したのに何も起きない。なぜだろう", screenshot: "screenshots/001-tanaka.jpg" }),
    step(2, "tanaka", null, { blocked: "llm_error", result: "claude が空の出力" }),
  ];
  const facts = [
    fact("http_error", { actor: "tanaka", step: 1, status: 500, method: "POST", url: "http://pleiad:7420/api/send" }),
    fact("same_screen_dwell", { actor: "tanaka", step: 1, count: 5, first_step: 1, title: "Pleiad" }),
  ];
  const md = renderDigest(facts, steps, computeMetrics(facts, steps, meta()));
  assert.match(md, /HTTP 500 POST pleiad:7420\/api\/send/);
  assert.match(md, /同じ画面に 5 手居続けた/);
  assert.match(md, /送信ボタンを押したのに何も起きない/);
  assert.match(md, /screenshots\/001-tanaka\.jpg/);
  const [head, blocked] = md.split("## Driver / LLM 側の詰まり");
  const candidates = head.slice(head.indexOf("## 摩擦の候補"));
  assert.ok(!/llm_error/.test(candidates), "actor_blocked が摩擦の候補に混ざっている");
  assert.match(blocked, /llm_error/);
});

test("renderDigest: 拾えるものが無い Run", () => {
  const md = renderDigest([], [], computeMetrics([], [], meta()));
  assert.match(md, /拾えたものはありませんでした/);
});

test("RunLog と analyzeDir: facts / actors を書き、そこから metrics.json と digest.md を作り直せる", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-test-"));
  try {
    const log = new RunLog(fsStore(dir));
    log.fact(9 * 3600_000, "action_result", { kind: "browser", ok: true, rtt: 50 });
    log.step({ step: 1, t: 9 * 3600_000, actor: "tanaka", observation_excerpt: "", thought: "t", action: { type: "look" }, result: "ok", llm: llm(10, 0.001) });
    fs.writeFileSync(path.join(dir, "run_meta.json"), JSON.stringify(meta()));
    assert.equal(fs.readFileSync(path.join(dir, "facts.jsonl"), "utf8").trim().split("\n").length, 1);
    const m = analyzeDir(dir);
    assert.equal(m.steps.total, 1);
    assert.equal(m.browser_ops.success_rate, 1);
    assert.ok(fs.existsSync(path.join(dir, "metrics.json")) && fs.existsSync(path.join(dir, "digest.md")));
    assert.ok(fs.existsSync(path.join(dir, "screenshots")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Phase 1 の部品（Judge・まとまり・spec の選び方と結果の読み方・集計・比較・並列の数・AI の代役の差し替え・伏せ字）の試験。
// LLM と Docker は使わない（LLM は決まった答えを返す偽物）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { countRereads, countRetries } from "../src/analyze.ts";
import { CompareError, compareMetrics, compareRuns, diffFrictions, matchClusters } from "../src/compare.ts";
import { clusterFindings, judgeTrial, type Cluster, type RunJudgement, type TrialJudgement } from "../src/judge.ts";
import type { LlmProvider, LlmRequest } from "../src/llm/types.ts";
import { maskSecrets, type ActorStepRecord } from "../src/core/records.ts";
import { median, type RunAggregate } from "../src/run-analysis.ts";
import { parsePwJson, pickClusters } from "../src/specs.ts";
import { AiStandInSchema, applyStandIn, relaySystem, RELAY_FILE, SETUP_FILE, standInSlots } from "../src/standin.ts";
import { autoConcurrency } from "../src/trials.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-p1-"));

/** 決まった答えを順に返す偽の LLM。受け取った依頼も残す。 */
function fakeLlm(...answers: string[]): LlmProvider & { calls: LlmRequest[] } {
  const calls: LlmRequest[] = [];
  return {
    name: "fake",
    calls,
    async complete(req) {
      calls.push(req);
      const text = answers[Math.min(calls.length - 1, answers.length - 1)] ?? "";
      return { text, usage: { inputTokens: 10, outputTokens: 5, cacheCreationTokens: 0, cacheReadTokens: 0 }, costUsd: 0.01, wallMs: 5 };
    },
  };
}

const step = (n: number, actor: string, action: unknown, over: Partial<ActorStepRecord> = {}): ActorStepRecord =>
  ({ step: n, t: n * 1000, w: "", tc: `09:0${n}:00`, actor, observation_excerpt: "", thought: "考え", action, result: "ok", llm: {}, ...over }) as unknown as ActorStepRecord;

function trialDir(): string {
  const d = tmp();
  const facts = [
    { id: "f0001", t: 0, w: "", tc: "09:00:00", type: "run_started" },
    { id: "f0002", t: 1000, w: "", tc: "09:01:00", type: "http_error", status: 500, url: "http://pleiad/api" },
    { id: "f0003", t: 2000, w: "", tc: "09:02:00", type: "action_result", actor: "tanaka", step: 2, ok: false, error_code: "TIMEOUT" },
  ];
  fs.writeFileSync(path.join(d, "facts.jsonl"), facts.map((f) => JSON.stringify(f)).join("\n") + "\n");
  const steps = [step(1, "tanaka", { type: "read_mail", id: "m1" }), step(2, "tanaka", { type: "click", ref: "e3" }, { screenshot: "screenshots/002-tanaka.jpg" })];
  fs.writeFileSync(path.join(d, "actors.jsonl"), steps.map((s) => JSON.stringify(s)).join("\n") + "\n");
  fs.mkdirSync(path.join(d, "screenshots"));
  fs.writeFileSync(path.join(d, "screenshots", "002-tanaka.jpg"), "x");
  fs.writeFileSync(path.join(d, "run_meta.json"), JSON.stringify({ trial: 1, stop_reason: "stop_time" }));
  return d;
}

const finding = (over: Record<string, unknown> = {}) => ({
  title: "送信ボタンが反応しない",
  signature: "会話画面で送信→500",
  cause: "system_error",
  severity: "high",
  actor: "tanaka",
  steps: [2, 99],
  evidence: { facts: ["f0002"], screenshots: ["screenshots/none.jpg"] },
  observed: "500 が返った",
  ...over,
});

test("judgeTrial: 記録に無い事実の id だけを根拠にした判定は採らない。画面の写真と時刻は手から補う", async () => {
  const d = trialDir();
  const llm = fakeLlm(JSON.stringify({ findings: [finding(), finding({ title: "主観だけ", evidence: { facts: ["f9999"] } }), { title: "形が違う" }] }));
  const j = await judgeTrial(d, llm);
  assert.equal(j.findings.length, 1);
  assert.equal(j.rejected.length, 2);
  assert.match(j.rejected.map((r) => r.reason).join("\n"), /f9999/);
  const f = j.findings[0];
  assert.deepEqual(f.evidence.facts, ["f0002"]);
  assert.deepEqual(f.steps, [2], "記録に無い手の番号は落とす");
  assert.deepEqual(f.evidence.screenshots, ["screenshots/002-tanaka.jpg"], "無い写真は落とし、挙げた手の写真を足す");
  assert.equal(f.evidence.time, "09:02:00");
  assert.ok(fs.existsSync(path.join(d, "judge.json")));
  // Judge には事実の id 付きの記録を渡し、考えは主観として分けて渡す
  assert.match(llm.calls[0].prompt, /事実 f0002 http_error/);
  assert.match(llm.calls[0].prompt, /考え（主観）/);
});

test("judgeTrial: JSON で答えなければ 1 回だけ言い直させる", async () => {
  const d = trialDir();
  const llm = fakeLlm("ごめんなさい", JSON.stringify({ findings: [] }));
  const j = await judgeTrial(d, llm);
  assert.equal(llm.calls.length, 2);
  assert.equal(j.findings.length, 0);
  assert.equal(j.llm.calls, 2);
  assert.equal(j.llm.error, undefined);
});

const tj = (trial: number, findings: { signature: string; cause?: string; severity?: string }[]): TrialJudgement =>
  ({
    trial,
    dir: "",
    model: "m",
    rejected: [],
    llm: { calls: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0, wall_ms: 0 },
    findings: findings.map((f) => ({ ...finding(), cause: f.cause ?? "app_ux", severity: f.severity ?? "low", signature: f.signature, title: f.signature })),
  }) as unknown as TrialJudgement;

test("clusterFindings: LLM が無ければ signature の一致でまとめ、k/N は回の数で数える", async () => {
  const cs = await clusterFindings([tj(1, [{ signature: "A" }, { signature: "A" }, { signature: "B" }]), tj(2, [{ signature: "A", severity: "high" }]), tj(3, [])], 3, null);
  const a = cs.find((c) => c.title === "A")!;
  assert.equal(a.k, 2, "同じ回の 2 件は 1 回と数える");
  assert.equal(a.n, 3);
  assert.equal(a.rate, 0.667);
  assert.equal(a.severity, "high", "まとまりの重さは一番重いもの");
  assert.equal(cs[0].id, "c1");
  assert.equal(cs[0].title, "A", "再現率の高い順");
});

test("clusterFindings: LLM の答えに無い id は捨て、漏れた摩擦は 1 件ずつのまとまりにする", async () => {
  const llm = fakeLlm(JSON.stringify({ clusters: [{ title: "まとめ", members: ["t1-0", "t2-0", "t9-9"] }] }));
  const cs = await clusterFindings([tj(1, [{ signature: "x" }, { signature: "y" }]), tj(2, [{ signature: "x2" }])], 2, llm);
  assert.equal(cs.length, 2);
  assert.deepEqual(cs[0].trials, [1, 2]);
  assert.equal(cs[1].title, "y");
  assert.equal(cs[1].k, 1);
});

const cl = (id: string, k: number, n: number, cause: Cluster["cause"] = "app_ux", title = id): Cluster => ({ id, title, cause, severity: "medium", members: [], trials: [], k, n, rate: Math.round((k / n) * 1000) / 1000 });

test("pickClusters: agent_blocked と再現の少ないものは spec にしない。app_ux は人に再現すると確かめたものだけ。N=3 なら k≥2", () => {
  const human = { visual_check: { result: "human_reproducible" } };
  const notHuman = { visual_check: { result: "designed_behavior" } };
  const c = (id: string, k: number, cause: Cluster["cause"], memberIndex = 0): Cluster => ({ ...cl(id, k, 3, cause), members: [{ trial: 1, index: memberIndex }] });
  const j = { n: 3, clusters: [c("c1", 3, "app_ux"), c("c2", 3, "simulation_artifact"), c("c3", 1, "app_ux"), c("c4", 2, "system_error"), c("c5", 3, "app_ux", 1)], trials: [{ trial: 1, findings: [human, notHuman] }] } as unknown as RunJudgement;
  const r = pickClusters(j);
  assert.equal(r.minK, 2);
  assert.deepEqual(r.picked.map((c) => c.id), ["c1", "c4"]);
  assert.deepEqual(r.skipped.map((c) => c.cluster), ["c2", "c3", "c5"]);
  assert.match(r.skipped.find((x) => x.cluster === "c5")!.reason, /画面を見る人/);
  assert.deepEqual(pickClusters(j, 1, 1).picked.map((c) => c.id), ["c1"]);
  assert.equal(pickClusters({ n: 1, clusters: [] } as unknown as RunJudgement).minK, 1);
});

test("parsePwJson: 入れ子の suite から最後の結果を取り、色の符号とトークンを消す", () => {
  const d = tmp();
  const f = path.join(d, "r.json");
  fs.writeFileSync(f, JSON.stringify({ suites: [{ suites: [{ specs: [{ tests: [{ results: [{ status: "failed", duration: 1200, errors: [{ message: "\u001b[31mexpect failed\u001b[39m http://p/?token=abcdef123" }] }] }] }] }] }] }));
  const r = parsePwJson(f);
  assert.equal(r.status, "failed");
  assert.equal(r.duration_ms, 1200);
  assert.equal(r.error, "expect failed http://p/?token=***");
  assert.equal(parsePwJson(path.join(d, "none.json"), "boom").status, "error");
});

test("maskSecrets: URL のトークンと Bearer を伏せる", () => {
  assert.equal(maskSecrets("http://x/?a=1&token=Zz9_-.~%41"), "http://x/?a=1&token=***");
  assert.equal(maskSecrets("Authorization: Bearer abcdefgh12345"), "Authorization: Bearer ***");
  assert.equal(maskSecrets("tokenize=1"), "tokenize=1");
});

test("median: 奇数・偶数・空", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
});

test("diffFrictions: 組になったものは継続（再現率の差）、A だけは解消、B だけは新規", () => {
  const a = [cl("c1", 3, 3), cl("c2", 1, 3)];
  const b = [cl("c1", 1, 3), cl("c2", 2, 3)];
  const d = diffFrictions(a, b, [["c1", "c2"]]);
  assert.deepEqual(d.map((x) => x.status), ["continuing", "resolved", "new"]);
  assert.equal(d[0].rate_change, -0.333);
  assert.equal(d[1].a?.id, "c2");
  assert.equal(d[2].b?.id, "c1");
});

test("matchClusters: AI には全件を渡す。AI を使わないときは原因の鍵か題の一致で一覧を作る", async () => {
  const a = [cl("c1", 1, 3, "app_ux", "X"), cl("c2", 1, 3, "app_ux", "Y2")];
  const b = [cl("c1", 1, 3, "app_ux", "Y1"), cl("c2", 1, 3, "app_ux", "Z")];
  const r = await matchClusters(a, b, fakeLlm(JSON.stringify({ pairs: [["a:c1", "b:c2"], ["a:c2", "b:c2"], ["a:c9", "b:c1"]] })));
  assert.deepEqual(r.pairs, [["c1", "c2"]]);
  assert.equal(r.method, "llm");
  assert.equal(r.decisions[0].by, "llm");

  const ka = [{ ...cl("c1", 1, 3, "app_ux", "ようこそダイアログで入力欄を遮る"), cause_key: { key: "simulation_artifact|pleiad.onboarding_dialog|background_controls|modal_blocks_input", cause: "simulation_artifact" as const, subject: "pleiad.onboarding_dialog", element: "background_controls", mechanism: "modal_blocks_input", basis: "rules" as const }, cause_keys: ["simulation_artifact|pleiad.onboarding_dialog|background_controls|modal_blocks_input"] }];
  const kb = [{ ...cl("c9", 1, 3, "simulation_artifact", "ようこそ画面でメッセージ入力を使えない"), cause_key: { key: "simulation_artifact|pleiad.onboarding_dialog|background_controls|modal_blocks_input", cause: "simulation_artifact" as const, subject: "pleiad.onboarding_dialog", element: "background_controls", mechanism: "modal_blocks_input", basis: "rules" as const }, cause_keys: ["simulation_artifact|pleiad.onboarding_dialog|background_controls|modal_blocks_input"] }];
  const d = await matchClusters(ka, kb, null);
  assert.deepEqual(d.pairs, [["c1", "c9"]], "題名が違っても cause key が同じなら同じ摩擦");
  assert.equal(d.method, "cause");
  assert.equal(d.decisions[0].by, "rule");

  const t = await matchClusters([cl("c2", 1, 3, "app_ux", "Y")], [cl("c1", 1, 3, "app_ux", "Y")], null, "title");
  assert.equal(t.method, "title");
  assert.deepEqual(t.pairs, [["c2", "c1"]]);
});

test("compareMetrics: 小さいほど良い数は B が小さければ b、完了率は大きい方が良い", () => {
  const agg = (over: Partial<RunAggregate>) => ({ completion_rate: 0.5, completion_min_median: 80, app_error_rate: 0.1, outside_target_rate: 0, retries_total: 4, ...over }) as RunAggregate;
  const m = Object.fromEntries(compareMetrics(agg({}), agg({ completion_rate: 1, completion_min_median: 60, app_error_rate: 0.2 })).map((x) => [x.name, x]));
  assert.equal(m.completion_rate.better, "b");
  assert.equal(m.completion_min_median.better, "b");
  assert.equal(m.completion_min_median.delta, -20);
  assert.equal(m.app_error_rate.better, "a");
  assert.equal(m.outside_target_rate.better, "same");
});

test("compareRuns: 同じ Run どうし・1 試行のフォルダーは比べない", async () => {
  const d = tmp();
  await assert.rejects(compareRuns(d, d + path.sep, { llm: null }), CompareError);
  const t = trialDir();
  await assert.rejects(compareRuns(t, d, { llm: null }), /1 試行のフォルダー/);
});

test("autoConcurrency: 空きメモリから余白を引いて 1 試行の量で割る。試行数と 6 で頭打ち", () => {
  assert.equal(autoConcurrency(3, 20000, 1500).n, 3);
  assert.equal(autoConcurrency(10, 100000, 1500).n, 6);
  assert.equal(autoConcurrency(3, 8000, 1500).n, 1);
  assert.equal(autoConcurrency(3, 1000, 1500).n, 1, "足りなくても 1 は走らせる");
});

test("countRetries と countRereads: wait は数えない。書いた後の読み直しは数えない", () => {
  const s = [
    step(1, "a", { type: "read_file", path: "/x" }),
    step(2, "a", { type: "read_file", path: "/x" }),
    step(3, "a", { type: "wait", minutes: 1 }),
    step(4, "a", { type: "wait", minutes: 1 }),
    step(5, "a", { type: "write_file", path: "/x", content: "" }),
    step(6, "a", { type: "read_file", path: "/x" }),
    step(7, "b", { type: "read_file", path: "/x" }),
  ];
  assert.equal(countRetries(s), 1);
  const r = countRereads(s);
  assert.equal(r.read_file, 1);
  assert.equal(r.total, 1);
});

/** fake.mjs と agents.mjs の形だけを持つ写し（CRLF）を作る。 */
function standInCopy(files: Record<string, string>): string {
  const d = tmp();
  fs.mkdirSync(path.join(d, "core", "backends"), { recursive: true });
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(d, "core", "backends", f), text.replace(/\r?\n/g, "\r\n") + "\r\n");
  return d;
}
const standIn = () => AiStandInSchema.parse({ label: "社内 AI", description: "社内の AI アシスタント", account: "it-admin" });

test("代役にも依頼が届いた時の曜日と時刻を渡す（日をまたぐ場合）", () => {
  assert.match(relaySystem(standIn(), null, "2026-12-31", 90_000_000), /2027 年 1 月 1 日（金）01:00/);
});

test("applyStandIn: CRLF の写しにも当て、当て所が無ければ止める。中継と設定のファイルを置く", () => {
  const si = standIn();
  // いちばん新しい形（どの所も最初の候補）
  const byFile = new Map<string, string[]>();
  const patches = standInSlots(si).flatMap((s) => s.variants[0].patches);
  for (const p of patches) for (let i = 0; i < p.count; i++) byFile.set(p.file, [...(byFile.get(p.file) ?? []), p.find]);
  const d = standInCopy(Object.fromEntries([...byFile].map(([f, finds]) => [path.basename(f), finds.join("\n// --\n")])));
  const applied = applyStandIn(d, si);
  assert.equal(applied.length, patches.length);
  const fake = fs.readFileSync(path.join(d, "core/backends/fake.mjs"), "utf8");
  assert.match(fake, /label: "社内 AI",/);
  assert.match(fake, /out\.text = await __worldsimReply\(/);
  assert.ok(!fake.includes("Fake (test)"));
  assert.ok(fs.existsSync(path.join(d, RELAY_FILE)) && fs.existsSync(path.join(d, SETUP_FILE)));
  // もう当てた写しには当て所が無いので止まる（Pleiad の版が変わったときに気づける）
  assert.throws(() => applyStandIn(d, si), /差し替えが当たらない/);
});

const OLD_FAKE = `label: "Fake (test)",
description: "テスト用のダミー。LLM は呼ばない",
return { loggedIn: true, detail: "テスト用のダミー" };
auth.account = "tester";
"": { label: "既定に従う", note: "テスト用の既定" },
      } else {
        out.text = text.startsWith("echo:") ? text.slice(5).trim() : text;
        await say(emit, out.text, out.uuid);
      }`;

test("applyStandIn: 古い版の形にも当てる（返事はオウム返しの所、短い名前はファイルがあれば）", () => {
  const si = standIn();
  // エージェントの一覧のファイルが無い版
  const oldest = standInCopy({ "fake.mjs": OLD_FAKE });
  applyStandIn(oldest, si);
  const fake = fs.readFileSync(path.join(oldest, "core/backends/fake.mjs"), "utf8");
  assert.match(fake, /out\.text = await __worldsimReply\(\{ text, sessionId: id, cwd, model, history: s\.messages \}\);/);
  assert.match(fake, /detail: "社内の AI アシスタント"/);
  // 一覧はあるが、bundledPackage の無い版
  const old = standInCopy({ "fake.mjs": OLD_FAKE, "agents.mjs": "  fake: {\n    module: './fake.mjs',\n    shortLabel: null," });
  applyStandIn(old, si);
  assert.match(fs.readFileSync(path.join(old, "core/backends/agents.mjs"), "utf8"), /shortLabel: "社内 AI",/);
  // 一覧があるのに知らない形なら止める
  const moved = standInCopy({ "fake.mjs": OLD_FAKE, "agents.mjs": "export const AGENTS = {};" });
  assert.throws(() => applyStandIn(moved, si), /差し替えが当たらない（短い名前）/);
  // 新しい形（審査モードの分岐がある）の当て所が変わったときは、古い形では当てずに止める
  const changed = standInCopy({ "fake.mjs": `${OLD_FAKE}\nconst plain = isReviewMode();` });
  assert.throws(() => applyStandIn(changed, si), /差し替えが当たらない（返事の出どころ）/);
});

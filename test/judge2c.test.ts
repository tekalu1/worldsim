// Phase 2c の Judge: 記録の取り出し・重さの数字・確かめる段・仕事の流れを見る目・同じまとまりの cause をそろえる。
// LLM は使わない（決まった答えを返す偽物）。
import { defaultParts } from "../src/parts/index.ts";
import { fsStore } from "../src/store-fs.ts";
import { collectScreens, screenDifference, screenFinding } from "../src/core/screen-review.ts";
import { SCREEN_CHANGE_LIMIT } from "../src/core/judge.ts";
import { recheckTrial } from "../src/core/recheck.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  alignClusterCauses,
  buildRows,
  buildWorkTimeline,
  checkAppUxVisually,
  clusterFindings,
  decideSeverity,
  describeEnd,
  describeTarget,
  judgeTrial,
  mergeByHandoff,
  renderTimeline,
  verifyFindings,
  type Cluster,
  type Finding,
  type TrialJudgement,
} from "../src/judge.ts";
import type { LlmProvider, LlmRequest } from "../src/llm/types.ts";
import type { TrialRecord } from "../src/core/issue-finds.ts";
import type { ActorStepRecord, FactBase } from "../src/core/records.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-j2c-"));

/** actorId（judge / judge-work / judge-verify / judge-cluster）ごとに決まった答えを順に返す偽の LLM。答えが尽きたら最後を繰り返す。依頼も残す。 */
class ScriptedProvider implements LlmProvider {
  name = "scripted";
  calls: LlmRequest[] = [];
  private used = new Map<string, number>();
  constructor(private answers: Record<string, unknown[]>) {}
  async complete(req: LlmRequest) {
    this.calls.push(req);
    const list = this.answers[req.actorId] ?? [];
    const n = this.used.get(req.actorId) ?? 0;
    this.used.set(req.actorId, n + 1);
    const a = list[Math.min(n, list.length - 1)];
    const text = typeof a === "string" ? a : JSON.stringify(a ?? {});
    return { text, usage: { inputTokens: 10, outputTokens: 5, cacheCreationTokens: 0, cacheReadTokens: 0 }, costUsd: 0.01, wallMs: 5 };
  }
}
const MIN = 60_000;
const clock = (t: number) => `09:${String(Math.floor(t / MIN)).padStart(2, "0")}:00`;

const st = (n: number, actor: string, type: string, extra: Record<string, unknown> = {}, over: Partial<ActorStepRecord> = {}): ActorStepRecord =>
  ({ step: n, t: n * MIN, w: "", tc: clock(n * MIN), actor, observation_excerpt: "", thought: "次へ進む", action: { type, ...extra }, result: "ok", llm: {}, ...over }) as unknown as ActorStepRecord;
const fact = (id: string, t: number, type: string, extra: Record<string, unknown> = {}): FactBase => ({ id, t, w: "", tc: clock(t), type, ...extra }) as unknown as FactBase;

const usage = () => ({ calls: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0, wall_ms: 0 });
const baseFinding = (over: Partial<Finding> = {}): Finding =>
  ({ title: "t", signature: "s", cause: "app_ux", severity: "low", effect: "detour", actor: "tanaka", steps: [], evidence: { facts: ["f0002"], screenshots: [] }, observed: "", actor_view: "", impact: "", ...over }) as Finding;

// ---------- 記録 ----------

/** 40 手の記録。手 20 で操作が失敗し、そこに事実のエラーがある。メールの届いた・送ったは里程標。 */
function longRecord() {
  const steps: ActorStepRecord[] = [];
  for (let n = 1; n <= 40; n++) steps.push(st(n, n % 2 ? "tanaka" : "sato", "click", { ref: `e${n}` }));
  const facts: FactBase[] = [
    fact("f0001", 0, "run_started"),
    fact("f0002", 20 * MIN, "http_error", { status: 500 }),
    fact("f0003", 20 * MIN, "action_result", { actor: "tanaka", step: 20, ok: false, error_code: "TIMEOUT" }),
    fact("f0004", 5 * MIN, "mail_received", { subject: "依頼" }),
    fact("f0005", 35 * MIN, "mail_sent", { subject: "報告" }),
  ];
  // 手 20 は sato の手（偶数）。失敗の事実の actor を合わせる
  facts[2] = fact("f0003", 20 * MIN, "action_result", { actor: "sato", step: 20, ok: false, error_code: "TIMEOUT" });
  return { steps, facts };
}

test("長い記録でも考え・入力値・失敗した操作をすべて残す", () => {
  const steps = [1, 2, 3].map(n => ({ ...st(n, "a", "fill", { ref: "e1", text: "値" + n }), thought: "理由" + n }));
  const rows = buildRows(steps.map(s => fact("f000" + s.step, s.t, "action_result", { actor: "a", step: s.step, ok: s.step !== 3 })), steps);
  const { text } = renderTimeline(rows, 1);
  assert.match(text, /連続入力.*値1.*理由1.*値2.*理由2/);
  assert.match(text, /f0003 失敗/);
  assert.match(text, /理由3/);
});

// ---------- 重さ ----------

/** 重さを決めるのに読む所だけの記録。書いた物は productions に渡したものだけ。 */
const weight = (f: Pick<Finding, "effect" | "steps" | "actor">, steps: ActorStepRecord[], productions: object[] = []) =>
  decideSeverity({ ...f, evidence: { facts: [], screenshots: [] } } as unknown as Finding, { steps, flow: { messages: [] }, trace: { people: [...new Set(steps.map((s) => s.actor))].map((id) => ({ id })), productions, exposures: [], segments: [], cases: [], until: steps.at(-1)!.t } } as unknown as TrialRecord);

/** tanaka の手が 1 分おきに 30 手ある記録（手 n は n 分）。 */
const thirty = () => Array.from({ length: 30 }, (_, i) => st(i + 1, "tanaka", "click"));

test("decideSeverity: 16 手の遠回りでも、失った時間が 10 分に届かなければ medium（high にしない）", () => {
  const steps = Array.from({ length: 30 }, (_, i) => st(i + 1, "tanaka", "click", {}, { t: i * 14_000 }));
  const s = weight({ effect: "detour", steps: Array.from({ length: 16 }, (_, i) => i + 1), actor: "tanaka" }, steps);
  assert.equal(s.severity, "medium");
  assert.equal(s.detour.steps, 16);
  assert.match(s.basis, /挙げた手 16・失った時間 0 分/);
});

test("decideSeverity: 失った時間が 10 分以上なら high。手と手の間が空いただけの時間は数えない", () => {
  const steps = thirty();
  assert.equal(weight({ effect: "detour", steps: [1, 12], actor: "tanaka" }, steps).severity, "low", "待っても書き直してもいない 2 手");
  assert.equal(weight({ effect: "detour", steps: [1, 2], actor: "tanaka" }, steps).severity, "low");
  assert.equal(weight({ effect: "minor", steps: [1, 2, 3], actor: "tanaka" }, steps).severity, "medium", "effect が minor でも数字が 3 手以上なら medium");
  const slow = [st(1, "a", "wait"), st(2, "a", "wait", {}, { t: 12 * MIN }), st(3, "a", "click", {}, { t: 13 * MIN })];
  assert.equal(weight({ effect: "detour", steps: [1], actor: "a" }, slow).severity, "high", "1 手でも 11 分待ったなら high");
});

test("decideSeverity: goal_not_reached は、その後ほとんど動いていないときだけ high。まだ動いているなら数字で決める", () => {
  const steps = thirty();
  // 手 28 が最後の摩擦。その後 2 手だけ → high
  assert.equal(weight({ effect: "goal_not_reached", steps: [27, 28], actor: "tanaka" }, steps).severity, "high");
  // 手 3〜5 が摩擦で、その後 25 手も動いている → 3 手の遠回りで medium
  const s = weight({ effect: "goal_not_reached", steps: [3, 4, 5], actor: "tanaka" }, steps);
  assert.equal(s.severity, "medium");
  assert.match(s.basis, /25 手動いている/);
  // 手が挙がっていないものは確かめられない（high にしない）
  const none = weight({ effect: "goal_not_reached", steps: [], actor: "tanaka" }, steps);
  assert.equal(none.severity, "medium");
  assert.match(none.basis, /確かめられない/);
});

test("decideSeverity: needed_help は、聞く・頼む操作（say / send_mail）があるときだけ high", () => {
  const withSay = thirty();
  withSay[9] = st(10, "tanaka", "say", { to: "sato", text: "教えて" });
  assert.equal(weight({ effect: "needed_help", steps: [8, 9], actor: "tanaka" }, withSay).severity, "high", "挙げた手のあと 3 手以内の say も数える");
  assert.equal(weight({ effect: "needed_help", steps: [3, 4], actor: "tanaka" }, thirty()).severity, "low", "頼む操作が無ければ、2 手の遠回りとして low");
});

test("decideSeverity: left_wrong は、挙げたファイルがその後に書き直されていないときだけ high", () => {
  const steps = thirty();
  const files = (...at: [number, string][]) => at.map(([step, object]) => ({ place: { kind: "file", object }, status: "committed", source: { step, facts: [] }, actor: "tanaka", text: "" }));
  const left = (cited: number[], ...at: [number, string][]) => weight({ effect: "left_wrong", steps: cited, actor: "tanaka" }, steps, files(...at));
  assert.equal(left([5], [5, "案内.md"], [20, "名簿.md"]).severity, "high", "その後も別の仕事をしていてよい");
  const redone = left([5], [5, "案内.md"], [20, "案内.md"]);
  assert.equal(redone.severity, "low");
  assert.match(redone.basis, /手 20 で書き直されている/);
  assert.equal(left([5, 20], [5, "案内.md"], [20, "案内.md"]).severity, "high", "最後の版も挙げている");
  assert.equal(left([]).severity, "medium", "手が挙がっていなければ確かめられない");
});

test("buildWorkTimeline: 待ちや画面を見るだけの手は省き、失敗した手と欠勤は残す", () => {
  const steps = [st(1, "tanaka", "wait"), st(2, "tanaka", "look", {}, { result: "この環境には画面がない" }), st(3, "tanaka", "send_mail", { subject: "s" }), st(4, "tanaka", "look")];
  const facts = [fact("f0001", 2 * MIN, "action_result", { actor: "tanaka", step: 2, ok: false }), fact("f0009", 3 * MIN, "actor_absent", { actor: "sato" })];
  const text = buildWorkTimeline(buildRows(facts, steps), steps);
  assert.doesNotMatch(text, /手 #1 |手 #4 /);
  assert.match(text, /手 #2 .*画面がない/);
  assert.match(text, /手 #3 /);
  assert.match(text, /actor_absent .*sato/);
});

// ---------- 確かめる段 ----------

const verifyContext = () => {
  const steps = [st(1, "tanaka", "send_mail", { subject: "依頼" }), st(2, "sato", "read_mail", { id: "m1" })];
  const facts = [fact("f0002", MIN, "mail_sent", { actor: "tanaka", step: 1 }), fact("f0003", 2 * MIN, "mail_received", { actor: "sato" })];
  return { target: "- 対象のソフト: Pleiad", rows: buildRows(facts, steps), ledger: "## 用件の流れ", factIds: new Set<string | undefined>(["f0002", "f0003"]) };
};

test("verifyFindings: 落とす・まとめる・分ける・cause を直す。根拠の行と用件の流れを渡す", async () => {
  const findings = [
    baseFinding({ title: "待ち", cause: "work_process", work_process_kind: "waiting_for_confirmation", steps: [1], evidence: { facts: ["f0002"], screenshots: [] } }),
    baseFinding({ title: "待ったので催促", cause: "work_process", steps: [2], evidence: { facts: ["f0003"], screenshots: [] } }),
    baseFinding({ title: "起きていない", cause: "app_ux" }),
    baseFinding({ title: "2 つの原因", cause: "work_process", work_process_kind: "duplicate_or_rework" }),
    baseFinding({ title: "無い id の指定", cause: "work_process", work_process_kind: "miscommunication" }),
  ];
  const llm = new ScriptedProvider({
    "judge-verify": [
      {
        reviews: [
          { i: 0, verdict: "keep" },
          { i: 1, verdict: "merge", into: 0 },
          { i: 2, verdict: "drop", reason: "根拠の記録で起きていない" },
          { i: 3, verdict: "split", parts: [{ title: "知識が 1 人", work_process_kind: "person_dependency", evidence: { facts: ["f0003", "f9999"] } }, { title: "分担が無い" }] },
          { i: 4, verdict: "keep", cause: "simulation_artifact", reason: "模擬の都合" },
        ],
      },
    ],
  });
  const u = usage();
  const v = await verifyFindings(findings, verifyContext(), llm, u);
  assert.deepEqual(v.findings.map((f) => f.title), ["待ち", "知識が 1 人", "分担が無い", "無い id の指定"]);
  assert.deepEqual([v.merged, v.split, v.cause_changed, v.dropped.length], [1, 1, 1, 1]);
  assert.deepEqual(v.findings[0].evidence.facts, ["f0002", "f0003"], "まとめた側の根拠と手は残す側に足す");
  assert.deepEqual(v.findings[0].steps, [1, 2]);
  assert.equal(v.findings[1].work_process_kind, "person_dependency");
  assert.equal(v.findings[1].revision?.before.title, "2 つの原因");
  assert.deepEqual(v.findings[1].evidence.facts, ["f0003"], "記録に無い id は入れない");
  assert.equal(v.findings[2].work_process_kind, "duplicate_or_rework", "書かれていない項目は元のまま");
  assert.equal(v.findings[3].cause, "simulation_artifact");
  assert.equal(v.findings[3].work_process_kind, undefined);
  assert.deepEqual(v.findings[3].cause_check, { result: "changed", from: "work_process", to: "simulation_artifact", reason: "模擬の都合" });
  assert.equal(u.calls, 1);
  const p = llm.calls[0].prompt;
  assert.match(p, /対象のソフト: Pleiad/);
  assert.match(p, /## 用件の流れ/);
  assert.match(p, /事実 f0002 mail_sent/);
});

test("引用外の連絡を一度だけ照合し、言い過ぎた項目だけ元の文と理由を残して直す", async () => {
  const ctx = verifyContext();
  ctx.rows.push(...buildRows([], [st(25, "sato", "read_mail", {}, { result: "前置き".repeat(50) + "別経路で通知済み" })]));
  const reason = "手25で既に通知を読んでいる";
  const llm = new ScriptedProvider({ "judge-verify": [{ reviews: [
    { i: 0, verdict: "keep", reason, changes: { impact: "再確認の手間", root_cause: "記録からは決められない", steps: [99] } },
    { i: 1, verdict: "keep", changes: { title: "理由なし" } },
    { i: 2, verdict: "keep", reason, changes: { impact: 3 } },
  ] }] });
  const original = baseFinding({ cause: "work_process", root_cause: "周知の仕組みがない", impact: "誰も知らない", effect: "minor" });
  const before = { impact: original.impact, root_cause: original.root_cause };
  const v = await verifyFindings([original, baseFinding(), baseFinding()], ctx, llm, usage());
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].prompt.match(/別経路で通知済み/g)?.length, 1);
  assert.equal(v.findings.length, 3);
  const [a, b, c] = v.findings;
  assert.deepEqual(a.revision, { before, reason });
  assert.equal(a.impact, "再確認の手間");
  assert.equal(a.root_cause, "記録からは決められない");
  assert.equal(a.effect, "minor");
  assert.deepEqual(a.steps, []);
  assert.equal(b.revision, undefined);
  assert.equal(c.revision, undefined);
});

test("直せば無くなる物を記録で挙げられない指摘は、分けた後の件も含めて落とす", async () => {
  const cases: [string, unknown, boolean][] = [
    ["空", [], false],
    ["要らなくなる手", [{ kind: "step", step: 2, also: "" }], true],
    ["別の件のためにも要る手", [{ kind: "step", step: 2, also: "別の件を読む" }], false],
    ["手の一部が要らなくなる", [{ kind: "step", step: 3, also: "別の件の記入", part: "封筒: 12\n箱" }], true],
    ["記録に無い部分", [{ kind: "step", step: 3, also: "別の件の記入", part: "封筒: 15 箱" }], false],
    ["記録に無い手", [{ kind: "step", step: 99 }], false],
    ["別の人が出し直した", [{ kind: "again", step: 2, first: 1 }], true],
    ["同じ人が書き写した", [{ kind: "again", step: 3, first: 1 }], false],
    ["待ち", [{ kind: "wait", start: "f0002", end: "f0003" }], true],
    ["終わりが始めより前", [{ kind: "wait", start: "f0003", end: "f0002" }], false],
    ["残った間違い", [{ kind: "left", fact: "f0003" }], true],
    ["記録に無い事実", [{ kind: "left", fact: "f9999" }], false],
    ["1 つでも確かめられる", [{ kind: "step", step: 99 }, { kind: "left", fact: "f0003" }], true],
    ["答えが無い", undefined, true],
  ];
  const ctx = verifyContext();
  ctx.rows.push(...buildRows([], [st(3, "tanaka", "fill", { text: "封筒: 12\n箱\nのり: 3 本" })]));
  const reviews = cases.map(([, gone], i) => ({ i, verdict: "keep", gone }));
  const v = await verifyFindings(cases.map(([title]) => baseFinding({ title })), ctx, new ScriptedProvider({ "judge-verify": [{ reviews }] }), usage());
  assert.deepEqual(v.findings.map((f) => f.title), cases.filter((c) => c[2]).map((c) => c[0]));
  assert.deepEqual(v.dropped.map((d) => d.finding.title), cases.filter((c) => !c[2]).map((c) => c[0]));

  const parts = [{ title: "残る", gone: [{ kind: "left", fact: "f0003" }] }, { title: "落ちる", gone: [] }];
  const kept = await verifyFindings([baseFinding(), baseFinding({ title: "画面", effect: "screen_only" }), baseFinding({ title: "模擬" })], ctx,
    new ScriptedProvider({ "judge-verify": [{ reviews: [{ i: 0, verdict: "split", parts }, { i: 1, verdict: "keep", gone: [] }, { i: 2, verdict: "keep", cause: "simulation_artifact", gone: [] }] }] }), usage());
  assert.deepEqual(kept.findings.map((f) => f.title), ["残る", "画面", "模擬"]);
  assert.deepEqual(kept.dropped.map((d) => d.finding.title), ["落ちる"]);
});

test("verifyFindings: 答えが読めない・まとめる先が残らない・分けた形が壊れているときは、候補を残す", async () => {
  const two = () => [baseFinding({ title: "a" }), baseFinding({ title: "b" })];
  const broken = await verifyFindings(two(), verifyContext(), new ScriptedProvider({ "judge-verify": ["JSON ではない"] }), usage());
  assert.deepEqual(broken.findings.map((f) => f.title), ["a", "b"]);
  const odd = await verifyFindings(
    two(),
    verifyContext(),
    new ScriptedProvider({ "judge-verify": [{ reviews: [{ i: 0, verdict: "drop" }, { i: 1, verdict: "merge", into: 0 }] }] }),
    usage(),
  );
  assert.deepEqual(odd.findings.map((f) => f.title), ["b"], "落とす候補にはまとめない");
  const half = await verifyFindings(two(), verifyContext(), new ScriptedProvider({ "judge-verify": [{ reviews: [{ i: 0, verdict: "split", parts: [{ title: "片方だけ" }] }] }] }), usage());
  assert.deepEqual(half.findings.map((f) => f.title), ["a", "b"]);
});

test("mergeByHandoff: 同じ受け渡しの両側を根拠にする同じ種類の課題だけを 1 件にする", () => {
  const saw = (step: number) => ({ source: { step, facts: [`f10${step}`] } }) as never;
  // 手 1 の記入を sato が手 4・5 で見た。手 2 の記入を sato が手 6 で見た。
  const handoffs = [
    { production: "p1", to: "sato", wrote: { step: 1, facts: ["f0001"] }, saw: [saw(4), saw(5)] },
    { production: "p2", to: "sato", wrote: { step: 2, facts: ["f0002"] }, saw: [saw(6)] },
  ];
  const work = (title: string, steps: number[], kind = "miscommunication", over: Partial<Finding> = {}) =>
    baseFinding({ title, observed: title, cause: "work_process", work_process_kind: kind as Finding["work_process_kind"], steps, evidence: { facts: ["f0900"], screenshots: [] }, ...over });
  const titles = (...findings: Finding[]) => mergeByHandoff(findings, handoffs).findings.map(f => f.title);

  const both = mergeByHandoff([work("頼み方", [1, 4]), work("答えられない", [5], undefined, { evidence: { facts: ["f0001"], screenshots: ["a.png"] } })], handoffs);
  assert.equal(both.merged, 1);
  assert.equal(both.findings.length, 1);
  assert.deepEqual(both.findings[0].steps, [1, 4, 5]);
  assert.deepEqual(both.findings[0].evidence, { facts: ["f0900", "f0001"], screenshots: ["a.png"] });
  assert.equal(both.findings[0].observed, "頼み方\n答えられない", "まとめた側の出来事も残す");

  assert.deepEqual(titles(work("a", [1, 4]), work("b", [1, 4], "duplicate_or_rework")), ["a", "b"], "種類が違う");
  assert.deepEqual(titles(work("a", [1, 4]), work("b", [2, 6])), ["a", "b"], "受け渡しが違う");
  assert.deepEqual(titles(work("a", [1, 4]), work("b", [4, 5])), ["a", "b"], "見た側だけ");
  assert.deepEqual(titles(work("a", [1, 4]), work("b", [1])), ["a", "b"], "書いた側だけ");
  assert.deepEqual(titles(work("a", [1, 4]), work("b", [1, 4], undefined, { cause: "app_ux" })), ["a", "b"], "仕事の課題でない");
  assert.deepEqual(titles(work("a", [1, 4]), work("b", [2, 6]), work("c", [1, 2, 4, 6])), ["a", "b"], "両方に当たるものは先の 1 件へ");
});

test("checkAppUxVisually: app_ux の候補だけ画面の写真を渡し、設計どおりなら agent_blocked に変える", async () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, "screenshots"));
  fs.writeFileSync(path.join(d, "screenshots", "020-tanaka.jpg"), "x");
  const steps = [st(20, "tanaka", "fill", {}, { screenshot: "screenshots/020-tanaka.jpg" })];
  const f = baseFinding({ title: "ようこそダイアログが入力欄を覆う", steps: [20], evidence: { facts: ["f0002"], screenshots: ["screenshots/020-tanaka.jpg"] } });
  const llm = new ScriptedProvider({ "judge-visual": [{ decision: "designed_behavior", reason: "中央のようこそモーダルで進め方が分かる", screen: "会話", element: "onboarding" }] });
  const u = usage();
  const r = await checkAppUxVisually(f, fsStore(d), steps, "- 対象のソフト: Pleiad", llm, u);
  assert.equal(r.changed, true);
  assert.equal(f.cause, "simulation_artifact");
  assert.equal(f.visual_check?.input, "image");
  assert.equal(f.visual_check?.result, "designed_behavior");
  assert.match(f.observed, /WorldSim の見え方の差/);
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].images?.length, 1);
  assert.equal(llm.calls[0].images?.[0].mediaType, "image/jpeg");
  assert.equal(u.calls, 1);

  const g = baseFinding({ evidence: { facts: ["f0002"], screenshots: [] } });
  const r2 = await checkAppUxVisually(g, fsStore(d), [], "", llm, usage());
  assert.equal(r2.called, false);
  assert.equal(g.visual_check?.result, "unavailable");
});

test("checkAppUxVisually: 写真ごとに、その手と同じ人の直前の操作を文脈として渡す（どの操作で開いた画面かを画像だけにしない）", async () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, "screenshots"));
  for (const n of ["018", "019", "020"]) fs.writeFileSync(path.join(d, "screenshots", `${n}-endo.jpg`), "x");
  const steps = [
    st(18, "endo", "click", {}, { screenshot: "screenshots/018-endo.jpg", result: "「申請一覧」を押しました。" }),
    st(19, "endo", "click", {}, { screenshot: "screenshots/019-endo.jpg", result: "「内容を確認・修正」を押しました。" }),
    st(20, "endo", "look", {}, { screenshot: "screenshots/020-endo.jpg", result: "画面を見ました。" }),
    st(21, "mori", "wait", {}, { result: "待ちました。" }),
  ];
  const f = baseFinding({ actor: "endo", steps: [19, 20], evidence: { facts: [], screenshots: ["screenshots/020-endo.jpg"] } });
  const llm = new ScriptedProvider({ "judge-visual": [{ decision: "human_reproducible", reason: "r" }] });
  await checkAppUxVisually(f, fsStore(d), steps, "", llm, usage());
  const p = llm.calls[0].prompt;
  assert.match(p, /screenshots\/020-endo\.jpg: 手 #20（endo）の後の画面。直近の操作: #18 「申請一覧」を押しました。 → #19 「内容を確認・修正」を押しました。 → #20 画面を見ました。/);
  assert.doesNotMatch(p, /待ちました/, "別の人の手は混ぜない");
  assert.match(llm.calls[0].system, /写真ごとの文脈/);
});

test("judgeTrial: 確かめる段を先に行い、画面確認を最後にする（画面確認の判定を確かめる段が app_ux に戻さない）", async () => {
  const d = trialOnDisk();
  fs.mkdirSync(path.join(d, "screenshots"));
  fs.writeFileSync(path.join(d, "screenshots", "020-sato.jpg"), "x");
  const steps = readStepsOf(d).map((s) => (s.step === 20 ? { ...s, screenshot: "screenshots/020-sato.jpg" } : s));
  fs.writeFileSync(path.join(d, "actors.jsonl"), steps.map((s) => JSON.stringify(s)).join("\n") + "\n");
  const order: string[] = [];
  const llm = new ScriptedProvider({
    judge: [{ findings: [judged({ cause: "app_ux", observed: "入力欄が空に見える。人にも起きる。", evidence: { facts: ["f0002", "f0003"], screenshots: ["screenshots/020-sato.jpg"] } })] }],
    "judge-verify": [{ reviews: [{ i: 0, verdict: "keep" }] }],
    "judge-visual": [{ decision: "worldsim_artifact", reason: "写真では値が見える", screen: "s", element: "e" }],
  });
  const orig = llm.complete.bind(llm);
  llm.complete = async (req: LlmRequest) => {
    order.push(req.actorId);
    return orig(req);
  };
  const j = await judgeTrial(d, llm, "m", { outDir: tmp() });
  assert.deepEqual(order.filter((x) => x !== "judge"), ["judge-verify", "judge-visual"]);
  assert.equal(j.findings[0].visual_check?.result, "worldsim_artifact");
  assert.equal(j.findings[0].cause, "simulation_artifact", "最後の判定は画面確認");
});

// ---------- 1 試行の判定 ----------

function readStepsOf(d: string): ActorStepRecord[] {
  return fs.readFileSync(path.join(d, "actors.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

function trialOnDisk(): string {
  const d = tmp();
  const { steps, facts } = longRecord();
  fs.writeFileSync(path.join(d, "facts.jsonl"), facts.map((f) => JSON.stringify(f)).join("\n") + "\n");
  fs.writeFileSync(path.join(d, "actors.jsonl"), steps.map((s) => JSON.stringify(s)).join("\n") + "\n");
  fs.writeFileSync(path.join(d, "run_meta.json"), JSON.stringify({ trial: 1, stop_reason: "stop_condition" }));
  fs.writeFileSync(
    path.join(d, "resolved_world.json"),
    JSON.stringify({ world: { actors: [{ id: "tanaka", name: "田中", role: "企画", goal: "g" }], infrastructure: { workstations: {}, services: { pleiad: { kind: "pleiad", repo: "/x" }, mail: { kind: "mailpit" }, shared: { kind: "shared_folder" } } } } }),
  );
  return d;
}

test("画面の引用は、渡した文字のまま（部品の番号なし・改行をまたぐ・前の画面との組）で照合する", () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, "snapshots"));
  const pages = [
    'http://desk/items\n\n- text: 2件（番号の大きい順）\n- row:\n  - link "N-2" [ref=e4]:\n    - cell "春"\n  - link "N-10" [ref=e5]',
    'http://desk/new\n\n- textbox "連絡事項" [active] [ref=e9]: 青い旗を二本と、赤い箱を三つ',
    'http://desk/items/N-11\n\n- text: 登録しました\n- cell "青い旗を二本と、"\n  …(下部は省略) 別の見出し など12行。PageUp / PageDown でスクロール',
  ];
  const steps = pages.map((page, i) => {
    const snapshot = "snapshots/" + i + ".txt";
    fs.writeFileSync(path.join(d, snapshot), "窓口\n" + page);
    return st(i + 1, "tanaka", "look", {}, { snapshot });
  });
  const facts = steps.map((s) => fact("f000" + s.step, s.t, "action_result", { actor: s.actor, step: s.step, ok: true }));
  const screens = collectScreens(fsStore(d), steps, facts, new Set(["desk"]));
  assert.doesNotMatch(screens[2].text, /別の見出し|PageDown/);
  const ask = (step: number, ...quotes: string[]) => screenFinding({ step, title: "t", observed: "o", quotes }, screens);
  assert.ok(ask(1, "番号の大きい順", 'link "N-2":\n- cell "春"'), "部品の番号を外した文字と、改行をまたぐ引用");
  assert.ok(ask(3, "赤い箱を三つ", "青い旗を二本と、"), "前の画面に入れた値と、今の画面");
  assert.ok(ask(3, "青い旗を二本と、", "赤い箱を三つ"), "順は問わない");
  assert.equal(ask(1, "番号の大きい順", "赤い箱を三つ"), undefined, "後の画面からは取れない");
  assert.equal(ask(3, "赤い箱を三つ", "N-10"), undefined, "1 つは step の画面から取る");
});

test("画面の表示の課題は、引いた文が同じ画面に出た回なら、見直し役が見落としても起きた回にする", async () => {
  const d = trialOnDisk();
  fs.mkdirSync(path.join(d, "snapshots"));
  fs.writeFileSync(path.join(d, "snapshots/1.txt"), "窓口\nhttp://pleiad/item/3\n\n- text: 登録 10 月 2 日\n- text: 更新 1 月 1 日\n- text: 未承認");
  fs.writeFileSync(path.join(d, "actors.jsonl"), JSON.stringify(st(1, "tanaka", "look", {}, { snapshot: "snapshots/1.txt" })));
  fs.writeFileSync(path.join(d, "facts.jsonl"), JSON.stringify(fact("f0001", 0, "action_result", { actor: "tanaka", step: 1, ok: true })));
  const llm = new ScriptedProvider({ recheck: [{ results: ["p1", "p2", "p3"].map((id) => ({ id, reached: true, occurred: false, facts: [], reason: "見えない", parts: [{ say: "題", facts: ["f0001"], ok: true }] })) }] });
  const issue = (key: string, ...screen: string[]) => ({ key, title: `課題 ${key}`, description: "", screen });
  const { results } = await recheckTrial(fsStore(d), [issue("both", "登録 10 月 2 日", "更新 1 月 1 日"), issue("one", "登録 10 月 2 日", "更新 1 月 9 日"), issue("inside", "未承認", "承認")], llm, defaultParts());
  assert.deepEqual(results.map((r) => [r.key, r.result, r.facts]), [["both", "occurred", ["f0001"]], ["one", "not_occurred", []], ["inside", "not_occurred", []]]);
  // 一部だけ出ている回は、どこに出ているかを見直し役に渡して決めさせる
  assert.match(llm.calls[0].prompt, /「登録 10 月 2 日」: この記録では、手 #1（事実 f0001）で tanaka が見た画面に出ている/);
  assert.match(llm.calls[0].prompt, /「更新 1 月 9 日」: この記録の画面には、同じ文が無い/);
});

test("画面の引用は操作した部品と操作後の画面で照合し、同じ表示と対象外のサイトを除く", async () => {
  const d = trialOnDisk();
  fs.mkdirSync(path.join(d, "snapshots"));
  fs.writeFileSync(path.join(d, "run_meta.json"), JSON.stringify({ unsynced_clocks: ["backend"] }));
  const pages = [
    'http://pleiad/\n\n- button "公開" [ref=e1]',
    'http://pleiad/item/12\n\n- text: 公開完了\n- text: 現在非公開 [ref=f2e3]',
    'http://pleiad/item/15?q=a\n\n- text: 公開完了\n- text: 現在非公開 [ref=e4]',
    'http://other/\n\n- text: 外部の表示',
  ];
  const steps = pages.map((page, i) => {
    const snapshot = "snapshots/" + i + ".txt";
    fs.writeFileSync(path.join(d, snapshot), "管理\n" + page);
    return st(i + 1, "tanaka", i === 1 ? "click" : "look", i === 1 ? { ref: "e1" } : {}, { snapshot });
  });
  const facts = steps.map(s => fact("f000" + s.step, s.t, "action_result", { actor: s.actor, step: s.step, ok: true }));
  fs.writeFileSync(path.join(d, "actors.jsonl"), steps.map(s => JSON.stringify(s)).join("\n"));
  fs.writeFileSync(path.join(d, "facts.jsonl"), facts.map(f => JSON.stringify(f)).join("\n"));
  const item = { step: 2, title: "公開状態が合わない", observed: "公開した直後も非公開", quotes: ['button "公開"', "現在非公開"] };
  const answers = { findings: [item, { ...item, quotes: ["公開完了", "未記録"] }, { ...item, quotes: ["現在非公開", "非公開"] }] };
  const partial = await judgeTrial(d, new ScriptedProvider({ judge: [{ findings: [] }], "judge-screen": ["壊れた返事"] }), "m");
  assert.equal(partial.status, "failed");
  assert.match(partial.llm.error!, /judge-screen/);
  const llm = new ScriptedProvider({ judge: [{ findings: [] }], "judge-screen": [answers] });
  const j = await judgeTrial(d, llm, "m");
  const prompt = llm.calls.find(c => c.actorId === "judge-screen")!.prompt;
  for (const c of llm.calls.filter(c => ["judge", "judge-screen"].includes(c.actorId))) {
    assert.match(c.prompt, /backend の時計.*アプリの課題に挙げない/);
  }
  assert.equal(prompt.split("現在非公開").length, 2);
  assert.doesNotMatch(prompt, /外部の表示/);
  assert.equal(j.rejected.length, 2);
  assert.equal(j.findings.length, 1);
  assert.equal(j.findings[0].effect, "screen_only");
  assert.deepEqual(j.findings[0].evidence.quotes, item.quotes);
  assert.deepEqual(j.findings[0].detour, { steps: 0, minutes: 0 });
  const merge = new ScriptedProvider({
    judge: [{ findings: [baseFinding({ steps: [2] })] }],
    "judge-screen": [answers],
    "judge-verify": [{ reviews: [{ i: 1, verdict: "merge", into: 0 }] }],
  });
  const merged = await judgeTrial(d, merge, "m", { visualCheck: false });
  assert.equal(merged.findings.length, 1);
  assert.equal(merged.findings[0].effect, "detour");
  assert.deepEqual(merged.findings[0].evidence.quotes, item.quotes);
});

const judged = (over: Record<string, unknown> = {}) => ({
  title: "操作が失敗した",
  signature: "送信→タイムアウト",
  cause: "app_ux",
  severity: "high",
  effect: "detour",
  actor: "sato",
  steps: [20, 21],
  evidence: { facts: ["f0002", "f0003"], screenshots: [] },
  observed: "メールの作りに問題は無く、読み落としが主因。",
  actor_view: "分からない",
  impact: "少し遠回り",
  ...over,
});

test("judgeTrial: 重さは数字で決め直し（Judge の重さは残す）、cause は確かめる段で直し、記録の渡し方と大きさを記録する", async () => {
  const d = trialOnDisk();
  const llm = new ScriptedProvider({
    judge: [{ findings: [judged()] }],
    "judge-verify": [{ reviews: [{ i: 0, verdict: "keep", cause: "simulation_artifact", reason: "本文が人の側と書いている" }] }],
  });
  const out = tmp();
  const j = await judgeTrial(d, llm, "m", { outDir: out, visualCheck: false });
  assert.equal(j.findings.length, 1);
  const f = j.findings[0];
  assert.equal(f.severity, "low", "2 手の遠回りは low");
  assert.equal(f.severity_by_judge, "high", "Judge が書いた重さは残す");
  // 待っても書き直してもいないので、失った時間は言わない
  assert.deepEqual(f.detour, { steps: 2, minutes: 0 });
  assert.equal(f.cause, "simulation_artifact");
  assert.equal(f.cause_check?.result, "changed");
  assert.deepEqual(j.fixes, { severity_changed: 1, cause_changed: 1 });
  assert.equal(j.input?.compressed, false);
  assert.equal(j.llm.calls, 2, "拾う段 1 回 + 確かめる段 1 回");
  const p = llm.calls[0].prompt;
  assert.match(p, /対象のソフト（摩擦の原因が「ソフトの作り」になりうるのは、これだけ）: pleiad/);
  assert.match(p, /職場の人が使う道具（対象ではない/);
  assert.match(p, /手 #1 /);
  assert.match(p, /手 #40 /);
  assert.match(llm.calls[0].system, /effect は、その摩擦が仕事に与えたこと/);
  assert.match(llm.calls[0].system, /left_wrong: .*後で困るはずという推測だけ、のどれかなら選ばない/);
  // 出力先を指定したときは、試行のフォルダーの judge.json を触らない
  assert.ok(!fs.existsSync(path.join(d, "judge.json")));
  assert.ok(fs.existsSync(path.join(out, path.basename(d), "judge.json")));
});

test("judgeTrial: 人のやり取りがある記録は、仕事の流れを別の呼び出しで見て、用件の流れを渡す", async () => {
  const d = tmp();
  const steps = [st(1, "tanaka", "send_mail", { to: ["sato@x.test"], subject: "確認", body: "確認をお願いします" }), st(41, "sato", "send_mail", { to: ["tanaka@x.test"], subject: "Re: 確認", body: "確認しました" })];
  const facts = [
    fact("f0001", MIN, "mail_sent", { actor: "tanaka", step: 1, to: ["sato@x.test"], subject: "確認", mail_id: "m1" }),
    fact("f0002", 41 * MIN, "mail_sent", { actor: "sato", step: 41, to: ["tanaka@x.test"], subject: "Re: 確認", mail_id: "m2" }),
  ];
  fs.writeFileSync(path.join(d, "facts.jsonl"), facts.map((f) => JSON.stringify(f)).join("\n") + "\n");
  fs.writeFileSync(path.join(d, "actors.jsonl"), steps.map((s) => JSON.stringify(s)).join("\n") + "\n");
  const world = {
    actors: ["tanaka", "sato"].map((id) => ({ id, name: id, role: "r", goal: "g", workstation: `pc-${id}`, ...(id === "sato" ? { constraints: ["10 時までに返す"], initial_knowledge: ["会議室の鍵の番号は 7"] } : {}) })),
    infrastructure: { services: {}, workstations: { "pc-tanaka": { mail: "tanaka@x.test" }, "pc-sato": { mail: "sato@x.test" } } },
  };
  fs.writeFileSync(path.join(d, "resolved_world.json"), JSON.stringify({ world }));
  const llm = new ScriptedProvider({
    recheck: [{ checks: [] }],
    "judge-work": [{ findings: [judged({ cause: undefined, work_process_kind: "waiting_for_confirmation", evidence: { facts: ["f0001", "f0002"] }, steps: [], root_cause: "確認が要る", fix: "要らなくする" })] }],
    "judge-verify": [{ reviews: [{ i: 0, verdict: "keep" }] }],
  });
  const j = await judgeTrial(d, llm, "m", { outDir: tmp(), visualCheck: false });
  // 対象のソフトが世界に無いので、ソフトを見る目は呼ばない
  assert.deepEqual(llm.calls.map((c) => c.actorId), ["judge-work", "judge-verify"]);
  assert.match(llm.calls[0].prompt, /f0001 09:01 tanaka→sato メール「確認」/);
  assert.match(llm.calls[0].prompt, /40 分後/);
  assert.match(llm.calls[0].prompt, /考え（主観）: 次へ進む/);
  assert.equal(j.findings[0].cause, "work_process", "仕事の流れの目の答えは、cause が無ければ work_process");
  // 答えの形はスキーマで縛るので、指示文の見本にだけある項目は返ってこない
  const missing = (example: any, schema: any): string[] => Array.isArray(example)
    ? example.flatMap((x) => missing(x, schema?.items))
    : example && typeof example === "object"
      ? Object.entries(example).flatMap(([k, v]) => (schema?.properties?.[k] ? missing(v, schema.properties[k]) : [k]))
      : [];
  for (const c of llm.calls) {
    const line = c.system.split("\n").findLast((l) => /"(findings|reviews)":\[/.test(l))!;
    assert.deepEqual(missing(JSON.parse(line.replace(/^[^{]*/, "")), c.responseSchema), [], c.actorId);
  }
  assert.equal(j.findings[0].root_cause, "確認が要る");
  assert.deepEqual(j.findings[0].steps, [1, 41], "手を書き落とした候補は、根拠の事実が起きた手で補う");
  assert.equal(j.findings[0].cause_key?.basis, "fallback", "仕事の課題は言葉の規則で束ねない");
  // 仕事の前から本人が知っていることは時系列に出ないので、どの段にも、誰のものか分かる形で渡す
  await recheckTrial(fsStore(d), [{ key: "k", title: "課題", description: "" }], llm, defaultParts());
  assert.deepEqual([...new Set(llm.calls.map((c) => c.actorId))], ["judge-work", "judge-verify", "recheck"]);
  for (const c of llm.calls) {
    assert.match(c.prompt, /- sato: sato（r）目的: g\n  気をつけていること: 10 時までに返す\n  知っていること: 会議室の鍵の番号は 7/, c.actorId);
    assert.match(c.prompt, /## 終わり方\n途中で打ち切られた/, c.actorId);
  }
});

test("describeEnd: 内部の語ではなく、残った用をこの後に済ませる人がいるかが分かる文を渡す", () => {
  assert.match(describeEnd("quiescent"), /済ませる人がいないまま残った/);
  for (const reason of ["stop_condition", "stop_time", "limit:max_llm_calls", "aborted", undefined]) assert.match(describeEnd(reason), /この先は記録に無い/);
  for (const reason of ["quiescent", "stop_condition", "stop_time"]) assert.doesNotMatch(describeEnd(reason), new RegExp(reason));
});

test("describeTarget: 旧形式の記録でも対象を落とさず、新しい世界では旧形式を受け付けない", () => {
  const parts = defaultParts();
  const services = { portal: { kind: "web_app", path: "./app", port: 8080 }, desk: { kind: "app", description: "予約窓口" } };
  const target = describeTarget({ infrastructure: { services } }, parts);
  assert.match(target, /portal（ブラウザーで使う業務アプリ）、予約窓口/);
  assert.equal(parts.services.has("web_app"), false);
});

test("describeTarget: kind=pleiad だけが対象。メール・共有フォルダーは道具", () => {
  const t = describeTarget({ infrastructure: { services: { pleiad: { kind: "pleiad", repo: "/x" }, mail: { kind: "mailpit" }, shared: { kind: "shared_folder" } } } }, defaultParts());
  assert.match(t, /対象のソフト.*: pleiad/);
  assert.match(t, /メール・共有フォルダー・声での連絡/);
});

// ---------- 同じまとまりの cause をそろえる ----------

test("alignClusterCauses: 同じまとまりで cause が割れたら多数にそろえる（同数なら変えない）", async () => {
  const mkTrial = (trial: number, cause: Finding["cause"]): TrialJudgement => ({
    trial,
    dir: "",
    model: "m",
    rejected: [],
    llm: usage(),
    findings: [baseFinding({ cause, signature: "同じメールを何度も読み直した", title: "同じメールを何度も読み直した" })],
  });
  const trials = [mkTrial(1, "simulation_artifact"), mkTrial(2, "app_ux"), mkTrial(3, "simulation_artifact")];
  const clusters: Cluster[] = await clusterFindings(trials, 3, null);
  assert.equal(clusters.length, 1);
  const n = alignClusterCauses(trials, clusters);
  assert.equal(n, 1);
  assert.equal(trials[1].findings[0].cause, "simulation_artifact");
  assert.equal(trials[1].findings[0].cause_check?.result, "changed");
  assert.equal(clusters[0].cause, "simulation_artifact");

  const tie = [mkTrial(1, "simulation_artifact"), mkTrial(2, "app_ux")];
  const tc = await clusterFindings(tie, 2, null);
  assert.equal(alignClusterCauses(tie, tc), 0, "同数は決められないので変えない");
});

test("画面差は同じ人の操作前後で取り、重複した画面に戻ったときも残す", () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, "snapshots"));
  const pages = ["A\nB\nC", "別の人", "B\nA\nD", "A\nB\nC", "A\nB\nC", "別の画面\n新しい見出し\n説明"];
  const steps = pages.map((page, i) => {
    const snapshot = "snapshots/" + i + ".txt";
    fs.writeFileSync(path.join(d, snapshot), "一覧\nhttp://desk/" + i + "\n" + page + " [active] [ref=e" + i + "]");
    return st(i + 1, i === 1 ? "b" : "a", "click", {}, { snapshot });
  });
  const facts = steps.map(s => fact("f000" + s.step, s.t, "action_result", { actor: s.actor, step: s.step, ok: true }));
  const changes = new Map<ActorStepRecord, string>();
  collectScreens(fsStore(d), steps, facts, new Set(["desk"]), changes);
  assert.match(changes.get(steps[2])!, /\+D.*−C.*並びが動いた/);
  assert.match(changes.get(steps[3])!, /\+C.*−D/);
  assert.equal(changes.has(steps[4]), false, "中身が同じなら書かない");
  assert.match(changes.get(steps[5])!, /別の画面.*desk.*新しい見出し/);
  for (const row of buildRows(facts, steps, changes).filter(r => r.step === 3)) {
    assert.match(row.text, /画面差.*並びが動いた/);
    assert.doesNotMatch(row.brief, /active|ref=|別の人/);
  }
});

test("画面差は連続入力の要約に残し、手と試行の上限を示す", () => {
  const steps = Array.from({ length: 40 }, (_, i) => st(i, "a", "fill", { text: "x" }));
  const facts = steps.map(s => fact("f" + s.step, s.t, "action_result", { actor: s.actor, step: s.step, ok: true }));
  const changes = new Map(steps.map(s => [s, "長".repeat(SCREEN_CHANGE_LIMIT.step * 2)]));
  const rows = buildRows(facts, steps, changes);
  const base = buildRows(facts, steps);
  const lengths = rows.map((r,i) => r.text.length - base[i].text.length);
  assert.ok(Math.max(...lengths) <= SCREEN_CHANGE_LIMIT.step + 1 && lengths.reduce((a,b) => a+b) <= SCREEN_CHANGE_LIMIT.trial + steps.length);
  const text = renderTimeline(rows, 1).text;
  assert.match(text, /連続入力.*画面差.*省略.*以降の画面差は省略/);
});

test("画面差は、挿入でずれた行と位置の変化を数えず、増えた項目・変わった値・入れ替わりを書く", () => {
  const list = (names: string[], mode: string) => ["- heading \"候補\"", ...names.flatMap((n, i) => ["- listitem:", `- button "${n} を外す" [box=0,${i * 20},10,10]`, `- generic: ${n}`]),
    `- 'button "既定: ${mode}" [box=${mode.length},0,9,9]':`, `- generic: ${mode}`, "- button \"保存\"", "- link \"一覧へ\"", "- text: 説明"].join("\n");
  const one = screenDifference(list(["甲", "乙"], "中"), list(["丙", "甲", "乙"], "低"), "/x");
  assert.equal(one, '+button "丙 を外す" / +button "既定: 低" / −button "既定: 中"');
  assert.equal(screenDifference(list(["甲", "乙"], "中"), list(["甲", "乙"], "中").replaceAll("[box=0", "[box=7"), "/x"), "");
  assert.match(screenDifference(list(["甲", "乙", "丙"], "中"), list(["乙", "丙", "甲"], "中"), "/x"), /^並びが動いた button "甲 を外す"/);
});

test("模擬だけで説明できる指摘を分け、可能性だけなら残し、操作する側の都合は課題に戻さない", async () => {
  const model = new ScriptedProvider({ "judge-verify": [{ reviews: [
    { i: 0, verdict: "keep", simulation: "explained", simulation_quote: "外部とは接続しない" },
    { i: 1, verdict: "keep", simulation: "possible" },
    { i: 2, verdict: "keep", simulation: "no" },
    { i: 3, verdict: "keep", simulation: "explained", simulation_quote: "記録にない制約", cause: "simulation_artifact" },
    { i: 4, verdict: "keep", simulation: "possible" },
    { i: 5, verdict: "drop", simulation: "possible", reason: "返事の形が崩れた" },
  ] }] });
  const { findings, dropped } = await verifyFindings([baseFinding(), baseFinding(), baseFinding(), baseFinding(), baseFinding({ cause: "simulation_artifact" }), baseFinding()], { ...verifyContext(), target: "外部とは接続しない" }, model, usage());
  assert.deepEqual(findings.map(f => [f.cause, f.simulation]), [
    ["simulation_artifact", "explained"], ["app_ux", "possible"], ["app_ux", "no"], ["app_ux", "possible"], ["simulation_artifact", "possible"],
  ]);
  assert.equal(dropped.length, 1);
});

test("模擬だけで説明できる回と実物で確認する回を多数決で混ぜない", async () => {
  const trials = [1, 2, 3].map(trial => ({
    trial, dir: "", model: "m", rejected: [], llm: usage(),
    findings: [baseFinding(trial === 1 ? { simulation: "possible" } : { simulation: "explained", cause: "simulation_artifact" })],
  }));
  const clusters = await clusterFindings(trials, 3, null);
  assert.equal(alignClusterCauses(trials, clusters), 0);
  assert.deepEqual(clusters.map(c => [c.cause, c.trials]), [["simulation_artifact", [2, 3]], ["app_ux", [1]]]);
});

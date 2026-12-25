// Phase 3b: 原因の鍵・原因での突き合わせ・書いてある判定への画面確認。LLM は決まった答えを返す偽物。
import { PLEIAD_CAUSE_HINTS } from "../src/parts/pleiad-causes.ts";
import { fsStore } from "../src/store-fs.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { extractCauseKey } from "../src/core/cause-key.ts";
import { diffFrictions, groupByCause, matchClusters } from "../src/compare.ts";
import { pickVisualScreenshots, recheckRunVisually, type Cluster, type Finding, type RunJudgement } from "../src/judge.ts";
import type { LlmProvider, LlmRequest } from "../src/llm/types.ts";

class Fake implements LlmProvider {
  readonly name = "fake";
  calls: LlmRequest[] = [];
  constructor(private answer: unknown) {}
  async complete(req: LlmRequest) {
    this.calls.push(req);
    return { text: typeof this.answer === "string" ? this.answer : JSON.stringify(this.answer), usage: { inputTokens: 1, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0 }, costUsd: 0.01, wallMs: 5 };
  }
}

const finding = (over: Partial<Finding> = {}): Finding =>
  ({ title: "t", signature: "s", cause: "simulation_artifact", effect: "detour", severity: "medium", actor: "tanaka", steps: [1], evidence: { facts: [], screenshots: [] }, observed: "", actor_view: "", impact: "", ...over }) as Finding;

const cl = (id: string, title: string, key: string | null, k: number, trials: number[], cause: Cluster["cause"] = "simulation_artifact"): Cluster => ({
  id,
  title,
  cause,
  severity: "medium",
  members: [],
  trials,
  k,
  n: 5,
  rate: k / 5,
  ...(key ? { cause_key: { key, cause, subject: key.split("|")[1], element: key.split("|")[2], mechanism: key.split("|")[3], basis: "rules" as const } } : {}),
});

const HINTS = [PLEIAD_CAUSE_HINTS];

test("extractCauseKey: 題名を先に見る（observed に別の原因の言葉が混ざっても引っ張られない）", () => {
  const k = extractCauseKey(finding({ title: "部長への確認メール後、返信が来ず待機が続き最終報告に至らない", observed: "最後は LLM の呼び出し回数の上限で終わった" }), [], HINTS);
  assert.equal(k.mechanism, "wait_for_reply");
  assert.equal(k.matched_on, "primary");
  // 題名で決まらなければ observed を見る
  const s = extractCauseKey(finding({ title: "手が止まった", signature: "x", observed: "LLM の呼び出しが失敗し、上限で終わった" }), [], HINTS);
  assert.equal(s.rule, "llm-limit");
  assert.equal(s.matched_on, "secondary");
});

test("extractCauseKey: 題名に出なくても、画面確認がようこそダイアログと見ていれば同じ原因", () => {
  const a = extractCauseKey(finding({ title: "ようこそダイアログが入力欄を覆う" }), [], HINTS);
  const b = extractCauseKey(finding({ title: "Pleiad 入力欄の fill 後、送信ボタンが重なりで押せない", visual_check: { input: "image", result: "designed_behavior", screenshots: [], reason: "中央に「Pleiad へようこそ」のダイアログが出て背景が暗い" } }), [], HINTS);
  assert.equal(a.key, b.key);
  assert.equal(a.subject, "pleiad.onboarding_dialog");
  // 題名が別の原因（未ログインの案内）なら、画面にダイアログが写っていても題名の原因
  const login = extractCauseKey(finding({ title: "Pleiad が「未ログイン」表示のままで、ログイン手順がどこにも書かれていなかった", visual_check: { input: "image", result: "designed_behavior", screenshots: [], screen: "Pleiad 初回画面", element: "ようこそダイアログのログインボタン", reason: "「Pleiad へようこそ」のダイアログ内にログインボタンがある" } as any }), [], HINTS);
  assert.equal(login.rule, "login-guidance");
  // 見落としは読み直しより先
  assert.equal(extractCauseKey(finding({ title: "依頼メールの日時を見落とし、部長へ再確認した" }), [], HINTS).rule, "missed-instruction");
  // 当たらなければ fallback
  assert.equal(extractCauseKey(finding({ title: "見たことのない詰まり", signature: "謎" }), [], HINTS).basis, "fallback");
});

test("groupByCause / diffFrictions: 片側の中で原因が同じまとまりは 1 行にまとめ、再現率は試行の和集合", async () => {
  const W = "simulation_artifact|world_info|signature|missing_department_or_extension";
  const a = [cl("c1", "署名の部署名が分からない", W, 2, [1, 2]), cl("c2", "所属・内線を聞き合う", W, 2, [2, 4]), cl("c3", "別のこと", "simulation_artifact|mail|message_id|invalid_id_404", 1, [3])];
  const b = [cl("c1", "内線が埋められない", W, 1, [5])];
  const g = groupByCause(a);
  assert.equal(g.length, 2);
  assert.equal(g.find((x) => x.key === W)!.k, 3, "trial 1・2・4");
  const m = await matchClusters(a, b, null, "cause");
  assert.deepEqual(m.pairs, [["c1", "c1"]]);
  assert.deepEqual(m.groups.a, { c1: ["c1", "c2"] });
  const d = diffFrictions(a, b, m.pairs, m.decisions, m.groups);
  assert.equal(d.length, 2, "c2 は c1 の行に入る");
  const cont = d.find((x) => x.status === "continuing")!;
  assert.deepEqual(cont.a_members, ["c1", "c2"]);
  assert.equal(cont.a!.k, 3);
  assert.equal(cont.rate_change, Math.round((0.2 - 0.6) * 1000) / 1000);
  assert.equal(cont.match?.by, "rule");
  assert.equal(d.find((x) => x.status === "resolved")!.a!.id, "c3");
});

test("matchClusters: fallback の鍵は規則で組にせず LLM に回し、組の理由を残す", async () => {
  const a = [cl("c1", "サイドバーに知らない会話がある", null, 1, [1])];
  const b = [cl("c4", "自分が作っていない会話が一覧にある", null, 1, [2])];
  const r = await matchClusters(a, b, null, "cause");
  assert.deepEqual(r.pairs, [], "規則だけなら組にならない");
  const llm = new Fake({ pairs: [{ a: "a:c1", b: "b:c4", reason: "どちらも前の利用者の会話が残っている" }] });
  const l = await matchClusters(a, b, llm, "llm");
  assert.deepEqual(l.pairs, [["c1", "c4"]]);
  assert.equal(l.method, "cause+llm");
  assert.match(l.decisions[0].reason, /前の利用者の会話/);
  assert.equal(llm.calls.length, 1);
  // 規則で全部決まったら LLM を呼ばない
  const k = "simulation_artifact|mail|message_id|invalid_id_404";
  const none = new Fake({ pairs: [] });
  const z = await matchClusters([cl("c1", "x", k, 1, [1])], [cl("c2", "y", k, 1, [1])], none, "llm");
  assert.equal(none.calls.length, 0);
  assert.equal(z.method, "cause");
});

test("pickVisualScreenshots: 写真の無い手（失敗したクリック）は、その人が直前に見ていた画面で補い、手の順で前後を採る", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-p3b-shots-"));
  fs.mkdirSync(path.join(d, "screenshots"));
  for (const s of ["060-tanaka.jpg", "065-tanaka.jpg", "080-tanaka.jpg", "064-sato.jpg"]) fs.writeFileSync(path.join(d, "screenshots", s), "x");
  const steps = [
    { step: 60, actor: "tanaka", screenshot: "screenshots/060-tanaka.jpg" },
    { step: 61, actor: "tanaka" },
    { step: 64, actor: "sato", screenshot: "screenshots/064-sato.jpg" },
    { step: 65, actor: "tanaka", screenshot: "screenshots/065-tanaka.jpg" },
    { step: 79, actor: "tanaka" },
    { step: 80, actor: "tanaka", screenshot: "screenshots/080-tanaka.jpg" },
  ] as any[];
  // Judge が挙げた写真は閉じた後の 080 だけ。失敗した 61・79 の時点の画面（060・065）を補う
  const f = finding({ steps: [61, 79, 80], actor: "tanaka", evidence: { facts: [], screenshots: ["screenshots/080-tanaka.jpg"] } });
  assert.deepEqual(pickVisualScreenshots(f, steps, fsStore(d), 2), ["screenshots/060-tanaka.jpg", "screenshots/080-tanaka.jpg"]);
  assert.deepEqual(pickVisualScreenshots(f, steps, fsStore(d), 3), ["screenshots/060-tanaka.jpg", "screenshots/065-tanaka.jpg", "screenshots/080-tanaka.jpg"]);
});

test("pickVisualScreenshots: Judge が証拠に挙げた写真を先に採り、手の全体（steps）の写真は余った枠にだけ使う", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-p3c-shots-"));
  fs.mkdirSync(path.join(d, "screenshots"));
  const names = ["013", "020", "030", "042", "052", "059"];
  for (const n of names) fs.writeFileSync(path.join(d, "screenshots", `${n}-endo.jpg`), "x");
  const steps = names.map((n) => ({ step: Number(n), actor: "endo", screenshot: `screenshots/${n}-endo.jpg` })) as any[];
  // 摩擦の手は 13〜59 に広がるが、証拠の写真は 020・030・042・052。手の全体の最初と最後（013・059）は摩擦の画面ではない
  const f = finding({ steps: [13, 20, 30, 42, 52, 59], actor: "endo", evidence: { facts: [], screenshots: ["screenshots/020-endo.jpg", "screenshots/030-endo.jpg", "screenshots/042-endo.jpg", "screenshots/052-endo.jpg"] } });
  assert.deepEqual(pickVisualScreenshots(f, steps, fsStore(d), 2), ["screenshots/020-endo.jpg", "screenshots/052-endo.jpg"]);
  assert.deepEqual(pickVisualScreenshots(f, steps, fsStore(d), 3), ["screenshots/020-endo.jpg", "screenshots/042-endo.jpg", "screenshots/052-endo.jpg"]);
  // 証拠の写真が 1 枚だけなら、余った枠を手の写真で補う（証拠は必ず入る）
  const one = finding({ steps: [13, 20, 59], actor: "endo", evidence: { facts: [], screenshots: ["screenshots/020-endo.jpg"] } });
  const got = pickVisualScreenshots(one, steps, fsStore(d), 3);
  assert.equal(got.length, 3);
  assert.ok(got.includes("screenshots/020-endo.jpg"));
  // 既定は 3 枚
  assert.equal(pickVisualScreenshots(f, steps, fsStore(d)).length, 3);
});

test("recheckRunVisually: 書いてある判定の app_ux にだけ画面を見せ、まとまりの cause と鍵を付け直す", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-p3b-"));
  const t1 = path.join(d, "trial-01");
  fs.mkdirSync(path.join(t1, "screenshots"), { recursive: true });
  fs.writeFileSync(path.join(t1, "screenshots", "017-tanaka.jpg"), "x");
  fs.writeFileSync(path.join(t1, "facts.jsonl"), "");
  fs.writeFileSync(path.join(t1, "actors.jsonl"), JSON.stringify({ step: 17, actor: "tanaka", screenshot: "screenshots/017-tanaka.jpg" }) + "\n");
  const ux = finding({ title: "入力欄が反映されない", cause: "app_ux", steps: [17], evidence: { facts: [], screenshots: ["screenshots/017-tanaka.jpg"] } });
  const other = finding({ title: "依頼メールを何度も読み直す" });
  const j: RunJudgement = {
    run_dir: d,
    model: "m",
    n: 1,
    trials: [{ trial: 1, dir: t1, model: "m", findings: [ux, other], rejected: [], llm: { calls: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0, wall_ms: 0 } }],
    clusters: [
      { id: "c1", title: "入力欄が反映されない", cause: "app_ux", severity: "medium", members: [{ trial: 1, index: 0 }], trials: [1], k: 1, n: 1, rate: 1 },
      { id: "c2", title: "読み直し", cause: "simulation_artifact", severity: "medium", members: [{ trial: 1, index: 1 }], trials: [1], k: 1, n: 1, rate: 1 },
    ],
    llm: { calls: 3, cost_usd: 0.1, wall_ms: 10 },
  };
  const llm = new Fake({ decision: "designed_behavior", reason: "中央に Pleiad へようこそ のダイアログ", screen: "会話", element: "ようこそダイアログ" });
  const v = await recheckRunVisually(j, llm);
  assert.equal(llm.calls.length, 1, "agent_blocked の摩擦には画面確認をかけない");
  assert.equal(llm.calls[0].images?.length, 1);
  assert.deepEqual([v.candidates, v.checked, v.changed, v.images], [1, 1, 1, 1]);
  assert.equal(j.clusters[0].cause, "simulation_artifact");
  assert.equal(j.clusters[0].cause_key?.subject, "pleiad.onboarding_dialog");
  assert.equal(j.clusters[1].cause_key?.rule, "reread");
  assert.equal(j.llm.calls, 4);
  assert.equal(j.trials[0].fixes?.visual_changed, 1);
});

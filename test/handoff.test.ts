// 直しへの受け渡し（自動テストの採用の条件・包みの形・伏せ字・確かめ直しの判定）の試験。LLM と Docker は使わない。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { verifyVerdict } from "../src/core/handoff.ts";
import type { LlmProvider, LlmRequest } from "../src/core/llm.ts";
import { writeHandoffs } from "../src/handoff.ts";
import { findRoot } from "../src/infra/infra.ts";
import type { ResolvedWorld } from "../src/load.ts";
import { extractSpec, generateAndRunSpecs, judgeBeforeFix, type PwResult, type SpecRunInput } from "../src/specs.ts";
import { applyVersion } from "../src/verify.ts";
import type { RunJudgement } from "../src/core/judge.ts";

const failed = (body: string): PwResult => ({ status: "failed", duration_ms: 10, error: body });
const NOT_MET = "Error: 期待: 送っていないのに送ったと読めない\n\nexpect(locator).not.toContainText(expected) failed\n\nLocator: getByRole('status')\nReceived string: \"送りました\"";

test("採用の条件: 期待の確かめで失敗したときだけ。通った・前提で落ちた・要素が無い・時間切れは採らない", () => {
  assert.deepEqual(judgeBeforeFix(failed(NOT_MET)), { adopt: true, reason: "直す前の版で、期待の確かめに失敗した", expected: ["送っていないのに送ったと読めない"] });
  assert.match(judgeBeforeFix({ status: "passed" }).reason, /通った/);
  assert.match(judgeBeforeFix(failed("Error: locator.click: Timeout 15000ms exceeded")).reason, /より前/);
  assert.match(judgeBeforeFix(failed("Error: 期待: 知らせが出る\n\nexpect(locator).toBeVisible() failed\n\nError: element(s) not found")).reason, /要素が見つからない/);
  assert.match(judgeBeforeFix(failed("Error: 期待: 値が残る\nError: strict mode violation: getByText('a') resolved to 2 elements")).reason, /要素が見つからない/);
  for (const status of ["timedOut", "error", "skipped"]) assert.equal(judgeBeforeFix({ status, error: NOT_MET }).adopt, false, status);
});

const SPEC = `import { test, expect } from "@playwright/test";

test("保存しただけで送ったと読めない", async ({ page }) => {
  await page.goto(process.env.APP_URL!);
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("status"), "期待: 送っていないのに送ったと読めない").not.toContainText("送りました");
});
`;
const answer = (code: string) => "```ts\n" + code + "```";

test("書かれたテストの検査: APP_URL・期待の確かめ・1 本だけ・書き込んだ URL や使えない書き方を断る", () => {
  assert.ok("code" in extractSpec(answer(SPEC), ["app"]));
  const bad = (code: string, re: RegExp) => {
    const r = extractSpec(answer(code), ["app"]);
    assert.ok("problem" in r && re.test(r.problem), "problem" in r ? r.problem : code);
  };
  bad(SPEC.replace("process.env.APP_URL!", '"http://app:8080/"'), /APP_URL/);
  bad(SPEC.replace("期待: ", ""), /期待の確かめが無い/);
  bad(SPEC + '\ntest("2", async () => {});\n', /1 つでない/);
  bad(SPEC.replace("await expect(", "await expect.soft("), /soft/);
  bad(SPEC.replace("process.env.APP_URL!", 'process.env.APP_URL!); await page.goto("http://app:8080/x?token=abc"'), /URL やトークン/);
  bad('import fs from "node:fs";\n' + SPEC, /ほかを読み込んで/);
  const no = extractSpec("作れない: 色の違いだけで確かめようが無い");
  assert.ok("problem" in no && no.unwritable);
});

/** 1 試行の小さな run（画面の課題 c1・仕事の流れの課題 c2・模擬の都合 c3）。 */
function makeRun(): string {
  const run = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-handoff-")), "r1");
  const trial = path.join(run, "trial-01");
  const src = path.join(run, "..", "src-app");
  for (const d of [path.join(trial, "snapshots"), path.join(trial, "screenshots"), src]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(src, "Dockerfile"), "");
  const world = {
    name: "w",
    actors: [{ id: "a1", name: "佐藤", role: "担当", workstation: "ws" }, { id: "a2", name: "鈴木", role: "上司", workstation: "ws2" }],
    infrastructure: { services: { pleiad: { kind: "pleiad", env: {} }, app: { kind: "app" }, mail: { kind: "mailpit" } }, workstations: {} },
  };
  const spec = (build: object, o: object = {}) => ({ web: { container: "web", port: 8080, path: "/", ready_timeout: 60 }, containers: { web: { build, environment: { PORT: "8080" }, volumes: [], depends_on: {} } }, setup: [], permissions: {}, versions: {}, notes: [], ...o });
  const apps = {
    pleiad: spec({ context: "/repo", dockerfile: "Dockerfile", args: {}, recipe: "pleiad", ref: "a".repeat(40) }),
    app: spec(
      { context: src, dockerfile: "Dockerfile", args: {} },
      { versions: { next: { containers: { web: { image: "example/app:2", environment: {}, volumes: [], depends_on: {} } }, setup: [] } } },
    ),
  };
  const rw = { world, resolved: { pleiad: { repo: "/repo", ref: "HEAD", commit: "a".repeat(40) }, shared_files: [], apps, actor_locations: {} } };
  const wj = (f: string, o: unknown) => fs.writeFileSync(f, JSON.stringify(o));
  wj(path.join(trial, "resolved_world.json"), rw);
  wj(path.join(trial, "scenario.json"), { name: "s", start: "09:00", events: [], goals: [{ name: "申し込みを出した" }], stop: { at: "10:00" } });
  wj(path.join(trial, "metrics.json"), { goals: [{ name: "申し込みを出した", reached: false }], outcome: { completed: false } });
  const fact = (id: string, t: number, type: string, o: object) => JSON.stringify({ id, t, tc: "09:01:00", w: "", type, ...o });
  fs.writeFileSync(
    path.join(trial, "facts.jsonl"),
    [
      fact("f0001", 1000, "action_result", { actor: "a1", kind: "browser", action: "click", ok: true }),
      fact("f0002", 2000, "http_error", { actor: "a1", method: "POST", status: 500, url: "http://app:8080/x?token=SECRETTOKEN123" }),
      fact("f0003", 3000, "mail_sent", { actor: "a1", from: "a1@example.test", to: ["a2@example.test"], subject: "相談", body: "本文は入れない" }),
      fact("f0004", 3500, "ai_reply", { text_excerpt: "代役の返事の中身" }),
    ].join("\n") + "\n",
  );
  const step = (step: number, t: number, action: object, result: string, o: object = {}) => JSON.stringify({ step, t, tc: "09:01:00", w: "", actor: "a1", observation_excerpt: "", thought: "胸の内の考え", action, result, llm: null, ...o });
  fs.writeFileSync(
    path.join(trial, "actors.jsonl"),
    [
      step(1, 500, { type: "read_mail", id: "m1" }, "メールの本文そのもの"),
      step(2, 1000, { type: "goto", url: "http://app:8080/?token=SECRETTOKEN123" }, "開きました。", { snapshot: "snapshots/002.txt" }),
      step(3, 2000, { type: "click", ref: "e1" }, "「保存」を押しました。", { snapshot: "snapshots/003.txt" }),
      step(4, 2500, { type: "select", ref: "e2", option: "備品" }, "「区分」の一覧で「備品」を選びました。"),
      step(5, 3000, { type: "send_mail", to: ["a2@example.test"], subject: "相談", body: "本文は入れない" }, "送りました。"),
    ].join("\n") + "\n",
  );
  for (const n of ["002", "003"]) fs.writeFileSync(path.join(trial, "snapshots", `${n}.txt`), "申し込み\nhttp://app:8080/\n\n- button \"保存\"\n");
  fs.writeFileSync(path.join(trial, "screenshots", "003.jpg"), "img");
  const finding = (title: string, cause: string, o: object = {}) => ({
    title, signature: title, cause, severity: "high", effect: "goal_not_reached", actor: "a1", steps: [3, 5],
    evidence: { facts: ["f0002", "f0003", "f0004"], screenshots: ["screenshots/003.jpg"] },
    observed: `${title}ことが起きた`, actor_view: "分からない", impact: "仕事が止まった", ...o,
  });
  const cluster = (id: string, title: string, cause: string, index: number) => ({ id, title, cause, severity: "high", members: [{ trial: 1, index }], trials: [1], k: 1, n: 1, rate: 1 });
  wj(path.join(run, "judge.json"), {
    run_dir: run, model: "m", n: 1, llm: { calls: 0, cost_usd: 0, wall_ms: 0 },
    trials: [{ trial: 1, dir: "runs\\r1\\trial-01", model: "m", findings: [finding("保存しただけで送ったと出る", "app_ux", { visual_check: { result: "human_reproducible" }, root_cause: "知らせの文が保存と送信で同じ", fix: "知らせを分ける" }), finding("頼んだ内容が行き違う", "work_process"), finding("ref が古い", "simulation_artifact")], rejected: [], llm: {} }],
    clusters: [cluster("c1", "保存しただけで送ったと出る", "app_ux", 0), cluster("c2", "頼んだ内容が行き違う", "work_process", 1), cluster("c3", "ref が古い", "simulation_artifact", 2)],
  });
  return run;
}

function fakeLlm(...answers: string[]): LlmProvider & { calls: LlmRequest[] } {
  const calls: LlmRequest[] = [];
  return {
    name: "fake",
    calls,
    async complete(req) {
      calls.push(req);
      return { text: answers[Math.min(calls.length - 1, answers.length - 1)], usage: { inputTokens: 1, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0 }, costUsd: 0.01, wallMs: 1 };
    },
  };
}
const judgement = (run: string) => JSON.parse(fs.readFileSync(path.join(run, "judge.json"), "utf8")) as RunJudgement;
const quiet = () => {};

test("判定が欠けたら、以前の課題一覧が残っていても受け渡さない", () => {
  const run = makeRun();
  const j = judgement(run);
  j.trials[0].status = "failed";
  fs.writeFileSync(path.join(run, "judge.json"), JSON.stringify(j));
  assert.throws(() => writeHandoffs(run), /判定できなかった/);
});

test("自動テスト: 直す前の版で通ったものは書き直させ、期待の確かめで失敗したら採る。開くアプリは画面の URL から決める", async () => {
  const run = makeRun();
  const llm = fakeLlm(answer(SPEC), answer(SPEC));
  const results: PwResult[] = [{ status: "passed", duration_ms: 1 }, failed(NOT_MET)];
  const ran: SpecRunInput[] = [];
  const r = await generateAndRunSpecs(run, judgement(run), { llm, log: quiet, runTest: async (i) => (ran.push(i), results[ran.length - 1]) });
  const s = r.specs[0];
  assert.equal(s.status, "adopted");
  assert.equal(s.app, "app");
  assert.deepEqual(s.expected, ["送っていないのに送ったと読めない"]);
  assert.equal(s.attempts.length, 2);
  assert.match(llm.calls[1].prompt, /直す前の版で通った/);
  assert.doesNotMatch(llm.calls[0].prompt, /SECRETTOKEN123/);
  const code = fs.readFileSync(path.join(run, "specs", "c1.spec.ts"), "utf8");
  assert.match(code, /APP_URL=<app の入口の URL>/);
  assert.equal(fs.existsSync(path.join(run, "specs", "rejected", "c1.spec.ts")), false);
});

test("自動テスト: 条件に合わないまま終わったら採らず、rejected/ に置いて理由を残す", async () => {
  const run = makeRun();
  const r = await generateAndRunSpecs(run, judgement(run), { llm: fakeLlm(answer(SPEC)), repair: 0, log: quiet, runTest: async () => ({ status: "passed", duration_ms: 1 }) });
  assert.equal(r.specs[0].status, "rejected");
  assert.equal(r.specs[0].file, "specs/rejected/c1.spec.ts");
  assert.match(r.specs[0].reason!, /通った/);
  assert.equal(fs.existsSync(path.join(run, "specs", "c1.spec.ts")), false);
});

test("包み: 事実と読み取りを分け、テストと次のコマンドを持ち、トークン・メールの本文・考え・代役の返事を入れない", async () => {
  const run = makeRun();
  await generateAndRunSpecs(run, judgement(run), { llm: fakeLlm(answer(SPEC)), log: quiet, runTest: async () => failed(NOT_MET) });
  const r = writeHandoffs(run);
  assert.deepEqual(r.packages.map((p) => [p.id, p.kind, p.test]), [["c1", "app", true], ["c2", "work", false]]);
  const dir = path.join(run, "handoff", "c1");
  const json = fs.readFileSync(path.join(dir, "handoff.json"), "utf8");
  const md = fs.readFileSync(path.join(dir, "handoff.md"), "utf8");
  const work = fs.readFileSync(path.join(run, "handoff", "c2", "handoff.md"), "utf8");
  for (const text of [json, md, work]) assert.doesNotMatch(text, /SECRETTOKEN123|本文は入れない|メールの本文そのもの|胸の内の考え|代役の返事の中身/);
  const h = JSON.parse(json);
  assert.deepEqual(h.frequency, { k: 1, n: 1, trials: [1] });
  assert.equal(h.blocked[0].name, "佐藤");
  assert.deepEqual(h.blocked[0].goals, [{ name: "申し込みを出した", reached: false }]);
  assert.deepEqual(h.expected, [{ text: "送っていないのに送ったと読めない", from: "test" }]);
  assert.ok(h.records.steps.length >= 3);
  // 一覧から選ぶ手も、欄の名前と値で読める
  assert.ok(h.records.steps.some((s: { action: string }) => s.action === "欄に入力: 区分「備品」"), JSON.stringify(h.records.steps));
  assert.ok(fs.existsSync(path.join(dir, "c1.spec.ts")));
  assert.ok(fs.existsSync(path.join(dir, "screenshots", "t1-003.jpg")));
  for (const heading of ["## 次にすること", "## 直ったと言える条件", "## 起きたこと（記録の事実）", "## AI の評価役の読み取り（事実ではなく、推測を含む）", "## 確かでないこと"]) assert.ok(md.includes(heading), heading);
  assert.match(md, /cli\.js" verify ".*c1" --app app=.* --test-only/);
  assert.match(md, /HTTP の失敗 500 POST http:\/\/app:8080\/x\?token=\*\*\*/);
  // 評価役の原因の見立ては、推測の節にだけ置く
  assert.ok(md.indexOf("原因の見立て: 知らせの文が保存と送信で同じ") > md.indexOf("## AI の評価役の読み取り"));
  assert.ok(md.indexOf("評価役の案（指示ではない。直し方は自分で決める）: 知らせを分ける") > md.indexOf("## AI の評価役の読み取り"));
  // 仕事の流れの課題は、決まりや手順書を直す道を示し、やり取りを材料として持つ
  assert.match(work, /アプリの直しとは限らない/);
  assert.match(work, /a1@example\.test → a2@example\.test: メール 件名「相談」/);
  assert.match(work, /--world <直した World の YAML>/);
});

test("確かめ直しの判定: テストと比較の両方を見る。知らない判定の言葉はそのまま出す", () => {
  const v = (test: "passed" | "failed" | null, diff?: { status: string; rate_change: number } | null) => verifyVerdict({ test, diff }).verdict;
  assert.equal(v("passed", { status: "unclear", rate_change: -1 }), "言えない");
  const resolved = (reached: number) => ({ status: "resolved", rate_change: -1, counts: { a: { k: 6, reached: 6 }, b: { k: 0, reached } } });
  const appeared = { status: "scene_new", rate_change: 0, scene_new: { note: "以前からあった可能性" },
    counts: { a: { k: 0, reached: 0 }, b: { k: 5, reached: 5 } } };
  for (const test of [null, "passed"] as const) {
    const result = verifyVerdict({ test, diff: appeared });
    assert.equal(result.verdict, "言えない");
    assert.match(result.reason, /以前からあった可能性/);
  }
  const gone = { ...resolved(0), status: "scene_gone", scene_gone: { note: "完了 6/6 → 6/6。仕事が途中で止まっていないかを確かめてください。" } };
  assert.equal(v("passed", gone), "言えない");
  assert.match(verifyVerdict({ test: null, diff: gone }).reason, /完了 6\/6.*途中で/);
  assert.equal(v("passed", resolved(0)), "言えない");
  assert.equal(v(null, resolved(0)), "言えない");
  assert.equal(v(null, { status: "resolved", rate_change: -1 }), "言えない");
  assert.equal(v(null, { status: "reduced", rate_change: -0.5 }), "減った");
  assert.equal(v(null, { status: "increased", rate_change: 0.5 }), "増えた");
  assert.equal(v("failed", { status: "resolved", rate_change: -1 }), "直っていない");
  assert.equal(v("passed"), "テストは通った");
  assert.equal(v("passed", resolved(6)), "直った");
  assert.equal(v(null, resolved(6)), "直った");
  const once = { ...resolved(1), status: "unclear" };
  const fixed = verifyVerdict({ test: "passed", diff: once });
  assert.equal(fixed.verdict, "直った");
  assert.match(fixed.reason, /テスト.*通った.*場面まで進んだ 1 回で起きなかった/);
  assert.match(verifyVerdict({ test: "passed", diff: resolved(0) }).reason, /テストは通ったが、流し直しでは確かめられていない/);
  once.counts.b.k = 1;
  assert.equal(v("passed", once), "残っている");
  assert.equal(v(null, null), "言えない");
  assert.equal(v(null, { status: "future_status", rate_change: -0.3 }), "future_status");
  // 比較がほかの課題とまとめた行は、残っていてもこの課題のことだとは言えない
  const grouped = verifyVerdict({ test: null, diff: { ...once, rate_change: 0, a_members: ["c2", "c3"] } });
  assert.equal(grouped.verdict, "言えない");
  assert.match(grouped.reason, /c2・c3/);
  // まだ起きたときは、比較が何と結び付けたかを読めるようにする
  const matched = verifyVerdict({ test: "passed", diff: { ...once, rate_change: 0, b: { title: "別の知らせ" }, match: { reason: "原因の鍵が一致" } } });
  assert.match(matched.reason, /「別の知らせ」（根拠: 原因の鍵が一致）/);
});

test("直した版の指し方: フォルダー・版の名前・git の版と環境変数。元の World は変えない", () => {
  const run = makeRun();
  const rw = JSON.parse(fs.readFileSync(path.join(run, "trial-01", "resolved_world.json"), "utf8")) as ResolvedWorld;
  const before = structuredClone(rw);
  const next = path.join(run, "..", "fixed");
  fs.mkdirSync(next);
  fs.writeFileSync(path.join(next, "Dockerfile"), "");
  const out = applyVersion(rw, { app: next, pleiad: "fix-branch" }, { app: { FLAG: "1" } }, () => "b".repeat(40));
  assert.equal(out.resolved.apps.app.containers.web.build!.context, path.resolve(next));
  assert.deepEqual(out.resolved.apps.app.containers.web.environment, { PORT: "8080", FLAG: "1" });
  assert.deepEqual(out.resolved.apps.app.versions.next.containers.web.environment, { FLAG: "1" });
  assert.equal(out.resolved.apps.pleiad.containers.web.build!.ref, "b".repeat(40));
  assert.equal(out.resolved.pleiad.commit, "b".repeat(40));
  assert.equal(applyVersion(rw, { app: "next" }, {}).resolved.apps.app.containers.web.image, "example/app:2");
  assert.deepEqual(rw, before);
  assert.throws(() => applyVersion(rw, { mail: "x" }, {}), /指せるのは: pleiad, app/);
  assert.throws(() => applyVersion(rw, { app: run }, {}), /Dockerfile が無い/);
  assert.throws(() => applyVersion(rw, { app: "no-such-version" }, {}, () => null), /版の名前でも、フォルダーでも、git の版でもない/);
});

test("包みのコマンドは、WorldSim の外のフォルダー（直すアプリのリポジトリ）から打てる", () => {
  const here = process.cwd();
  const root = findRoot();
  process.chdir(os.tmpdir());
  try {
    assert.equal(findRoot(), root);
  } finally {
    process.chdir(here);
  }
});

// 仕事の種類が多い・長い資料: 仕事の一覧、いくつかの 1 日、まだ動かしていない仕事、長い書類の分け方（AI は決まった返事をする代役）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DAY_CHARS, nextDay, pagesOf, pick, rankJobs, type Job } from "../src/core/intake-jobs.ts";
import { IntakeError, type Claim, type Source } from "../src/core/intake.ts";
import { zeroUsage, type LlmProvider, type LlmRequest } from "../src/core/llm.ts";
import { addDay, checkIntakeWorld, intake, JOBS_A_DAY } from "../src/intake.ts";
import { readIntake, setValue } from "../src/intake-store.ts";
import { loadScenario, loadWorld } from "../src/load.ts";
import { analyzeRun } from "../src/run-analysis.ts";
import { runTrials } from "../src/trials.ts";

const temp = (t: { after: (f: () => void) => void }) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-days-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const guess = { from: [], guess: "例として置いた" };
const code = (c: string) => (e: unknown) => e instanceof IntakeError && e.code === c;
const WORKS = Array.from({ length: 8 }, (_, i) => `届いた用件${i + 1}に返事をする`);

/** 用件 1 つが 1 つの仕事になる職場。skip の文は、仕事に分ける返事から何度でも漏らす。other の決まりは一覧に無い仕事、split の決まりは混ざった仕事のことを言っている。 */
function fake(o: { skip?: string; cannot?: string[]; rules?: string[]; other?: string; split?: string } = {}): LlmProvider & { seen: LlmRequest[] } {
  const seen: LlmRequest[] = [];
  let day = 0;
  const answer = (req: LlmRequest): object => {
    const p = req.prompt;
    if (req.actorId === "intake-read") return { type: "file", use: "inside", about: "own", date: null, names: [], claims: !p.includes(WORKS[0]) ? [] : [...WORKS.map((w) => ({ kind: "task", text: w, quotes: [w] })), { kind: "rule", text: "返事は当日中", quotes: ["返事は当日中にする。"] }, ...(o.rules ?? []).map((x) => ({ kind: "rule", text: x, quotes: [x] }))] };
    if (req.actorId === "intake-said") return { answers: [...p.matchAll(/^資料 [0-9a-f]+: 組 (\d+)$/gm)].map((m) => ({ i: Number(m[1]), ok: true })) };
    if (req.actorId === "intake-jobs") {
      const asked = [...p.matchAll(/^(s\d+\.\d+) (.*)$/gm)].filter((m) => (WORKS.includes(m[2]) || m[2] === o.other) && m[2] !== o.skip);
      return { jobs: asked.map((m, i) => ({ id: `n${i + 1}`, name: m[2], who: ["受付"] })), of: asked.map((m, i) => ({ claim: m[1], job: `n${i + 1}` })) };
    }
    if (req.actorId === "intake-sort") return { of: [...p.matchAll(/^(s\d+\.\d+) (.*)$/gm)].map((m) => ({ claim: m[1], jobs: m[2] === o.other ? ["other", "j1"] : ["j2", "j99"] })) };
    if (req.actorId === "intake-split") return { jobs: [...p.matchAll(/^(s\d+\.\d+) (.*)$/gm)].filter((m) => m[2] === o.split).flatMap((m) => ["取り出した仕事", "取り出した別の仕事", "取り出したお仕事"].map((name) => ({ from: "j2", name, who: [], claims: [m[1], "s9.9"] }))) };
    if (req.actorId === "intake-same") return { same: [[...p.matchAll(/^(j\d+) (取り出した仕事|取り出したお仕事)$/gm)].map((m) => m[1]), ["j98", "j99"]] };
    if (req.actorId === "intake-build") {
      day++;
      const today = [...(/今日の仕事\n([\s\S]*?)\n終わり/.exec(p)![1]).matchAll(/^(j\d+) (.*?)(?:（受付）)?: ([^\n]*)$/gm)].filter((m) => !o.cannot?.includes(m[1]));
      const from = { from: today[0][3].trim().split(" "), guess: "" };
      const person = (id: string, name: string, goal: string) => ({ id, name, role: "受付", ...guess, goal: { text: goal, ...from }, waits: true, knows: [] });
      return {
        name: "受付の職場", place: { name: "事務室", ...guess }, start: { at: "09:00", ...guess }, stop: { at: "11:00", ...guess },
        people: [person("ishida", "石田", `${day} 日目の用件が届いたら、返事をする`), day === 1 ? person("aoki", "青木", "石田を手伝う") : person("ueno", "上野", "新しい用件を受ける")],
        files: day === 1 ? [] : [{ path: `控え${day}.md`, content: "空", ...guess }],
        events: [{ kind: "mail", time: { at: "09:10", ...guess }, sender: "kyaku", sender_name: "お客さん", to: ["ishida"], subject: `${day} 日目の用件`, body: "お願いします。", ...from }],
        jobs: (o.cannot ?? []).map((id) => ({ id, cannot: "体を使う作業" })),
        tasks: today.map((m) => ({ job: m[1], name: m[2], done: { sender: "ishida", to: "kyaku", words: [m[2]] }, from: m[3].trim().split(" "), guess: "" })),
        cannot: [], conflicts: [],
      };
    }
    if (req.actorId.startsWith("judge-verify")) return { reviews: [] };
    if (req.actorId.startsWith("judge")) return req.actorId === "judge-cluster" ? { clusters: [] } : { findings: [] };
    if (req.actorId.startsWith("burden")) return { burdens: [] };
    if (req.actorId === "intake-match") return { matches: [] };
    return { thought: "", action: { type: "finish" } };
  };
  return { name: "fake", seen, complete: async (req) => {
    seen.push({ ...req, prompt: req.prompt });
    return { text: JSON.stringify(answer(req)), usage: zeroUsage(), costUsd: 0, wallMs: 0 };
  } } as LlmProvider & { seen: LlmRequest[] };
}
function make(t: Parameters<typeof temp>[0], provider: LlmProvider, days?: number, more = "") {
  const folder = temp(t);
  fs.writeFileSync(path.join(folder, "手順.md"), `${WORKS.join("\n")}\n返事は当日中にする。\n${more}`);
  return intake(folder, { base: temp(t), name: "uketsuke", provider, days, log: () => {} });
}

test("いくつかの 1 日: 人と書類は使い回し、出来事の番号は重ならず、入らない仕事は残る", async (t) => {
  const llm = fake(), r = await make(t, llm, 2);
  assert.equal(r.jobs.length, 8);
  assert.deepEqual([1, 2, null].map((d) => r.jobs.filter((j) => j.day === d).length), [JOBS_A_DAY, 8 - JOBS_A_DAY, 0]);
  assert.deepEqual(r.days.map((s) => s.events.map((e) => e.id)), [["e1"], ["d2e1"]]);
  assert.deepEqual(r.world.actors.map((a) => a.name), ["石田", "青木", "上野"]);
  // もう居る人の仕事は変えず、別の日の分は知っていることに足す。アドレスの知識は、増えた人を含む
  assert.equal(r.world.actors[0].goal, "1 日目の用件が届いたら、返事をする");
  assert.ok(r.world.actors[0].initial_knowledge.includes("受け持ち: 2 日目の用件が届いたら、返事をする"));
  assert.ok(r.world.actors.every((a) => a.initial_knowledge[0].includes("ueno@example.test")));
  for (const [k, b] of Object.entries(r.basis)) assert.ok(b.status === "fact" ? b.from.length : b.why, k);
  assert.ok(r.basis["day2.events[0].at"] && r.basis["day2.goals[1]"] && !r.basis["day2.goals[2]"]);
  assert.deepEqual(r.paper.jobs!.map((j) => j.day).sort(), r.jobs.map((j) => j.day).sort());

  const state = readIntake(r.dir)!;
  assert.deepEqual([state.place!.days.length, state.place!.edited, state.jobs.length], [2, false, 8]);
  assert.deepEqual(state.place!.fixes.map((f) => f.path), ["events[0].at", "stop", "start", "day2.events[0].at", "day2.stop", "day2.start"]);
  const now = setValue(r.dir, "day2.events[0].at", "09:30").place!;
  assert.deepEqual([now.days[1].events[0].at, now.days[0].events[0].at, now.basis["day2.events[0].at"].by, now.basis["events[0].at"].by], ["09:30", "09:10", "person", "ai"]);
  // 2 つ目の 1 日だけを流すときも、根拠を確かめられる
  const file = path.join(r.dir, "world.yaml"), { world } = loadWorld(file);
  assert.ok(checkIntakeWorld(file, world, loadScenario(path.join(r.dir, "scenario-2.yaml"), world)));
  assert.equal(readIntake(r.dir)!.place!.basis["events[0]"].by, "ai");
});

test("短い資料は 1 日だけ作り、残りの仕事は、選んで足せる。人が直した所は変わらない", async (t) => {
  const llm = fake(), r = await make(t, llm);
  const left = r.jobs.filter((j) => j.day === null);
  assert.deepEqual([r.days.length, left.length], [1, 8 - JOBS_A_DAY]);
  setValue(r.dir, "events[0].at", "09:40");
  setValue(r.dir, "actors[0].goal", "人が書いた仕事");
  const o = { provider: llm, log: () => {} };
  for (const ids of [[], ["j99"], [r.jobs.find((j) => j.day === 1)!.id]]) await assert.rejects(addDay(r.dir, ids, o), code("bad_value"));
  const more = await addDay(r.dir, [left[0].id], o);
  assert.deepEqual([more.days.length, more.jobs.find((j) => j.id === left[0].id)!.day, more.jobs.filter((j) => j.day === null).length], [2, 2, 1]);
  assert.deepEqual([more.days[0].events[0].at, more.world.actors[0].goal, more.basis["events[0].at"].by], ["09:40", "人が書いた仕事", "person"]);
  assert.equal(readIntake(r.dir)!.progress.state, "done");
  assert.ok(!more.paper.guesses.some((g) => g.path === "events[0].at"), "人が決めた時刻は、もう推測ではない");
});

test("仕事を黙って落とさない: 分ける返事から漏れた文は聞き直し、それでも漏れれば 1 つの仕事に、動かせない仕事は理由と一緒に残る", async (t) => {
  const llm = fake({ skip: WORKS[3], cannot: ["j1"] }), r = await make(t, llm);
  assert.equal(llm.seen.filter((q) => q.actorId === "intake-jobs").length, 2);
  assert.ok(r.jobs.some((j) => j.name === WORKS[3]));
  assert.equal(new Set(r.jobs.flatMap((j) => j.claims).filter((c) => r.claims.find((x) => x.id === c)!.kind === "task")).size, 8);
  assert.deepEqual(r.jobs.filter((j) => j.cannot).map((j) => [j.id, j.day, j.cannot]), [["j1", null, "体を使う作業"]]);
});

test("決まりの形でだけ書いてある仕事と、ほかの仕事に混ざった仕事も一覧に出る。見直すのは長い資料だけ", async (t) => {
  const rules = ["断るときは上長に知らせる。", "取り下げは記録して知らせる。", ...Array.from({ length: 6 }, (_, i) => `決まり${i + 1}を守る。`)];
  const run = async (more: string) => {
    const llm = fake({ rules, other: rules[0], split: rules[1] }), r = await make(t, llm, 1, `${rules.join("\n")}\n${more}`);
    const of = (text: string) => r.jobs.filter((j) => j.claims.includes(r.claims.find((c) => c.text === text)!.id)).map((j) => j.name);
    return { looks: llm.seen.filter((q) => q.actorId === "intake-split").length, of, jobs: r.jobs.length };
  };
  const long = await run("関わりの無い説明。\n".repeat(3000));
  assert.deepEqual([long.looks, long.jobs, long.of(rules[0]), long.of(rules[1])], [1, 11, [rules[0]], ["取り出した仕事", "取り出した別の仕事"]]);
  assert.deepEqual(long.of(rules[2]), [WORKS[1]], "ほかの決まりは、もとの仕事に残る");
  const short = await run("");
  assert.deepEqual([short.looks, short.jobs, short.of(rules[1])], [0, 9, []]);
});

test("違う 1 日を 1 つの Run に: 回数は同じ 1 日の中で数え、後から足した 1 日も同じ一覧に入る", async (t) => {
  const llm = fake(), r = await make(t, llm, 2), out = temp(t);
  const run = (more: object) => runTrials({ world: r.world, baseDir: r.dir, scenario: r.days[0], outDir: out, runs: 2, provider: llm, log: () => {}, ...more });
  const judged = () => llm.seen.filter((q) => q.actorId === "judge").length;
  await run({});
  fs.writeFileSync(path.join(out, "intake.json"), JSON.stringify(r.paper));
  const analyze = () => analyzeRun(out, { specs: "none", judgeLlm: llm, log: () => {} });
  const goals = (a: Awaited<ReturnType<typeof analyze>>) => [a.aggregate.n, a.aggregate.goals.map((g) => g.n)];
  assert.deepEqual(goals(await analyze()), [2, Array(6).fill(2)]);
  const before = judged();
  const s = await run({ scenario: r.days[1], append: true });
  assert.deepEqual(s.trials.map((x) => [x.trial, x.status]), [[1, "ok"], [2, "ok"], [3, "ok"], [4, "ok"]]);
  assert.deepEqual(goals(await analyze()), [4, Array(8).fill(2)]);
  assert.equal(judged(), before * 2, "前の回は判定し直さない");
  const names = [1, 2, 3, 4].map((n) => JSON.parse(fs.readFileSync(path.join(out, `trial-0${n}`, "scenario.json"), "utf8")).name);
  assert.deepEqual(names, [r.days[0].name, r.days[0].name, r.days[1].name, r.days[1].name]);
});

const source = (over: Partial<Source> = {}): Source => ({ id: "s1", title: "手引/規程.md", type: "file", at: "", got_by: "person", about: "own", use: "inside", date: null, sha256: "", chars: 0, ...over });

test("長い書類: 1 度に読める長さに分け、中身は 1 字も落とさない", () => {
  const text = Array.from({ length: 30 }, (_, i) => `## ${i + 1} の節\n${"決まりの文が続く。".repeat(30)}\n\n`).join("");
  const pages = pagesOf(source(), text);
  assert.ok(pages.length > 3 && pages.every((p) => p.text.length <= 2300));
  assert.equal(pages.map((p) => p.text).join(""), text);
  assert.equal(new Set(pages.map((p) => p.path)).size, pages.length);
  assert.match(pages[0].path, /^手引\/規程\/01 1 の節\.md$/);
  assert.deepEqual(pagesOf(source(), "短い").map((p) => p.path), ["手引/規程.md"]);
  // 切れ目の無い文と、表
  assert.equal(pagesOf(source(), "字".repeat(9000)).map((p) => p.text).join("").length, 9000);
  const rows = Array.from({ length: 400 }, (_, i) => `${i},申し込み,受付\n`), csv = pagesOf(source({ title: "一覧.csv" }), `番号,用件,担当\n${rows.join("")}`);
  assert.ok(csv.length > 1 && csv.every((p) => p.text.startsWith("番号,用件,担当\n") && p.text.length <= 2300));
  assert.equal(csv.map((p) => p.text.split("\n").slice(1).join("\n")).join(""), rows.join(""));
});

test("1 日に渡す量は、資料の長さに比例しない", () => {
  const texts = Array.from({ length: 200 }, (_, i) => `${i} 番の決まり。${"長い説明。".repeat(200)}`);
  const pages = texts.flatMap((text, i) => pagesOf(source({ id: `s${i}`, title: `${i}.md` }), text));
  const claims = texts.map((_, i): Claim => ({ id: `s${i}.1`, kind: i % 2 ? "rule" : "task", text: `${i} 番の決まりを守る${"と".repeat(300)}`, status: "fact", from: [{ source: `s${i}`, at: "", quote: `${i} 番の決まり。` }], by: "ai" }));
  const sorted = claims.map((c, i) => ({ id: c.id, text: c.text, jobs: [`j${(i >> 1) % 2}`] }));
  const jobs = rankJobs([{ id: "j0", name: "a", who: [] }, { id: "j1", name: "b", who: ["受付"] }], sorted, claims);
  assert.equal(jobs[0].id, "j1", "条件の数が同じなら、関わる人の多い仕事が先");
  const got = pick(jobs, claims, pages, sorted), size = (xs: { text: string }[]) => xs.reduce((n, x) => n + x.text.length, 0);
  assert.ok(size(got.claims) + size(got.pages) <= DAY_CHARS && got.pages.length && got.claims.length);
  assert.ok(got.named.length, "入りきらない書類は、名前だけを渡す");
  const small = pick(jobs, claims.slice(0, 2), pages.slice(0, 2), sorted);
  assert.deepEqual([small.claims.length, small.pages.length, small.named.length], [2, 2, 0], "短ければ全部を渡す");
});

test("次の 1 日: 先頭の仕事と、同じ人・同じ決まりを使う仕事を選ぶ。動かした物・動かせない物は選ばない", () => {
  const job = (id: string, who: string[], claims: string[], over: Partial<Job> = {}): Job => ({ id, name: id, who, claims, counts: { people: 0, rules: 0, times: 0, messages: 0 }, day: null, ...over });
  const jobs = [job("j1", ["受付"], ["a"], { day: 1 }), job("j2", ["受付"], ["a"]), job("j3", ["倉庫"], ["b"]), job("j4", ["受付"], ["a"]), job("j5", ["受付"], ["a"], { cannot: "体を使う" })];
  assert.deepEqual(nextDay(jobs, 2).map((j) => j.id), ["j2", "j4"]);
  assert.deepEqual(nextDay(jobs, 9).map((j) => j.id), ["j2", "j4", "j3"]);
});

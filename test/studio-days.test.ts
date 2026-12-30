// Studio の口だけで、いくつかの 1 日を動かして課題を探す。CLI は本物を子の処理で流し、AI だけが決まった返事をする。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { addDay, intake } from "../src/intake.ts";
import { readIntake } from "../src/intake-store.ts";
import { pidAlive } from "../src/alive.ts";
import { runDays } from "../src/run-days.ts";
import { zeroUsage } from "../src/core/llm.ts";
import { serveStudio, type StudioServer } from "../src/studio.ts";
import { fake, WORKS } from "./days-ai.ts";
import { serveIntakeAi, type IntakeAi } from "./intake-ai.ts";

const keep = { ...process.env };
let root = "", srv: StudioServer, ai: IntakeAi, first = "";

const call = async (method: string, p: string, body?: unknown, token = "t") => {
  const r = await fetch(`${srv.origin}/api${p}`, { method, headers: { "x-studio-token": token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};
const get = async (p: string) => (await call("GET", p)).body;
const post = (p: string, body: unknown = {}) => call("POST", p, body);
async function until<T>(what: string, f: () => Promise<T | undefined | false | null>): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const v = await f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`待っても来ない: ${what}`);
}
const ends = (id: string) => until("処理の終わり", async () => {
  const j = await get(`/job/${id}`);
  return j.status !== "running" && j;
});
const started = async (p: string, body: unknown) => {
  const r = await post(p, body);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return r.body;
};
const run = (body: object) => started("/run", { llm: "claude", analyze: true, ...body });
const row = async (id: string) => (await get("/index")).runs.find((r: any) => r.id === id);
const runDir = (id: string) => path.join(root, "runs", id);
const pidOf = (id: string): number => JSON.parse(fs.readFileSync(path.join(runDir(id), "progress.json"), "utf8")).pid;
const marks = async (name: string) => (await get(`/intake/${name}`)).place.day_marks as { edited_at: number | null; ran_at: number | null; run: string | null }[];
const waits = (marks: { edited_at: number | null; ran_at: number | null }[]) => marks.map((m) => m.ran_at === null || (m.edited_at !== null && m.edited_at > m.ran_at));
/** 子の処理も、AI の呼び出しも残っていない。 */
const quiet = async (pid: number) => {
  await until("子の処理の終わり", async () => !pidAlive(pid));
  await until("呼び出しの終わり", async () => ai.waiting() === 0);
};

/** 3 つの 1 日がある職場。まだ動かしていない仕事が 1 つ残る。 */
async function place(name: string) {
  const folder = path.join(root, `資料-${name}`), base = path.join(root, ".worldsim", "intake"), o = { provider: fake(), log: () => {} };
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "手順.md"), `${WORKS.join("\n")}\n返事は当日中にする。\n`);
  const made = await intake(folder, { ...o, base, name, days: 1 });
  const [a, b] = made.jobs.filter((j) => j.day === null);
  await addDay(made.dir, [a.id], o);
  // 3 つ目の 1 日は、残りの仕事のうち 1 つで作る。最後の 1 つを残すため、一覧に 1 つ足す
  fs.appendFileSync(path.join(made.dir, "jobs.jsonl"), `${JSON.stringify({ ...b, id: "j20", name: "あとで足す仕事" })}\n`);
  await addDay(made.dir, [b.id], o);
  return made.dir;
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-studio-days-"));
  ai = await serveIntakeAi();
  Object.assign(process.env, ai.env);
  srv = await serveStudio({ port: 0, root, token: "t" });
  await place("uketsuke");
});
beforeEach(() => ai.release());
after(async () => {
  await srv.close();
  await ai.close();
  process.env = keep;
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("3 日を動かすと、同じ処理のまま課題を探し、1 つの一覧になる。どの試行がどの 1 日か、進み、かかった時間が分かる", async () => {
  assert.deepEqual(waits(await marks("uketsuke")), [true, true, true]);
  const jobs = (await get("/intake/uketsuke")).place.paper.jobs;
  assert.deepEqual([jobs[0].who, jobs.find((j: any) => j.id === "j20").day], [["受付"], null]);

  ai.allow.judge = 0;
  const job = await run({ intake: "uketsuke", days: [1, 2, 3] });
  first = job.run_id;
  assert.deepEqual([job.kind, job.status, job.days, job.n, job.intake, job.left_ms], ["run", "running", [1, 2, 3], 1, "uketsuke", null]);
  assert.equal((await post("/run", { intake: "uketsuke", days: [1] })).status, 409);
  const judging = await until("分析に移る", async () => {
    const j = await get(`/job/${job.id}`);
    return j.kind === "analyze" && j.progress && ai.waiting() > 0 && j;
  });
  assert.deepEqual([judging.status, judging.progress, judging.left_ms], ["running", { done: 0, total: 7 }, null], "前の分析が無ければ、見込みは出さない");
  assert.deepEqual((await row(first)).last, { stage: "analyze", status: "running" });
  ai.release();
  const done = await ends(job.id);
  assert.deepEqual([done.kind, done.status, done.progress], ["analyze", "ok", { done: 7, total: 7 }]);

  const v = await get(`/run/${first}`);
  assert.deepEqual(v.summary.trials.map((t: any) => [t.trial, t.day, t.status]), [[1, 1, "ok"], [2, 2, "ok"], [3, 3, "ok"]]);
  assert.deepEqual(v.trials.map((t: any) => t.day), [1, 2, 3]);
  assert.ok(v.analysis.issues && v.analysis.wall_ms > 0 && v.analysis.judged === 3);
  const r = await row(first);
  assert.deepEqual([r.analyzed, r.days, r.last], [true, [1, 2, 3], { stage: "analyze", status: "ok" }]);
  const now = await marks("uketsuke");
  assert.deepEqual([waits(now), now.map((m) => m.run)], [[false, false, false], [first, first, first]]);
});

test("日付順の番号で一覧・帯・根拠・実行と課題に渡す日がそろう", async () => {
  const folder = path.join(root, "order"), works = Array.from({ length: 13 }, (_, i) => "用件" + (i + 1) + "の確認");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "手順.md"), works.join("\n") + "\n返事は当日中にする。");
  const provider = fake({ build(d, n) {
    d.date = { at: n === 1 ? "2026-10-20" : "2026-10-19", weekday: n === 1 ? "火" : "月", from: d.tasks[0].from, guess: "" };
    if (n === 3) d.start.at = "08:45";
    Object.assign(d.events[0], { from: [], guess: "例" });
  } }, works);
  const made = await intake(folder, { base: path.join(root, ".worldsim", "intake"), name: "order", days: 3, provider, log: () => {} });
  const view = (await get("/intake/order")).place;
  assert.deepEqual(view.days.map((s: any) => [s.date, s.start]), [["2026-10-19", "08:45"], ["2026-10-19", "09:00"], ["2026-10-20", "09:00"]]);
  assert.deepEqual(made.scenario, view.days[0]);
  const names = [made.world.name, made.world.name + "（2 つ目の 1 日）", made.world.name + "（3 つ目の 1 日）"];
  assert.deepEqual((await get("/index")).intakes.find((x: any) => x.name === "order").days.map((d: any) => d.name), names);
  assert.equal(view.edited, false);
  for (const [i, s] of made.days.entries()) {
    assert.equal(s.name, names[i]);
    assert.deepEqual(s.goals?.map((g) => g.name), made.jobs.filter((j) => j.day === i + 1).map((j) => j.name));
  }
  await post("/intake/order/value", { path: "events[0].at", value: "09:30" });
  await post("/intake/order/confirm", { path: "day2.events[0].at" });
  const job = await run({ intake: "order", days: [1, 2, 3] });
  assert.equal((await ends(job.id)).status, "ok");
  const v = await get("/run/" + job.run_id);
  assert.deepEqual(v.trials.map((t: any) => t.day), [1, 2, 3]);
  assert.equal(v.analysis.judged, 3);
  const report = JSON.parse(fs.readFileSync(path.join(runDir(job.run_id), "intake.json"), "utf8"));
  assert.deepEqual(report.jobs, made.paper.jobs);
  const events = report.guesses.filter((g: any) => g.event);
  assert.deepEqual(events.map((g: any) => g.event), ["e1", "d2e1", "d3e1"]);
  assert.deepEqual(events.map((g: any) => g.text.includes("09:10")), [false, false, true]);
});

test("直した 1 日だけが「まだ動かしていない」に戻る。人の仕事を直すと全部の日が戻る。合っているとしただけでは戻らない", async () => {
  await post("/intake/uketsuke/confirm", { path: "events[0].at" });
  await post("/intake/uketsuke/value", { path: "day3.stop", value: "11:00" });
  assert.deepEqual(waits(await marks("uketsuke")), [false, false, false]);
  await post("/intake/uketsuke/value", { path: "day2.events[0].at", value: "09:20" });
  assert.deepEqual(waits(await marks("uketsuke")), [false, true, false]);
  assert.deepEqual(waits((await get("/index")).intakes.find((x: any) => x.name === "uketsuke").days), [false, true, false]);
  assert.equal((await post("/run", { intake: "uketsuke", days: [2], add_to: first })).status, 409, "直した後の職場は、前の Run に混ぜない");
  await post("/intake/uketsuke/value", { path: "day2.events[0].at", value: "09:10" });
  await post("/intake/uketsuke/value", { path: "actors[0].goal", value: "人が書いた仕事" });
  assert.deepEqual(waits(await marks("uketsuke")), [true, true, true]);
});

test("1 日を足して、その日だけを動かすと、前の一覧と 1 つにまとまる。足すのも、足した日を動かすのも、途中で止めれば前のまま", async () => {
  const whole = await run({ intake: "uketsuke", days: [1, 2, 3] });
  assert.equal((await ends(whole.id)).status, "ok");
  const id = whole.run_id, files = () => ["analysis.json", "judge.json", "summary.json", "intake.json"].map((f) => fs.readFileSync(path.join(runDir(id), f), "utf8"));

  // 足している途中で止める
  ai.allow.build = 0;
  const cut = await started("/intake/uketsuke/add", { jobs: ["j20"] });
  assert.deepEqual([cut.kind, cut.jobs, cut.progress], ["intake", ["j20"], { done: 0, total: 1 }]);
  await until("組み立て", async () => ai.waiting() > 0);
  await post(`/job/${cut.id}/stop`);
  assert.equal((await ends(cut.id)).status, "stopped");
  await until("呼び出しの終わり", async () => ai.waiting() === 0);
  const still = await get("/intake/uketsuke");
  assert.deepEqual([still.state, still.place.days.length], ["done", 3]);

  ai.release();
  const add = await started("/intake/uketsuke/add", { jobs: ["j20"] }), added = await ends(add.id);
  assert.deepEqual([added.status, added.progress], ["ok", { done: 1, total: 1 }], added.log_tail.join("\n"));
  assert.equal((await get("/intake/uketsuke")).place.days[3].date, "2026-10-22");
  assert.deepEqual(waits(await marks("uketsuke")), [false, false, false, true]);
  assert.equal((await post("/intake/uketsuke/add", { jobs: ["j20"] })).status, 400);

  // 足した日を動かしている途中で止める
  const was = files();
  ai.allow.other = 1;
  const half = await run({ intake: "uketsuke", days: [4], add_to: id });
  await until("手を待つ", async () => ai.waiting() > 0);
  assert.deepEqual((await get(`/job/${half.id}`)).progress.trials.map((t: any) => [t.trial, t.day, t.done, t.until]), [[4, 4, false, "12:00"]]);
  const pid = pidOf(id);
  await post(`/job/${half.id}/stop`);
  assert.equal((await ends(half.id)).status, "stopped");
  await quiet(pid);
  assert.deepEqual(files(), was);
  assert.deepEqual([(await get(`/run/${id}`)).trials.length, (await row(id)).stopped], [3, false]);

  ai.release();
  const from = ai.steps.length, more = await run({ intake: "uketsuke", days: [4], add_to: id });
  const end = await ends(more.id);
  assert.deepEqual([more.run_id, end.status, end.progress], [id, "ok", { done: 9, total: 9 }]);
  const v = await get(`/run/${id}`);
  assert.deepEqual([v.summary.trials.map((t: any) => t.day), v.analysis.aggregate.n, v.analysis.judged], [[1, 2, 3, 4], 4, 1]);
  assert.ok(ai.steps.slice(from).includes("judge"));
  assert.deepEqual(waits(await marks("uketsuke")), [false, false, false, false]);
});

test("Run の途中で止めると、課題は探さない。分析の途中で止めると、書きかけを残さず、もう一度始められる", async () => {
  ai.allow.other = 2;
  const a = await run({ intake: "uketsuke", days: [1, 2] });
  await until("手を待つ", async () => ai.waiting() > 0);
  const pid = pidOf(a.run_id);
  await post(`/job/${a.id}/stop`);
  const stopped = await ends(a.id);
  assert.deepEqual([stopped.kind, stopped.status], ["run", "stopped"]);
  await quiet(pid);
  const cut = await row(a.run_id);
  assert.deepEqual([cut.stopped, cut.analyzed, cut.last], [true, false, { stage: "run", status: "stopped" }]);
  assert.equal((await post("/run", { intake: "uketsuke", days: [3], add_to: a.run_id })).status, 409);

  ai.release();
  ai.allow.judge = 1;
  const b = await run({ intake: "uketsuke", days: [1, 2] });
  const seen = await until("判定を待つ", async () => {
    const j = await get(`/job/${b.id}`);
    return j.kind === "analyze" && ai.waiting() > 0 && j;
  });
  assert.ok(seen.left_ms === null || seen.left_ms > 0);
  const child = pidOf(b.run_id);
  await post(`/job/${b.id}/stop`);
  assert.equal((await ends(b.id)).status, "stopped");
  await quiet(child);
  const half = await row(b.run_id);
  assert.deepEqual([half.stopped, half.analyzed, half.last], [false, false, { stage: "analyze", status: "stopped" }]);
  assert.deepEqual(fs.readdirSync(runDir(b.run_id)).filter((f) => /judge|analysis|digest|tmp/.test(f)), []);

  ai.release();
  const again = await started("/analyze", { run: b.run_id });
  assert.equal((await ends(again.id)).status, "ok");
  assert.equal((await row(b.run_id)).analyzed, true);
});

test("1 日だけ失敗したら、動いた日の分で続ける。失敗した日は、最後に動いた時刻が分かる。全部失敗したら続けない", async () => {
  const dir = await place("shippai"), { world, days, paper } = readIntake(dir)!.place!;
  // 2 つ目の 1 日だけ、連絡を見た所で落ちる
  const provider = { name: "fake", complete: async (req: { prompt: string }) => {
    if (/2 日目の用件(?!が届いたら)/.test(req.prompt)) throw new Error("落ちた");
    return { text: JSON.stringify({ thought: "", action: { type: "finish" } }), usage: zeroUsage(), costUsd: 0, wallMs: 0 };
  } };
  const go = (id: string, nos: number[]) => runDays({ world, baseDir: dir, scenario: days[nos[0] - 1], more: nos.slice(1).map((d) => days[d - 1]), days: nos, runs: 1, concurrency: 1, paper, analyze: true, outDir: runDir(id), provider, log: () => {} });
  assert.ok((await go("ichibu", [1, 2, 3])).analysis);
  const v = await get("/run/ichibu"), r = await row("ichibu");
  assert.deepEqual(v.summary.trials.map((t: any) => [t.day, t.status, "at" in t]), [[1, "ok", false], [2, "error", true], [3, "ok", false]]);
  assert.deepEqual([v.summary.trials[1].at, v.summary.trials[1].error], ["09:10", "落ちた"]);
  assert.deepEqual([r.analyzed, r.last], [true, { stage: "analyze", status: "ok" }]);
  assert.deepEqual(waits(await marks("shippai")), [false, true, false]);

  assert.equal((await go("zenbu", [2])).analysis, undefined);
  const none = await row("zenbu");
  assert.deepEqual([none.analyzed, none.last], [false, { stage: "run", status: "error" }]);
});

test("サーバーを開き直しても、進みが分かり、止められる。終わっていれば結果が分かる", async () => {
  ai.allow.other = 3;
  const reopen = async () => {
    await srv.close();
    srv = await serveStudio({ port: 0, root, token: "t" });
  };
  const a = await run({ intake: "uketsuke", days: [1, 2] });
  await until("手を待つ", async () => ai.waiting() > 0);
  await reopen();
  const [mine] = (await get("/jobs")).jobs;
  assert.deepEqual([mine.kind, mine.run_id, mine.intake, mine.days, mine.status], ["run", a.run_id, "uketsuke", [1, 2], "running"]);
  assert.ok(mine.progress.trials.length > 0);
  assert.equal((await post("/run", { intake: "uketsuke", days: [1] })).status, 409);
  const pid = pidOf(a.run_id);
  assert.equal((await post(`/job/${mine.id}/stop`)).body.stopping, true);
  assert.equal((await ends(mine.id)).status, "stopped");
  await quiet(pid);
  const r = await row(a.run_id);
  assert.deepEqual([r.stopped, r.running, r.last.status], [true, false, "stopped"]);

  // 開き直した後に終わる
  ai.release();
  ai.allow.judge = 0;
  const b = await run({ intake: "uketsuke", days: [1, 2] });
  await until("分析に移る", async () => (await get(`/job/${b.id}`)).kind === "analyze" && ai.waiting() > 0);
  await reopen();
  const [next] = (await get("/jobs")).jobs;
  assert.deepEqual([next.kind, next.progress], ["analyze", { done: 0, total: 5 }]);
  ai.release();
  assert.equal((await ends(next.id)).status, "ok");
  assert.equal((await row(b.run_id)).analyzed, true);

  // 処理ごと落ちた Run は、止まった物として開ける。足している途中なら、足す前に戻る
  ai.allow.other = 1;
  const c = await run({ intake: "uketsuke", days: [3], add_to: b.run_id });
  await until("手を待つ", async () => ai.waiting() > 0);
  await srv.close();
  process.kill(pidOf(c.run_id), "SIGKILL");
  await quiet(pidOf(c.run_id));
  srv = await serveStudio({ port: 0, root, token: "t" });
  assert.deepEqual((await get("/jobs")).jobs, []);
  const back = await row(b.run_id);
  assert.deepEqual([back.analyzed, back.stopped, back.days, back.last], [true, false, [1, 2], { stage: "run", status: "stopped" }]);
  assert.equal((await get(`/run/${b.run_id}`)).trials.length, 2);
});

test("無い日・重なった日・使えない Run・トークンの無い呼び出しを断り、何も始めない", async () => {
  const bad = async (body: object) => (await post("/run", { intake: "uketsuke", ...body })).status;
  assert.deepEqual([await bad({ days: [] }), await bad({ days: "1" }), await bad({ days: [1, 1] }), await bad({ days: [1, 9] }), await bad({ days: [0] })], [400, 400, 400, 404, 404]);
  assert.deepEqual([await bad({ add_to: "../x" }), await bad({ add_to: "nai" }), await bad({ intake: "../x", days: [1] })], [400, 404, 400]);
  assert.equal((await post("/run", { world: "a", scenario: "b", analyze: true })).status, 404);
  const add = async (jobs: unknown, name = "uketsuke") => (await post(`/intake/${encodeURIComponent(name)}/add`, { jobs })).status;
  assert.deepEqual([await add([]), await add("j1"), await add(["j99"]), await add(["j1", "--no-run"]), await add(["j1"], "../x"), await add(["j1"], "nai")], [400, 400, 400, 400, 400, 404]);
  assert.equal((await call("POST", "/intake/uketsuke/add", { jobs: ["j20"] }, "x")).status, 401);
  assert.deepEqual((await get("/jobs")).jobs.filter((j: any) => j.status === "running"), []);
  assert.equal(readIntake(path.join(root, ".worldsim", "intake", "uketsuke"))!.progress.state, "done");
});

test("残りの見込みは、職場の中の時刻の進みと、前の分析の時間から出す。材料がそろうまでは出さない", async (t) => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-studio-left-")), at = (...p: string[]) => path.join(other, "runs", ...p);
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  const write = (file: string, v: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof v === "string" ? v : JSON.stringify(v));
  };
  const min = 60_000, fact = (tc: string) => `${JSON.stringify({ id: "f1", type: "event_fired", tc })}\n`;
  const state = { stage: "run", status: "running", pid: process.pid, studio: true, started: Date.now(), intake: "a", analyze: true, days: [1, 2], n: 1, before: 0, concurrency: 1, trials: [{ trial: 1, day: 1, started: Date.now() - 10 * min }] };
  write(at("now", "progress.json"), state);
  write(at("now", "intake.json"), { name: "a" });
  write(at("now", "trial-01", "scenario.json"), { name: "a", start: "09:00", stop: { at: "17:00" } });
  write(at("now", "trial-01", "facts.jsonl"), fact("11:00:00"));
  const s = await serveStudio({ port: 0, root: other, token: "t" });
  t.after(() => s.close());
  const left = async () => {
    const [j] = ((await (await fetch(`${s.origin}/api/jobs`, { headers: { "x-studio-token": "t" } })).json()) as any).jobs;
    return [j.kind, j.left_ms === null ? null : Math.round(j.left_ms / min), j.progress.trials?.[0]?.now ?? null];
  };
  assert.deepEqual(await left(), ["run", null, "11:00"], "前の分析が無い");
  write(at("old", "analysis.json"), { wall_ms: 5 * min, judged: 3 });
  // 2 時間 / 8 時間を 10 分で進んだので、残り 30 分。待っている 1 日が 40 分、分析が 5 分
  assert.deepEqual(await left(), ["run", 75, "11:00"]);
  write(at("now", "trial-01", "facts.jsonl"), fact("09:30:00"));
  assert.deepEqual(await left(), ["run", null, "09:30"], "進みが足りない");
  write(at("now", "progress.json"), { ...state, stage: "analyze", started: Date.now() - 2 * min, steps: { done: 1, total: 5 } });
  assert.deepEqual(await left(), ["analyze", 3, null]);
  write(at("now", "progress.json"), { ...state, stage: "analyze", started: Date.now() - 9 * min, steps: { done: 4, total: 5 } });
  assert.deepEqual(await left(), ["analyze", null, null], "前の分析より長くかかっている");
});

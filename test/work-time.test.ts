import assert from "node:assert/strict";
import test from "node:test";
import { buildRows, buildWorkTimeline } from "../src/core/judge.ts";
import { MemoryEnvironment } from "../src/core/memory-env.ts";
import { createParts } from "../src/core/parts.ts";
import { runWorld } from "../src/core/run.ts";
import { parseClock } from "../src/core/schema.ts";
import { MemoryStore } from "../src/core/store.ts";
import { parseScenario, parseWorld } from "../src/core/validate.ts";
import { office } from "../src/embed/office.ts";
import { ScriptedProvider } from "../src/llm/scripted.ts";

const parts = createParts();
const base = office({
  name: "office",
  people: [
    { id: "staff", name: "担当者", role: "申請", goal: "申請書を書く" },
    { id: "lead", name: "責任者", role: "確認", goal: "申請書を確認する", behavior: "reactive" },
  ],
});
const dir = "/mnt/shared/requests";
const file = { name: "備品申請", minutes: 25, when: { new_files: { dir } } };
const write = (name: string) => ({ type: "write_file", path: dir + "/" + name, content: "備品" });
const finish = { type: "finish" };
const start = parseClock("09:00");
const urgent = {
  id: "urgent", type: "external", at: "09:10",
  action: { kind: "mail", from: "desk@example.test", to: ["staff@example.test", "lead@example.test"], subject: "至急", body: "確認してください" },
};

async function run(work_time: object[] | undefined, actions: object[], options = {}) {
  const world = parseWorld({ ...base, ...(work_time ? { work_time } : {}) }, parts);
  const scenario = parseScenario({ name: "requests", start: "09:00", stop: { at: "11:00" }, ...options }, world, parts);
  const llm = new ScriptedProvider({ staff: [...actions, finish].map((action) => ({ thought: "", action })) });
  const r = await runWorld({ world, scenario, env: new MemoryEnvironment(world), store: new MemoryStore(), llm, runId: "requests" });
  return { ...r, work: r.facts.filter((f) => f.type === "work_time"), prompts: llm.calls.map((c) => c.prompt) };
}

test("作業で 3 時間飛ぶと環境と組み込みの操作とメールが同じ日時を受け取る", async () => {
  const world = parseWorld({ ...base, work_time: [{ ...file, minutes: 180 }] }, parts);
  const scenario = parseScenario({ name: "clock", date: "2030-01-02", start: "09:00", stop: { at: "15:00" } }, world, parts);
  const observed: number[] = [];
  class Timed extends MemoryEnvironment {
    async setTime(ms: number) { observed.push(ms); }
  }
  const env = new Timed(world);
  const llm = new ScriptedProvider({ staff: [write("a"), { type: "check" }, finish].map(action => ({ thought: "", action })) });
  let stamp = 0;
  const { steps } = await runWorld({ world, scenario, env, store: new MemoryStore(), llm, runId: "clock", actions: [{
    name: "check", description: "日時を確認", seconds: 10, async run(_, ctx) {
      stamp = ctx.nowMs;
      await ctx.notify("lead", "日時", "確認");
      return "ok";
    },
  }] });
  assert.deepEqual(observed.slice(0, 2), [steps[0].t, steps[0].t + 180 * 60_000]);
  assert.equal(stamp, Date.parse("2030-01-02T00:00:00+09:00") + steps[1].t);
  assert.equal(Date.parse(env.inbox[0].created), stamp);
});

test("新しい書類ごとに本人だけが時間を使う。再保存では増えず、途中の連絡は後で見える", async () => {
  const r = await run([file], [write("a"), write("a"), write("b")], { events: [urgent] });
  assert.equal(r.work.length, 2);
  assert.deepEqual(r.work[0].people, ["staff"]);
  assert.equal(r.steps.find((s) => s.actor === "lead")?.began, parseClock("09:10"));
  const turns = r.steps.filter((s) => s.actor === "staff");
  assert.deepEqual(turns.map((s, i) => s.began! - (turns[i - 1]?.t ?? start)), [0, 25 * 60_000, 0, 25 * 60_000]);
  assert.match(r.prompts[2], /備品申請.*25 分/);
  assert.match(r.prompts[2], /09:25/);
  assert.match(r.prompts[2], /至急/);
  assert.doesNotMatch(r.prompts[3], /25 分かかりました/);
});

test("打ち合わせは一緒に終わり、発言と急ぎの連絡が残る。評価役にも時間帯が見える", async () => {
  const meeting = { name: "打ち合わせ", minutes: 40, people: ["staff", "lead"], when: {
    message_exists: { from: "staff@example.test", to: "lead@example.test", body_contains: ["相談"] },
  } };
  const r = await run([meeting], [{ type: "say", text: "相談です" }], { events: [urgent] });
  assert.equal(r.work.length, 1);
  assert.deepEqual(r.steps.slice(1).map((s) => s.began! - r.steps[0].t), [40 * 60_000, 40 * 60_000]);
  for (const prompt of r.prompts.slice(1)) {
    assert.match(prompt, /打ち合わせ.*40 分/);
    assert.match(prompt, /至急/);
  }
  assert.match(r.prompts[2], /相談です/);
  assert.match(buildWorkTimeline(buildRows(r.facts, r.steps), r.steps), /打ち合わせ.*staff.*lead.*09:00:0\d.*09:40:0\d/);
});

test("停止条件と同じ手で始まる仕事を完了時間に含める。期限をまたぐと未完了", async () => {
  const stop = { when: file.when, at: "10:00" };
  const r = await run([file], [write("a")], { stop });
  assert.equal(r.metrics.outcome.completion_min, Math.round((r.steps[0].t - start) / 6000 + 250) / 10);
  const late = await run([file], [write("a")], { stop: { ...stop, at: "09:15" } });
  assert.equal(late.stop_reason, "stop_time");
  assert.equal(late.meta.virtual_end_ms, parseClock("09:15"));
  assert.equal(late.metrics.outcome.completion_min, null);
  assert.equal(late.steps.length, 1);
});

test("設定を省くと操作時間だけ。外から届いたメールでは仕事を始めない", async () => {
  const plain = await run(undefined, [write("a")]);
  assert.equal(plain.steps[1].began, plain.steps[0].t);
  assert.equal(plain.work.length, 0);
  const rule = { name: "確認", minutes: 5, when: { mail_exists: { subject: "至急" } } };
  const r = await run([rule], [{ type: "wait", minutes: 20 }, { type: "send_mail", to: ["lead@example.test"], subject: "至急", body: "確認" }], { events: [urgent] });
  assert.equal(r.work.length, 1);
  assert.equal(r.work[0].actor, "staff");
  assert.equal(r.work[0].t, r.steps.find((s) => s.actor === "staff" && (s.action as { type: string }).type === "send_mail")!.t);
});

test("組み込んだアプリの申請ごとに時間を使い、別の手では加算しない", async () => {
  const rule = { name: "備品申請", minutes: 10, when: { app_event: { name: "submitted" } } };
  const world = parseWorld({ ...base, work_time: [rule] }, parts);
  const scenario = parseScenario({ name: "requests", start: "09:00", stop: { at: "10:00" } }, world, parts);
  const actions = [{ name: "submit", description: "申請", run: () => ({ message: "受付", events: [{ name: "submitted" }] }) }];
  const llm = new ScriptedProvider({ staff: ["submit", "inbox", "submit", "finish"].map((type) => ({ action: { type } })) });
  const r = await runWorld({ world, scenario, actions, env: new MemoryEnvironment(world), store: new MemoryStore(), llm, runId: "app" });
  assert.equal(r.facts.filter((f) => f.type === "work_time").length, 2);
  assert.equal(r.steps[1].began! - r.steps[0].t, 600_000);
});

test("時間と参加者を開始前に検証する", () => {
  for (const bad of [{ minutes: 0 }, { people: ["unknown"] }]) {
    assert.throws(() => parseWorld({ ...base, work_time: [{ ...file, ...bad }] }, parts), /work_time/);
  }
});

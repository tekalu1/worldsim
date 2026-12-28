// 途中の変化（欠勤・復帰・依頼の集中・決まりの変更）を、中核だけ（メモリの実行環境と台本の AI）で起こす。
import assert from "node:assert/strict";
import test from "node:test";
import { planBranchEvents } from "../src/checkpoint.ts";
import type { ResumeState, RunHandle, RunSnapshot } from "../src/core/environment.ts";
import { MemoryEnvironment } from "../src/core/memory-env.ts";
import { createParts } from "../src/core/parts.ts";
import { runWorld } from "../src/core/run.ts";
import { parseClock, type Scenario, type World } from "../src/core/schema.ts";
import { MemoryStore, readJson, readJsonl } from "../src/core/store.ts";
import { parseScenario, parseWorld } from "../src/core/validate.ts";
import { demoScripts } from "../src/llm/demo.ts";
import { ScriptedProvider } from "../src/llm/scripted.ts";
import { loadScenario, loadWorld } from "../src/load.ts";

const parts = createParts();
const A = "a@example.test";
const B = "b@example.test";
const C = "c@example.test";
const BOSS = "boss@example.test";

const prof = { browser: "mid", files: "mid", mail: "mid" };
const world = () =>
  parseWorld(
    {
      name: "small_office",
      infrastructure: {
        services: {},
        workstations: { "ws-a": { location: "room", mail: A }, "ws-b": { location: "room", mail: B }, "ws-c": { location: "annex", mail: C } },
      },
      actors: [
        { id: "aoki", name: "青木 花", role: "担当", goal: "依頼を片付ける", tool_proficiency: prof, workstation: "ws-a" },
        { id: "baba", name: "馬場 学", role: "承認", goal: "承認する", tool_proficiency: prof, workstation: "ws-b", behavior: "reactive" },
        { id: "chiba", name: "千葉 実", role: "経理", goal: "精算する", tool_proficiency: prof, workstation: "ws-c", behavior: "reactive" },
      ],
      topology: { locations: [{ id: "room", name: "事務室" }, { id: "annex", name: "別室" }], access: [{ from: "room", to: "annex" }] },
    },
    parts,
  );

const mailEvent = (id: string, at: string, to: string, subject = "依頼") => ({ id, type: "external", at, action: { kind: "mail", from: BOSS, to: [to], subject, body: "お願いします" } });
const absence = (at: string, actor = "baba", extra: object = {}) => ({ id: `absence_${actor}`, type: "state_change", at, action: { kind: "absence", actor, ...extra } });
const back = (at: string, actor = "baba") => ({ id: `return_${actor}`, type: "state_change", at, action: { kind: "return", actor } });
const scenarioOf = (w: World, events: object[], extra: object = {}) => parseScenario({ name: "changes", start: "09:00", events, stop: { at: "11:00" }, ...extra }, w, parts);

const step = (action: object) => ({ thought: "", action });
const send = (to: string, subject: string) => step({ type: "send_mail", to: [to], subject, body: "確認してください" });
const say = (to: string | undefined, text: string) => step({ type: "say", ...(to ? { to } : {}), text });
const wait = (minutes: number) => step({ type: "wait", minutes });
const finish = step({ type: "finish" });

type Script = ConstructorParameters<typeof ScriptedProvider>[0];

async function run(w: World, scenario: Scenario, script: Script, o: { env?: MemoryEnvironment; resume?: ResumeState } = {}) {
  const env = o.env ?? new MemoryEnvironment(w);
  const store = new MemoryStore();
  const llm = new ScriptedProvider(script);
  const result = await runWorld({ world: w, scenario, env, store, llm, runId: "t", resume: o.resume });
  const facts = readJsonl<any>(store, "facts.jsonl");
  const steps = readJsonl<any>(store, "actors.jsonl");
  return {
    ...result,
    env,
    store,
    facts,
    of: (type: string) => facts.filter((f) => f.type === type),
    stepsOf: (actor: string) => steps.filter((s) => s.actor === actor),
    promptsOf: (actor: string) => llm.calls.filter((c) => c.actorId === actor).map((c) => c.prompt),
    mailsFrom: (from: string) => env.inbox.filter((m) => m.from === from),
  };
}

test("欠勤の間は動かず、読まず、声も届かない。復帰したら溜まったメールから始め、自動返信は相手 1 人に 1 回", async () => {
  const w = world();
  const scenario = scenarioOf(w, [absence("09:00", "baba", { auto_reply: "本日は不在です" }), back("09:30")]);
  const r = await run(w, scenario, {
    aoki: [say("馬場さん", "あとで案を送ります"), send(B, "確認1"), send(B, "確認2"), wait(60), finish],
    baba: [send(A, "返事"), finish],
  });

  assert.ok(r.stepsOf("baba").length > 0);
  assert.ok(r.stepsOf("baba").every((s) => s.t >= parseClock("09:30")), "欠勤の間は 1 手も打たない");
  assert.deepEqual(r.of("mail_received").filter((f) => f.actor === "baba").map((f) => [f.subject, f.t >= parseClock("09:30")]).sort(), [["確認1", true], ["確認2", true]]);
  assert.deepEqual(r.mailsFrom(B).map((m) => [m.subject, m.to]), [["自動返信: 確認1", [A]], ["返事", [A]]]);

  const said = r.of("say")[0];
  assert.deepEqual([said.heard_by, said.absent], [["chiba"], ["baba"]]);
  const prompts = r.promptsOf("aoki");
  assert.match(prompts[0], /## 部屋の様子\n- 馬場 学の席には誰もいません。/);
  assert.match(prompts[1], /（馬場 学は席にいません）/);
  assert.doesNotMatch(prompts.at(-1)!, /部屋の様子/);
  assert.doesNotMatch(r.promptsOf("baba")[0], /あとで案を送ります/, "いない間の声は、戻っても聞こえない");

  assert.equal(r.of("actor_absent")[0].t, parseClock("09:00"));
  assert.deepEqual(r.of("mail_held").map((f) => [f.actor, f.from, f.subject]), [["baba", A, "確認1"], ["baba", A, "確認2"]]);
  const returned = r.of("actor_returned")[0];
  assert.deepEqual([returned.t, returned.absent_ms, returned.waiting_mails.length], [parseClock("09:30"), 30 * 60_000, 2]);
  assert.deepEqual(r.metrics.absence, { baba: { unable_min: 30, held_mails: 2 } });
  assert.match(r.store.readText("digest.md")!, /欠勤で動けなかった時間: baba 30 分（待たせたメール 2 通）/);
});

test("手の途中で欠勤になった人は、その手が終わってから止まる", async () => {
  const w = world();
  // 書くのに 2 分より長くかかる文書の途中で欠勤になる
  const long = step({ type: "write_file", path: "/mnt/shared/plan.md", content: "案".repeat(100) });
  const scenario = scenarioOf(w, [absence("09:01", "aoki"), back("09:30", "aoki")]);
  const r = await run(w, scenario, { aoki: [long, finish] });
  const written = r.stepsOf("aoki")[0].t;
  assert.ok(written > parseClock("09:02"));
  assert.equal(r.of("actor_absent")[0].finishing_ms, written - parseClock("09:01"));
  assert.equal(r.of("file_created")[0].t, written, "書き終わってから置かれる");
  assert.deepEqual(r.stepsOf("aoki").map((s) => s.began), [parseClock("09:00"), parseClock("09:30")]);
  assert.equal(r.metrics.absence.aoki.unable_min, Math.round((parseClock("09:30") - written) / 6000) / 10);
  // 手が終わる前に復帰すれば、何も止まらない
  const quick = await run(w, scenarioOf(w, [absence("09:01", "aoki"), back("09:02", "aoki")]), { aoki: [long, finish] });
  assert.deepEqual(quick.stepsOf("aoki").map((s) => s.began), [parseClock("09:00"), written]);
  assert.equal(quick.metrics.absence.aoki.unable_min, 0);
});

test("待っている間に欠勤した人は、すぐ止まる。待ちが終わる時刻になっても動かない", async () => {
  const w = world();
  const r = await run(w, scenarioOf(w, [absence("09:05", "aoki"), mailEvent("m", "09:10", A)]), { aoki: [wait(30), finish] });
  assert.equal(r.of("actor_absent")[0].finishing_ms, undefined);
  assert.equal(r.stepsOf("aoki").length, 1);
  assert.equal(r.stop_reason, "quiescent");
});

test("復帰の予定が無い欠勤の人だけが残ったら止まり、予定があれば時計を進める", async () => {
  const w = world();
  const events = [absence("09:00"), mailEvent("m", "09:10", B)];
  const gone = await run(w, scenarioOf(w, events), { aoki: [finish] });
  assert.equal(gone.stop_reason, "quiescent");
  assert.equal(gone.stepsOf("baba").length, 0);
  assert.equal(gone.of("mail_held").length, 1);
  assert.equal(gone.of("actor_returned").length, 0);
  assert.equal(gone.metrics.virtual.end, "09:10:00");
  assert.deepEqual(gone.metrics.absence, { baba: { unable_min: 10, held_mails: 1 } });

  const later = await run(w, scenarioOf(w, [...events, back("10:45")]), { aoki: [finish], baba: [finish] });
  assert.deepEqual(later.stepsOf("baba").map((s) => s.began), [parseClock("10:45")]);
});

test("何もすることが無いまま欠勤した人は、何も届いていなければ復帰しても動き出さない", async () => {
  const w = world();
  const r = await run(w, scenarioOf(w, [absence("09:10", "aoki"), back("09:40", "aoki")]), { aoki: [finish] });
  assert.equal(r.stepsOf("aoki").length, 1);
});

test("同じ時刻なら、欠勤と復帰が先に効く（届いた依頼は、欠勤なら待たされ、復帰ならそのまま受け取る）", async () => {
  const w = world();
  const r = await run(w, scenarioOf(w, [mailEvent("m1", "09:05", B, "朝の依頼"), absence("09:05", "baba", { auto_reply: "不在です" }), mailEvent("m2", "09:20", B, "昼の依頼"), back("09:20")]), {
    aoki: [finish],
    baba: [finish],
  });
  assert.deepEqual(r.of("mail_held").map((f) => f.subject), ["朝の依頼"]);
  assert.deepEqual(r.mailsFrom(B).map((m) => [m.subject, m.to]), [["自動返信: 朝の依頼", [BOSS]]]);
  assert.deepEqual(r.stepsOf("baba").map((s) => s.began), [parseClock("09:20")]);
});

test("欠勤していない人の復帰と、欠勤中の人の欠勤は、起きなかったと分かる事実になる", async () => {
  const w = world();
  const r = await run(w, scenarioOf(w, [back("09:05"), absence("09:10"), { ...absence("09:20"), id: "again" }]), { aoki: [finish] });
  assert.deepEqual(r.of("event_fired").map((f) => [f.event_id, f.ok]), [["return_baba", false], ["absence_baba", true], ["again", false]]);
});

test("自動返信は、返事が届いたことにはならない（件名で自動返信と指定すれば数える）", async () => {
  const w = world();
  const goals = [
    { name: "返事が来た", when: { mail_exists: { from: B, to: A } } },
    { name: "不在の通知が来た", when: { mail_exists: { from: B, to: A, subject: "自動返信" } } },
  ];
  const r = await run(w, scenarioOf(w, [absence("09:00", "baba", { auto_reply: "不在です" })], { goals }), { aoki: [send(B, "確認"), finish] });
  assert.deepEqual(r.metrics.goals.map((g) => [g.name, g.reached]), [["返事が来た", false], ["不在の通知が来た", true]]);
});

test("2 人とも欠勤して自動返信があっても、返し合い続けない", async () => {
  const w = world();
  const scenario = scenarioOf(w, [absence("09:05", "aoki", { auto_reply: "不在" }), absence("09:05", "baba", { auto_reply: "不在" }), { id: "m", type: "external", at: "09:10", action: { kind: "mail", from: A, to: [B], subject: "確認", body: "お願いします" } }]);
  const r = await run(w, scenario, { aoki: [wait(30), finish] });
  assert.deepEqual(r.env.inbox.map((m) => m.subject), ["確認", "自動返信: 確認"]);
  assert.deepEqual(r.of("mail_held").map((f) => [f.actor, f.subject]), [["baba", "確認"], ["aoki", "自動返信: 確認"]]);
});

test("依頼の集中は、同じ時刻に別々のメールで届く。欠勤中の人には全部が待ち、自動返信は 1 回", async () => {
  const w = world();
  const burst = { id: "burst", type: "external", at: "09:05", action: { kind: "request_burst", from: BOSS, from_name: "部長", to: [A, B], requests: ["見積もり", "日程", "請求"].map((subject) => ({ subject, body: `${subject}をお願いします` })) } };
  const r = await run(w, scenarioOf(w, [burst, absence("09:05", "baba", { auto_reply: "不在です" })]), { aoki: [wait(30), finish] });
  assert.deepEqual(r.of("event_fired").map((f) => [f.kind, f.ok, f.requests]).at(-1), ["request_burst", true, 3]);
  assert.deepEqual(r.of("mail_sent").filter((f) => f.by === "event:burst").map((f) => [f.t, f.subject]), ["見積もり", "日程", "請求"].map((s) => [parseClock("09:05"), s]));
  assert.match(r.promptsOf("aoki").at(-1)!, /新しいメールが 3 通届いています/);
  assert.equal(r.of("mail_held").length, 3);
  assert.equal(r.mailsFrom(B).length, 1);
});

test("依頼が集中している最中に欠勤した人は、残りを持ったまま止まり、復帰して続ける", async () => {
  const w = world();
  const burst = { id: "burst", type: "external", at: "09:00", action: { kind: "request_burst", from: BOSS, to: [A], requests: [{ subject: "1", body: "1" }, { subject: "2", body: "2" }] } };
  const r = await run(w, scenarioOf(w, [burst, absence("09:01", "aoki"), back("09:30", "aoki")]), {
    aoki: [step({ type: "read_mail", id: "m1" }), step({ type: "write_file", path: "/mnt/shared/1.md", content: "1".repeat(2000) }), step({ type: "read_mail", id: "m2" }), finish],
  });
  assert.deepEqual(r.stepsOf("aoki").map((s) => [s.action.type, s.t >= parseClock("09:30")]), [["read_mail", false], ["write_file", false], ["read_mail", true], ["finish", true]]);
});

test("決まりの変更は、手順書を差し替えてから知らせる。欠勤中なら知らせは待つ", async () => {
  const w = world();
  const change = {
    id: "rule",
    type: "state_change",
    at: "09:10",
    action: {
      kind: "rule_change",
      notice: { from: BOSS, to: [A, B], subject: "手順の変更", body: "手順書を差し替えました" },
      files: [{ workstation: "ws-a", path: "/mnt/shared/rules.md", content: "新しい手順" }],
    },
  };
  const env = new MemoryEnvironment(w, { files: { "/mnt/shared/rules.md": "古い手順" } });
  const r = await run(w, scenarioOf(w, [absence("09:00"), change]), { aoki: [wait(60), step({ type: "read_file", path: "/mnt/shared/rules.md" }), finish] }, { env });
  assert.equal(env.fileMap.get("/mnt/shared/rules.md"), "新しい手順");
  assert.deepEqual(r.of("file_modified").map((f) => [f.by, f.path]), [["event:rule", "/mnt/shared/rules.md"]]);
  assert.deepEqual(r.of("mail_sent").map((f) => f.subject), ["手順の変更"]);
  assert.deepEqual(r.of("mail_held").map((f) => [f.actor, f.subject]), [["baba", "手順の変更"]]);
  assert.match(r.promptsOf("aoki").at(-1)!, /新しい手順/);
});

test("条件で起きる欠勤と復帰も、時刻で起きるものと同じに動く。誰も動けない間に届いたメールでも起きる", async () => {
  const w = world();
  const events = [
    // 青木が依頼を出した手のあとで、馬場がいなくなる
    { id: "off", type: "state_change", when: { mail_exists: { from: A, to: B } }, action: { kind: "absence", actor: "baba" } },
    // 上司の連絡が届いたら戻る（そのとき青木は作業を終えていて、誰の手も無い）
    mailEvent("call", "10:00", B, "戻ってください"),
    { id: "on", type: "state_change", when: { mail_exists: { from: BOSS, subject: "戻って" } }, action: { kind: "return", actor: "baba" } },
  ];
  const r = await run(w, scenarioOf(w, events), { aoki: [send(B, "承認のお願い"), finish], baba: [finish] });
  const off = r.of("actor_absent")[0];
  assert.equal(off.t, r.stepsOf("aoki")[0].t);
  assert.equal(off.finishing_ms, undefined, "馬場は寝ていたので、すぐいなくなる");
  assert.equal(r.of("actor_returned")[0].t, parseClock("10:00"));
  assert.deepEqual(r.stepsOf("baba").map((s) => s.began), [parseClock("10:00")]);

  // 自分の送信で欠勤の条件が満ちた人は、送り終えたところで止まる
  const self = await run(w, scenarioOf(w, [{ id: "off", type: "state_change", when: { mail_exists: { from: A } }, action: { kind: "absence", actor: "aoki" } }]), { aoki: [send(B, "先に送る"), finish], baba: [finish] });
  assert.equal(self.of("actor_absent")[0].t, self.stepsOf("aoki")[0].t);
  assert.equal(self.stepsOf("aoki").length, 1);
});

test("見本の Scenario（scenarios/busy_morning.yaml）は、4 つの変化がどれも起きる", async () => {
  const w = loadWorld("worlds/pleiad_team.yaml").world;
  const env = new MemoryEnvironment(w, { serviceUrls: { pleiad: "http://pleiad:7420/?token=x" }, screen: async () => ({ ok: true, result: { url: "http://pleiad:7420/", title: "Pleiad", snapshot: "" } }) });
  const r = await run(w, loadScenario("scenarios/busy_morning.yaml", w), demoScripts(), { env });
  assert.deepEqual(r.of("event_fired").filter((f) => !f.ok), []);
  assert.deepEqual(r.of("event_fired").map((f) => f.kind).filter((k) => k !== "mail"), ["absence", "request_burst", "rule_change", "return"]);
  assert.deepEqual(r.metrics.goals.filter((g) => g.name === "確認が済んだ").map((g) => g.at_min! >= 60), [true], "佐藤さんの確認は、戻った後");
});

test("欠勤の途中から分岐しても、欠勤の状態・待っているメール・自動返信を済ませた相手・まだ来ていない復帰が引き継がれる", async () => {
  const w = world();
  const scenario = scenarioOf(w, [
    absence("09:00", "baba", { auto_reply: "不在です" }),
    mailEvent("before", "09:10", B, "前の依頼"),
    mailEvent("after", "09:30", B, "後の依頼"),
    back("09:45"),
  ]);

  class Stopping extends MemoryEnvironment {
    snap: RunSnapshot | null = null;
    mailsAtSnap: MemoryEnvironment["inbox"] = [];
    async atRest(handle: RunHandle, now: number, next: { at: number } | null) {
      if (this.snap || !next || next.at < parseClock("09:30")) return null;
      this.snap = structuredClone(handle.snapshot());
      this.mailsAtSnap = structuredClone(this.inbox);
      return "checkpoint_done" as const;
    }
  }
  const parent = new Stopping(w);
  await run(w, scenario, { aoki: [finish], baba: [finish] }, { env: parent });
  const snap = parent.snap!;
  assert.deepEqual(snap.actors.baba.absence?.replied, [BOSS]);

  const t = snap.engine.now;
  const plan = planBranchEvents(scenario, { virtual_t_ms: t, fired_events: snap.firedEvents });
  const env = new MemoryEnvironment(w);
  env.inbox.push(...parent.mailsAtSnap);
  const resume: ResumeState = {
    startMs: t,
    baselineFiles: snap.baselineFiles,
    firedEvents: snap.firedEvents,
    timedEvents: plan.timed,
    pendingEvents: plan.pending,
    actors: snap.actors,
    engineActors: snap.engine.actors,
    actorOrder: snap.engine.actor_order,
    heard: snap.heard as ResumeState["heard"],
  };
  const child = await run(w, scenario, { aoki: [finish], baba: [finish] }, { env, resume });
  assert.equal(child.of("actor_absent")[0].carried_over, true);
  assert.equal(child.mailsFrom(B).length, 1, "同じ相手への自動返信は、分岐の先で繰り返さない");
  assert.deepEqual(child.of("mail_held").map((f) => f.subject), ["後の依頼"]);
  assert.equal(child.of("actor_returned")[0].waiting_mails.length, 2);
  assert.deepEqual(child.stepsOf("baba").map((s) => s.began), [parseClock("09:45")]);
  assert.equal(readJson<any>(child.store, "metrics.json").absence.baba.held_mails, 1);
});

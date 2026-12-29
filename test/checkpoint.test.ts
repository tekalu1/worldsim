import assert from "node:assert/strict";
import { test } from "node:test";
import {
  actorDigest,
  CheckpointPlan,
  compareActorStates,
  compareEngine,
  compareObservations,
  parseCheckpointSpecs,
  planBranchEvents,
  runIdWithoutTrialSuffix,
  type Observation,
} from "../src/checkpoint.ts";
import type { ActorState } from "../src/core/actor.ts";
import { Engine, type EngineActor, type TurnResult } from "../src/core/engine.ts";
import { parseClock, ScenarioSchema } from "../src/core/schema.ts";
import { makeProvider } from "../src/run.ts";

const t = (s: string) => parseClock(s);

test("依頼直後の分岐では人物ごとに台本の続きを読み、確認依頼の後に再び待機しない", async () => {
  const provider = makeProvider({ llm: "scripted" }, {
    scenario: "first_task_branch_preconfig",
    actors: { tanaka: { steps: 5 }, sato: { steps: 3 } },
  });
  const next = async (actorId: string, prompt = "") =>
    JSON.parse((await provider.complete({ actorId, prompt, system: "" })).text).action;
  assert.equal((await next("tanaka")).type, "inbox");
  assert.equal((await next("sato")).type, "inbox");
  assert.deepEqual(await next("sato", '- id "m1" 田中 件名: 下書きの確認のお願い'), { type: "read_mail", id: "m1" });
});

test("--checkpoint-at / --checkpoint-on の指定を読む", () => {
  const specs = parseCheckpointSpecs(["09:30", "10:00,10:30"], ["work-request", "deploy-pleiad:before"]);
  assert.deepEqual(
    specs.map((s) => s.id),
    ["t-0930", "t-1000", "t-1030", "ev-work-request-after", "ev-deploy-pleiad-before"],
  );
  assert.equal(specs[0].trigger.kind, "at");
  assert.equal((specs[0].trigger as { at_ms: number }).at_ms, t("09:30"));
  assert.deepEqual(specs[3].trigger, { kind: "event", event_id: "work-request", when: "after" });
  assert.throws(() => parseCheckpointSpecs(["09:30", "09:30"]), /重複/);
  assert.throws(() => parseCheckpointSpecs([], ["a:b:c"]), /形が正しくありません/);
  assert.throws(() => parseCheckpointSpecs(["9時"]), /時刻/);
});

test("Checkpoint / 分岐の親 Run は、試行 suffix を外した Run の id で指す", () => {
  assert.equal(runIdWithoutTrialSuffix("int-cp-a-t01", 1), "int-cp-a");
  assert.equal(runIdWithoutTrialSuffix("int-cp-a-t12", 12), "int-cp-a");
  assert.equal(runIdWithoutTrialSuffix("cp-a", null), "cp-a");
  assert.equal(runIdWithoutTrialSuffix("cp-a-t01", null), "cp-a-t01");
  assert.equal(runIdWithoutTrialSuffix("foo-t01-t01", 1), "foo-t01", "親 Run の id 自体が -tNN で終わっていても、試行分だけ外す");
  assert.equal(runIdWithoutTrialSuffix("foo-t01", 1, "runs/foo-t01/trial-01"), "foo-t01", "既に親 Run の idならそのまま");
  assert.equal(runIdWithoutTrialSuffix("int-cp-a-t01", 1, "runs/int-cp-a/trial-01/checkpoints/ev"), "int-cp-a", "古い記録は checkpoint の場所から親を復元する");
});

test("Checkpoint の取りどき: 時刻・イベントの直前・直後", () => {
  const plan = new CheckpointPlan(parseCheckpointSpecs(["09:30"], ["ev1:before", "ev2:after"]));
  // 予定の先頭が 09:10 のうちは 09:30 の分は取らない
  assert.deepEqual(plan.due({ at: t("09:10"), kind: "actor", id: "a" }).map((s) => s.id), []);
  // 先頭がイベント ev1 になった瞬間（直前）
  assert.deepEqual(plan.due({ at: t("09:15"), kind: "event", id: "ev1" }).map((s) => s.id), ["ev-ev1-before"]);
  // ev2 が発火したあと
  plan.noteFired("ev2");
  assert.deepEqual(plan.due({ at: t("09:20"), kind: "actor", id: "a" }).map((s) => s.id).sort(), ["ev-ev2-after"]);
  // 先頭が 09:30 以降になった = 09:30 の世界は静止している
  const ids = plan.due({ at: t("09:45"), kind: "actor", id: "a" }).map((s) => s.id);
  assert.ok(ids.includes("t-0930"));
  // 取ったものは二度と出ない
  for (const id of ids) plan.markTaken(id);
  // 先頭がイベントでなければ「直前」は取れない（そのイベントが来なければ未取得のまま残る）
  assert.deepEqual(plan.due(null).map((s) => s.id), []);
  assert.deepEqual(plan.untaken().map((s) => s.id), ["ev-ev1-before"]);
  assert.equal(plan.done, false);
  plan.markTaken("ev-ev1-before");
  assert.equal(plan.done, true);
  assert.deepEqual(plan.untaken(), []);
  assert.deepEqual(plan.due({ at: t("09:15"), kind: "event", id: "ev1" }), []); // 取ったものは二度と出ない

  // 何も予定が無い（静止）なら、時刻の Checkpoint はその時刻で取る
  const p2 = new CheckpointPlan(parseCheckpointSpecs(["09:30"]));
  assert.deepEqual(p2.due(null).map((s) => s.id), ["t-0930"]);
  assert.equal(p2.virtualTime(p2.specs[0], t("09:12"), null), t("09:30"));
  // 世界の時計が指定の時刻を過ぎていたら、いまの時刻
  assert.equal(p2.virtualTime(p2.specs[0], t("09:40"), null), t("09:40"));
  const p3 = new CheckpointPlan(parseCheckpointSpecs([], ["ev1:before", "ev2:after"]));
  assert.equal(p3.virtualTime(p3.specs[0], t("09:05"), { at: t("09:10") }), t("09:10"));
  assert.equal(p3.virtualTime(p3.specs[1], t("09:12"), { at: t("09:30") }), t("09:12"));
});

const scenario = ScenarioSchema.parse({
  name: "s",
  start: "09:00",
  events: [
    { id: "a", type: "deploy", at: "09:00", action: { kind: "mail", from: "x@e.test", to: ["y@e.test"], subject: "s", body: "b" } },
    { id: "b", type: "external", at: "09:10", action: { kind: "mail", from: "x@e.test", to: ["y@e.test"], subject: "s", body: "b" } },
    { id: "c", type: "deploy", at: "09:10", action: { kind: "pleiad_config", service: "pleiad", login: true } },
    { id: "d", type: "state_change", at: "09:40", action: { kind: "mail", from: "x@e.test", to: ["y@e.test"], subject: "s", body: "b" } },
    { id: "e", type: "external", when: { mail_exists: { from: "x@e.test" } }, action: { kind: "mail", from: "x@e.test", to: ["y@e.test"], subject: "s", body: "b" } },
    { id: "f", type: "external", when: { mail_exists: { from: "z@e.test" } }, action: { kind: "mail", from: "x@e.test", to: ["y@e.test"], subject: "s", body: "b" } },
  ],
  stop: { at: "11:00" },
});

test("分岐: World@t を初期状態に、Scenario の t 以降のイベントだけを流す", () => {
  const p = planBranchEvents(scenario, { virtual_t_ms: t("09:10"), fired_events: ["a", "b", "e"] });
  assert.deepEqual(p.timed.map((e) => e.id), ["c", "d"]); // c は分岐の時刻ちょうど。親で発火していない
  assert.deepEqual(p.pending.map((e) => e.id), ["f"]); // 条件で起きるもので、親で発火していないもの
  assert.deepEqual(p.skipped, [
    { id: "a", reason: "already_fired_in_parent" },
    { id: "b", reason: "already_fired_in_parent" },
    { id: "e", reason: "already_fired_in_parent" },
  ]);
  // 親で発火していない、分岐の時刻より前の時刻のイベントは流さない
  const q = planBranchEvents(scenario, { virtual_t_ms: t("09:30"), fired_events: [] });
  assert.deepEqual(q.timed.map((e) => e.id), ["d"]);
  assert.deepEqual(q.skipped.map((s) => `${s.id}:${s.reason}`), ["a:before_branch_time", "b:before_branch_time", "c:before_branch_time"]);
});

const obs = (): Observation => ({
  shared: [{ path: "/a.txt", size: 3, sha256: "aa" }],
  volumes: { shared: { files: 1, sha256: "s1" }, "tracker-db": { files: 40, sha256: "d1" } },
  mail_count: 3,
});

test("戻した世界の観測を取った時と突き合わせる", () => {
  const a = obs();
  const b = obs();
  assert.ok(compareObservations(a, b).every((c) => c.ok));
  // 共有ファイルの中身・メールの件数・アプリのデータが違えば、その項目が落ちる
  b.shared[0].sha256 = "bb";
  b.mail_count = 4;
  b.volumes["tracker-db"] = { files: 41, sha256: "d2" };
  const bad = compareObservations(a, b).filter((c) => !c.ok);
  assert.deepEqual(
    bad.map((c) => c.name),
    ["共有フォルダーのファイル（パス・sha256）", "メールの件数", "ボリュームの中身: tracker-db"],
  );
  assert.match(bad[0].detail, /a\.txt: 中身が違う/);
});

const actorState = (): ActorState => ({
  history: [],
  listedMail: ["m1"],
  readMail: [],
  discoveredMail: [],
  lastBrowser: null,
  lastWasBrowser: false,
  lastResult: null,
  lastGui: null,
  steps: 4,
  consecutiveBlocked: 0,
  dwell: { sig: "", count: 0, first: 0 },
  still: { hash: "", count: 0 },
  repeat: { key: "", count: 0 },
  capped: false,
  waited: false,
  notes: ["メモ"],
});

test("Actor の状態の突き合わせ: 取った時の digest と同じなら一致、1 つでも違えば不一致", () => {
  const s = actorState();
  const saved = { tanaka: actorDigest(s) };
  assert.ok(compareActorStates(saved, { tanaka: structuredClone(s) }).every((c) => c.ok));
  const moved = structuredClone(s);
  moved.notes.push("増えたメモ");
  assert.equal(compareActorStates(saved, { tanaka: moved })[0].ok, false);
  assert.equal(compareActorStates(saved, {})[0].ok, false);
});

// ---------- エンジン: 静止した所の写し → 別のエンジンに戻して続けると、元と同じ続きになる ----------
const mk = (id: string, log: string[], durations: number[]): EngineActor => {
  let i = 0;
  return {
    id,
    async takeTurn(now) {
      log.push(`${id}@${now}`);
      const d = durations[Math.min(i++, durations.length - 1)];
      const r: TurnResult = d < 0 ? { durationMs: 0, idle: true } : { durationMs: d };
      return r;
    },
  };
};

test("エンジンの写し（snapshot）から戻して続けると、元の Run と同じ続きになる", async () => {
  const MIN = 60_000;
  // 元の Run: a は 3 分ごと、b は最初の手のあと idle。イベント ping(07 分) で b を起こす。ev-late(20 分) は未発火のまま写しを取る
  const logA: string[] = [];
  let snap: ReturnType<Engine["snapshot"]> | null = null;
  const events = (e: Engine, log: string[]) => [
    { id: "ping", at: 7 * MIN, fire: async (now: number) => void (log.push(`ping@${now}`), e.wake("b")) },
    { id: "ev-late", at: 20 * MIN, fire: async (now: number) => void log.push(`ev-late@${now}`) },
  ];
  const A = new Engine(0, 40 * MIN, {
    atRest: async (now, next) => {
      if (!snap && next && next.at >= 10 * MIN) snap = A.snapshot();
      return null;
    },
  });
  A.addActor(mk("a", logA, [3 * MIN]));
  A.addActor(mk("b", logA, [-1, 5 * MIN, -1]));
  for (const e of events(A, logA)) A.addEvent(e);
  const ra = await A.run();
  assert.equal(ra.reason, "stop_time");
  assert.ok(snap);
  const s = snap as ReturnType<Engine["snapshot"]>;
  assert.deepEqual(s.events, [{ id: "ev-late", at: 20 * MIN }]); // 発火済みの ping は写しに無く、未発火だけが残る
  assert.equal(s.actors.b.idle, false);

  // 写しから別のエンジンへ戻す（時計は写しの時刻から）
  const logB: string[] = [];
  const B = new Engine(s.now, 40 * MIN);
  const restore = (id: string, durations: number[]) => B.addActor(mk(id, logB, durations), s.actors[id].next_at ?? s.now, { idle: s.actors[id].idle, interruptible: s.actors[id].interruptible });
  // 同じ時刻（12 分）に a と b が動く予定。元の Run では b が先に積まれていたので、写しの順で積んで同じ順番を再現する
  assert.deepEqual(s.actor_order, ["b", "a"]);
  const durations: Record<string, number[]> = { a: [3 * MIN], b: [-1] }; // b は写しの時点で 2 手目の途中（12 分に 3 手目 = 元の Run では idle になる手）
  for (const id of s.actor_order) restore(id, durations[id]);
  for (const e of events(B, logB).filter((e) => s.events.some((x) => x.id === e.id))) B.addEvent(e);
  // 戻した直後の写しが、取った時の写しと一致する
  assert.ok(compareEngine(s, B.snapshot()).every((c) => c.ok), JSON.stringify(compareEngine(s, B.snapshot())));
  const rb = await B.run();
  assert.equal(rb.reason, "stop_time");

  // 写しの時刻以降の動きが、元の Run と同じ
  const tail = logA.filter((l) => Number(l.split("@")[1]) > s.now);
  assert.deepEqual(logB, tail);
});

test("atRest が stop を返せばそこで止まる / again なら見直してもう一度来る", async () => {
  let calls = 0;
  const log: string[] = [];
  const e = new Engine(0, 100_000, {
    atRest: async (now) => {
      calls++;
      if (calls === 1) return "again";
      return now >= 100 ? "checkpoint_done" : null;
    },
  });
  e.addActor(mk("a", log, [100]));
  const r = await e.run();
  assert.equal(r.reason, "checkpoint_done");
  assert.ok(calls >= 3);
  assert.equal(log[0], "a@0");
});

test("idle で写した Actor は、戻しても起こされるまで動かない", async () => {
  const log: string[] = [];
  const e = new Engine(1000, 10_000);
  e.addActor(mk("a", log, [-1]), 1000, { idle: true, interruptible: false });
  e.addEvent({ id: "w", at: 3000, fire: async () => void e.wake("a") });
  const r = await e.run();
  assert.equal(r.reason, "quiescent");
  assert.deepEqual(log, ["a@3000"]);
  // 取った時に idle でなかった Actor は、写しの next_at から動く
  const log2: string[] = [];
  const e2 = new Engine(1000, 10_000);
  e2.addActor(mk("a", log2, [-1]), 2500, { idle: false, interruptible: true });
  await e2.run();
  assert.deepEqual(log2, ["a@2500"]);
});

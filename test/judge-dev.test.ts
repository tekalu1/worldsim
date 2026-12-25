// 評価役の確かめ用の職場（fixtures/judge-dev/）が壊れていないこと。AI は台本。
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore, readJsonl } from "../src/core/store.ts";
import { ScriptedProvider } from "../src/llm/scripted.ts";

// scripts/ は型の無い .mjs なので、置き場から読み込む
const lib: any = await import(new URL("../../scripts/judge-dev-lib.mjs", import.meta.url).href);
const cases: any[] = lib.caseNames().map((n: string) => lib.loadCase(n));

test("確かめ用の職場は、5 種類の人と仕事の流れの課題と、課題ではないものをそろえ、半分を取っておく", () => {
  const problems = cases.flatMap((c) => c.problems);
  const kinds = new Set(problems.flatMap((p) => [p.kind].flat()));
  assert.deepEqual([...kinds].sort(), ["duplicate_or_rework", "miscommunication", "person_dependency", "waiting_for_confirmation", "workaround"]);
  assert.ok(problems.length >= 8);
  assert.ok(cases.flatMap((c) => c.notProblems).length >= 4);
  for (const split of ["dev", "held"]) {
    const own = cases.filter((c) => c.split === split);
    assert.ok(own.flatMap((c) => c.problems).length >= 4, split);
    assert.ok(own.some((c) => !c.problems.length), `${split} には問題の無い職場がある`);
  }
});

test("どの職場も流せて、答えは人物への依頼文に混ざらない", async () => {
  for (const c of cases) {
    const llm = new ScriptedProvider({});
    const store = new MemoryStore(c.name);
    const r = await lib.runTrial(c, { llm, store, trial: 1 });
    assert.ok(["quiescent", "stop_time"].includes(r.stop_reason), `${c.name}: ${r.stop_reason}`);
    assert.ok(llm.calls.length > 0, c.name);
    const sent = llm.calls.map((x) => `${x.system}\n${x.prompt}`).join("\n");
    for (const answer of [...c.problems.map((p: any) => p.what), ...c.notProblems]) assert.ok(!sent.includes(answer), `${c.name}: ${answer}`);
  }
});

test("席を外している人あてのメールは、戻る時刻に届き、そのとき起きる", async () => {
  const c = lib.loadCase("pay-approval");
  const llm = new ScriptedProvider({
    sato: [
      { thought: "", action: { type: "send_mail", to: ["inoue@office.example.test"], subject: "確認", body: "お願いします" } },
      { thought: "", action: { type: "finish" } },
    ],
  });
  const store = new MemoryStore("away");
  await lib.runTrial(c, { llm, store, trial: 1 });
  const facts = readJsonl<any>(store, "facts.jsonl");
  const got = facts.find((f) => f.type === "mail_received" && f.actor === "inoue");
  assert.equal(got.tc, "10:45:00");
  assert.equal(facts.find((f) => f.type === "mail_sent" && f.actor === "sato").to[0], "inoue@office.example.test");
  assert.equal(lib.happened({ message: { from: "sato", to: "inoue" } }, facts), true);
  assert.equal(lib.happened({ message: { from: "inoue", to: "sato" } }, facts), false);
  assert.equal(lib.happened({ all: [{ wrote: { by: "sato", path: "/mnt/shared/無い" } }] }, facts), false);
});

test("採点は、逃し・余計・まとめすぎ・分けすぎ・種類の一致を数え、模擬の都合のまとまりを除く", () => {
  const problems = [
    { id: "p1", kind: "waiting_for_confirmation" },
    { id: "p2", kind: "person_dependency" },
    { id: "p3", kind: "workaround" },
  ];
  const cluster = (id: string, cause: string, kinds: string[] = []) => ({ id, cause, kinds });
  const s = lib.score(
    problems,
    [cluster("c1", "work_process", ["waiting_for_confirmation"]), cluster("c2", "work_process", ["waiting_for_confirmation"]), cluster("c3", "app_ux"), cluster("c4", "simulation_artifact")],
    [
      { cluster: "c1", problems: ["p1", "p2"] },
      { cluster: "c2", problems: ["p1"] },
      { cluster: "c3", problems: [] },
      { cluster: "c4", problems: ["p3"] },
    ],
  );
  assert.deepEqual(s, { planted: 3, found: 2, missed: ["p3"], extra: ["c3"], over_merged: 1, over_split: 1, kind_ok: 1 });
});

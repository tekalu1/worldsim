// 対象のアプリの無い World は、コンテナなしで動く。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { zeroUsage, type LlmProvider } from "../src/core/llm.ts";
import { office } from "../src/embed/office.ts";
import { needsContainers, parseScenario, parseWorld } from "../src/load.ts";
import { startupError } from "../src/preflight.ts";
import { runTrials } from "../src/trials.ts";

const definition = office({
  name: "窓口",
  introduce: true,
  rooms: { front: "窓口", back: "奥の部屋" },
  services: { mail: { kind: "mailpit" }, shared: { kind: "shared_folder", files: [{ path: "手順.md", content: "届いた順に返事をする。" }] } },
  people: [
    { id: "mori", name: "森", role: "受付", goal: "返事をする", knowledge: ["今日は早番"] },
    { id: "hara", name: "原", role: "係長", goal: "確かめる", room: "back", behavior: "reactive" },
  ],
});
const world = parseWorld(definition);
const scenario = parseScenario({ name: "朝", start: "09:00", stop: { at: "09:30" }, events: [{ id: "e1", type: "external", at: "09:01", action: { kind: "mail", from: "guest@guest.example.test", to: ["mori@example.test"], subject: "質問", body: "開いていますか。" } }] }, world);

test("アプリの無い World を、docker を呼ばずに流す。共有フォルダーの初めの書類が読める", async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-memory-"));
  t.after(() => fs.promises.rm(out, { recursive: true, force: true }));
  assert.equal(needsContainers(world), false);
  assert.equal(await startupError({ llm: "scripted", containers: false }, () => assert.fail("docker を呼んだ")), undefined);
  const actions = [{ type: "read_file", path: "/mnt/shared/手順.md" }, { type: "finish" }];
  const prompts: string[] = [];
  const provider = { name: "fake", complete: async (req) => (prompts.push(req.prompt), { text: JSON.stringify({ thought: "", action: actions.shift() ?? { type: "finish" } }), usage: zeroUsage(), costUsd: 0, wallMs: 0 }) } as LlmProvider;
  const s = await runTrials({ world, baseDir: out, scenario, outDir: path.join(out, "朝の記録"), runs: 1, provider, log: () => {} });
  assert.equal(s.trials[0].status, "ok", s.trials[0].error);
  assert.equal(s.memory.containers_peak_mb, null);
  assert.ok(prompts.some((p) => p.includes("届いた順に返事をする。")));
  const facts = fs.readFileSync(path.join(out, "朝の記録", "trial-01", "facts.jsonl"), "utf8");
  assert.match(facts, /"mail_received"/);
  await assert.rejects(runTrials({ world, baseDir: out, scenario: { ...scenario, events: [{ id: "e2", type: "deploy", at: "09:01", action: { kind: "app_version", service: "shared", ref: "x" } }] } as typeof scenario, outDir: path.join(out, "bad"), runs: 1, provider, log: () => {} }), /まだ起こせない出来事/);
});

test("office: 部屋を分け、職場の人が知っていることを入れる。アプリがあれば、これまでどおりコンテナの部品を求める", () => {
  assert.deepEqual(world.actors.map((a) => world.infrastructure.workstations[a.workstation].location), ["front", "back"]);
  assert.match(world.actors[0].initial_knowledge[0], /森（受付）mori@example\.test、原（係長）hara@example\.test/);
  assert.match(world.actors[0].initial_knowledge[1], /この部屋にほかの人はいない/);
  assert.equal(world.actors[0].initial_knowledge[2], "今日は早番");
  assert.deepEqual(office({ name: "x", people: definition.actors.map(({ id, name, role, goal }) => ({ id, name, role, goal })) }).actors[0].initial_knowledge, []);
  assert.throws(() => parseWorld({ ...definition, infrastructure: { ...definition.infrastructure, services: { web: { kind: "app" } } } }));
});

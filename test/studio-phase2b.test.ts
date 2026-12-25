// Studio の Phase 2b（Checkpoint と分岐・デスクトップの手）の API の試験。Docker・LLM は使わない。
// 親子の目録を index が返すこと、restore_check の既知の欄だけを返すこと、
// そして checkpoints/ の中身（state・secret・volumes。Pleiad のトークンを含む）をどの経路でも配らないことを確かめる。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { serveStudio, type StudioServer } from "../src/studio.ts";
import { addPhase2bFixture, makeFixture, SENTINEL_TOKEN, tinyPng, type Fixture } from "./studio-fixture.ts";

const TOKEN = "test-token-phase2b-0123456789";
let fx: Fixture;
let srv: StudioServer;
let base = "";

const get = (p: string, token: string | null = TOKEN) => fetch(base + p, { headers: token ? { "x-studio-token": token } : {} });
const json = async (r: Response) => (await r.json()) as Record<string, any>;

before(async () => {
  fx = makeFixture(fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-studio2b-")));
  addPhase2bFixture(fx);
  // checkpoints/ の中に、名前だけなら配れそうに見える画像と、restore_check に既知でない欄を置く（どちらも出ないこと）
  fs.writeFileSync(path.join(fx.runsDir, "fx-cp", "checkpoints", "t-0905", "leak.png"), tinyPng());
  const rcPath = path.join(fx.runsDir, "fx-br", "restore_check.json");
  const rc = JSON.parse(fs.readFileSync(rcPath, "utf8"));
  rc.debug_dump = SENTINEL_TOKEN;
  fs.writeFileSync(rcPath, JSON.stringify(rc, null, 2));
  srv = await serveStudio({ port: 0, root: fx.root, token: TOKEN });
  base = srv.origin;
});
after(async () => {
  await srv.close();
  fs.rmSync(fx.root, { recursive: true, force: true });
});

describe("index: 親子・Checkpoint・デスクトップの要約", () => {
  test("分岐の Run は親の Run・Checkpoint・分岐の時刻を持つ。親は Checkpoint の数を持つ", async () => {
    const ix = await json(await get("/api/index"));
    const by = (id: string) => ix.runs.find((r: any) => r.id === id);
    assert.deepEqual(by("fx-br").branch, { parent_run_id: "fx-cp", parent_trial: null, checkpoint_id: "t-0905", virtual_t: "09:05:00", same_scenario: false });
    assert.equal(by("fx-br").checkpoints, 0);
    assert.equal(by("fx-cp").branch, null);
    assert.equal(by("fx-cp").checkpoints, 1);
    assert.equal(by("fx-gui").branch, null);
  });
  test("デスクトップの操作の数が出る。ブラウザーだけの Run は 0", async () => {
    const ix = await json(await get("/api/index"));
    assert.equal(ix.runs.find((r: any) => r.id === "fx-gui").desktop_ops, 5);
    assert.equal(ix.runs.find((r: any) => r.id === "fx-a").desktop_ops, 0);
    assert.equal(ix.runs.find((r: any) => r.id === "fx-a").branch, null);
  });
  test("index は、checkpoints/ の中身を読まない（秘密の見本が出ない）", async () => {
    assert.ok(!(await (await get("/api/index")).text()).includes(SENTINEL_TOKEN));
  });
});

describe("trial: 分岐・Checkpoint・デスクトップの記録", () => {
  test("親: run_meta.checkpoints と、checkpoint_taken / checkpoint_missed の事実", async () => {
    const t = await json(await get("/api/run/fx-cp/trial/1"));
    assert.equal(t.run_meta.checkpoints[0].id, "t-0905");
    assert.equal(t.run_meta.checkpoints[0].sizes.total_bytes, 2_101_248);
    const facts = t.facts.split("\n").filter(Boolean).map((l: string) => JSON.parse(l));
    assert.equal(facts.find((f: any) => f.type === "checkpoint_taken").id, "t-0905");
    assert.equal(facts.find((f: any) => f.type === "checkpoint_missed").reason, "not_quiescent");
    assert.equal(t.restore_check, null);
  });
  test("分岐: run_meta.branch・branch_restored・restore_check（既知の欄だけ）", async () => {
    const t = await json(await get("/api/run/fx-br/trial/1"));
    assert.equal(t.run_meta.branch.parent_run_id, "fx-cp");
    assert.deepEqual(t.run_meta.branch.events_skipped, [{ id: "deploy-notice", reason: "already_fired_in_parent" }]);
    const facts = t.facts.split("\n").filter(Boolean).map((l: string) => JSON.parse(l));
    assert.equal(facts.find((f: any) => f.type === "branch_restored").checkpoint, "t-0905");
    assert.equal(t.restore_check.ok, true);
    assert.deepEqual(t.restore_check.checks.map((c: any) => c.name), ["mail_count", "pleiad_reachable", "volume_hash"]);
    assert.ok(!("debug_dump" in t.restore_check), "restore_check の既知でない欄が出ている");
    assert.ok(!JSON.stringify(t).includes(SENTINEL_TOKEN));
  });
  test("デスクトップ: 画面の写真が一覧に出て画像で返る。metrics に desktop_ops", async () => {
    const t = await json(await get("/api/run/fx-gui/trial/1"));
    assert.deepEqual(t.screenshots, ["002-tanaka.png"]);
    assert.equal(t.metrics.desktop_ops.failed_by_code.BAD_REF, 1);
    const facts = t.facts.split("\n").filter(Boolean).map((l: string) => JSON.parse(l));
    const shot = facts.find((f: any) => f.type === "screenshot");
    assert.equal(shot.kind, "desktop");
    assert.deepEqual(shot.windows, ["supplies_october.ods — LibreOffice Calc"]);
    const img = await get("/api/run/fx-gui/trial/1/shot/002-tanaka.png");
    assert.equal(img.status, 200);
    assert.equal(img.headers.get("content-type"), "image/png");
  });
});

describe("checkpoints/ の中身は、どの経路でも配らない", () => {
  test("すべての Run・試行の API の応答に、秘密の見本が出ない", async () => {
    const ix = await json(await get("/api/index"));
    let all = JSON.stringify(ix);
    for (const r of ix.runs as { id: string }[]) {
      all += await (await get(`/api/run/${r.id}`)).text();
      const rv = await json(await get(`/api/run/${r.id}`));
      for (const t of rv.trials as { trial: number }[]) all += await (await get(`/api/run/${r.id}/trial/${t.trial}`)).text();
    }
    assert.ok(all.length > 1000);
    assert.ok(!all.includes(SENTINEL_TOKEN), "checkpoints/ か restore_check の秘密が配られている");
    assert.ok(!all.includes("STATE-BODY"), "checkpoints/state.json の中身が配られている");
  });
  test("写真の経路から checkpoints/ のファイルは取れない（screenshots/ の外・画像でない名前は 400、無ければ 404）", async () => {
    const shot = (name: string) => get(`/api/run/fx-cp/trial/1/shot/${name}`);
    assert.equal((await shot("secret.json")).status, 400);
    assert.equal((await shot("state.json")).status, 400);
    assert.equal((await shot("data.bin")).status, 400);
    assert.equal((await shot("..%2Fcheckpoints%2Ft-0905%2Fleak.png")).status, 400);
    assert.equal((await shot("..%5Ccheckpoints%5Ct-0905%5Cleak.png")).status, 400);
    assert.equal((await shot("leak.png")).status, 404); // checkpoints/ の中にだけある画像
  });
  test("checkpoints/ に当たる道は無い（API・画面）", async () => {
    for (const p of ["/api/run/fx-cp/checkpoints/t-0905/secret.json", "/api/run/fx-cp/checkpoints", "/api/checkpoints/t-0905", "/checkpoints/t-0905/secret.json", "/runs/fx-cp/checkpoints/t-0905/secret.json"]) {
      const r = await get(p);
      assert.ok([400, 404].includes(r.status), `${p} → ${r.status}`);
      assert.ok(!(await r.text()).includes(SENTINEL_TOKEN), p);
    }
    for (const id of ["fx-cp%2Fcheckpoints", "fx-cp%5Ccheckpoints", "..%2Ffx-cp%2Fcheckpoints"]) assert.equal((await get(`/api/run/${id}`)).status, 400, id);
  });
  test("画面の HTML・CSS・JS に秘密の見本は入らない", async () => {
    for (const p of ["/", "/studio.css", "/studio.js"]) assert.ok(!(await (await get(p, null)).text()).includes(SENTINEL_TOKEN), p);
  });
});

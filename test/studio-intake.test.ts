// Studio の「資料を入れる → 読み取り → 職場 → 直す」の API。CLI は本物を子の処理で流し、AI だけが決まった返事をする。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { prepareIntake } from "../src/intake.ts";
import { serveStudio, type StudioServer } from "../src/studio.ts";
import { LIMITS, safeRelative } from "../src/studio-intake.ts";
import { serveIntakeAi, type IntakeAi } from "./intake-ai.ts";

const TOKEN = "test-token-0123456789", SAMPLE = path.resolve("examples/meeting-room");
let root = "", srv: StudioServer, ai: IntakeAi;
const keep = { ...process.env };

const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
  const raw = Buffer.isBuffer(body);
  const r = await fetch(srv.origin + p, { method, headers: { "x-studio-token": TOKEN, ...headers }, ...(body === undefined ? {} : { body: raw ? new Uint8Array(body) : JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};
const get = (p: string) => call("GET", p);
const post = (p: string, body: unknown = {}, headers?: Record<string, string>) => call("POST", p, body, headers);
const send = (name: string, title: string, bytes: Buffer | string, headers?: Record<string, string>) => post(`/api/intake/${encodeURIComponent(name)}/file?path=${encodeURIComponent(title)}`, Buffer.from(bytes), headers);
const until = async <T>(what: string, f: () => Promise<T | undefined | false>): Promise<T> => {
  for (let i = 0; i < 300; i++) {
    const v = await f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`待っても来ない: ${what}`);
};
const jobEnds = (id: string) => until("ジョブの終わり", async () => {
  const j = (await get(`/api/job/${id}`)).body;
  return j.status !== "running" && j;
});
const placeOf = (name: string) => path.join(root, ".worldsim", "intake", name);

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-studio-intake-"));
  ai = await serveIntakeAi();
  Object.assign(process.env, ai.env);
  srv = await serveStudio({ port: 0, root, token: TOKEN });
});
after(async () => {
  await srv.close();
  await ai.close();
  process.env = keep;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("ファイルを受け取る", () => {
  test("置き場の外へ出る名前・使えない名前を断り、何も書かない", async () => {
    const { name } = (await post("/api/intake")).body;
    for (const bad of ["../x.md", "a/../../x.md", "/x.md", "C:/x.md", "a\\..\\x.md", "a//b.md", "", ".env", "a/.git/x", "x.md:s", "nul", "CON.txt", "a./x.md", "x.md ", "x\n.md", "長".repeat(200)]) {
      assert.throws(() => safeRelative(bad), JSON.stringify(bad));
      assert.equal((await send(name, bad, "x")).status, 400, JSON.stringify(bad));
    }
    for (const bad of ["...", "a/b", "a:b"]) assert.equal((await send(bad, "x.md", "x")).status, 400, bad);
    assert.equal((await send("nothing", "x.md", "x")).status, 404);
    assert.deepEqual(fs.readdirSync(placeOf(name)), ["input"]);
    assert.deepEqual(fs.readdirSync(path.join(placeOf(name), "input")), []);
    assert.deepEqual(fs.readdirSync(root), [".worldsim"]);
  });

  test("トークンが無い・別のオリジンからは受けない", async () => {
    const { name } = (await post("/api/intake")).body, p = `/api/intake/${name}/file?path=x.md`;
    assert.equal((await fetch(srv.origin + p, { method: "POST", body: "x" })).status, 401);
    assert.equal((await send(name, "x.md", "x", { origin: "http://evil.example" })).status, 403);
    assert.equal((await fetch(srv.origin + p, { method: "PUT", headers: { "x-studio-token": TOKEN }, body: "x" })).status, 405);
  });

  test("64KB を超えるファイルは受け、決めた大きさ・数を超えたら理由を付けて断る", async (t) => {
    const { name } = (await post("/api/intake")).body, was = { ...LIMITS };
    t.after(() => Object.assign(LIMITS, was));
    assert.equal((await send(name, "大きい.md", "あ".repeat(30_000))).status, 201);
    Object.assign(LIMITS, { file: 100, total: 90_150, count: 3 });
    assert.deepEqual([(await send(name, "b.md", "x".repeat(101))).status, (await send(name, "b.md", "x".repeat(100))).status], [413, 201]);
    assert.match((await send(name, "c.md", "x".repeat(60))).body.error, /合わせて/);
    assert.equal((await send(name, "c.md", "x")).status, 201);
    assert.match((await send(name, "d.md", "x")).body.error, /3 件まで/);
    assert.equal((await send(name, "c.md", "y")).status, 201, "同じ名前は置き換える");
    // ほかの口の本文は、今までどおり 64KB まで
    assert.equal((await post(`/api/intake/${name}/remove`, { title: "x".repeat(70_000) })).status, 413);
    assert.deepEqual(fs.readdirSync(placeOf(name)), ["input"]);
  });

  test("用意は、どこへも送らずに、件数・字数・送り先・読めない理由を返す。この PC のパスは返さない", async () => {
    const { name } = (await post("/api/intake")).body, calls = ai.steps.length;
    await send(name, "手順/使い方.md", "会議室を使う。\n");
    await send(name, "打ち合わせ.m4a", "x");
    await send(name, "手順/空.txt", " ");
    const v = (await post(`/api/intake/${name}/prepare`)).body;
    assert.deepEqual([v.state, v.total, v.chars, v.own], ["ready", 1, 8, true]);
    assert.match(v.to, /^Anthropic/);
    assert.deepEqual(Object.fromEntries(v.sources.map((s: any) => [s.title, s.unread?.code ?? null])), { "手順/使い方.md": null, "手順/空.txt": "empty", "打ち合わせ.m4a": "recording" });
    assert.ok(!JSON.stringify(v).includes(path.basename(root)));
    const left = (await post(`/api/intake/${name}/remove`, { title: "手順/空.txt" })).body;
    assert.deepEqual(left.sources.map((s: any) => s.title).sort(), ["手順/使い方.md", "打ち合わせ.m4a"].sort());
    assert.equal(ai.steps.length, calls);
    const { updated, ...row } = (await get("/api/index")).body.intakes.find((x: any) => x.name === name);
    assert.ok(Math.abs(Date.now() - updated) < 60_000);
    assert.deepEqual(row, { name, title: null, state: "ready", read: 0, total: 1, files: 2, own: true, days: [] });
  });

  test("コマンドで作った取り込みの資料は、足すことも外すこともできない", async () => {
    const mine = path.join(root, "資料"), p = `/api/intake/${encodeURIComponent("資料")}`;
    fs.mkdirSync(mine);
    fs.writeFileSync(path.join(mine, "a.md"), "a");
    await prepareIntake(mine, { base: path.join(root, ".worldsim", "intake") });
    assert.equal((await get(p)).body.own, false);
    assert.deepEqual([(await send("資料", "b.md", "b")).status, (await post(`${p}/remove`, { title: "a.md" })).status], [409, 409]);
    assert.deepEqual(fs.readdirSync(mine), ["a.md"]);
  });
});

test("始める → 止める → 続きから → 直す → 動かす。読み終えた資料は送り直さない", async () => {
  const { name } = (await post("/api/intake")).body, p = `/api/intake/${name}`;
  for (const f of fs.readdirSync(SAMPLE)) assert.equal((await send(name, f, fs.readFileSync(path.join(SAMPLE, f)))).status, 201);
  await post(`${p}/prepare`);
  const from = ai.steps.length;
  ai.allow.read = 2;
  const job = (await post(`${p}/start`)).body;
  assert.deepEqual([job.kind, job.intake, job.status], ["intake", name, "running"]);
  const half = await until("2 件", async () => {
    const v = (await get(p)).body;
    return v.read.length === 2 && ai.waiting() === 2 && v;
  });
  assert.deepEqual([half.state, half.total, half.place], ["running", 4, null]);
  assert.ok(half.claims.length > 0 && half.claims.every((c: any) => half.read.includes(c.id.split(".")[0])));
  // 読んでいる間は、入れる・直す・もう 1 つ流すのどれも断る
  assert.equal((await send(name, "x.md", "x")).status, 409);
  const denied = await post(`${p}/source`, { id: "s1", about: "other" });
  assert.deepEqual([denied.status, denied.body.error], [409, "資料を読み取っている途中"]);
  assert.equal((await post(`${p}/start`)).status, 409);
  await post(`/api/job/${job.id}/stop`);
  assert.equal((await jobEnds(job.id)).status, "stopped");
  await until("呼び出しの終わり", async () => ai.waiting() === 0);
  const cut = (await get(p)).body;
  assert.deepEqual([cut.state, cut.read.length, cut.reading], ["stopped", 2, []]);

  ai.release();
  assert.equal((await jobEnds((await post(`${p}/start`)).body.id)).status, "ok");
  assert.equal(ai.steps.slice(from).filter((s) => s === "read").length, 6, "止めた 2 件だけを読み直す");
  const v = (await get(p)).body;
  assert.deepEqual([v.state, v.place.world.name, v.place.days.length, v.place.edited], ["done", "会議室の予約", 1, false]);
  assert.deepEqual(v.place.names, { ishida: "三浦", aoki: "早川", ueno: "沢田", eguchi: "岡" });
  // 元の文は、引用のまま見つかる
  const c = v.claims.find((x: any) => x.status === "fact" && x.from.length);
  assert.ok((await get(`${p}/text/${c.from[0].source}`)).body.text.includes(c.from[0].quote));
  assert.equal((await get(`${p}/text/..%2Fnames`)).status, 404);
  assert.match((await get(`${p}/yaml`)).body.scenario, /会議室の予約/);
  assert.equal((await get(`${p}/yaml?day=2`)).status, 404);

  const fix = v.place.fixes.find((f: any) => f.by === "ai");
  assert.equal((await post(`${p}/value`, { path: "../x", value: "1" })).status, 400);
  assert.equal((await post(`${p}/value`, { path: fix.path, value: "25:00" })).status, 400);
  const fixed = (await post(`${p}/confirm`, { path: fix.path })).body.place;
  assert.deepEqual([fixed.basis[fix.path].by, fixed.edited], ["person", true]);
  // 直した職場は、上書きしない
  assert.deepEqual([(await post(`${p}/start`)).status, (await send(name, "x.md", "x")).status], [409, 409]);

  ai.allow.other = 1;
  const run = (await post("/api/run", { intake: name, llm: "claude", n: 1 })).body;
  assert.match(run.run_id, /^ui-intake-/);
  await until("手を待つ", async () => ai.waiting() > 0);
  await post(`/api/job/${run.id}/stop`);
  assert.equal((await jobEnds(run.id)).status, "stopped");
  const row = (await get("/api/index")).body.runs.find((r: any) => r.id === run.run_id);
  assert.deepEqual([row.intake, row.world, row.stopped], [name, "会議室の予約", true]);
  assert.deepEqual([(await post("/api/run", { intake: "../x" })).status, (await post("/api/run", { intake: "nothing" })).status, (await post("/api/run", { intake: name, day: 2 })).status], [400, 404, 404]);

  // 元の名前は、画面に渡す口の外（職場のファイル・Run の記録と分析・Export・組み立てから後に AI へ送る文）へは出ない
  ai.release();
  const whole = (await post("/api/run", { intake: name, llm: "claude", n: 1 })).body;
  assert.equal((await jobEnds(whole.id)).status, "ok");
  assert.equal((await jobEnds((await post("/api/analyze", { run: whole.run_id })).body.id)).status, "ok");
  const real = Object.keys(JSON.parse(fs.readFileSync(path.join(placeOf(name), "names.json"), "utf8"))), left = (t: string) => real.filter((n) => t.includes(n));
  assert.deepEqual([...real].sort(), ["三浦", "岡", "早川", "沢田"].sort());
  const later = ai.sent.slice(ai.steps.indexOf("build"));
  for (const step of ["build", "other", "judge"] as const) assert.ok(ai.steps.lastIndexOf(step) >= ai.steps.indexOf("build"), step);
  assert.deepEqual(later.flatMap(left), []);
  const dir = path.join(root, "runs", whole.run_id);
  const files = (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).concat(["world.yaml", "scenario.yaml", "basis.json", "paper.json"].map((f) => path.join(placeOf(name), f)));
  for (const f of ["digest.md", "analysis.json", "intake.json"]) assert.ok(files.includes(path.join(dir, f)), f);
  assert.deepEqual(files.filter((f) => left(fs.readFileSync(f, "utf8")).length), []);
  for (const q of [`/api/run/${whole.run_id}`, `/api/run/${whole.run_id}/trial/1`, "/api/index", `${p}/yaml`]) assert.deepEqual(left(JSON.stringify((await get(q)).body)), [], q);
});

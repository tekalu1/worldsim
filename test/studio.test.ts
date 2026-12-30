// worldsim studio（src/studio.ts）の API の試験。Docker・LLM は使わない。
// 本物の Run は走らせず、test/studio-fixture.ts の小さな runs/ を読ませる。compare だけは CLI（題の一致・LLM なし）を子のプロセスで走らせる。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { serveStudio, type StudioServer } from "../src/studio.ts";
import { FIXTURE_TITLE_SHARED, makeFixture, writeMini, type Fixture } from "./studio-fixture.ts";

const TOKEN = "test-token-0123456789";
let fx: Fixture;
let srv: StudioServer;
let base = "";

const get = (p: string, token: string | null = TOKEN) => fetch(base + p, { headers: token ? { "x-studio-token": token } : {} });
const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + p, { method: "POST", headers: { "x-studio-token": TOKEN, "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const json = async (r: Response) => (await r.json()) as Record<string, any>;

async function waitJob(id: string) {
  for (let i = 0; i < 150; i++) {
    const j = await json(await get(`/api/job/${id}`));
    if (j.status !== "running") return j;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("ジョブが終わらない");
}

before(async () => {
  fx = makeFixture(fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-studio-")));
  srv = await serveStudio({ port: 0, root: fx.root, token: TOKEN });
  base = srv.origin;
});
after(async () => {
  await srv.close();
  fs.rmSync(fx.root, { recursive: true, force: true });
});

describe("待ち受けと認証", () => {
  test("127.0.0.1 だけで待ち、URL にトークンが付く", () => {
    assert.match(srv.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(srv.url.includes(`token=${TOKEN}`));
  });
  test("画面（HTML・CSS・JS）はトークン無しで返り、トークンの値は含まない", async () => {
    for (const p of ["/", "/studio.css", "/studio.js"]) {
      const r = await get(p, null);
      assert.equal(r.status, 200, p);
      assert.ok(!(await r.text()).includes(TOKEN), `${p} にトークンが入っている`);
    }
  });
  test("studio/ の外・隠しファイルは返さない", async () => {
    for (const p of ["/..%2Fpackage.json", "/.env", "/a/b", "/package.json"]) assert.ok([400, 404].includes((await get(p, null)).status), p);
  });
  test("/api/* はトークンが無い・違うと 401。ヘッダーでもクエリでも通る", async () => {
    assert.equal((await get("/api/index", null)).status, 401);
    assert.equal((await get("/api/index", "wrong-token")).status, 401);
    assert.equal((await get("/api/index", TOKEN.slice(0, -1))).status, 401);
    assert.equal((await get("/api/index")).status, 200);
    assert.equal((await fetch(`${base}/api/index?token=${TOKEN}`)).status, 200);
  });
  test("Host が 127.0.0.1 / localhost 以外は 403（DNS リバインディング対策）", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: srv.port, path: "/api/index", headers: { host: "evil.example", "x-studio-token": TOKEN } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 403);
  });
  test("POST は別のオリジンからだと 403", async () => {
    assert.equal((await post("/api/compare", { a: "fx-a", b: "fx-b" }, { origin: "http://evil.example" })).status, 403);
  });
});

describe("読む API", () => {
  test("index: World・Scenario・Run（分析済みの印と摩擦の数）", async () => {
    const ix = await json(await get("/api/index"));
    assert.deepEqual(ix.worlds.map((w: any) => w.id), ["fx_world"]);
    assert.deepEqual(ix.scenarios.map((s: any) => s.id), ["fx_scenario"]);
    const ids = ix.runs.map((r: any) => r.id).sort();
    assert.deepEqual(ids, ["fx-a", "fx-b"]);
    const a = ix.runs.find((r: any) => r.id === "fx-a");
    assert.equal(a.analyzed, true);
    assert.equal(a.n, 2);
    assert.equal(a.clusters, 2);
    assert.equal(a.clusters_high, 1);
    assert.equal(a.world, "fx_world");
  });
  test("index: 課題の数。課題の無い前の分析では null", async () => {
    const file = path.join(fx.root, "runs", "fx-a", "analysis.json"), before = fs.readFileSync(file, "utf8");
    const issues = async () => Object.fromEntries((await json(await get("/api/index"))).runs.map((r: any) => [r.id, r.issues]));
    assert.equal((await issues())["fx-a"], null);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(before), issues: { issues: [{ id: "i1" }, { id: "i2", folded: true }], rules: [], days: [] } }));
    try {
      assert.equal((await issues())["fx-a"], 2, "畳んでおく物も数える（画面の数と同じ）");
    } finally {
      fs.writeFileSync(file, before);
    }
  });
  test("run: 分析・Judge・digest・spec の本文", async () => {
    const r = await json(await get("/api/run/fx-a"));
    assert.equal(r.analysis.aggregate.n, 2);
    assert.equal(r.judge.clusters.length, 2);
    assert.match(r.digest, /Friction Digest/);
    assert.deepEqual(Object.keys(r.specs.files), ["c1.spec.ts"]);
    assert.equal(r.specs.results.specs[0].status, "adopted");
    assert.deepEqual(r.trials.map((t: any) => t.trial), [1, 2]);
  });
  test("trial: facts / actors の生の行・写真の一覧・World", async () => {
    const t = await json(await get("/api/run/fx-a/trial/1"));
    const facts = t.facts.split("\n").filter(Boolean).map((l: string) => JSON.parse(l));
    assert.ok(facts.some((f: any) => f.type === "event_fired"));
    assert.ok(facts.some((f: any) => f.type === "http_error"));
    assert.equal(t.actors.split("\n").filter(Boolean).length, 6);
    assert.deepEqual(t.screenshots, ["004-tanaka.png"]);
    assert.deepEqual(t.world.actors.map((a: any) => a.id), ["tanaka", "sato"]);
    assert.equal(t.judge.findings.length, 2);
  });
  test("存在しない Run・試行は 404", async () => {
    assert.equal((await get("/api/run/nope")).status, 404);
    assert.equal((await get("/api/run/fx-a/trial/9")).status, 404);
    assert.equal((await get("/api/nothing")).status, 404);
  });
  test("写真は画像で返る。名前が不正なら 400、無ければ 404", async () => {
    const r = await get("/api/run/fx-a/trial/1/shot/004-tanaka.png");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/png");
    assert.deepEqual([...new Uint8Array(await r.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.equal((await get("/api/run/fx-a/trial/1/shot/..%2F..%2Ffacts.jsonl")).status, 400);
    assert.equal((await get("/api/run/fx-a/trial/1/shot/facts.jsonl")).status, 400);
    assert.equal((await get("/api/run/fx-a/trial/1/shot/999-x.png")).status, 404);
  });
  test("ID は英数・. _ - だけ。パスを抜ける名前は 400", async () => {
    // ".." だけの区間は fetch（URL の正規化）が先に畳むので、% で隠した形で送る
    for (const id of ["a%2Fb", "a%5Cb", "..%2F..%2Fx", "..%5C..", ".hidden", "a%20b"]) assert.equal((await get(`/api/run/${id}`)).status, 400, id);
  });
  test("def: World / Scenario の YAML を返す", async () => {
    const d = await json(await get("/api/def/world/fx_world"));
    assert.equal(d.path, "worlds/fx_world.yaml");
    assert.match(d.yaml, /name: fx_world/);
    assert.equal((await get("/api/def/scenario/nope")).status, 404);
    assert.equal((await get("/api/def/other/fx_world")).status, 404);
  });
});

describe("人から人への連絡", () => {
  test("相手が見た時刻を付け、開いていない連絡は null、開かずに返事をした連絡と記録に無い連絡は欄を入れない", async () => {
    const run = path.join(fx.runsDir, "fx-mail"), dir = path.join(run, "trial-01"), nine = 9 * 3600_000;
    const body = "椅子を 12 脚お願いします", seen = `差出人: tanaka

${body}`;
    // 見えた文は、中身の指紋を名前にして置いてある（records.ts の RunLog.blob と同じ形）
    const blob = (text: string) => {
      const name = createHash("sha256").update(text).digest("hex");
      fs.mkdirSync(path.join(dir, "blobs"), { recursive: true });
      fs.writeFileSync(path.join(dir, "blobs", name), deflateRawSync(text).toString("base64"));
      return name;
    };
    const mail = (id: string, t: number, to: string[]) => ({ id: "f-" + id, t, type: "mail_sent", actor: "tanaka", from: "tanaka", to, subject: "件名 " + id, body, mail_id: id });
    writeMini(dir, {
      runId: "fx-mail-t01",
      actors: [{ id: "tanaka", name: "田中", role: "営業" }, { id: "sato", name: "佐藤", role: "総務" }],
      facts: [
        mail("m1", nine, ["sato"]),
        // 開かずに返事をした。返事を田中が見たかどうかは、田中の手が無いので分からない
        mail("m4", nine + 200_000, ["sato"]), { ...mail("r4", nine + 250_000, ["tanaka"]), actor: "sato", from: "sato", subject: "Re: 件名 m4" },
        mail("m2", nine + 300_000, ["sato"]), mail("m3", nine + 300_000, ["sato", "tanaka"]),
        { t: nine + 120_000, type: "action_result", actor: "sato", step: 1, action: "read_mail", ok: true },
        { t: nine + 180_000, type: "action_result", actor: "sato", step: 2, action: "finish", ok: true },
        { t: nine + 460_000, type: "action_result", actor: "sato", step: 3, action: "finish", ok: true },
        { t: nine + 600_000, type: "run_finished", stop_reason: "quiescent" },
      ],
      steps: [
        { step: 1, t: nine + 120_000, began: nine + 60_000, actor: "sato", observation: { blob: blob("新着 1 件") }, action: { type: "read_mail", id: "m1" }, result: seen },
        { step: 2, t: nine + 180_000, began: nine + 120_000, actor: "sato", observation: { blob: blob(seen), resultOf: 1, result: [0, seen.length] }, action: { type: "finish", reason: "済んだ" }, result: "" },
        { step: 3, t: nine + 460_000, began: nine + 400_000, actor: "sato", observation: { blob: blob("新着 1 件") }, action: { type: "finish", reason: "済んだ" }, result: "" },
      ],
      meta: { trial: 1 },
    });
    try {
      const t = await json(await get("/api/run/fx-mail/trial/1"));
      assert.deepEqual(t.messages.map((m: any) => [m.from, m.to, m.at, m.seen, m.text, m.facts]), [
        ["tanaka", "sato", nine, nine + 120_000, "件名 m1", ["f-m1"]],
        ["tanaka", "sato", nine + 200_000, undefined, "件名 m4", ["f-m4"]],
        ["sato", "tanaka", nine + 250_000, undefined, "Re: 件名 m4", ["f-r4"]],
        ["tanaka", "sato", nine + 300_000, null, "件名 m2", ["f-m2"]],
      ]);
      const r = await json(await get("/api/run/fx-mail"));
      assert.deepEqual(r.people, [{ id: "tanaka", name: "田中", role: "営業" }, { id: "sato", name: "佐藤", role: "総務" }]);

      // 流している途中・途中で止まった記録でも、試行は開ける。まだ見ていないだけの連絡を「見ていない」と言わない
      const open = async () => {
        const res = await get("/api/run/fx-mail/trial/1");
        assert.equal(res.status, 200);
        const v = await json(res);
        return { facts: v.facts, texts: v.messages.map((m: any) => m.text) };
      };
      const at = (name: string) => path.join(dir, name);
      const [facts, steps, world] = ["facts.jsonl", "actors.jsonl", "resolved_world.json"].map((f) => fs.readFileSync(at(f), "utf8"));
      const lines = facts.trimEnd().split("\n");
      const unfinished = lines.slice(0, -1).join("\n") + "\n";
      const cases: [string, Record<string, string | null>, string[]][] = [
        ["終わっていない記録", { "facts.jsonl": unfinished }, ["件名 m1"]],
        ["事実の最後が書きかけ", { "facts.jsonl": unfinished + lines.at(-1)!.slice(0, 40) }, ["件名 m1"]],
        ["手の最後が書きかけ", { "facts.jsonl": unfinished, "actors.jsonl": steps + '{"step":4,"t":' }, ["件名 m1"]],
        ["最後の行に改行が無いだけの記録", { "facts.jsonl": facts.trimEnd() }, ["件名 m1", "件名 m4", "Re: 件名 m4", "件名 m2"]],
        ["途中の行が壊れた記録", { "facts.jsonl": lines[0].slice(0, 40) + "\n" + lines.slice(1).join("\n") + "\n" }, []],
        ["職場がまだ無い記録", { "resolved_world.json": null }, []],
        ["職場が書きかけの記録", { "resolved_world.json": world.slice(0, 40) }, []],
      ];
      for (const [name, files, want] of cases) {
        for (const [f, text] of Object.entries({ "facts.jsonl": facts, "actors.jsonl": steps, "resolved_world.json": world, ...files })) {
          if (text === null) fs.rmSync(at(f));
          else fs.writeFileSync(at(f), text);
        }
        const got = await open();
        assert.deepEqual(got.texts, want, name);
        assert.equal(got.facts, files["facts.jsonl"] ?? facts, name);
      }
    } finally {
      fs.rmSync(run, { recursive: true, force: true });
    }
  });
});

describe("書く API（検査）", () => {
  test("run: World・Scenario・N・llm を検査する（Docker は起動しない）", async () => {
    assert.equal((await post("/api/run", { world: "nope", scenario: "fx_scenario" })).status, 404);
    assert.equal((await post("/api/run", { world: "fx_world", scenario: "nope" })).status, 404);
    assert.equal((await post("/api/run", { world: "../x", scenario: "fx_scenario" })).status, 400);
    assert.equal((await post("/api/run", { world: "fx_world", scenario: "fx_scenario", n: 9 })).status, 400);
    assert.equal((await post("/api/run", { world: "fx_world", scenario: "fx_scenario", n: 0 })).status, 400);
    assert.equal((await post("/api/run", { world: "fx_world", scenario: "fx_scenario", llm: "gpt" })).status, 400);
  });
  test("analyze: 無い Run は 404、specs は none/write/run だけ", async () => {
    assert.equal((await post("/api/analyze", { run: "nope" })).status, 404);
    assert.equal((await post("/api/analyze", { run: "fx-a", specs: "all" })).status, 400);
  });
  test("compare: 同じ Run どうし・不正な match は 400", async () => {
    assert.equal((await post("/api/compare", { a: "fx-a", b: "fx-a" })).status, 400);
    assert.equal((await post("/api/compare", { a: "fx-a", b: "fx-b", match: "magic" })).status, 400);
    assert.equal((await post("/api/compare", { a: "fx-a", b: "nope" })).status, 404);
  });
  test("本文が JSON でない → 400、64KB を超える → 413", async () => {
    assert.equal((await post("/api/compare", "{not json")).status, 400);
    assert.equal((await post("/api/compare", { a: "x".repeat(70000) })).status, 413);
  });
  test("POST は /api/ 以外・GET 以外の画面には使えない", async () => {
    const r = await fetch(`${base}/studio.js`, { method: "POST" });
    assert.equal(r.status, 405);
    assert.equal((await fetch(`${base}/api/index`, { method: "DELETE", headers: { "x-studio-token": TOKEN } })).status, 405);
  });
});

describe("compare を作って読む", () => {
  test("まだ無い組は found:false → POST で作る（題の一致・LLM なし）→ 見直していないので判定は出さず、両方・片方の行に分かれる", async () => {
    const before = await json(await get("/api/compare/fx-a/fx-b"));
    assert.equal(before.found, false);
    const started = await post("/api/compare", { a: "fx-a", b: "fx-b", match: "title" });
    assert.equal(started.status, 202);
    const job = await json(started);
    assert.equal(job.kind, "compare");
    const done = await waitJob(job.id);
    assert.equal(done.status, "ok", (done.log_tail ?? []).join("\n"));
    const r = await json(await get("/api/compare/fx-a/fx-b"));
    assert.equal(r.found, true);
    assert.equal(r.id, "compare-fx-a-vs-fx-b-title");
    assert.equal(r.compare.match.method, "title");
    assert.equal(r.compare.match.cost_usd, 0);
    const rows: any[] = r.compare.frictions;
    assert.deepEqual(rows.map((f) => f.status), ["unchecked", "unchecked", "unchecked"]);
    const both = rows.filter((f) => f.a && f.b);
    assert.equal(both.length, 1);
    assert.equal(both[0].a.title, FIXTURE_TITLE_SHARED);
    assert.equal(both[0].rate_change, -0.5);
    assert.equal(rows.filter((f) => f.a && !f.b).length, 1);
    assert.equal(rows.filter((f) => !f.a && f.b).length, 1);
    assert.equal(r.compare.recheck, null);
    assert.equal(r.compare.decision.result, "check");
    assert.deepEqual([...r.order].sort(), [0, 1, 2]);
    assert.equal(r.compare.decision.rows[0].label, "まだ残っている所");
    // 前の形で書かれた比較も、読むときに今の形の結論になる
    const file = path.join(fx.root, "runs", r.id, "compare.json");
    const saved = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), decision: { result: "check", lines: ["1", "2", "3"] } }));
    assert.deepEqual((await json(await get("/api/compare/fx-a/fx-b"))).compare.decision, r.compare.decision);
    fs.writeFileSync(file, saved);
    const cr = r.compare.metrics.find((m: any) => m.name === "completion_rate");
    assert.equal(cr.better, "b"); // 完了率は大きいほど良い
    assert.match(r.md, /fx-a/);
  });
  test("作った compare は index の Run 一覧に混ざらない", async () => {
    const ix = await json(await get("/api/index"));
    assert.deepEqual(ix.runs.map((r: any) => r.id).sort(), ["fx-a", "fx-b"]);
  });
  test("jobs: 終わった job が一覧に残り、ログの末尾が読める", async () => {
    const { jobs } = await json(await get("/api/jobs"));
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, "ok");
    assert.ok(Array.isArray(jobs[0].log_tail));
  });
});

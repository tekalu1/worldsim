// 始めの状態を仕込む口（seed）と、準備ができたかの確かめ（web.ready）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { screenProblem, waitScreen, type ScreenProbe } from "../src/infra/ready.ts";
import { SEED_SCRIPT, seedCopy } from "../src/infra/seed.ts";
import { parseWorld, resolveWorld, ValidationError } from "../src/load.ts";
import type { Seed } from "../src/parts/app.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

function folder(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-seed-"));
  roots.push(dir);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const resolve = (dir: string, service: Record<string, unknown>) => {
  const w = parseWorld({
    name: "t",
    infrastructure: {
      services: { tracker: service, mailpit: { kind: "mailpit" }, shared: { kind: "shared_folder", files: [] } },
      workstations: { "ws-a": { location: "room", mail: "a@example.test" } },
    },
    actors: [{ id: "aoki", name: "青木", role: "担当", goal: "g", tool_proficiency: { browser: "mid", files: "mid", mail: "mid" }, workstation: "ws-a" }],
    topology: { locations: [{ id: "room", name: "部屋" }] },
  });
  return resolveWorld(w, dir, () => "abc123").resolved.apps.tracker;
};

const app = (extra: object = {}) => ({
  kind: "app",
  web: { port: 80 },
  containers: { web: { image: "example/app:1", volumes: ["data:/data", "shared:/mnt/shared"], tmpfs: ["/data/cache"] } },
  ...extra,
});

describe("seed", () => {
  const files = { "old/records/2026-10.csv": "a\n", "note.txt": "n\n" };

  test("置き先は、名前付きボリュームとその中のパスになる", () => {
    const dir = folder(files);
    const spec = resolve(dir, app({ seed: [{ from: "old", to: "/data/history", mtime: "2026-10-01T09:00:00+09:00" }, { from: "note.txt", to: "/data/inbox/", owner: "1000:1000" }] }));
    assert.deepEqual(spec.seed, [
      { from: path.join(dir, "old"), volume: "data", path: "history", into: false, mtime: "2026-10-01T09:00:00+09:00" },
      { from: path.join(dir, "note.txt"), volume: "data", path: "inbox", into: true, owner: "1000:1000" },
    ]);
  });

  test("from は、取り込む compose のフォルダーではなく World のフォルダーから読む", () => {
    const dir = folder({
      "app/compose.yaml": "services:\n  web:\n    image: example/app:1\n    volumes: [data:/data]\n",
      "past/2026-10.csv": "a\n",
    });
    const spec = resolve(dir, { kind: "app", compose: "app/compose.yaml", web: { port: 80 }, seed: [{ from: "past", to: "/data/history" }] });
    assert.deepEqual(spec.seed, [{ from: path.join(dir, "past"), volume: "data", path: "history", into: false }]);
  });

  test("置けない指定は、立てる前に直し方と一緒に断る", () => {
    const dir = folder(files);
    const cases: [object, RegExp][] = [
      [{ from: "missing", to: "/data/x" }, /seed\.0\.from: missing が無い/],
      [{ from: "..", to: "/data/x" }, /の外/],
      [{ from: "old", to: "/var/lib/x" }, /名前付きボリュームの中にする/],
      [{ from: "old", to: "/data/cache/x" }, /名前付きボリュームの中にする/],
      [{ from: "old", to: "/data/../etc" }, /\.\. は使えない/],
      [{ from: "old", to: "/mnt/shared/x" }, /shared_folder の files/],
      [{ from: "note.txt", to: "/data" }, /置き場の中の名前/],
      [{ from: "old", to: "/data/x", in: "db" }, /db というコンテナは無い/],
    ];
    for (const [entry, message] of cases) {
      assert.throws(
        () => resolve(dir, app({ seed: [entry] })),
        (e: Error) => e instanceof ValidationError && message.test(e.message),
        JSON.stringify(entry),
      );
    }
    assert.throws(() => resolve(dir, app({ seed: [{ from: "old", to: "/data/x", mtime: "先月" }] })), /mtime/);
  });

  test("置く手順は、中身と日時を写し、新しく作るフォルダーにも日時を付ける", () => {
    const src = folder(files);
    const volume = folder({ "keep.txt": "k" });
    const seed = (s: Partial<Seed> & { from: string }): Seed => ({ volume: "data", path: "", into: false, ...s });
    const plan = [
      seedCopy(seed({ from: path.join(src, "old"), path: "history", mtime: "2026-10-01T00:00:00Z" }), path.join(src, "old"), volume),
      seedCopy(seed({ from: path.join(src, "note.txt"), path: "inbox", into: true }), path.join(src, "note.txt"), volume),
    ];
    execFileSync(process.execPath, ["-e", SEED_SCRIPT, JSON.stringify(plan)]);
    const at = (p: string) => path.join(volume, p);
    assert.equal(fs.readFileSync(at("history/records/2026-10.csv"), "utf8"), "a\n");
    for (const p of ["history", "history/records", "history/records/2026-10.csv"]) assert.equal(fs.statSync(at(p)).mtime.toISOString(), "2026-10-01T00:00:00.000Z", p);
    assert.equal(fs.readFileSync(at("inbox/note.txt"), "utf8"), "n\n");
    assert.equal(fs.readFileSync(at("keep.txt"), "utf8"), "k");
  });

  test("Pleiad も同じ書き方で仕込める（置き場は /data）。知らないキーは黙って捨てない", () => {
    const dir = folder(files);
    const pleiad = (extra: object) => ({ kind: "pleiad", repo: "../pleiad", ...extra });
    const spec = resolve(dir, pleiad({ seed: [{ from: "old", to: "/data/history" }], setup: [{ http: { path: "/api?token={{token}}" } }], ready: { text: "会話", timeout: 300 } }));
    assert.equal(spec.seed[0].volume, "data");
    assert.equal(spec.setup.length, 1);
    assert.deepEqual(spec.web.ready, { path: "/?token={token}", status: [200], text: "会話", timeout: 300 });
    assert.throws(() => resolve(dir, pleiad({ setup: [{ exec: ["true"], in: "db" }] })), /db というコンテナは無い/);
    assert.throws(() => resolve(dir, pleiad({ sead: [] })), /sead/);
  });
});

describe("web.ready", () => {
  test("省くと web.path が 200 で開けるまで。状態の番号・画面の文字・上限を書ける", () => {
    const dir = folder();
    assert.deepEqual(resolve(dir, app({ web: { port: 80, path: "/top" } })).web.ready, { path: "/top", status: [200], timeout: 180 });
    assert.deepEqual(resolve(dir, app({ web: { port: 80, ready: { path: "/health", status: [200, 401], text: "ok", timeout: 600 } } })).web.ready, { path: "/health", status: [200, 401], text: "ok", timeout: 600 });
    assert.throws(() => resolve(dir, app({ web: { port: 80, ready: "/health" } })), /ready/);
    assert.throws(() => resolve(dir, app({ web: { port: 80, ready: { status: 99 } } })), /status/);
  });

  const starting: ScreenProbe = { status: 200, text: "起動中です。しばらくお待ちください", broken: [] };
  test("準備確認用のパスは本文の無い 204 も受け付け、問い合わせは待つ上限に収める", async () => {
    const result = { status: 204, text: "" };
    const ws = { call: async (op: string, args: { timeoutMs: number }, timeout: number) => {
      assert.equal(op, "sys.http");
      assert.ok(timeout > 0 && timeout <= 10000);
      assert.equal(args.timeoutMs, timeout);
      return { ok: true, result };
    } };
    await waitScreen(ws as any, "tracker", "http://tracker/health", { status: [204], timeout: 10 }, { httpOnly: true });
    assert.match(screenProblem(result, { status: [204] })!, /何も出ない/);
  });
  const started: ScreenProbe = { status: 200, text: "ログイン\n  ユーザー名", broken: [] };
  /** 端末の代わり。呼ばれるたびに次の画面を返す（最後のものを返し続ける）。 */
  const screens = (...list: ScreenProbe[]) => {
    const calls: string[] = [];
    return { calls, call: async (_op: string, a: any) => (calls.push(a.url), { ok: true, result: list[Math.min(calls.length, list.length) - 1] }) };
  };

  test("「起動中」の画面は、期待する文字が出るまで待つ", async () => {
    assert.match(screenProblem(starting, { text: "ログイン" })!, /「ログイン」が出ない（出ているのは「起動中です/);
    assert.equal(screenProblem(started, { text: "ログイン ユーザー名" }), null);
    assert.equal(screenProblem({ ...started, status: 401 }, { status: [200, 401] }), null);
    const ws = screens(starting, { status: 503, text: "", broken: [] }, started);
    await waitScreen(ws as any, "tracker", "http://tracker/", { text: "ログイン", timeout: 30 }, { pauseMs: 1 });
    assert.equal(ws.calls.length, 3);
  });

  test("上限まで待ってもそろわなければ、出ていたものとログを添えて止める", async () => {
    const ws = screens(starting);
    await assert.rejects(
      waitScreen(ws as any, "tracker", "http://tracker/?token=abc", { text: "ログイン", timeout: 0.05 }, { pauseMs: 10, details: async () => "\nログの末尾" }),
      (e: Error) => /tracker の画面が出ない/.test(e.message) && /起動中です/.test(e.message) && /ログの末尾/.test(e.message) && !e.message.includes("token=abc"),
    );
    assert.ok(ws.calls.length > 1);
  });
});

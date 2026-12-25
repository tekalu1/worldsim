// コンテナの実行環境のうち、端末の口を差し替えれば Docker なしで確かめられる所。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { office } from "../src/embed/office.ts";
import { parseWorld, resolveWorld } from "../src/load.ts";
import { Infra } from "../src/infra/infra.ts";
import { MemoryStore, readJson } from "../src/core/store.ts";
import { DockerEnvironment, type DockerEnvironmentOptions } from "../src/infra/docker-env.ts";

test("共有フォルダーは、新しいファイルと上書きされたファイルの中身を成果物に残す", async () => {
  const disk = new Map([
    ["/mnt/shared/list.csv", "品名,数\nペン,3\n"],
    ["/mnt/shared/rule.txt", "そのまま"],
  ]);
  const call = async (op: string, args: any) => {
    const ok = (result: unknown) => ({ ok: true, result, events: [], ms: 0, rtt: 0 });
    if (op === "sys.files_list") return ok({ files: [...disk].map(([p, c]) => ({ path: p, size: Buffer.byteLength(c), sha256: c })) });
    if (op === "fs.read") return ok({ text: disk.get(args.path) });
    return ok({ messages: [] });
  };
  const infra = {
    clockMs: 0,
    standIn: null,
    timings: {},
    appImages: () => ({}),
    checkClocks: async () => ["backend"],
    useImages: async () => {},
    writeCompose: () => {},
    up: async () => {},
    setup: async () => {},
    apps: {},
    rpc: () => ({ call }),
  };
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-env-"));
  const store = new MemoryStore();
  const env = new DockerEnvironment({
    rw: { resolved: { pleiad: {} }, world: { infrastructure: { workstations: { "ws-a": {} } } } },
    infra,
    store,
    outDir,
    relayLlm: null,
    imagesReady: true,
  } as unknown as DockerEnvironmentOptions);
  const facts: unknown[] = [];
  const startMs = 45_000_000;
  await env.start({ scenario: { date: "2030-01-02" }, now: () => startMs,
    log: { fact: (...args: unknown[]) => facts.push(args) }, startMs, runId: "t", say: () => {} } as never);
  assert.equal(infra.clockMs, Date.parse("2030-01-02T12:30:00+09:00"));
  assert.deepEqual(env.meta().unsynced_clocks, ["backend"]);
  assert.deepEqual(facts[0], [startMs, "clock_checked", { unsynced_clocks: ["backend"] }]);
  disk.set("/mnt/shared/list.csv", "品名,数\nペン,5\n");
  disk.set("/mnt/shared/memo.txt", "新しいメモ");
  await env.collect({} as never, new Set(["/mnt/shared/list.csv", "/mnt/shared/rule.txt"]));
  fs.rmSync(outDir, { recursive: true, force: true });

  assert.equal(store.readText("outputs/list.csv"), "品名,数\nペン,5\n");
  assert.equal(store.readText("outputs/memo.txt"), "新しいメモ");
  assert.equal(store.readText("outputs/rule.txt"), undefined);
  assert.deepEqual(
    readJson<any[]>(store, "shared_files.json")!.map((f) => [f.path, f.new, f.changed ?? false]),
    [["/mnt/shared/list.csv", false, true], ["/mnt/shared/rule.txt", false, false], ["/mnt/shared/memo.txt", true, false]],
  );
});

// WORLDSIM_TEST_DOCKER=1 で実際のコンテナとブラウザーを使う。
test("同じプロセスで起動時・操作時・ページ・メールの日時を確かめる", { skip: process.env.WORLDSIM_TEST_DOCKER !== "1" }, async () => {
  const o = office({ name: "clock", people: [{ id: "staff", name: "担当", role: "確認", goal: "時刻を見る" }] });
  const server = `
    const start = Date.now();
    require("node:http").createServer((req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end("<body>start=" + start + " server=" + Date.now() +
        " <span></span><script>setInterval(() => document.querySelector('span').textContent = 'page=' + Date.now(), 20)</script>");
    }).listen(8080);
  `;
  o.infrastructure.services = {
    mail: { kind: "mailpit" }, shared: { kind: "shared_folder", files: [] },
    clock: { kind: "app", web: { port: 8080 }, containers: { web: { image: "node:22-alpine", command: ["node", "-e", server] } } },
  };
  const rw = resolveWorld(parseWorld(o), process.cwd(), () => null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-clock-"));
  const infra = new Infra(rw, path.basename(dir), dir);
  const start = Date.parse("2030-01-02T09:00:00+09:00");
  infra.clockMs = start;
  await infra.prepareImages();
  infra.writeCompose();
  try {
    await infra.up();
    assert.deepEqual(await infra.checkClocks(), ["mail"]);
    const ws = infra.rpc("pc_staff");
    const page = async () => (await ws.call("browser.goto", { url: "http://clock:8080", screenshot: false })).result.snapshot;
    assert.match(await page(), new RegExp("start=" + start + " server=" + start + ".*page=" + start, "s"));
    const later = start + 6 * 3600000;
    await infra.setClock(later);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok((await ws.call("browser.snapshot", { screenshot: false })).result.snapshot.includes("page=" + later));
    assert.match(await page(), new RegExp("start=" + start + " server=" + later + ".*page=" + later, "s"));
    const m = await ws.call("sys.mail_inject", { from: "a@example.test", to: ["b@example.test"], subject: "日時", body: "確認" });
    const id = m.result.id;
    assert.equal(Date.parse((await ws.call("mail.read", { id })).result.created), later);
    assert.equal(Date.parse((await ws.call("mail.list")).result.messages[0].created), later);
  } finally {
    await infra.down(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// コンテナの実行環境のうち、端末の口を差し替えれば Docker なしで確かめられる所。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
    standIn: null,
    timings: {},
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
    rw: { world: { infrastructure: { workstations: { "ws-a": {} } } } },
    infra,
    store,
    outDir,
    relayLlm: null,
    imagesReady: true,
  } as unknown as DockerEnvironmentOptions);
  await env.start({ log: { fact: () => {} }, startMs: 0, runId: "t", say: () => {} } as never);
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

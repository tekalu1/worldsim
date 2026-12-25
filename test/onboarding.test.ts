import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { startupError } from "../src/preflight.ts";

const root = path.resolve(import.meta.dirname, "../..");
const node = (args: string[], env = {}) =>
  spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, WORLDSIM_ANTHROPIC_API_KEY: "", ANTHROPIC_API_KEY: "", ...env },
  });

test("古い Node.js には更新手順を示す", () => {
  const r = node(["-e", "Object.defineProperty(process.versions, 'node', {value:'22.15.0'}); require('./scripts/check-node.cjs')"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /22\.16.*更新.*npm ci/);
});

test("鍵なしの API 指定は Docker に触れる前に対処を示す", () => {
  for (const args of [
    ["examples/expense/run.mjs"],
    ["dist/src/cli.js", "run", "--world", "worlds/redmine_office.yaml", "--scenario", "scenarios/redmine_ticket.yaml", "--out", "runs/unused"],
  ]) {
    const r = node([...args, "--llm", "api"], { WORLDSIM_LLM_PROFILE: "isolated" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /WORLDSIM_ANTHROPIC_API_KEY.*台本/);
  }
});

test("Docker の未導入、権限、停止、Compose の不足を区別する", async () => {
  const reply = (code: number, stderr = "") => ({ code, stderr, stdout: "", ms: 1 });
  for (const [stderr, expected] of [["spawn docker ENOENT", "インストール"], ["permission denied", "権限"], ["", "起動"]]) {
    const error = await startupError(undefined, async () => reply(1, stderr));
    assert.ok(error?.includes(expected));
  }
  assert.match((await startupError(undefined, async ([cmd]) => reply(cmd === "compose" ? 1 : 0)))!, /docker compose version/);
});

test("指定したポートが使用中なら空きポートの選び方を示す", async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = String((server.address() as net.AddressInfo).port);
    assert.match(node(["dist/src/cli.js", "studio", "--port", port]).stderr, /使用中.*--port/);
    assert.match(node(["examples/expense/server.mjs"], { PORT: port }).stderr, /使用中.*PORT/);
  } finally {
    server.close();
  }
});

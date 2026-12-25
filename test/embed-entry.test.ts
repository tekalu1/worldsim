// 入口（src/index.ts）を読んだだけで、何が読み込まれるか。この試験では、src を静的に読み込まない。
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "../..");
const BUILTINS = new Set(["node:crypto", "node:http", "node:https"]);

test("入口は、コンテナ・ブラウザー・MCP・Studio・CLI の口を読み込まない。依存は zod だけ", async () => {
  const loaded = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const r = nextResolve(specifier, context);
      loaded.add(r.url);
      return r;
    },
  });
  const original = process.env;
  const readFromEnv: string[] = [];
  process.env = new Proxy(original, {
    get(env, name) {
      if (typeof name === "string" && /^(WORLDSIM_|ANTHROPIC_|CLAUDE)/.test(name)) readFromEnv.push(name);
      return Reflect.get(env, name);
    },
  });
  try {
    const api = await import("../src/index.ts");
    assert.deepEqual(Object.keys(api).sort(), ["ModelError", "SHARED_DIR", "ValidationError", "claudeApi", "compare", "office", "scripted", "simulate"]);
    assert.deepEqual(readFromEnv, [], "入口を読んだだけで、環境変数を読まない");
  } finally {
    hooks.deregister();
    process.env = original;
  }
  const local: string[] = [];
  for (const url of loaded) {
    if (url.startsWith("node:")) assert.ok(BUILTINS.has(url), `読み込んではいけないもの: ${url}`);
    else if (url.includes("/node_modules/")) assert.match(url, /\/node_modules\/zod\//);
    else local.push(path.relative(ROOT, fileURLToPath(url)).replaceAll("\\", "/"));
  }
  assert.ok(local.includes("dist/src/index.js"), local.join(" "));
  for (const file of local) assert.match(file, /^dist\/src\/(index\.js|embed\/|core\/|parts\/basic\.js|llm\/(anthropic|types)\.js)/, "入口が読むものを増やすなら、重くないことを確かめてから足す");
});

test("包みの定義: 入口は 1 つ。型も付ける。試験・記録・Studio を入れない", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.exports), [".", "./package.json"]);
  for (const f of Object.values<string>(pkg.exports["."])) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
  assert.ok(pkg.files.every((f: string) => f.startsWith("!") || /^(dist\/src|examples|NOTICE$)/.test(f)), pkg.files.join(" "));
  assert.ok(pkg.files.includes("!dist/src/studio*"));
});

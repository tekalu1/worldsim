// 中核（src/core/）の境目。中核は、特定のアプリ・実行環境・AI の提供元を知らない。
// 中核の外を読み込んだら落ち、中核に特定の製品の名前が入ったら落ちる。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const CORE = path.resolve(import.meta.dirname, "../../src/core");
/** 中核の外から読んでよいもの。ファイルや子プロセスを扱うものは入れない。 */
const ALLOWED = new Set(["zod", "node:crypto", "node:zlib"]);
const BANNED = /docker|claude|pleiad|mailpit|playwright|child_process/i;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(["'`])([^"'`\n]+)\1/g;
const COMPUTED_IMPORT = /\b(?:import|require)\s*\(\s*(?!["'`\s])/;

function violations(dir: string): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const file = path.join(dir, name);
    if (!fs.statSync(file).isFile()) continue;
    const text = fs.readFileSync(file, "utf8");
    text.split("\n").forEach((line, i) => {
      const hit = BANNED.exec(line);
      if (hit) out.push(`${name}:${i + 1} 中核に「${hit[0]}」がある`);
    });
    for (const m of text.matchAll(IMPORT)) {
      const spec = m[2];
      if (ALLOWED.has(spec)) continue;
      const inside = spec.startsWith(".") && !path.relative(dir, path.resolve(path.dirname(file), spec)).startsWith("..");
      if (!inside) out.push(`${name} 中核の外を読んでいる: ${spec}`);
    }
    if (COMPUTED_IMPORT.test(text)) out.push(`${name} 読み込み先が文字列で書かれていない`);
  }
  return out;
}

test("中核は外側を読まず、特定のアプリ・実行環境・AI の提供元の名前を持たない", () => {
  assert.ok(fs.readdirSync(CORE).length > 10);
  assert.deepEqual(violations(CORE), []);
});

test("境目の検査は、違反を入れると落ちる", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "worldsim-boundary-"));
  try {
    const core = path.join(root, "core");
    fs.mkdirSync(path.join(core, "sub"), { recursive: true });
    fs.writeFileSync(path.join(core, "ok.ts"), 'import { z } from "zod";\nimport "./sub/bad.ts";\n');
    fs.writeFileSync(
      path.join(core, "sub", "bad.ts"),
      ['import fs from "node:fs";', 'import { x } from "../../infra/infra.ts";', 'export * from "../../llm/index.ts";', 'const y = await import("../../parts/index.ts");', "const z2 = await import(name);", "// Mailpit の件数"].join("\n"),
    );
    const found = violations(core);
    for (const want of ["node:fs", "../../infra/infra.ts", "../../llm/index.ts", "../../parts/index.ts", "文字列で書かれていない", "「Mailpit」"]) {
      assert.ok(found.some((v) => v.includes(want)), `${want} を見逃した: ${found.join(" / ")}`);
    }
    assert.ok(!found.some((v) => v.startsWith("ok.ts")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

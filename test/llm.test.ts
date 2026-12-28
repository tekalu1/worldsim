import assert from "node:assert/strict";
import { test } from "node:test";
import { buildArgs, buildStdin, buildStreamJsonStdin, parseClaudeJson, parseClaudeStreamJson, scrubbedEnv, type ClaudeOptions } from "../src/llm/claude.ts";
import { ScriptedProvider } from "../src/llm/scripted.ts";
import { buildPrompt, buildSystem } from "../src/core/prompt.ts";
import { loadWorld } from "../src/load.ts";
import path from "node:path";

const opts = (profile: ClaudeOptions["profile"]): ClaudeOptions => ({ model: "haiku", profile, bin: "claude", timeoutMs: 1000 });

test("scripted: Actor ごとに順に返し、尽きたら最後を繰り返す。関数は prompt を見られる", async () => {
  const p = new ScriptedProvider({ a: [{ n: 1 }, "{\"n\":2}", (r) => ({ echo: r.prompt })] });
  const call = (actorId: string, prompt = "") => p.complete({ actorId, system: "s", prompt });
  assert.equal((await call("a")).text, '{"n":1}');
  assert.equal((await call("a")).text, '{"n":2}');
  assert.equal((await call("a", "P")).text, '{"echo":"P"}');
  assert.equal((await call("a", "Q")).text, '{"echo":"Q"}');
  assert.match((await call("zz")).text, /finish/);
  assert.equal(p.calls.length, 5);
});

test("claude の引数: ツールなし・MCP なし・セッションを残さない。isolated だけ safe-mode と system を足す", () => {
  const schema = { type: "object", properties: { findings: { type: "array" } } };
  const structured = buildArgs(opts("isolated"), "SYS", false, schema);
  assert.equal(structured[structured.indexOf("--json-schema") + 1], JSON.stringify(schema));
  assert.equal(parseClaudeJson(JSON.stringify({ result: "", structured_output: { findings: [] } }), 1).text, '{"findings":[]}');
  const inh = buildArgs(opts("inherit"), "SYS");
  for (const a of ["-p", "--output-format", "json", "--model", "haiku", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(inh.includes(a), a);
  assert.equal(inh[inh.indexOf("--tools") + 1], "");
  assert.ok(!inh.includes("--safe-mode") && !inh.includes("--system-prompt"));
  const iso = buildArgs(opts("isolated"), "SYS");
  assert.ok(iso.includes("--safe-mode"));
  assert.equal(iso[iso.indexOf("--system-prompt") + 1], "SYS");
});

test("claude の標準入力: inherit は system を頭に入れ、isolated は prompt だけ", () => {
  assert.equal(buildStdin(opts("inherit"), { system: "S", prompt: "P" }), "S\n\n---\n\nP");
  assert.equal(buildStdin(opts("isolated"), { system: "S", prompt: "P" }), "P");
});

test("claude の stream-json: 画像は base64 の image block、出力の最後の result を読む", () => {
  const args = buildArgs(opts("isolated"), "SYS", true);
  for (const a of ["--output-format", "stream-json", "--input-format", "stream-json", "--verbose"]) assert.ok(args.includes(a), a);
  const line = buildStreamJsonStdin(opts("isolated"), { system: "S", prompt: "P", images: [{ mediaType: "image/jpeg", data: "eA==" }] });
  const msg = JSON.parse(line);
  assert.equal(msg.type, "user");
  assert.deepEqual(msg.message.content[0], { type: "text", text: "P" });
  assert.deepEqual(msg.message.content[1], { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "eA==" } });

  const jsonl = `${JSON.stringify({ type: "system" })}\n${JSON.stringify({ type: "result", result: '{"ok":true}', total_cost_usd: 0.001, usage: { input_tokens: 10, output_tokens: 2 } })}\n`;
  const r = parseClaudeStreamJson(jsonl, 20);
  assert.equal(r.text, '{"ok":true}');
  assert.equal(r.costUsd, 0.001);
  assert.equal(r.usage.inputTokens, 10);
  assert.match(parseClaudeStreamJson("", 1).error ?? "", /result が無い/);
});

test("親の環境変数（Claude Code / Pleiad）を子に渡さない", () => {
  const env = scrubbedEnv({ PATH: "/bin", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "x", CLAUDE_AGENT_SDK_VERSION: "1", AGENT_HOST_PORT: "7420", PLEIAD_TOKEN: "t", AGENT_BROWSER_SESSION: "s", HOME: "/h" });
  // 起動を速くする設定（更新確認などの通信をしない）だけは足す
  assert.deepEqual(Object.keys(env).sort(), ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "HOME", "PATH"]);
});

test("LLM の既定は isolated。inherit は明示したときだけ", async () => {
  const { resolveProfile } = await import("../src/llm/claude.ts");
  assert.equal(resolveProfile(undefined), "isolated");
  assert.equal(resolveProfile(""), "isolated");
  assert.equal(resolveProfile("inherit"), "inherit");
  assert.throws(() => resolveProfile("other"));
});

test("claude の JSON 出力の読み取り: usage・コスト・エラー・壊れた出力", () => {
  const ok = parseClaudeJson(
    JSON.stringify({ result: '{"x":1}', total_cost_usd: 0.0005, duration_api_ms: 900, usage: { input_tokens: 3, output_tokens: 40, cache_creation_input_tokens: 650, cache_read_input_tokens: 7000 } }),
    2100,
  );
  assert.equal(ok.text, '{"x":1}');
  assert.equal(ok.costUsd, 0.0005);
  assert.deepEqual(ok.usage, { inputTokens: 3, outputTokens: 40, cacheCreationTokens: 650, cacheReadTokens: 7000 });
  assert.equal(ok.apiMs, 900);
  assert.equal(ok.error, undefined);

  const err = parseClaudeJson(JSON.stringify({ is_error: true, result: "rate limit" }), 10);
  assert.match(err.error ?? "", /rate limit/);

  const bad = parseClaudeJson("not json", 10);
  assert.match(bad.error ?? "", /JSON ではない/);
  assert.equal(bad.text, "");
});

test("Actor の system / prompt: 答え合わせの摩擦を教えず、テストだとも言わない", () => {
  const { world } = loadWorld(path.resolve("worlds/pleiad_team.yaml"));
  for (const actor of world.actors) {
    const sys = buildSystem(actor, world);
    assert.match(sys, new RegExp(actor.name));
    assert.ok(sys.includes('"type"'), "返事の形（JSON）の説明がある");
    for (const re of [/Ctrl\s*\+\s*Enter/i, /ログイン/, /ダイアログ/, /未送信/, /テスト/, /シミュレーション/, /実験/]) assert.ok(!re.test(sys), `system に ${re} が入っている`);
  }
  const { prompt, observation } = buildPrompt({ date: "2026-10-19", now: 9 * 3600_000, history: [{ t: 9 * 3600_000, line: "inbox" }], newMailCount: 2, heard: [], lastResult: "ok", browser: null });
  assert.match(prompt, /09:00/);
  assert.match(observation, /メール/);
});

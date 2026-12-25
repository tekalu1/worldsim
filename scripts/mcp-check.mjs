// worldsim mcp を MCP のクライアント（公式 SDK）からつないで確かめる。
// 使い方: node scripts/mcp-check.mjs [比べる Run A] [Run B] [--run-scripted <run_id>]
//   道具の一覧 → list → compare（同じ Run は断る・A と B は題の一致で比べる）→ 任意で scripted の run を裏で走らせて list で終わりを待つ。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
const runIdx = args.indexOf("--run-scripted");
const scriptedId = runIdx >= 0 ? args[runIdx + 1] : null;
const [a, b] = args.filter((x, i) => !x.startsWith("--") && (runIdx < 0 || i !== runIdx + 1));

const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/src/cli.js", "mcp"], cwd: process.cwd(), stderr: "inherit" });
const client = new Client({ name: "worldsim-mcp-check", version: "0.0.1" });
await client.connect(transport);
const out = {};
const tools = await client.listTools();
out.tools = tools.tools.map((t) => t.name);
const body = (r) => (r.content?.[0]?.text ? (() => { try { return JSON.parse(r.content[0].text); } catch { return r.content[0].text; } })() : r);

const list = body(await client.callTool({ name: "list", arguments: {} }));
out.list = list.runs.map((r) => `${r.kind} ${r.id}${r.analyzed ? " 分析済み" : ""}`);

if (a) {
  const same = await client.callTool({ name: "compare", arguments: { a, b: a, match: "title" } });
  out.compare_same = { isError: same.isError ?? false, text: same.content?.[0]?.text?.slice(0, 120) };
}
if (a && b) {
  const c = body(await client.callTool({ name: "compare", arguments: { a, b, match: "title" } }));
  out.compare = { out_dir: c.out_dir, metrics: c.metrics?.map((m) => `${m.name}: ${m.a} → ${m.b}`), frictions: c.frictions?.map((f) => `${f.status} ${f.a?.id ?? "-"}/${f.b?.id ?? "-"} ${f.rate_change}`) };
}
if (scriptedId) {
  const started = body(await client.callTool({ name: "run", arguments: { world: "worlds/pleiad_team.yaml", scenario: "scenarios/first_task.yaml", run_id: scriptedId, runs: 1, llm: "scripted" } }));
  out.run_started = started;
  const t0 = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, 5000));
    const l = body(await client.callTool({ name: "list", arguments: {} }));
    const job = l.jobs.find((j) => j.id === started.job);
    if (job && job.status !== "running") {
      out.run_finished = { status: job.status, exit_code: job.exit_code, wall_s: Math.round((Date.now() - t0) / 1000), listed: l.runs.find((r) => r.id === scriptedId) ?? null };
      break;
    }
    if (Date.now() - t0 > 15 * 60_000) {
      out.run_finished = { status: "timeout" };
      break;
    }
  }
}
await client.close();
console.log(JSON.stringify(out, null, 2));

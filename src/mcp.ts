// worldsim mcp: stdio の MCP サーバー。道具は run / analyze / handoff / verify / compare / list。
// run・analyze・verify は長い（数分〜）ので、子のプロセスで裏に走らせてすぐ返す。進み具合は list で見る。
// compare はその場で結果を返す。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { compareRuns } from "./compare.ts";
import { writeHandoffs } from "./handoff.ts";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.js");

interface Job {
  id: string;
  kind: "run" | "analyze" | "verify";
  target: string;
  args: string[];
  pid: number | undefined;
  started: string;
  status: "running" | "ok" | "error";
  exit_code: number | null;
  log: string;
}

export function listRuns(runsDir: string): { id: string; kind: "run" | "trial" | "compare"; dir: string; trials?: number; analyzed: boolean; scenario?: string; completed?: string; cost_usd?: number }[] {
  if (!fs.existsSync(runsDir)) return [];
  const out: ReturnType<typeof listRuns> = [];
  for (const d of fs.readdirSync(runsDir).sort()) {
    const dir = path.join(runsDir, d);
    if (!fs.statSync(dir).isDirectory()) continue;
    if (fs.existsSync(path.join(dir, "compare.json"))) {
      out.push({ id: d, kind: "compare", dir, analyzed: true });
      continue;
    }
    const trials = fs.readdirSync(dir).filter((x) => /^trial-\d+$/.test(x));
    if (trials.length) {
      const sum = fs.existsSync(path.join(dir, "summary.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "summary.json"), "utf8")) : null;
      const an = fs.existsSync(path.join(dir, "analysis.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "analysis.json"), "utf8")) : null;
      out.push({
        id: d,
        kind: "run",
        dir,
        trials: trials.length,
        analyzed: Boolean(an),
        scenario: sum?.scenario,
        completed: an ? `${an.aggregate.completed}/${an.aggregate.n}` : sum ? `${sum.trials.filter((t: any) => t.completed).length}/${sum.runs}` : undefined,
        cost_usd: an?.aggregate.cost.total_usd ?? sum?.totals.cost_usd,
      });
    } else if (fs.existsSync(path.join(dir, "facts.jsonl"))) {
      out.push({ id: d, kind: "trial", dir, analyzed: fs.existsSync(path.join(dir, "metrics.json")) });
    }
  }
  return out;
}

export function createServer(opts: { root?: string } = {}): McpServer {
  const root = path.resolve(opts.root ?? process.cwd());
  const runsDir = path.join(root, "runs");
  const jobs = new Map<string, Job>();
  const inRoot = (p: string) => {
    const abs = path.resolve(root, p);
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error(`作業フォルダーの外は指せない: ${p}`);
    return abs;
  };
  const startJob = (kind: Job["kind"], target: string, args: string[]): Job => {
    const id = `${kind}-${path.basename(target)}-${Date.now().toString(36)}`;
    fs.mkdirSync(runsDir, { recursive: true });
    const log = path.join(runsDir, `${id}.log`);
    const fd = fs.openSync(log, "w");
    const p = spawn(process.execPath, [CLI, ...args], { cwd: root, stdio: ["ignore", fd, fd], windowsHide: true });
    const job: Job = { id, kind, target, args, pid: p.pid, started: new Date().toISOString(), status: "running", exit_code: null, log };
    p.on("exit", (code) => {
      job.status = code === 0 ? "ok" : "error";
      job.exit_code = code;
      fs.closeSync(fd);
    });
    jobs.set(id, job);
    return job;
  };
  const text = (o: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(o, null, 2) }] });

  const server = new McpServer({ name: "worldsim", version: "0.1.0" });

  server.registerTool(
    "run",
    {
      title: "World でシナリオを N 回走らせる",
      description: "World（YAML）に Actor を置き、Scenario（YAML）どおりに N 回（並列）走らせる。裏で走らせてすぐ返る。進み具合と結果は list で見る。記録は runs/<run_id>/trial-01.. と summary.json。",
      inputSchema: {
        world: z.string().describe("World の YAML（作業フォルダーからの相対）"),
        scenario: z.string().describe("Scenario の YAML"),
        run_id: z.string().regex(/^[A-Za-z0-9_-]+$/).describe("runs/ の下のフォルダー名"),
        runs: z.number().int().min(1).max(10).default(3),
        concurrency: z.number().int().min(1).max(6).optional(),
        llm: z.enum(["claude", "scripted"]).default("claude"),
        model: z.string().optional(),
        max_cost_usd: z.number().positive().optional(),
      },
    },
    async (a) => {
      const out = path.join("runs", a.run_id);
      if (fs.existsSync(inRoot(out))) throw new Error(`もうある: ${out}（別の run_id にする）`);
      const args = ["run", "--world", path.relative(root, inRoot(a.world)), "--scenario", path.relative(root, inRoot(a.scenario)), "--out", out, "--runs", String(a.runs), "--llm", a.llm];
      if (a.concurrency) args.push("--concurrency", String(a.concurrency));
      if (a.model) args.push("--model", a.model);
      if (a.max_cost_usd) args.push("--max-cost-usd", String(a.max_cost_usd));
      const job = startJob("run", out, args);
      return text({ job: job.id, out_dir: out, log: path.relative(root, job.log), status: job.status });
    },
  );

  server.registerTool(
    "analyze",
    {
      title: "Run を分析する（Judge・k/N・自動テスト）",
      description: "Run（runs/<run_id>）の試行を Judge で判定し、摩擦を試行をまたいでまとめて再現率 k/N を出し、再現した摩擦の自動テスト（直ったら成功）を作り、直す前の版で失敗することを確かめる。裏で走らせてすぐ返る。結果は runs/<run_id>/analysis.json・digest.md・specs/。",
      inputSchema: {
        run_id: z.string().regex(/^[A-Za-z0-9_-]+$/),
        specs: z.enum(["run", "write", "none"]).default("run").describe("run=作って直す前の版で確かめる / write=作るだけ / none=作らない"),
        rejudge: z.boolean().default(false),
      },
    },
    async (a) => {
      const out = path.join("runs", a.run_id);
      if (!fs.existsSync(inRoot(out))) throw new Error(`無い: ${out}`);
      const args = ["analyze", out, "--specs", a.specs, ...(a.rejudge ? ["--rejudge"] : [])];
      const job = startJob("analyze", out, args);
      return text({ job: job.id, out_dir: out, log: path.relative(root, job.log), status: job.status });
    },
  );

  server.registerTool(
    "handoff",
    {
      title: "課題を直す側に渡す包みを作る・読む",
      description: "分析済みの Run の課題ごとに、直すための包み（起きたこと・手順・根拠・期待する姿・直ったと言える条件・次に打つコマンド）を作る。cluster を指定すると、その包みの本文と、あれば直近の確かめ直しの結果を返す。",
      inputSchema: {
        run_id: z.string().regex(/^[A-Za-z0-9_-]+$/),
        cluster: z.string().regex(/^[A-Za-z0-9_-]+$/).optional().describe("課題の id（c1 など）。省くと一覧"),
      },
    },
    async (a) => {
      const run = inRoot(path.join("runs", a.run_id));
      const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined);
      // 包みがあれば作り直さない（確かめ直しの結果が残っている）
      if (!fs.existsSync(path.join(run, "handoff", "index.md"))) writeHandoffs(run);
      if (!a.cluster) return text({ index: read(path.join(run, "handoff", "index.md")) });
      const dir = path.join(run, "handoff", a.cluster);
      const md = read(path.join(dir, "handoff.md"));
      if (!md) throw new Error(`包みが無い: ${a.cluster}`);
      const verified = read(path.join(dir, "verify.json"));
      return text({ dir: path.relative(root, dir), handoff: md, ...(verified ? { last_verify: JSON.parse(verified) } : {}) });
    },
  );

  server.registerTool(
    "verify",
    {
      title: "この課題が直ったかを確かめる",
      description: "直した版を指して、自動テスト → 同じシナリオの流し直し → 直す前との比較を行い、この課題の判定を出す。裏で走らせてすぐ返る。進み具合は list、結果は handoff（cluster 指定）の last_verify。",
      inputSchema: {
        run_id: z.string().regex(/^[A-Za-z0-9_-]+$/),
        cluster: z.string().regex(/^[A-Za-z0-9_-]+$/),
        apps: z.record(z.string(), z.string()).default({}).describe("サービスの id → 直した版（ソースのフォルダー・git の版・World の versions の名前）"),
        test_only: z.boolean().default(false).describe("自動テストだけ（AI の費用がかからない）"),
        world: z.string().optional().describe("直した World の YAML（決まりや手順書の直し）"),
        scenario: z.string().optional(),
        runs: z.number().int().min(1).max(10).optional(),
        max_cost_usd: z.number().positive().optional().describe("流し直しの 1 試行の上限"),
        max_run_cost_usd: z.number().positive().default(3).describe("流し直しと評価を合わせた上限"),
      },
    },
    async (a) => {
      const dir = path.join("runs", a.run_id, "handoff", a.cluster);
      if (!fs.existsSync(inRoot(path.join(dir, "handoff.json")))) throw new Error(`包みが無い: ${dir}（先に handoff）`);
      const args = ["verify", dir];
      // 直すのは作業フォルダーの外の写しでもよい（読むだけ）。フォルダーでなければ git の ref としてそのまま渡る
      for (const [id, v] of Object.entries(a.apps)) args.push("--app", `${id}=${v}`);
      if (a.test_only) args.push("--test-only");
      if (a.world) args.push("--world", inRoot(a.world));
      if (a.scenario) args.push("--scenario", inRoot(a.scenario));
      if (a.runs) args.push("--runs", String(a.runs));
      if (a.max_cost_usd) args.push("--max-cost-usd", String(a.max_cost_usd));
      args.push("--max-run-cost-usd", String(a.max_run_cost_usd));
      const job = startJob("verify", dir, args);
      return text({ job: job.id, log: path.relative(root, job.log), status: job.status, result: path.join(dir, "verify.json") });
    },
  );

  server.registerTool(
    "compare",
    {
      title: "2 つの Run を比べる",
      description: "分析済みの 2 つの Run（A = 変える前・B = 変えた後）を比べ、入れ替えてよいかを返す。課題ごとに全部の試行を LLM で見直して、直った・減った・差があるとは言えない・増えた・新しく起きた、を回数と一緒に出す（match が title なら LLM を使わず、判定は出さない）。目標の達成・完了時間・エラー率・やり直しなども比べる。同じ Run の中では比べない。",
      inputSchema: { a: z.string().regex(/^[A-Za-z0-9_-]+$/), b: z.string().regex(/^[A-Za-z0-9_-]+$/), match: z.enum(["llm", "title"]).default("llm") },
    },
    async (a) => {
      const r = await compareRuns(inRoot(path.join("runs", a.a)), inRoot(path.join("runs", a.b)), a.match === "title" ? { llm: null } : {});
      return text({ ...r, out_dir: path.relative(root, r.out_dir) });
    },
  );

  server.registerTool(
    "list",
    {
      title: "Run と裏の仕事の一覧",
      description: "runs/ の下の Run・比較と、この MCP サーバーが裏で走らせている仕事（run / analyze / verify）の状態。",
      inputSchema: {},
    },
    async () => text({ runs: listRuns(runsDir).map((r) => ({ ...r, dir: path.relative(root, r.dir) })), jobs: [...jobs.values()].map((j) => ({ ...j, log: path.relative(root, j.log), log_tail: fs.existsSync(j.log) ? fs.readFileSync(j.log, "utf8").split("\n").slice(-6).join("\n") : "" })) }),
  );

  return server;
}

export async function serveStdio(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

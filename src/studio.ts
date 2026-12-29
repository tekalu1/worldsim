// worldsim studio: Run Artifact を読んで描く Web UI のローカルサーバー（Phase 2a）。
// - 127.0.0.1 だけで待つ。起動のたびにランダムなトークンを作り、/api/* はトークンが無いと 401（画面の HTML・CSS・JS だけはトークン無しで返す）
// - 読むだけの API: 一覧・Run・試行・画面の写真・World/Scenario の YAML・compare の結果
// - 書く API（Run・資料の読み取りを始める・止める、analyze・compare を作る）は CLI を子のプロセスで走らせる。同時に走らせる Run / 読み取り / analyze は 1 本まで
// - 資料を受け取る・直す口は studio-intake.ts
// - 形は docs/artifact-schema.md のとおり。UI はこれ以外を読まない
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { runIdWithoutTrialSuffix } from "./checkpoint.ts";
import { decide, displayOrder, type CompareResult } from "./core/compare.ts";
import { maskSecrets } from "./core/records.ts";
import type { RecordStore } from "./core/store.ts";
import { buildWorkTrace, type WorkTrace } from "./core/trace.ts";
import { recordsOf } from "./core/trace-input.ts";
import { buildWorkFlow, unopened, type WorkFlow } from "./core/work-flow.ts";
import { projectName } from "./infra/compose.ts";
import { removeProject } from "./infra/docker.ts";
import { DEFAULT_BASE } from "./intake-store.ts";
import { killTree } from "./kill.ts";
import { actorTuning, createProvider } from "./llm/index.ts";
import { listRuns } from "./mcp.ts";
import { fsStore } from "./store-fs.ts";
import { HttpError, intakeApi, LIMITS, statusOf } from "./studio-intake.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "cli.js");
const ASSETS = path.resolve(HERE, "..", "..", "studio");
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface StudioOptions {
  /** 待つポート。0 ならあいているものを OS が選ぶ。 */
  port?: number;
  /** runs/ worlds/ scenarios/ を探す元。既定は今のフォルダー。 */
  root?: string;
  runsDir?: string;
  worldsDir?: string;
  scenariosDir?: string;
  /** 試験用: トークンを決める。 */
  token?: string;
  /** 止める合図を送ってから、Run が自分で終わるのを待つ時間。過ぎたら処理ごと終わらせる。 */
  stopTimeoutMs?: number;
}

export interface StudioServer {
  url: string;
  origin: string;
  token: string;
  port: number;
  close(): Promise<void>;
}

interface Job {
  id: string;
  kind: "run" | "analyze" | "compare" | "intake";
  label: string;
  run_id?: string;
  /** 読み取っている取り込みの名前。 */
  intake?: string;
  n?: number;
  args: string[];
  started: string;
  ended?: string;
  status: "running" | "ok" | "error" | "stopped";
  exit_code: number | null;
  log: string;
  child: ChildProcess;
  /** 止める合図を送った。片付けが済むまで status は running のまま。 */
  stopping?: NodeJS.Timeout;
}

const readText = (f: string): string | null => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);
function readJson<T = unknown>(f: string): T | null {
  const t = readText(f);
  if (t === null) return null;
  try {
    return JSON.parse(t) as T;
  } catch {
    return null;
  }
}

function normalizeRunMeta<T>(meta: T): T {
  if (!meta || typeof meta !== "object") return meta;
  const branch = (meta as { branch?: unknown }).branch;
  if (!branch || typeof branch !== "object" || typeof (branch as { parent_run_id?: unknown }).parent_run_id !== "string") return meta;
  const b = branch as { parent_run_id: string; parent_trial?: unknown; checkpoint_dir?: unknown };
  const trial = typeof b.parent_trial === "number" ? b.parent_trial : null;
  const dir = typeof b.checkpoint_dir === "string" ? b.checkpoint_dir : null;
  return { ...(meta as object), branch: { ...b, parent_run_id: runIdWithoutTrialSuffix(b.parent_run_id, trial, dir) } } as T;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};

function safeId(s: unknown, what: string): string {
  if (typeof s !== "string" || !ID_RE.test(s) || s.includes("..")) throw new HttpError(400, `${what} の名前が正しくない`);
  return s;
}

export async function serveStudio(o: StudioOptions = {}): Promise<StudioServer> {
  const root = path.resolve(o.root ?? process.cwd());
  const runsDir = path.resolve(o.runsDir ?? path.join(root, "runs"));
  const worldsDir = path.resolve(o.worldsDir ?? path.join(root, "worlds"));
  const scenariosDir = path.resolve(o.scenariosDir ?? path.join(root, "scenarios"));
  const token = o.token ?? crypto.randomBytes(24).toString("base64url");
  const jobs = new Map<string, Job>();
  let jobSeq = 0;
  const stopTimeoutMs = o.stopTimeoutMs ?? 120_000;
  const intakes = intakeApi(path.join(root, DEFAULT_BASE));

  /** いま claude を選ぶと使われる AI の名前（run_meta.json の llm_provider と同じ形）。使えなければ null。 */
  let claudeName: string | null = null;
  try {
    const p = createProvider({ kind: "claude", ...actorTuning() });
    claudeName = p.name;
    p.dispose?.();
  } catch {
    /* 設定が足りないときは、Run を始めたときに CLI が理由を出す */
  }

  // ---------- 読む ----------
  const defs = (dir: string) =>
    fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter((f) => /\.ya?ml$/.test(f) && fs.statSync(path.join(dir, f)).isFile())
          .sort()
          .map((f) => {
            const id = f.replace(/\.ya?ml$/, "");
            let meta: { name?: unknown; description?: unknown } = {};
            try {
              meta = (parseYaml(fs.readFileSync(path.join(dir, f), "utf8")) as typeof meta) ?? {};
            } catch {
              /* YAML が壊れていても一覧には出す */
            }
            return { id, file: f, name: typeof meta.name === "string" ? meta.name : id, description: typeof meta.description === "string" ? meta.description : "" };
          })
      : [];

  const runDirOf = (id: string): string => {
    const dir = path.join(runsDir, safeId(id, "Run"));
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new HttpError(404, `Run が無い: ${id}`);
    return dir;
  };

  /** 試行のフォルダーの一覧。--runs を付けない Run は、Run のフォルダーがそのまま 1 試行。 */
  const trialDirs = (runDir: string): { n: number; dir: string }[] => {
    if (fs.existsSync(path.join(runDir, "facts.jsonl"))) return [{ n: 1, dir: runDir }];
    return fs
      .readdirSync(runDir)
      .map((d) => /^trial-(\d+)$/.exec(d))
      .filter((m): m is RegExpExecArray => Boolean(m))
      .map((m) => ({ n: Number(m[1]), dir: path.join(runDir, m[0]) }))
      .sort((a, b) => a.n - b.n);
  };

  const runningRunIds = () => new Set([...jobs.values()].filter((j) => j.status === "running" && j.run_id).map((j) => j.run_id as string));

  /**
   * 目録の要約だけを返す（docs/artifact-schema.md §8）。Run の一覧が親子と Checkpoint の数を描くための材料で、
   * 値は run_meta.json の branch / checkpoints[] から取る。checkpoints/ の中身（secret.json のトークンを含む）はここでも読まない。
   */
  function lineageOf(dirs: { n: number; dir: string }[]) {
    type Br = { parent_run_id?: unknown; parent_trial?: unknown; checkpoint_id?: unknown; virtual_t?: unknown; same_scenario?: unknown };
    let branch: { parent_run_id: string; parent_trial: number | null; checkpoint_id: string | null; virtual_t: string | null; same_scenario: boolean | null } | null = null;
    let checkpoints = 0;
    let desktop = 0;
    for (const t of dirs) {
      const m = normalizeRunMeta(readJson<{ branch?: Br | null; checkpoints?: unknown[] }>(path.join(t.dir, "run_meta.json")));
      const b = m?.branch;
      if (!branch && b && typeof b.parent_run_id === "string") {
        branch = {
          parent_run_id: b.parent_run_id,
          parent_trial: typeof b.parent_trial === "number" ? b.parent_trial : null,
          checkpoint_id: typeof b.checkpoint_id === "string" ? b.checkpoint_id : null,
          virtual_t: typeof b.virtual_t === "string" ? b.virtual_t : null,
          same_scenario: typeof b.same_scenario === "boolean" ? b.same_scenario : null,
        };
      }
      if (Array.isArray(m?.checkpoints)) checkpoints += m.checkpoints.length;
      const ops = readJson<{ desktop_ops?: { total?: number } | null }>(path.join(t.dir, "metrics.json"))?.desktop_ops;
      if (ops && typeof ops.total === "number") desktop += ops.total;
    }
    return { branch, checkpoints, desktop_ops: desktop };
  }

  function indexView() {
    const running = runningRunIds();
    const runs = listRuns(runsDir)
      .filter((r) => r.kind !== "compare")
      .map((r) => {
        const dirs = trialDirs(r.dir);
        const sum = readJson<{ world?: string; scenario?: string; runs?: number; wall_ms?: number; stopped?: boolean; trials?: { status?: string }[] }>(path.join(r.dir, "summary.json"));
        const first = dirs[0] ? readJson<{ world?: string; scenario?: string; stop_reason?: string; wall_ms?: number; llm_provider?: string }>(path.join(dirs[0].dir, "run_meta.json")) : null;
        const meta = r.kind === "trial" ? first : null;
        // 流している途中の Run には、まだどちらも無い。試行が始めに書く World と Scenario から
        const begun = sum || meta || !dirs[0] ? null : { world: readJson<{ world?: { name?: string } }>(path.join(dirs[0].dir, "resolved_world.json"))?.world?.name, scenario: readJson<{ name?: string }>(path.join(dirs[0].dir, "scenario.json"))?.name };
        const stopped = r.kind === "trial" ? meta?.stop_reason === "aborted" : sum?.stopped === true;
        const whole = !stopped && (r.kind === "trial" ? meta?.stop_reason !== "error" : Boolean(sum?.trials?.every((t) => t.status === "ok")));
        const an = readJson<{ clusters?: { k: number; n: number; cause: string }[] }>(path.join(r.dir, "analysis.json"));
        const clusters = an?.clusters ?? [];
        return {
          ...lineageOf(dirs),
          id: r.id,
          kind: r.kind,
          world: sum?.world ?? meta?.world ?? begun?.world ?? null,
          scenario: sum?.scenario ?? meta?.scenario ?? r.scenario ?? begun?.scenario ?? null,
          n: r.kind === "trial" ? 1 : (sum?.runs ?? r.trials ?? null),
          analyzed: r.analyzed,
          completed: r.completed ?? null,
          cost_usd: r.cost_usd ?? null,
          clusters: an ? clusters.filter((c) => c.cause !== "simulation_artifact").length : null,
          clusters_high: an ? clusters.filter((c) => c.n > 0 && c.k / c.n >= 2 / 3 - 1e-9 && c.cause !== "simulation_artifact").length : null,
          running: running.has(r.id),
          stopped,
          // 資料から作った職場の Run なら、その取り込みの名前
          intake: readJson<{ name?: string }>(path.join(r.dir, "intake.json"))?.name ?? null,
          // 始めてから終わるまでの実時間。最後まで流れなかった Run には入れない（次の Run の目安にならない）
          wall_ms: whole ? ((sum ?? meta)?.wall_ms ?? null) : null,
          llm: first?.llm_provider === undefined ? null : first.llm_provider === claudeName ? "claude" : first.llm_provider,
          mtime: fs.statSync(r.dir).mtimeMs,
        };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return { worlds: defs(worldsDir), scenarios: defs(scenariosDir), runs, intakes: intakes.list(), intake_limits: LIMITS, jobs: [...jobs.values()].map(jobView) };
  }

  function runView(id: string) {
    const dir = runDirOf(id);
    const specsDir = path.join(dir, "specs");
    const specFiles: Record<string, string> = {};
    if (fs.existsSync(specsDir)) for (const f of fs.readdirSync(specsDir).sort()) if (/^c\d+\.spec\.ts$/.test(f)) specFiles[f] = fs.readFileSync(path.join(specsDir, f), "utf8");
    const trials = trialDirs(dir);
    return {
      id,
      people: trials[0] ? peopleOf(trials[0].dir) : [],
      // 終わりの条件があるか。無ければ、どの試行も「完了」にはならない
      ends: Boolean(trials[0] && readJson<{ stop?: { when?: unknown } }>(path.join(trials[0].dir, "scenario.json"))?.stop?.when),
      summary: readJson(path.join(dir, "summary.json")),
      analysis: readJson(path.join(dir, "analysis.json")),
      judge: readJson(path.join(dir, "judge.json")),
      digest: readText(path.join(dir, "digest.md")),
      specs: { results: readJson(path.join(specsDir, "results.json")), files: specFiles },
      trials: trials.map((t) => ({ trial: t.n, run_meta: normalizeRunMeta(readJson(path.join(t.dir, "run_meta.json"))), metrics: readJson(path.join(t.dir, "metrics.json")) })),
    };
  }

  function trialDirOf(id: string, n: string): string {
    const runDir = runDirOf(id);
    const t = trialDirs(runDir).find((x) => x.n === Number(n));
    if (!t) throw new HttpError(404, `試行が無い: ${id} #${n}`);
    return t.dir;
  }

  /** 分岐の復元の検査（restore_check.json）。既知の欄だけを返す。checkpoints/ の中のファイルは読まない。 */
  function restoreCheckOf(f: string) {
    const r = readJson<Record<string, unknown>>(f);
    if (!r) return null;
    const checks = Array.isArray(r.checks) ? (r.checks as Record<string, unknown>[]).map((c) => ({ name: String(c.name ?? ""), ok: c.ok === true, detail: String(c.detail ?? "") })) : [];
    return { ok: r.ok === true, checked: r.checked ?? null, failed: r.failed ?? null, live_check_ms: r.live_check_ms ?? null, restore: r.restore ?? null, checks };
  }

  type Person = { id: string; name: string; role: string };
  /** その試行に出てくる社員。課題の人の名前と役割を引く。 */
  const peopleOf = (dir: string): Person[] => (readJson<{ world?: { actors?: Person[] } }>(path.join(dir, "resolved_world.json"))?.world?.actors ?? []).map(({ id, name, role }) => ({ id, name, role }));

  /** 流している途中の記録。最後の書きかけの 1 行だけを除いて読む。 */
  function growingStore(dir: string): RecordStore {
    const store = fsStore(dir);
    return {
      ...store,
      readText: (name) => {
        const text = store.readText(name);
        if (!text || !name.endsWith(".jsonl") || text.endsWith("\n")) return text;
        const cut = text.lastIndexOf("\n") + 1;
        try {
          JSON.parse(text.slice(cut));
          return text;
        } catch {
          return text.slice(0, cut);
        }
      },
    };
  }

  /**
   * 人から人への連絡と、相手が見た時刻。最後まで開かず、返事もしていなければ seen は null（課題と同じ判断）。
   * 開かずに返事をした連絡と、見たかどうかが記録に無い連絡には、seen を入れない。
   * 流し終わっていない試行では、見たと分かっている連絡だけを出す。
   * 連絡は足せるときだけ足すもの。組み立てられない記録でも、試行は開ける。
   */
  function messagesOf(dir: string) {
    let trace: WorkTrace, flow: WorkFlow, finished: boolean;
    try {
      const records = recordsOf(growingStore(dir));
      finished = records.facts.some((f) => f.type === "run_finished");
      trace = buildWorkTrace(records);
      flow = buildWorkFlow(trace);
    } catch {
      return [];
    }
    return trace.expectations.flatMap((e) => {
      const p = trace.productions.find((x) => x.id === e.production);
      const d = trace.deliveries.find((x) => x.expectation === e.id);
      if (!p?.actor || p.actor === e.to || !d || (d.result !== "seen" && !finished)) return [];
      const seen = d.result === "seen" ? trace.exposures.find((x) => x.id === d.exposure)?.t : d.result === "not_seen" && unopened(trace, flow, p) ? null : undefined;
      return [{ from: p.actor, to: e.to, at: p.t, ...(seen === undefined ? {} : { seen }), text: p.subject ?? p.text, place: p.place.kind, facts: p.source.facts }];
    });
  }

  // 配るのは run_meta.json・facts.jsonl・actors.jsonl・metrics.json・judge.json・scenario.json・resolved_world.json・restore_check.json・screenshots/ の画像だけ。
  // Checkpoint の本体（checkpoints/<id>/ の state.json・secret.json（Pleiad のトークン）・volumes/）はどの経路でも配らない。
  function trialView(id: string, n: string) {
    const dir = trialDirOf(id, n);
    const shots = path.join(dir, "screenshots");
    const world = readJson<{ world?: unknown }>(path.join(dir, "resolved_world.json"));
    return {
      run: id,
      trial: Number(n),
      facts: readText(path.join(dir, "facts.jsonl")) ?? "",
      actors: readText(path.join(dir, "actors.jsonl")) ?? "",
      run_meta: normalizeRunMeta(readJson(path.join(dir, "run_meta.json"))),
      metrics: readJson(path.join(dir, "metrics.json")),
      judge: readJson(path.join(dir, "judge.json")),
      scenario: readJson(path.join(dir, "scenario.json")),
      restore_check: restoreCheckOf(path.join(dir, "restore_check.json")),
      world: world?.world ?? null,
      messages: messagesOf(dir),
      screenshots: fs.existsSync(shots) ? fs.readdirSync(shots).filter((f) => /\.(jpe?g|png)$/.test(f)).sort() : [],
    };
  }

  function compareView(a: string, b: string, match: string | null) {
    safeId(a, "Run A");
    safeId(b, "Run B");
    const names = match === "title" ? [`compare-${a}-vs-${b}-title`] : match === "cause" ? [`compare-${a}-vs-${b}-cause`] : match === "llm" ? [`compare-${a}-vs-${b}`] : [`compare-${a}-vs-${b}`, `compare-${a}-vs-${b}-cause`, `compare-${a}-vs-${b}-title`];
    for (const name of names) {
      const f = path.join(runsDir, name, "compare.json");
      const compare = readJson<CompareResult>(f);
      if (!compare) continue;
      // 結論の文は、前に作った比較でも今の書き方で出す
      if (compare.decision) compare.decision = decide(compare);
      return { found: true, id: name, compare, order: displayOrder(compare.frictions ?? []), md: readText(path.join(runsDir, name, "compare.md")) };
    }
    return { found: false };
  }

  // ---------- 走らせる（CLI を子のプロセスで） ----------
  const tail = (f: string, lines = 8): string[] => {
    if (!fs.existsSync(f)) return [];
    const size = fs.statSync(f).size;
    const fd = fs.openSync(f, "r");
    try {
      const len = Math.min(size, 6000);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return maskSecrets(buf.toString("utf8")).split(/\r?\n/).filter(Boolean).slice(-lines);
    } finally {
      fs.closeSync(fd);
    }
  };

  function progressOf(job: Job) {
    if (job.kind !== "run" || !job.run_id) return null;
    const dir = path.join(runsDir, job.run_id);
    if (!fs.existsSync(dir)) return { trials: [] as unknown[] };
    const trials = trialDirs(dir).map((t) => {
      const meta = readJson<{ stop_reason?: string }>(path.join(t.dir, "run_meta.json"));
      const actors = readText(path.join(t.dir, "actors.jsonl")) ?? "";
      const steps = actors ? actors.split("\n").filter(Boolean).length : 0;
      return { trial: t.n, steps, done: Boolean(meta), stop_reason: meta?.stop_reason ?? null };
    });
    return { trials };
  }

  function jobView(j: Job) {
    return { id: j.id, kind: j.kind, label: j.label, run_id: j.run_id ?? null, intake: j.intake ?? null, n: j.n ?? null, started: j.started, ended: j.ended ?? null, status: j.status, exit_code: j.exit_code, stopping: Boolean(j.stopping), progress: progressOf(j), log_tail: tail(j.log) };
  }

  function startJob(kind: Job["kind"], label: string, args: string[], extra: { run_id?: string; intake?: string; n?: number; log: string }): Job {
    if (kind !== "compare" && [...jobs.values()].some((j) => j.status === "running" && j.kind !== "compare")) throw new HttpError(409, "ほかの Run・読み取り・analyze が走っている。終わるまで待つ");
    fs.mkdirSync(runsDir, { recursive: true });
    const id = `job-${++jobSeq}`;
    const logFile = path.join(runsDir, extra.log);
    const fd = fs.openSync(logFile, "w");
    const child = spawn(process.execPath, [CLI, ...args], { cwd: root, stdio: ["ignore", fd, fd, "ipc"], windowsHide: true });
    const job: Job = { id, kind, label, run_id: extra.run_id, intake: extra.intake, n: extra.n, args, started: new Date().toISOString(), status: "running", exit_code: null, log: logFile, child };
    fs.closeSync(fd);
    child.on("error", (e) => {
      job.status = "error";
      job.ended = new Date().toISOString();
      fs.appendFileSync(logFile, `\n起動できなかった: ${e.message}\n`);
    });
    child.on("exit", (code) => {
      job.exit_code = code;
      const end = (status: Job["status"]) => {
        job.status = status;
        job.ended = new Date().toISOString();
      };
      if (!job.stopping) return end(code === 0 ? "ok" : "error");
      clearTimeout(job.stopping);
      cleanUp(job).then(end, (e) => {
        fs.appendFileSync(logFile, `\n片付けが失敗: ${e}\n`);
        end("error");
      });
    });
    jobs.set(id, job);
    return job;
  }

  /** 止めた Run の後始末。自分で終わった Run は、記録もコンテナも片付いている。読み取りは、読み終えた控えが残るだけで、片付ける物が無い。 */
  async function cleanUp(job: Job): Promise<Job["status"]> {
    if (job.kind === "intake") return job.exit_code === 0 ? "ok" : "stopped";
    const dir = path.join(runsDir, job.run_id!);
    const file = path.join(dir, "summary.json");
    const summary = readJson<{ stopped?: boolean }>(file);
    if (summary) return summary.stopped ? "stopped" : job.exit_code === 0 ? "ok" : "error"; // 合図より先に最後まで流れていた
    for (let k = 1; k <= job.n!; k++) await removeProject(projectName(`${job.run_id}-t${String(k).padStart(2, "0")}`));
    if (fs.existsSync(dir)) {
      const name = (f: string) => trialDirs(dir).map((t) => readJson<{ name?: string; world?: { name?: string } }>(path.join(t.dir, f))).find(Boolean);
      const [world, scenario] = [name("resolved_world.json")?.world?.name, name("scenario.json")?.name];
      fs.writeFileSync(file, JSON.stringify({ run_id: job.run_id, world, scenario, runs: job.n, stopped: true, trials: [], totals: {} }, null, 2));
    }
    return "stopped";
  }

  function stopJob(id: string): Job {
    const job = jobs.get(id);
    if (!job) throw new HttpError(404, "ジョブが無い");
    if (job.kind !== "run" && job.kind !== "intake") throw new HttpError(400, "止められるのは Run と資料の読み取りだけ");
    if (job.status !== "running" || job.stopping) return job;
    job.stopping = setTimeout(() => killTree(job.child), job.kind === "intake" ? Math.min(stopTimeoutMs, 15_000) : stopTimeoutMs);
    // 合図が届かない（ちょうど終わった）ときは、exit が後を引き受ける
    job.child.send("stop", () => {});
    return job;
  }

  const rel = (p: string) => path.relative(root, p).split(path.sep).join("/");
  const stamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");

  /** 流す World と Scenario のファイル。worlds/・scenarios/ にある物か、資料から作った職場の 1 日。 */
  function filesToRun(body: Record<string, unknown>): { world: string; scenario: string; label: string; stem: string } {
    if (body.intake !== undefined) {
      const name = String(body.intake), day = Number(body.day ?? 1);
      return { ...intakes.placeFiles(name, day), label: `${name} × ${day}`, stem: "intake" };
    }
    const world = safeId(body.world, "World");
    const scenario = safeId(body.scenario, "Scenario");
    const wf = defs(worldsDir).find((d) => d.id === world);
    const sf = defs(scenariosDir).find((d) => d.id === scenario);
    if (!wf) throw new HttpError(404, `World が無い: ${world}`);
    if (!sf) throw new HttpError(404, `Scenario が無い: ${scenario}`);
    return { world: path.join(worldsDir, wf.file), scenario: path.join(scenariosDir, sf.file), label: `${world} × ${scenario}`, stem: scenario };
  }

  function startRun(body: Record<string, unknown>): Job {
    const files = filesToRun(body);
    const n = Number(body.n ?? 1);
    if (!Number.isInteger(n) || n < 1 || n > 5) throw new HttpError(400, "N は 1〜5");
    const llm = String(body.llm ?? "scripted");
    if (llm !== "scripted" && llm !== "claude") throw new HttpError(400, "llm は scripted か claude");
    const runId = `ui-${files.stem}-${stamp()}`;
    const out = path.join(runsDir, runId);
    const args = ["run", "--world", files.world, "--scenario", files.scenario, "--out", out, "--runs", String(n), "--llm", llm];
    return startJob("run", `Run ${files.label} × N=${n} (${llm})`, args, { run_id: runId, n, log: `${runId}.log` });
  }

  /** 資料を読んで職場を作る。続きからも同じ。 */
  function startIntake(name: string): Job {
    return startJob("intake", `Intake ${name}`, intakes.startArgs(name), { intake: name, log: `intake-${stamp()}.log` });
  }

  function startAnalyze(body: Record<string, unknown>): Job {
    const id = safeId(body.run, "Run");
    const dir = runDirOf(id);
    const specs = String(body.specs ?? "none");
    if (!["none", "write", "run"].includes(specs)) throw new HttpError(400, "specs は none / write / run");
    return startJob("analyze", `Analyze ${id} (specs=${specs})`, ["analyze", dir, "--specs", specs], { run_id: id, log: `${id}.analyze.log` });
  }

  function startCompare(body: Record<string, unknown>): Job {
    const a = safeId(body.a, "Run A");
    const b = safeId(body.b, "Run B");
    if (a === b) throw new HttpError(400, "同じ Run どうしは比べない");
    const match = String(body.match ?? "cause");
    if (match !== "title" && match !== "llm" && match !== "cause") throw new HttpError(400, "match は cause / title / llm");
    return startJob("compare", `Compare ${a} → ${b} (${match})`, ["compare", runDirOf(a), runDirOf(b), "--match", match], { log: `compare-${a}-vs-${b}${match === "llm" ? "" : `-${match}`}.log` });
  }

  // ---------- 配る ----------
  function sendJson(res: http.ServerResponse, status: number, body: unknown) {
    const s = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(s);
  }
  function sendFile(res: http.ServerResponse, file: string, cache: string) {
    const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, { "content-type": type, "cache-control": cache });
    fs.createReadStream(file).pipe(res);
  }
  async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 65536) throw new HttpError(413, "本文が大きすぎる");
      chunks.push(c as Buffer);
    }
    if (!chunks.length) return {};
    try {
      const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    } catch {
      throw new HttpError(400, "本文が JSON でない");
    }
  }
  const tokenOk = (given: string | null | undefined): boolean => {
    if (!given) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  let origin = "";
  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const host = String(req.headers.host ?? "");
    const hostOnly = host.replace(/:\d+$/, "");
    if (hostOnly !== "127.0.0.1" && hostOnly !== "localhost") throw new HttpError(403, "このホスト名では開けない");
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";
    const parts = url.pathname.split("/").filter(Boolean).map((p) => decodeURIComponent(p));

    if (parts[0] !== "api") {
      if (method !== "GET") throw new HttpError(405, "GET だけ");
      const name = parts.length === 0 ? "index.html" : parts.length === 1 ? parts[0] : "";
      if (!name || !/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith(".")) throw new HttpError(404, "無い");
      const f = path.join(ASSETS, name);
      if (!fs.existsSync(f) || !fs.statSync(f).isFile()) throw new HttpError(404, "無い");
      return sendFile(res, f, "no-store");
    }

    if (!tokenOk(String(req.headers["x-studio-token"] ?? url.searchParams.get("token") ?? ""))) throw new HttpError(401, "トークンが違う（worldsim studio が出した URL から開く）");
    if (method === "POST") {
      const originHdr = req.headers.origin;
      if (originHdr && originHdr !== origin && originHdr !== origin.replace("127.0.0.1", "localhost")) throw new HttpError(403, "別のオリジンからは受けない");
    } else if (method !== "GET") throw new HttpError(405, "GET か POST だけ");

    const [, a1, a2, a3, a4, a5] = parts;
    if (method === "GET") {
      if (a1 === "index" && !a2) return sendJson(res, 200, indexView());
      if (a1 === "def" && a2 && a3 && !parts[4]) {
        const dir = a2 === "world" ? worldsDir : a2 === "scenario" ? scenariosDir : null;
        if (!dir) throw new HttpError(404, "world か scenario");
        const d = defs(dir).find((x) => x.id === safeId(a3, "定義"));
        if (!d) throw new HttpError(404, "無い");
        return sendJson(res, 200, { id: d.id, path: `${a2}s/${d.file}`, yaml: fs.readFileSync(path.join(dir, d.file), "utf8") });
      }
      if (a1 === "intake" && a2 && !a3) return sendJson(res, 200, intakes.view(a2));
      if (a1 === "intake" && a2 && a3 === "text" && a4 && !a5) return sendJson(res, 200, { text: intakes.text(a2, a4) });
      if (a1 === "intake" && a2 && a3 === "yaml" && !a4) {
        const f = intakes.placeFiles(a2, Number(url.searchParams.get("day") ?? 1));
        return sendJson(res, 200, { world: readText(f.world), scenario: readText(f.scenario) });
      }
      if (a1 === "run" && a2 && !a3) return sendJson(res, 200, runView(a2));
      if (a1 === "run" && a2 && a3 === "trial" && a4 && !a5) return sendJson(res, 200, trialView(a2, a4));
      if (a1 === "run" && a2 && a3 === "trial" && a4 && a5 === "shot" && parts[6]) {
        const name = parts[6];
        if (!/^[A-Za-z0-9._-]+\.(jpe?g|png)$/.test(name) || name.includes("..")) throw new HttpError(400, "ファイル名が正しくない");
        const f = path.join(trialDirOf(a2, a4), "screenshots", name);
        if (!fs.existsSync(f)) throw new HttpError(404, "画面の写真が無い");
        return sendFile(res, f, "private, max-age=3600");
      }
      if (a1 === "compare" && a2 && a3) return sendJson(res, 200, compareView(a2, a3, url.searchParams.get("match")));
      if (a1 === "jobs" && !a2) return sendJson(res, 200, { jobs: [...jobs.values()].map(jobView) });
      if (a1 === "job" && a2) {
        const j = jobs.get(a2);
        if (!j) throw new HttpError(404, "ジョブが無い");
        return sendJson(res, 200, jobView(j));
      }
    } else {
      if (a1 === "intake" && a2 && a3 === "file" && !a4) return sendJson(res, 201, await intakes.receive(a2, url.searchParams.get("path") ?? "", req));
      const body = await readBody(req);
      if (a1 === "intake" && !a2) return sendJson(res, 201, intakes.create());
      if (a1 === "intake" && a2 && a3 && !a4) {
        if (a3 === "start") return sendJson(res, 202, jobView(startIntake(a2)));
        if (a3 === "prepare") return sendJson(res, 200, await intakes.prepare(a2));
        if (a3 === "remove") {
          intakes.remove(a2, body.title);
          return sendJson(res, 200, await intakes.prepare(a2));
        }
        return sendJson(res, 200, await intakes.edit(a2, a3, body));
      }
      if (a1 === "run" && !a2) return sendJson(res, 202, jobView(startRun(body)));
      if (a1 === "job" && a2 && a3 === "stop" && !a4) return sendJson(res, 202, jobView(stopJob(a2)));
      if (a1 === "analyze" && !a2) return sendJson(res, 202, jobView(startAnalyze(body)));
      if (a1 === "compare" && !a2) return sendJson(res, 202, jobView(startCompare(body)));
    }
    throw new HttpError(404, "そのパスは無い");
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      const status = statusOf(e);
      if (status === 500) console.error(e);
      if (res.headersSent) return res.end();
      sendJson(res, status, { error: e instanceof Error ? e.message : String(e) });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port ?? 0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  origin = `http://127.0.0.1:${port}`;
  return {
    url: `${origin}/?token=${token}`,
    origin,
    token,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

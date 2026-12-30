// Studio が起こす処理（Run・分析・読み取り・比較）。CLI を子のプロセスで走らせ、進みと終わり方は、子が書く控えから読む。
// 子はサーバーを閉じても走り続ける。開き直したサーバーは、控えを見て引き取る。
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beating, pidAlive } from "./alive.ts";
import { maskSecrets } from "./core/records.ts";
import { projectName } from "./infra/compose.ts";
import { removeProject } from "./infra/docker.ts";
import type { IntakeState } from "./intake-store.ts";
import { killTree } from "./kill.ts";
import { dropTrials, progressFile, readRunProgress, type RunProgress } from "./run-progress.ts";
import { HttpError } from "./studio-intake.ts";
import { lastMoved } from "./trials.ts";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.js");

export interface Job {
  id: string;
  kind: "run" | "analyze" | "compare" | "intake";
  label: string;
  run_id?: string;
  /** 読み取っている・動かしている取り込みの名前。 */
  intake?: string;
  n?: number;
  /** 動かす 1 日の番号。 */
  days?: number[];
  /** 1 日を足しているとき、足す仕事の id。 */
  jobs?: string[];
  started: string;
  ended?: string;
  status: "running" | "ok" | "error" | "stopped";
  exit_code: number | null;
  log: string;
  pid?: number;
  /** 引き取った処理には無い。 */
  child?: ChildProcess;
  /** 終わったときの種類と進み。 */
  last?: { kind: Job["kind"]; progress: object | null };
  /** 止める合図を送った。片付けが済むまで status は running のまま。 */
  stopping?: NodeJS.Timeout;
}
export type NewJob = Pick<Job, "kind" | "label" | "run_id" | "intake" | "n" | "days" | "jobs"> & { args: string[]; log: string };

const readJson = <T>(f: string): T | null => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8")) as T;
  } catch {
    return null;
  }
};
const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
const trialDir = (runDir: string, n: number) => path.join(runDir, `trial-${String(n).padStart(2, "0")}`);
const trialsIn = (runDir: string) => (fs.existsSync(runDir) ? fs.readdirSync(runDir) : []).flatMap((d) => (/^trial-\d+$/.test(d) ? [Number(d.slice(6))] : [])).sort((a, b) => a - b);

/** 職場の中の時刻が 1 日のこの割合まで進んでから、残りを見込む。始まりの手は、日によって速さが大きく違う。 */
const ENOUGH = 0.1;
/** 分析が並べて判定する試行の数（judgeRun の既定）。 */
const JUDGED_AT_ONCE = 3;

export function studioJobs(o: { root: string; runsDir: string; stopTimeoutMs: number; intakes: () => IntakeState[] }) {
  const jobs = new Map<string, Job>();
  let seq = 0;
  const dirOf = (id: string) => path.join(o.runsDir, id);

  /** この処理が書いた控え。前の処理の物は使わない。 */
  function progressOf(job: Job): RunProgress | null {
    const p = job.run_id === undefined ? null : readRunProgress(dirOf(job.run_id));
    return p && p.pid === job.pid ? p : null;
  }
  /** Run の後に続けて分析する処理は、途中で種類が替わる。 */
  const kindOf = (job: Job): Job["kind"] => (job.kind === "run" && progressOf(job)?.stage === "analyze" ? "analyze" : job.kind);

  function trialsOf(runDir: string, p: RunProgress | null) {
    return trialsIn(runDir).filter((n) => n > (p?.before ?? 0)).map((trial) => {
      const dir = trialDir(runDir, trial), mark = p?.trials?.find((t) => t.trial === trial), meta = readJson<{ stop_reason?: string }>(path.join(dir, "run_meta.json"));
      const text = fs.existsSync(path.join(dir, "actors.jsonl")) ? fs.readFileSync(path.join(dir, "actors.jsonl"), "utf8") : "";
      return {
        trial, day: mark?.day ?? null, steps: text.split("\n").filter(Boolean).length,
        done: Boolean(meta) || mark?.ended !== undefined, stop_reason: meta?.stop_reason ?? (mark?.error === undefined ? null : "error"),
        now: lastMoved(dir), until: readJson<{ stop?: { at?: string } }>(path.join(dir, "scenario.json"))?.stop?.at?.slice(0, 5) ?? null,
      };
    });
  }

  /** 動いている試行と、まだ始まっていない試行が済むまで（ミリ秒）。まだ見込めなければ null。 */
  function runLeft(runDir: string, p: RunProgress): number | null {
    const marks = p.trials ?? [], waiting = (p.days?.length ?? 1) * (p.n ?? 1) - marks.length, rows = trialsOf(runDir, p), took: number[] = [], left: number[] = [];
    for (const m of marks) {
      if (m.ended !== undefined) {
        if (m.error === undefined) took.push(m.ended - m.started);
        continue;
      }
      const row = rows.find((t) => t.trial === m.trial), start = readJson<{ start?: string }>(path.join(trialDir(runDir, m.trial), "scenario.json"))?.start;
      if (!row?.now || !row.until || !start) return null;
      const went = (minutes(row.now) - minutes(start)) / (minutes(row.until) - minutes(start));
      if (!(went >= ENOUGH)) return null;
      const spent = Date.now() - m.started;
      took.push(spent / Math.min(1, went));
      left.push(spent / Math.min(1, went) - spent);
    }
    if (!took.length) return waiting > 0 ? null : 0;
    // 待っている試行は、先に空いた所から始まる
    const slots = [...left, ...Array.from({ length: Math.max(0, (p.concurrency ?? 1) - left.length) }, () => 0)], each = took.reduce((a, b) => a + b, 0) / took.length;
    for (let i = 0; i < waiting; i++) slots[slots.indexOf(Math.min(...slots))] += each;
    return Math.max(0, ...slots);
  }

  /** 前の分析にかかった時間から、この Run の分析にかかる時間を見込む。同じ職場の分析を先に見る。前の分析が無ければ null。 */
  function analysisTime(runDir: string, p: RunProgress): number | null {
    const count = p.stage === "run" ? (p.days?.length ?? 1) * (p.n ?? 1) : trialsIn(runDir).length - (readJson<{ trials?: unknown[] }>(path.join(runDir, "judge.json"))?.trials?.length ?? 0);
    const place = readJson<{ name?: string }>(path.join(runDir, "intake.json"))?.name;
    const past = fs.readdirSync(o.runsDir).flatMap((id) => {
      const file = path.join(dirOf(id), "analysis.json"), a = readJson<{ wall_ms?: number; judged?: number }>(file);
      return a?.wall_ms && a.judged ? [{ wall: a.wall_ms, judged: a.judged, own: readJson<{ name?: string }>(path.join(dirOf(id), "intake.json"))?.name === place, at: fs.statSync(file).mtimeMs }] : [];
    }).sort((a, b) => Number(b.own) - Number(a.own) || b.at - a.at)[0];
    const rounds = (n: number) => Math.ceil(Math.max(1, n) / JUDGED_AT_ONCE);
    return past ? (past.wall / rounds(past.judged)) * rounds(count) : null;
  }

  function leftOf(job: Job): number | null {
    const p = job.status === "running" && !job.stopping ? progressOf(job) : null;
    if (!p || p.status !== "running") return null;
    const dir = dirOf(job.run_id!);
    if (p.stage === "run") {
      const [run, analysis] = [runLeft(dir, p), p.analyze ? analysisTime(dir, p) : 0];
      return run === null || analysis === null ? null : Math.round(run + analysis);
    }
    const all = analysisTime(dir, p), left = all === null ? 0 : p.started + all - Date.now();
    return left > 0 ? Math.round(left) : null;
  }

  function stepsOf(job: Job): object | null {
    const kind = kindOf(job);
    if (kind === "run") return { trials: job.run_id === undefined ? [] : trialsOf(dirOf(job.run_id), progressOf(job)) };
    if (kind === "analyze") return progressOf(job)?.steps ?? null;
    if (!job.jobs) return null;
    return { done: job.status === "ok" ? 1 : 0, total: 1 };
  }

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

  const view = (j: Job) => ({
    id: j.id, label: j.label, run_id: j.run_id ?? null, intake: j.intake ?? null, n: j.n ?? null, days: j.days ?? null, jobs: j.jobs ?? null,
    started: j.started, ended: j.ended ?? null, status: j.status, exit_code: j.exit_code, stopping: Boolean(j.stopping), left_ms: leftOf(j), log_tail: tail(j.log),
    ...(j.last ?? { kind: kindOf(j), progress: stepsOf(j) }),
  });

  const end = (job: Job, status: Job["status"]) => {
    job.status = status;
    // 同じ Run の控えは次の処理が書き直すので、終わったときの姿を持っておく
    job.last = { kind: kindOf(job), progress: stepsOf(job) };
    job.ended = new Date().toISOString();
  };

  /** 控えに終わりを書けずに消えた処理の後始末。Run は「止めた」記録にする。足していた分は消して、足す前に戻す。 */
  async function settle(runDir: string): Promise<void> {
    const p = readRunProgress(runDir), written = readJson<RunProgress>(progressFile(runDir));
    if (!p || !written || written.status !== "running" || p.status === "running") return;
    if (p.stage === "run" && p.before) await dropTrials(runDir, (n) => n <= p.before!);
    else if (p.stage === "run" && !fs.existsSync(path.join(runDir, "summary.json"))) {
      const id = path.basename(runDir), dirs = trialsIn(runDir).map((n) => trialDir(runDir, n)), n = (p.days?.length ?? 1) * (p.n ?? 1);
      if (!p.intake) for (let k = 1; k <= n; k++) await removeProject(projectName(`${id}-t${String(k).padStart(2, "0")}`));
      const name = (f: string) => dirs.map((d) => readJson<{ name?: string; world?: { name?: string } }>(path.join(d, f))).find(Boolean);
      fs.writeFileSync(path.join(runDir, "summary.json"), JSON.stringify({ run_id: id, world: name("resolved_world.json")?.world?.name, scenario: name("scenario.json")?.name, runs: n, stopped: true, trials: [], totals: {} }, null, 2));
    }
    // 自動テストを確かめている途中なら、その世界も片付ける
    const specs = path.join(runDir, "specs");
    if (p.stage === "analyze" && fs.existsSync(specs)) for (const d of fs.readdirSync(specs)) if (/^world-c\d+$/.test(d)) await removeProject(projectName(`${path.basename(runDir)}-spec-${d.slice(6)}`));
    fs.writeFileSync(progressFile(runDir), JSON.stringify({ ...written, status: "stopped" }, null, 2));
  }

  /** 止めた処理の後始末。自分で終わった処理は、記録もコンテナも片付いている。読み取りは、読み終えた控えが残るだけで、片付ける物が無い。 */
  async function cleanUp(job: Job): Promise<Job["status"]> {
    if (job.kind === "intake" || job.run_id === undefined) return job.exit_code === 0 ? "ok" : "stopped";
    await settle(dirOf(job.run_id));
    const status = progressOf(job)?.status;
    return !status || status === "running" ? "stopped" : status; // 合図より先に最後まで進んでいれば、その終わり方
  }

  function finish(job: Job): void {
    clearTimeout(job.stopping);
    const gone = job.stopping ? cleanUp(job) : (job.run_id === undefined ? Promise.resolve() : settle(dirOf(job.run_id))).then((): Job["status"] => (job.exit_code === 0 ? "ok" : "error"));
    gone.then((s) => end(job, s), (e) => {
      fs.appendFileSync(job.log, `\n片付けが失敗: ${e}\n`);
      end(job, "error");
    });
  }

  function start({ args, log, ...job }: NewJob): Job {
    if (job.kind !== "compare" && list().some((j) => j.status === "running" && j.kind !== "compare")) throw new HttpError(409, "ほかの Run・読み取り・analyze が走っている。終わるまで待つ");
    fs.mkdirSync(o.runsDir, { recursive: true });
    const file = path.join(o.runsDir, log), fd = fs.openSync(file, "w");
    const child = spawn(process.execPath, [CLI, ...args], { cwd: o.root, stdio: ["ignore", fd, fd, "ipc"], windowsHide: true });
    fs.closeSync(fd);
    const made: Job = { ...job, id: `job-${++seq}`, started: new Date().toISOString(), status: "running", exit_code: null, log: file, pid: child.pid, child };
    child.on("error", (e) => {
      end(made, "error");
      fs.appendFileSync(file, `\n起動できなかった: ${e.message}\n`);
    });
    child.on("exit", (code) => {
      made.exit_code = code;
      finish(made);
    });
    jobs.set(made.id, made);
    return made;
  }

  /** 前のサーバーが起こして、まだ動いている処理を引き取る。引き取った処理は、終わりを控えから知る。 */
  function adopt(): void {
    const known = (pid: number) => [...jobs.values()].some((j) => j.pid === pid), take = (job: Omit<Job, "id" | "status" | "exit_code">) => {
      const id = `job-${++seq}`;
      jobs.set(id, { ...job, id, status: "running", exit_code: null });
    };
    for (const id of fs.existsSync(o.runsDir) ? fs.readdirSync(o.runsDir) : []) {
      const p = readRunProgress(dirOf(id));
      if (!p?.studio || p.status !== "running" || known(p.pid)) continue;
      take({ kind: p.stage, label: `${p.stage === "run" ? "Run" : "Analyze"} ${id}`, run_id: id, intake: p.intake, n: p.n, days: p.days, started: new Date(p.started).toISOString(), log: path.join(o.runsDir, `${id}${p.stage === "run" || p.analyze ? "" : ".analyze"}.log`), pid: p.pid });
    }
    for (const s of o.intakes()) {
      const p = s.progress;
      if (p.studio && p.state === "running" && p.pid && !known(p.pid)) take({ kind: "intake", label: `Intake ${s.name}`, intake: s.name, jobs: p.adding, started: p.started!, log: "", pid: p.pid });
    }
  }

  /** 引き取った処理の、いまの様子を見る。 */
  function look(job: Job): void {
    if (job.child || job.status !== "running" || job.stopping) return;
    if (job.kind === "intake") {
      const p = o.intakes().find((s) => s.name === job.intake)?.progress;
      if (p?.state === "running" && p.pid === job.pid) return;
      return end(job, p?.state === "done" ? "ok" : p?.state === "stopped" ? "stopped" : "error");
    }
    const status = progressOf(job)?.status ?? "stopped";
    if (status !== "running") end(job, status);
  }

  function list(): Job[] {
    for (const j of jobs.values()) look(j);
    return [...jobs.values()];
  }

  function stop(id: string): Job {
    const job = jobs.get(id);
    if (!job) throw new HttpError(404, "ジョブが無い");
    if (job.kind === "compare") throw new HttpError(400, "比較は止められない");
    look(job);
    if (job.status !== "running" || job.stopping) return job;
    if (job.child) {
      // Run は、いまの 1 手と片付けが済むまで待つ。ほかは、AI の呼び出しを切ればすぐ終わる
      const { child } = job;
      job.stopping = setTimeout(() => killTree(child), kindOf(job) === "run" ? o.stopTimeoutMs : Math.min(o.stopTimeoutMs, 15_000));
      // 合図が届かない（ちょうど終わった）ときは、exit が後を引き受ける
      child.send("stop", () => {});
      return job;
    }
    // 引き取った処理には合図を送れないので、処理を木ごと終わらせる
    const pid = job.pid!, file = job.kind === "intake" ? path.join(o.intakes().find((s) => s.name === job.intake)!.dir, "progress.json") : progressFile(dirOf(job.run_id!));
    if (beating(file, pid)) killTree(pid);
    const wait = () => {
      if (pidAlive(pid)) job.stopping = setTimeout(wait, 100);
      else finish(job);
    };
    wait();
    return job;
  }

  /** 前のサーバーと一緒に落ちた処理の後始末と、まだ動いている処理の引き取り。ふつうの World の Run には触らない。 */
  const ready = (async () => {
    for (const id of fs.existsSync(o.runsDir) ? fs.readdirSync(o.runsDir) : []) if (readRunProgress(dirOf(id))?.intake) await settle(dirOf(id));
    adopt();
  })();

  return {
    ready, start, stop, view, list,
    get: (id: string): Job => {
      const job = jobs.get(id);
      if (!job) throw new HttpError(404, "ジョブが無い");
      look(job);
      return job;
    },
  };
}

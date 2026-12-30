// Run × N: 同じ World・Scenario の試行を N 回（試行ごとに初期状態から）。試行は別々の Compose project で並べて走らせる。
// 同じ World の違う 1 日（Scenario）を、1 つの Run に並べることもできる。
// 書くもの: runs/<id>/trial-01..N/（各試行の記録）と runs/<id>/summary.json。
import { unsupportedEvents } from "./core/run.ts";
import { DOCKER_EVENT_KINDS } from "./infra/docker-env.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitResolveRef, Infra } from "./infra/infra.ts";
import { docker } from "./infra/docker.ts";
import { projectName } from "./infra/compose.ts";
import { loadCheckpoint } from "./checkpoint.ts";
import { needsContainers, resolveWorld, type ResolvedWorld } from "./load.ts";
import type { Cut } from "./core/analyze.ts";
import type { Scenario } from "./core/schema.ts";
import { runSimulation, type RunOptions, type TrialSummary } from "./run.ts";
import { dropTrials, type TrialMark } from "./run-progress.ts";

export interface TrialsOptions extends Omit<RunOptions, "outDir" | "runId" | "trial" | "imagesReady"> {
  outDir: string;
  /** Scenario ごとの回数。 */
  runs: number;
  /** scenario のほかに流す、同じ World の違う 1 日。 */
  more?: Scenario[];
  /** outDir にもう試行があれば、その後ろに足す。途中で止めたら、足す前に戻す。 */
  append?: boolean;
  /** scenario・more が、職場の何番目の 1 日か（同じ並び）。 */
  days?: number[];
  /** 試行の始まりと終わり。 */
  onTrial?: (t: TrialMark) => void;
  /** 同時に走らせる数が決まったとき。 */
  onStart?: (s: { concurrency: number; before: number }) => void;
  /** 同時に走らせる試行の数（省略は空きメモリから決める）。 */
  concurrency?: number;
}

export interface RunsSummary {
  run_id: string;
  world: string;
  scenario: string;
  runs: number;
  concurrency: number;
  concurrency_reason: string;
  wall_ms: number;
  /** 途中で止めた。始めていなかった試行は trials に入らない。 */
  stopped?: true;
  /** 並べずに 1 本ずつ走らせたときの見込み（各試行の実時間の和）。 */
  serial_wall_ms_estimate: number;
  /** まとまりの費用の上限（指定したとき）。analyze はこの続きから評価役の分を数える。 */
  budget?: { limit_usd: number; spent_usd: number };
  memory: { host_total_mb: number; host_free_min_mb: number; host_free_start_mb: number; containers_peak_mb: number | null; samples: number };
  trials: (TrialSummary & { /** 職場の何番目の 1 日か。 */ day?: number; /** Scenario を読み込んだ時刻（ミリ秒）。 */ loaded?: number; status: "ok" | "error"; error?: string; /** 失敗した試行が、最後に動いた時刻。 */ at?: string; completed: boolean; completion_min: number | null; /** 予定した所まで動かなかったとき。at は止まった時刻。 */ cut?: Cut & { at: string } })[];
  totals: { llm_calls: number; cost_usd: number; ai_stand_in_cost_usd: number; ai_stand_in_calls: number; input_tokens: number; output_tokens: number; cache_creation_tokens: number; cache_read_tokens: number };
}

/**
 * 1 試行あたりのメモリの見込み（MB）。実測（runs/pilot-b、2 本並列）: コンテナの合計の山 1214 MB（1 本 ~600）、
 * claude.exe は 1 本 240〜295 MB で同時に 2 本まで（Actor は順に走る + AI の代役）。~1.2 GB に余裕を見て 1500。
 */
export const TRIAL_MEMORY_MB = 1500;
/** コンテナなしの 1 試行。claude の 1 本分に余裕を見た値。 */
const MEMORY_TRIAL_MB = 500;

export function autoConcurrency(runs: number, freeMb = os.freemem() / 2 ** 20, perTrialMb = TRIAL_MEMORY_MB): { n: number; reason: string } {
  const reserve = 6000; // ほかのアプリと Docker の VM の余白
  const byMem = Math.max(1, Math.floor((freeMb - reserve) / perTrialMb));
  const n = Math.max(1, Math.min(runs, byMem, 6));
  return { n, reason: `空きメモリ ${Math.round(freeMb)} MB − 余白 ${reserve} MB を 1 試行 ${perTrialMb} MB で割った ${byMem}、上限 6、試行数 ${runs} の最小` };
}

/** 試行の記録で、職場の中の時刻がどこまで進んだか（"10:20"）。誰も何も起こしていなければ null。 */
export function lastMoved(trialDir: string): string | null {
  const file = path.join(trialDir, "facts.jsonl"), size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0, buf = Buffer.alloc(Math.min(size, 1 << 16));
  if (!size) return null;
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
  } finally {
    fs.closeSync(fd);
  }
  let last = "";
  for (const line of buf.toString("utf8").split("\n")) {
    try {
      const f = JSON.parse(line) as { type: string; tc: string };
      if (!f.type.startsWith("run_") && f.tc > last) last = f.tc;
    } catch {
      /* 切れた行 */
    }
  }
  return last ? last.slice(0, 5) : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runTrials(o: TrialsOptions): Promise<RunsSummary> {
  const outDir = path.resolve(o.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const id = path.basename(outDir);
  const say = o.log ?? ((m: string) => console.error(m));
  const t0 = Date.now();
  const freeStart = os.freemem() / 2 ** 20;
  // 分岐（--from）は Checkpoint の中の World の解決結果をそのまま使う（runSimulation と同じ）
  const rw = o.from ? (JSON.parse(loadCheckpoint(o.from).resolvedWorldJson) as ResolvedWorld) : (o.resolved ?? resolveWorld(o.world, o.baseDir, gitResolveRef));
  const containers = needsContainers(rw.world);
  const scenarios = [o.scenario, ...(o.more ?? [])], count = scenarios.length * o.runs;
  const file = path.join(outDir, "summary.json");
  const before: RunsSummary | undefined = o.append && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
  if (before?.stopped) throw new Error(`途中で止めた Run には足せない: ${outDir}`);
  const first = Math.max(0, ...(before?.trials.map((t) => t.trial ?? 0) ?? [])), listed = (k: number) => Boolean(before?.trials.some((t) => t.trial === k));
  if (before) await dropTrials(outDir, listed); // 前に足しかけて、途中で落ちた分
  const conc = o.concurrency ? { n: Math.max(1, Math.min(count, o.concurrency)), reason: "指定" } : autoConcurrency(count, freeStart, containers ? TRIAL_MEMORY_MB : MEMORY_TRIAL_MB);
  o.onStart?.({ concurrency: conc.n, before: first });
  say(`[runs ${id}] ${count} 試行を ${conc.n} 本ずつ（${conc.reason}）`);
  // 起こせない出来事のある Scenario は、イメージを作る前に止める
  const bad = scenarios.flatMap((s) => unsupportedEvents(s, { eventKinds: containers ? DOCKER_EVENT_KINDS : new Set() }));
  if (bad.length) throw new Error(`${containers ? "コンテナ" : "コンテナなし"}の実行環境はまだ起こせない出来事があります: ${bad.map((u) => `${u.id}（${u.kind}）`).join(", ")}`);
  // イメージは 1 回だけ用意する（並べた試行でビルドを重ねない）
  const aborted = () => Boolean(o.signal?.aborted);
  if (containers) {
    try {
      await new Infra(rw, `${id}-prep`, path.join(outDir, ".prep"), undefined, o.signal).prepareImages((m) => say(`[infra] ${m}`));
    } catch (e) {
      if (!aborted()) throw e;
    }
  }

  // メモリの見張り（ホストの空き・この Run のコンテナの和）
  const mem = { min: freeStart, peak: null as number | null, samples: 0 };
  let watching = true;
  const watcher = (async () => {
    while (watching) {
      mem.min = Math.min(mem.min, os.freemem() / 2 ** 20);
      const r = containers && (await docker(["stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}"], { timeoutMs: 30_000 }).catch(() => null));
      if (r && r.code === 0) {
        let sum = 0;
        for (const line of r.stdout.split("\n")) {
          const [name, usage] = line.split("\t");
          if (!name?.startsWith(`${projectName(id)}-t`)) continue;
          const m = /([\d.]+)\s*([KMG]i?B)/.exec(usage ?? "");
          if (!m) continue;
          const v = Number(m[1]);
          sum += m[2].startsWith("G") ? v * 1024 : m[2].startsWith("K") ? v / 1024 : v;
        }
        mem.peak = Math.max(mem.peak ?? 0, sum);
        mem.samples++;
      }
      // docker stats は重いので、間を空ける。終わりは待たない
      for (let i = 0; i < 30 && watching; i++) await sleep(1000);
    }
  })();

  const results: RunsSummary["trials"] = [...(before?.trials ?? [])];
  let next = first;
  const worker = async () => {
    for (;;) {
      const k = ++next;
      // 中止された後は次を始めない。1 本目だけは、始める前に中止されても記録を残す（Run として開けるように）
      if (k > first + count || (k > 1 && aborted())) return;
      const at = Math.floor((k - first - 1) / o.runs), day = o.days?.[at], own = { ...(day === undefined ? {} : { day }), loaded: t0 };
      const name = `trial-${String(k).padStart(2, "0")}`;
      const tdir = path.join(outDir, name);
      const runId = `${id}-t${String(k).padStart(2, "0")}`;
      if (o.budget?.exceeded) {
        say(`[runs ${id}] ${name} は始めない: ${o.budget.message}`);
        results.push({ ...own, run_id: runId, trial: k, stop_reason: "limit:max_run_cost_usd", out_dir: tdir, steps: 0, llm_calls: 0, cost_usd: 0, wall_ms: 0, llm_share: 0, browser_op_success_rate: null, actor_blocked_rate: null, llm_error_steps: 0, status: "error", error: `${o.budget.message}ので始めなかった`, completed: false, completion_min: null });
        continue;
      }
      say(`[runs ${id}] ${name} 開始`);
      const mark: TrialMark = { trial: k, ...(day === undefined ? {} : { day }), started: Date.now() };
      o.onTrial?.(mark);
      const stoppedAt = () => {
        const t = lastMoved(tdir);
        return t ? { at: t } : {};
      };
      try {
        const s = await runSimulation({ ...o, scenario: scenarios[at], outDir: tdir, runId, trial: k, imagesReady: true, log: (m) => say(`[${name}] ${m}`) });
        const m = JSON.parse(fs.readFileSync(path.join(tdir, "metrics.json"), "utf8"));
        const failed = s.script_failures?.length ? { status: "error" as const, error: `台本の手が失敗: ${s.script_failures.join(" / ").slice(0, 800)}` } : { status: "ok" as const };
        results.push({ ...own, ...s, ...failed, ...(failed.status === "error" ? stoppedAt() : {}), completed: m.outcome.completed, completion_min: m.outcome.completion_min, ...(m.cut ? { cut: { at: m.virtual.end.slice(0, 5), ...m.cut } } : {}) });
        say(`[runs ${id}] ${name} 終わり: ${s.stop_reason} 手数 ${s.steps} ${s.llm_error_steps ? '⚠ ' : ''}AI の失敗で決められなかった手 ${s.llm_error_steps} $${s.cost_usd}${failed.status === "error" ? ` ${failed.error}` : ""}`);
      } catch (e) {
        const msg = String((e as Error).message ?? e).slice(0, 800);
        mark.error = msg;
        results.push({ ...own, ...stoppedAt(), run_id: runId, trial: k, stop_reason: "error", out_dir: tdir, steps: 0, llm_calls: 0, cost_usd: 0, wall_ms: 0, llm_share: 0, browser_op_success_rate: null, actor_blocked_rate: null, llm_error_steps: 0, status: "error", error: msg, completed: false, completion_min: null });
        say(`[runs ${id}] ${name} 失敗: ${msg}`);
      }
      o.onTrial?.({ ...mark, ended: Date.now() });
    }
  };
  // 立ち上げが重ならないよう、少しずつずらして始める
  const workers: Promise<void>[] = [];
  for (let i = 0; i < conc.n; i++) {
    workers.push(worker());
    for (let ms = 0; containers && ms < 4000 && !aborted(); ms += 200) await sleep(200);
  }
  await Promise.all(workers);
  watching = false;
  await watcher;
  results.sort((a, b) => (a.trial ?? 0) - (b.trial ?? 0));
  // 足している途中で止めたら、前の Run をそのまま残す
  if (before && aborted()) {
    await dropTrials(outDir, listed);
    return { ...before, stopped: true };
  }

  const totals = { llm_calls: 0, cost_usd: 0, ai_stand_in_cost_usd: 0, ai_stand_in_calls: 0, input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0 };
  for (const t of results) {
    const p = path.join(t.out_dir, "metrics.json");
    if (!fs.existsSync(p)) continue;
    const m = JSON.parse(fs.readFileSync(p, "utf8"));
    totals.llm_calls += m.llm.calls;
    totals.input_tokens += m.llm.input_tokens;
    totals.output_tokens += m.llm.output_tokens;
    totals.cache_creation_tokens += m.llm.cache_creation_tokens;
    totals.cache_read_tokens += m.llm.cache_read_tokens;
    totals.cost_usd += m.llm.cost_usd;
    const ai = m.ai_stand_in;
    if (ai) {
      totals.ai_stand_in_cost_usd += Number(ai.cost_usd ?? 0);
      totals.ai_stand_in_calls += Number(ai.calls ?? 0);
    }
  }
  totals.cost_usd = Math.round(totals.cost_usd * 1e5) / 1e5;
  totals.ai_stand_in_cost_usd = Math.round(totals.ai_stand_in_cost_usd * 1e5) / 1e5;
  const summary: RunsSummary = {
    run_id: id,
    world: rw.world.name,
    scenario: before?.scenario ?? o.scenario.name,
    runs: first + count,
    concurrency: conc.n,
    concurrency_reason: conc.reason,
    wall_ms: Date.now() - t0 + (before?.wall_ms ?? 0),
    ...(aborted() && (results.length < first + count || results.some((t) => t.stop_reason === "aborted")) ? { stopped: true as const } : {}),
    serial_wall_ms_estimate: results.reduce((x, t) => x + t.wall_ms, 0),
    ...(o.budget ? { budget: { limit_usd: o.budget.limitUsd, spent_usd: Math.round(o.budget.spentUsd * 1e5) / 1e5 } } : {}),
    memory: { host_total_mb: Math.round(os.totalmem() / 2 ** 20), host_free_start_mb: Math.round(freeStart), host_free_min_mb: Math.round(mem.min), containers_peak_mb: mem.peak === null ? null : Math.round(mem.peak), samples: mem.samples },
    trials: results,
    totals,
  };
  fs.writeFileSync(file, JSON.stringify(summary, null, 2));
  // rmSync は、Windows の Node 23.5 では、日本語を含むパスだと、消す物が無くても処理ごと落ちる
  await fs.promises.rm(path.join(outDir, ".prep"), { recursive: true, force: true });
  return summary;
}

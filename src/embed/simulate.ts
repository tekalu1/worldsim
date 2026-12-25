// 組み込みの口の本体: メモリの上の世界を N 回流し、評価役で調べて、結果をオブジェクトで返す。
// ファイル・コンテナ・画面を使わない。共有の状態を持たない（同じプロセスで何本でも並行に呼べる）。
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { checkCustomActions, extractJson } from "../core/actions.ts";
import { CostBudget, withBudget } from "../core/budget.ts";
import { zeroUsage, type LlmProvider } from "../core/llm.ts";
import { MemoryEnvironment } from "../core/memory-env.ts";
import { createParts } from "../core/parts.ts";
import type { FactBase } from "../core/records.ts";
import { analyzeRunStore } from "../core/run-analysis.ts";
import { runWorld, type RunResult } from "../core/run.ts";
import { formatClock, type Limits as CoreLimits } from "../core/schema.ts";
import { MemoryStore, readJson, subStore } from "../core/store.ts";
import { parseScenario, parseWorld } from "../core/validate.ts";
import type { RunJudgement } from "../core/judge.ts";
import { registerBasics } from "../parts/basic.ts";
import type { Model } from "./models.ts";
import type { AppDefinition, Issue, SimulateOptions, SimulationResult, TimelineEntry, TrialResult, WorldDefinition } from "./types.ts";

/** AI の口が 1 回も成功しなかったとき（鍵の誤りなど）。 */
export class ModelError extends Error {}

const AppServiceSchema = z.object({ kind: z.literal("app"), description: z.string() });

export function embedParts() {
  return registerBasics(createParts()).service({ kind: "app", schema: AppServiceSchema, describe: (_id, s: z.infer<typeof AppServiceSchema>) => s.description });
}

/** 評価役が「対象のソフト」と「職場の道具」を区別できるように、世界にアプリとメールを書き足す。 */
function withServices(world: WorldDefinition, app: AppDefinition | undefined): WorldDefinition {
  const services = { ...world?.infrastructure?.services };
  const free = (name: string) => (name in services ? `embedded_${name}` : name);
  if (app && !Object.values(services).some((s) => s.kind === "app")) {
    const names = app.actions.map((a) => a.name).join("・");
    services[free("app")] = { kind: "app", description: `${app.description ?? "職場の業務アプリ"}（操作: ${names}）` };
  }
  if (!Object.values(services).some((s) => s.kind === "mailpit")) services[free("mail")] = { kind: "mailpit" };
  return { ...world, infrastructure: { ...world?.infrastructure, services } };
}

interface Tally {
  costUsd: number;
  calls: number;
  ok: number;
  errors: Set<string>;
}

/** 呼ぶ側の Model を、中核の AI の口の形にする。投げても error の返事にする。 */
export function providerFor(model: Model, run: string, trial: number, signal: AbortSignal, tally: Tally = newTally(), accept: (text: string) => boolean = () => true): LlmProvider {
  return {
    name: model.name,
    async complete(req) {
      const t0 = Date.now();
      tally.calls++;
      try {
        const r = await model.complete({ run, trial, actor: req.actorId, system: req.system, prompt: req.prompt, signal });
        const costUsd = Number.isFinite(r.costUsd) ? r.costUsd! : 0;
        tally.costUsd += costUsd;
        if (r.error) tally.errors.add(r.error);
        else if (accept(r.text)) tally.ok++;
        return { text: r.text ?? "", usage: { ...zeroUsage(), inputTokens: r.inputTokens ?? 0, outputTokens: r.outputTokens ?? 0 }, costUsd, wallMs: Date.now() - t0, error: r.error };
      } catch (e) {
        const error = String((e as Error)?.message ?? e).slice(0, 500);
        tally.errors.add(error);
        return { text: "", usage: zeroUsage(), costUsd: 0, wallMs: Date.now() - t0, error };
      }
    },
  };
}

const newTally = (): Tally => ({ costUsd: 0, calls: 0, ok: 0, errors: new Set() });
const hhmm = (ms: number) => formatClock(ms).slice(0, 5);
const readable = (text: string) => {
  try {
    extractJson(text);
    return true;
  } catch {
    return false;
  }
};

function timelineOf(r: RunResult): TimelineEntry[] {
  const done = new Map(r.facts.filter((f) => f.type === "action_result").map((f) => [f.step as number, f]));
  return r.steps.map((s) => {
    const f = done.get(s.step);
    return { time: hhmm(s.t), actor: s.actor, action: String(f?.desc ?? "（手を決められなかった）"), result: s.result ?? "", ok: f ? f.ok !== false : false, thought: s.thought };
  });
}

export async function simulate(o: SimulateOptions): Promise<SimulationResult> {
  const trials = o.trials ?? 1;
  if (!Number.isInteger(trials) || trials < 1) throw new Error(`trials は 1 以上の整数: ${trials}`);
  const lim = o.limits ?? {};
  const budget = lim.maxCostUsd === undefined ? undefined : new CostBudget(lim.maxCostUsd);
  const limits = Object.fromEntries(
    Object.entries({ max_cost_usd: lim.maxCostUsdPerTrial, max_llm_calls: lim.maxModelCalls, max_steps_per_actor: lim.maxStepsPerPerson, max_wall_minutes: lim.maxWallMinutes }).filter(([, v]) => v !== undefined),
  ) as Partial<CoreLimits>;

  // ---- 始める前に、入力の誤りを全部出す ----
  const apps: (AppDefinition | undefined)[] = [];
  for (let i = 0; i < trials; i++) apps.push(await o.app?.());
  checkCustomActions(apps[0]?.actions ?? []);
  const parts = embedParts();
  const world = parseWorld(withServices(o.world, apps[0]), parts);
  const scenario = parseScenario({ ...o.scenario, events: o.scenario?.events?.map((e) => ({ type: "external", ...e })) }, world, parts);
  for (const a of apps[0]?.actions ?? []) {
    const unknown = (a.people ?? []).filter((p) => !world.actors.some((x) => x.id === p));
    if (unknown.length) throw new Error(`手 ${a.name}: people の ${unknown.join(", ")} は世界の誰でもない`);
  }

  const emit = (p: Parameters<NonNullable<SimulateOptions["onProgress"]>>[0]) => {
    try {
      o.onProgress?.(p);
    } catch {
      /* 進み具合を受け取る側の誤りで、世界を止めない */
    }
  };
  // 1 つの試行が壊れたら、ほかの試行も止める（費用をかけ続けない）
  const failed = new AbortController();
  const signal = o.signal ? AbortSignal.any([o.signal, failed.signal]) : failed.signal;
  const id = `run-${randomUUID().slice(0, 8)}`;
  const store = new MemoryStore(id);
  const errors = new Set<string>();
  const results: (TrialResult | undefined)[] = new Array(trials);

  async function runTrial(i: number): Promise<void> {
    const trial = i + 1;
    const tally = newTally();
    const env = new MemoryEnvironment(world, { files: o.files });
    emit({ type: "trial_started", trial });
    const r = await runWorld({
      world,
      scenario,
      env,
      store: subStore(store, `trial-${trial}`),
      llm: withBudget(providerFor(o.model, `${id}/${trial}`, trial, signal, tally), budget),
      runId: id,
      trial,
      limits,
      budget,
      actions: apps[i]?.actions,
      signal,
      onFact: (f: FactBase) => {
        if (f.type === "action_result") emit({ type: "step", trial, time: hhmm(f.t), actor: String(f.actor), action: String(f.desc), ok: f.ok !== false });
        else if (f.type === "goal_reached") emit({ type: "goal_reached", trial, time: hhmm(f.t), goal: String(f.goal) });
      },
    });
    for (const e of tally.errors) errors.add(e);
    if (tally.calls > 0 && tally.ok === 0 && !signal.aborted && !budget?.exceeded) {
      throw new ModelError(`AI の呼び出しが 1 回も成功しなかった: ${[...tally.errors][0] ?? "返事が空"}`);
    }
    results[i] = {
      trial,
      stopReason: r.stop_reason,
      completed: r.metrics.outcome.completed,
      goals: r.metrics.goals.map((g) => ({ name: g.name, reached: g.reached, atMinutes: g.at_min })),
      timeline: timelineOf(r),
      costUsd: tally.costUsd,
    };
    emit({ type: "trial_finished", trial, stopReason: r.stop_reason, costUsd: tally.costUsd });
  }

  let next = 0;
  const worker = async () => {
    while (next < trials && !failed.signal.aborted) {
      const i = next++;
      try {
        await runTrial(i);
      } catch (e) {
        failed.abort();
        throw e;
      }
    }
  };
  const lanes = Math.max(1, Math.min(o.concurrency ?? 4, trials));
  const settled = await Promise.allSettled(Array.from({ length: lanes }, worker));
  const broken = settled.find((s) => s.status === "rejected");
  if (broken) throw (broken as PromiseRejectedResult).reason;
  const done = results.filter((r): r is TrialResult => Boolean(r));

  // ---- 評価役 ----
  const judgeModel = o.judge === false ? null : (o.judge ?? o.model);
  const judgeTally = newTally();
  let judge: SimulationResult["judge"];
  let issues: Issue[] = [];
  if (!judgeModel) judge = { status: "skipped", message: "評価役を使わない指定" };
  else if (signal.aborted) judge = { status: "skipped", message: "中止された" };
  else if (budget?.exceeded) judge = { status: "skipped", message: budget.message };
  else {
    emit({ type: "judging" });
    try {
      // 評価役の 1 回目の問い（試行ごと）に、読める返事が返った数を数える
      let judged = 0;
      const provider = providerFor(judgeModel, `${id}/judge`, 0, signal, judgeTally);
      const counting: LlmProvider = {
        name: provider.name,
        async complete(req) {
          const r = await provider.complete(req);
          if (req.actorId === "judge" && !r.error && readable(r.text)) judged++;
          return r;
        },
      };
      const a = await analyzeRunStore(store, {
        parts,
        visualCheck: false,
        log: () => {},
        judge: () => ({ llm: withBudget(counting, budget, { throws: true }), model: judgeModel.name }),
      });
      const j = readJson<RunJudgement>(store, "judge.json")!;
      issues = a.clusters.flatMap((c) =>
        c.cause === "simulation_artifact"
          ? []
          : [
              {
                title: c.title,
                cause: c.cause,
                severity: c.severity,
                reached: c.k,
                trials: c.n,
                rate: c.rate,
                examples: c.members.flatMap((m) => {
                  const f = j.trials.find((t) => t.trial === m.trial)?.findings[m.index];
                  if (!f) return [];
                  return [{
                    trial: m.trial, actor: f.actor, time: f.evidence.time ?? "", observed: f.observed, impact: f.impact,
                    rootCause: f.root_cause, fix: f.fix,
                    screenOnly: f.effect === "screen_only", quotes: f.evidence.quotes,
                  }];
                }),
              } satisfies Issue,
            ],
      );
      judge = judged >= done.length ? { status: "done" } : { status: "failed", message: [...judgeTally.errors][0] ?? "評価役の返事が読めなかった" };
    } catch (e) {
      judge = { status: budget?.exceeded ? "skipped" : "failed", message: String((e as Error)?.message ?? e).slice(0, 500) };
    }
    for (const e of judgeTally.errors) errors.add(e);
  }

  const goals = scenario.goals.map(({ name }) => {
    const reached = done.filter((t) => t.goals.some((g) => g.name === name && g.reached)).length;
    return { name, reached, trials: done.length, rate: done.length ? Math.round((reached / done.length) * 1000) / 1000 : 0 };
  });
  return {
    status: o.signal?.aborted ? "aborted" : done.some((t) => t.stopReason.startsWith("limit:")) || budget?.exceeded ? "limit" : "finished",
    goals,
    issues,
    judge,
    trials: done,
    costUsd: done.reduce((s, t) => s + t.costUsd, 0) + judgeTally.costUsd,
    modelErrors: [...errors].slice(0, 5),
    files: [...store.files].map(([path, v]) => ({ path, content: typeof v === "string" ? v : Buffer.from(v).toString("utf8") })),
  };
}

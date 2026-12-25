// Run(World, Scenario): 実行環境を立て → Actor と Scenario の出来事を離散イベントループで回し → 記録して → 片付ける。
// 1 回の試行がこのファイル。世界をどう立てるか・記録をどこに置くか・どの AI を使うかは、呼ぶ側が渡す。
import { checkCustomActions, type CustomAction } from "./actions.ts";
import { ActorRuntime, type RunContext } from "./actor.ts";
import { RECORD_VERSION, writeAnalysis, type Metrics, type RunMeta } from "./analyze.ts";
import type { CostBudget } from "./budget.ts";
import { conditionDirs, evalCondition, mailOrderFromFacts, needsMailBodies, needsSays, saysFromFacts, type CondEnv, type FactLike, type FileRec, type MessageRec } from "./conditions.ts";
import { Engine, type EngineEvent } from "./engine.ts";
import { SHARED_DIR, type Environment, type ResumeState, type RunHandle } from "./environment.ts";
import type { LlmProvider } from "./llm.ts";
import { RunLog, type ActorStepRecord, type FactBase } from "./records.ts";
import { parseClock, type Condition, type Limits, type Scenario, type ScenarioEvent, type World } from "./schema.ts";
import { writeJson, type RecordStore } from "./store.ts";

export interface RunWorldOptions {
  world: World;
  scenario: Scenario;
  env: Environment;
  /** この試行の記録の置き場。 */
  store: RecordStore;
  llm: LlmProvider;
  runId: string;
  trial?: number;
  /** Scenario の limits を上書きする。 */
  limits?: Partial<Limits>;
  /** 並んだ試行で分け合う、まとまりの費用の上限。llm を withBudget で包むのは呼ぶ側。 */
  budget?: CostBudget;
  resume?: ResumeState;
  /** 置き場の resolved_world.json に残す中身（省くと { world }）。 */
  worldRecord?: unknown;
  say?: (message: string) => void;
  /** 人物が選べる手を足す（業務アプリの操作など）。 */
  actions?: readonly CustomAction[];
  /** 中止の合図。進行中の 1 手が終わった所で止め、stop_reason は aborted。 */
  signal?: AbortSignal;
  /** 事実を書くたびに呼ぶ。 */
  onFact?: (fact: FactBase) => void;
}

/** 足した手の知らせ（notify）の差出人。 */
export const APP_ADDRESS = "app@example.test";

export interface RunResult {
  stop_reason: string;
  meta: RunMeta;
  metrics: Metrics;
  facts: FactBase[];
  steps: ActorStepRecord[];
}

/** 本文の {{service.<id>.url}} を、世界の中から見える URL に置き換える。 */
export function renderTemplate(text: string, urls: Record<string, string>): string {
  return text.replace(/\{\{service\.([a-z0-9_-]+)\.url\}\}/g, (m, id) => urls[id] ?? m);
}

/** 実行環境が起こせない出来事（Scenario を始める前に調べる）。 */
export function unsupportedEvents(scenario: Scenario, env: Pick<Environment, "eventKinds">): { id: string; kind: string }[] {
  return scenario.events.filter((e) => e.action.kind !== "mail" && e.action.kind !== "file" && !env.eventKinds.has(e.action.kind)).map((e) => ({ id: e.id, kind: e.action.kind }));
}

export async function runWorld(o: RunWorldOptions): Promise<RunResult> {
  const { world, scenario, env, store, llm, resume, runId } = o;
  const unsupported = unsupportedEvents(scenario, env);
  if (unsupported.length) throw new Error(`この実行環境はまだ起こせない出来事があります: ${unsupported.map((u) => `${u.id}（${u.kind}）`).join(", ")}`);
  checkCustomActions(o.actions ?? []);

  const say = o.say ?? (() => {});
  const wallStart = Date.now();
  const limits: Limits = { ...scenario.limits, ...o.limits };
  const startMs = resume?.startMs ?? parseClock(scenario.start);
  const stopAt = parseClock(scenario.stop.at);
  writeJson(store, "resolved_world.json", o.worldRecord ?? { world });
  // 同じ初期状態の世界を後で立て直すのに使う
  writeJson(store, "scenario.json", scenario);
  const log = new RunLog(store, o.onFact);

  let engineEnd = startMs;
  let stopReason = "error";
  const counters = { llmCalls: 0, costUsd: 0, step: 0, llmWallMs: 0 };
  const runtimes: ActorRuntime[] = [];
  const firedEvents: string[] = [...(resume?.firedEvents ?? [])];
  const pending: ScenarioEvent[] = [];
  const baseline = new Set<string>();
  let dirty = false;
  let result: RunResult | undefined;

  // ---- 条件 ----
  // 環境のメールと共有フォルダー、この試行の facts から、条件を当てる控え（伝達・ファイル）を作る。条件の評価そのものは conditions.ts（再評価と共通）
  // 伝達の順番は facts の並び順で揃える（メールは mail_sent の mail_id で結ぶ。facts に無いメール＝分岐の親で送られたものは、この試行の facts より前に置く）
  const allConds = [scenario.stop.when, ...scenario.events.map((e) => e.when), ...scenario.goals.map((g) => g.when)].filter((c): c is Condition => Boolean(c));
  const condDirs = new Set<string>();
  for (const c of allConds) conditionDirs(c, condDirs);
  const wantBodies = allConds.some(needsMailBodies);
  const wantSays = allConds.some(needsSays);
  const actorAddr = (id: string) => {
    const a = world.actors.find((x) => x.id === id);
    return a ? world.infrastructure.workstations[a.workstation]?.mail : undefined;
  };
  const mailCache = new Map<string, Omit<MessageRec, "t"> & { created: number }>();
  async function liveEnv(): Promise<CondEnv> {
    const order = mailOrderFromFacts(log.facts as FactLike[]);
    const messages: MessageRec[] = [];
    for (const m of await env.mails()) {
      let rec = mailCache.get(m.id);
      if (!rec) {
        let body = "";
        if (wantBodies) {
          const text = await env.mailBody(m.id);
          if (text === undefined) continue; // 読めなかったら今回は数えない（次の評価でもう一度）
          body = text;
        }
        rec = { id: m.id, via: "mail", from: m.from, to: m.to ?? [], cc: m.cc ?? [], subject: m.subject, body, created: Date.parse(m.created) };
        mailCache.set(m.id, rec);
      }
      const { created, ...r } = rec;
      messages.push({ ...r, t: order.get(m.id) ?? created - 1e15 });
    }
    if (wantSays) messages.push(...saysFromFacts(log.facts as FactLike[], actorAddr));
    const files: FileRec[] = [];
    for (const dir of condDirs) {
      for (const f of await env.files(dir)) files.push({ path: f.path, fresh: !baseline.has(f.path) });
    }
    const events = log.facts.filter((f) => f.type === "app_event").map((f) => ({ name: String(f.event), actor: f.actor, data: f.data as Record<string, unknown> | undefined }));
    return { messages, files, events };
  }
  const evalCond = async (c: Condition): Promise<boolean> => evalCondition(c, await liveEnv());

  // ---- 目標 ----
  const reached = new Set<string>();
  async function checkGoals(now: number): Promise<void> {
    const open = scenario.goals.filter((g) => !reached.has(g.name));
    if (!open.length) return;
    const current = await liveEnv();
    for (const g of open) {
      if (!evalCondition(g.when, current)) continue;
      reached.add(g.name);
      log.fact(now, "goal_reached", { goal: g.name });
    }
  }

  const engine = new Engine(startMs, stopAt, {
    shouldStop: () => {
      if (o.signal?.aborted) return "aborted";
      if (ctx.limitHit) return `limit:${ctx.limitHit}`;
      if (Date.now() - wallStart > limits.max_wall_minutes * 60_000) {
        ctx.limitHit = "max_wall_minutes";
        return "limit:max_wall_minutes";
      }
      if (counters.costUsd >= limits.max_cost_usd) {
        ctx.limitHit = "max_cost_usd";
        return "limit:max_cost_usd";
      }
      if (o.budget?.exceeded) {
        ctx.limitHit = "max_run_cost_usd";
        return "limit:max_run_cost_usd";
      }
      return null;
    },
    afterTurn: async (now) => {
      if (!dirty) return;
      dirty = false;
      const fire: EngineEvent[] = [];
      for (const e of pending.splice(0)) {
        if (await evalCond(e.when!)) fire.push(makeEvent(e, now));
        else pending.push(e);
      }
      await checkGoals(now);
      if (scenario.stop.when && (await evalCond(scenario.stop.when))) {
        log.fact(now, "stop_condition_met", {});
        return { fire, stop: "stop_condition" as const };
      }
      return { fire };
    },
    // 仮想時計を進める前に、世界の側の返事が終わるのを待つ（LLM の待ちは仮想時間に入れない）
    beforeAdvance: async () => (await env.settle?.()) ?? false,
    atRest: async (now, next) => (await env.atRest?.(run, now, next)) ?? null,
  });

  const ctx: RunContext = {
    log,
    llm,
    limits,
    counters,
    limitHit: null,
    heard: new Map(Object.entries(resume?.heard ?? {})),
    wake: (id) => engine.wake(id),
    listenersOf: (id) => {
      const locOf = (actorId: string) => {
        const a = world.actors.find((x) => x.id === actorId)!;
        return world.infrastructure.workstations[a.workstation].location;
      };
      const here = locOf(id);
      const voice = (to: string) => world.topology.access.some((acc) => (acc.from === here && acc.to === to) || (acc.to === here && acc.from === to));
      return world.actors.filter((a) => a.id !== id && (locOf(a.id) === here || voice(locOf(a.id)))).map((a) => ({ id: a.id, name: a.name }));
    },
    actorByAddress: (addr) => world.actors.find((a) => world.infrastructure.workstations[a.workstation].mail === addr)?.id,
    markDirty: () => {
      dirty = true;
    },
    noteBrowserAction: () => env.onBrowserAction?.(),
    actions: o.actions,
    browser: env.hasBrowser,
    signal: o.signal,
    notify: async ({ to, subject, body, by, now }) => {
      const a = world.actors.find((x) => x.id === to);
      if (!a) throw new Error(`知らせの宛先 ${to} は World の誰でもない`);
      const address = world.infrastructure.workstations[a.workstation].mail;
      const r = await env.deliverMail({ from: APP_ADDRESS, from_name: "業務システム", to: [address], subject, body });
      if (!r.ok) throw new Error(`知らせを送れない: ${r.error ?? "?"}`);
      log.fact(now, "mail_sent", { by, from: APP_ADDRESS, to: [address], subject, mail_id: r.id });
      engine.wake(to, now);
    },
  };

  const run: RunHandle = {
    runId,
    trial: o.trial ?? null,
    world,
    scenario,
    startMs,
    log,
    counters,
    limits,
    actors: runtimes,
    now: () => engine.now,
    wake: (id, at, opts) => engine.wake(id, at, opts),
    snapshot: () => ({
      engine: engine.snapshot(),
      actors: Object.fromEntries(runtimes.map((r) => [r.id, r.exportState()])),
      heard: Object.fromEntries(ctx.heard),
      baselineFiles: [...baseline],
      firedEvents: [...firedEvents],
      pendingEvents: pending.map((e) => e.id),
      counters: { llm_calls: counters.llmCalls, cost_usd: counters.costUsd, steps: counters.step },
    }),
    say,
  };

  // ---- Scenario の出来事 ----
  let urls: Record<string, string> = {};
  const makeEvent = (e: ScenarioEvent, at: number): EngineEvent => ({
    id: e.id,
    at,
    fire: async (now) => {
      const act = e.action as any;
      if (act.kind === "mail") {
        const body = renderTemplate(act.body, urls);
        const r = await env.deliverMail({ from: act.from, from_name: act.from_name, to: act.to, subject: act.subject, body });
        log.fact(now, "event_fired", { event_id: e.id, event_type: e.type, kind: "mail", ok: r.ok, error: r.error });
        log.fact(now, "mail_sent", { by: `event:${e.id}`, from: act.from, to: act.to, subject: act.subject, mail_id: r.id });
        for (const t of act.to) {
          const id = ctx.actorByAddress(t);
          if (id) engine.wake(id, now);
        }
      } else if (act.kind === "file") {
        const r = await env.workstation(act.workstation).call("fs.write", { path: act.path, content: act.content });
        log.fact(now, "event_fired", { event_id: e.id, event_type: e.type, kind: "file", ok: r.ok, error: r.error?.message });
        if (r.ok) log.fact(now, r.result.created ? "file_created" : "file_modified", { by: `event:${e.id}`, path: r.result.path, bytes: r.result.bytes });
      } else {
        const { ok, error, ...detail } = await env.fire(e, run);
        log.fact(now, "event_fired", { event_id: e.id, event_type: e.type, kind: act.kind, ok, ...detail, error });
      }
      firedEvents.push(e.id);
      env.onFired?.(e.id);
      dirty = true;
    },
  });

  try {
    log.fact(startMs, "run_started", { run_id: runId, trial: o.trial ?? null, world: world.name, scenario: scenario.name, llm: llm.name, limits, ...env.facts?.() });
    await env.start(run);
    for (const f of resume ? resume.baselineFiles.map((path) => ({ path })) : await env.files(SHARED_DIR)) baseline.add(f.path);
    urls = env.serviceUrls();
    await env.attach?.(run);

    if (resume) {
      // 分岐: 親で起きた出来事と、分岐の時刻より前の出来事は流さない。残りを Scenario のとおりに
      for (const e of resume.timedEvents) engine.addEvent(makeEvent(e, parseClock(e.at!)));
      pending.push(...resume.pendingEvents);
    } else {
      for (const e of scenario.events) {
        if (e.at !== undefined) engine.addEvent(makeEvent(e, parseClock(e.at)));
        else pending.push(e);
      }
    }

    // ---- Actor ----
    // 分岐では、控えの時点の「動く順」で積む（同じ時刻に動く Actor の順番を元の Run と揃える）
    const rank = (id: string) => {
      const i = resume?.actorOrder.indexOf(id) ?? -1;
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    const actorsInOrder = resume ? [...world.actors].sort((x, y) => rank(x.id) - rank(y.id)) : world.actors;
    for (const a of actorsInOrder) {
      const rt = new ActorRuntime(a, world, env.workstation(a.workstation), ctx);
      runtimes.push(rt);
      const saved = resume?.actors[a.id];
      if (saved) {
        rt.importState(saved);
        const e = resume!.engineActors[a.id];
        engine.addActor(rt, e?.next_at ?? startMs, e ? { idle: e.idle, interruptible: e.interruptible } : undefined);
      } else engine.addActor(rt, startMs);
    }
    await env.afterSetup?.(run);

    const res = await engine.run();
    stopReason = res.reason;
    engineEnd = res.now;
    if (res.reason.startsWith("limit:")) log.fact(res.now, "limit_exceeded", { limit: res.reason.slice(6), llm_calls: counters.llmCalls, cost_usd: counters.costUsd });
    await checkGoals(res.now);
    env.finishing?.(run, res.now);
    log.fact(res.now, "run_finished", { reason: res.reason });
    await env.collect?.(run, baseline);
  } catch (e) {
    log.fact(engineEnd, "run_error", { message: String((e as Error).stack ?? e).slice(0, 1500) });
    throw e;
  } finally {
    await env.stop();
    llm.dispose?.();
    const meta: RunMeta = {
      record_version: RECORD_VERSION,
      run_id: runId,
      trial: o.trial ?? null,
      world: world.name,
      scenario: scenario.name,
      stop_reason: stopReason,
      virtual_start_ms: startMs,
      virtual_end_ms: engineEnd,
      wall_start_iso: new Date(wallStart).toISOString(),
      wall_ms: Date.now() - wallStart,
      llm_provider: llm.name,
      llm_calls: counters.llmCalls,
      llm_wall_ms: counters.llmWallMs,
      cost_usd: counters.costUsd,
      limits,
      goals: scenario.goals.map((g) => g.name),
      app_commit: null,
      infra: {},
      ai_stand_in: null,
      branch: null,
      checkpoints: [],
      ...env.meta?.(),
    };
    writeJson(store, "run_meta.json", meta);
    try {
      result = { stop_reason: stopReason, meta, metrics: writeAnalysis(store, log.facts, log.steps, meta), facts: log.facts, steps: log.steps };
    } catch (e) {
      say(`analyze が失敗: ${(e as Error).stack ?? e}`);
    }
  }
  if (!result) throw new Error("記録の分析に失敗しました");
  return result;
}

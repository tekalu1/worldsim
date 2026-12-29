// Run(World, Scenario): 実行環境を立て → Actor と Scenario の出来事を離散イベントループで回し → 記録して → 片付ける。
// 1 回の試行がこのファイル。世界をどう立てるか・記録をどこに置くか・どの AI を使うかは、呼ぶ側が渡す。
import { checkCustomActions, type CustomAction } from "./actions.ts";
import { ActorRuntime, type RunContext } from "./actor.ts";
import { RECORD_VERSION, writeAnalysis, type Metrics, type RunMeta } from "./analyze.ts";
import type { CostBudget } from "./budget.ts";
import { CORE_CHANGE_KINDS, endAbsence, holdMails, startAbsence, type AbsenceIo } from "./changes.ts";
import { conditionDirs, evalCondition, mailOrderFromFacts, needsMailBodies, needsSays, saysFromFacts, type CondEnv, type FactLike, type FileRec, type MessageRec } from "./conditions.ts";
import { Engine, type EngineEvent } from "./engine.ts";
import { SHARED_DIR, type Environment, type OutgoingMail, type ResumeState, type RunHandle, type WorkstationResponse } from "./environment.ts";
import type { LlmProvider } from "./llm.ts";
import { mailWatch } from "./mail-watch.ts";
import { RunLog, type ActorStepRecord, type FactBase } from "./records.ts";
import { personNames, DEFAULT_DATE, formatClock, parseClock, type Condition, type Limits, type Scenario, type ScenarioEvent, type World } from "./schema.ts";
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
  /** 中止の合図。立ち上げの途中ならそこで、流している途中なら進行中の 1 手が終わった所で止め、stop_reason は aborted。 */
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
  return scenario.events
    .filter((e) => e.action.kind !== "mail" && e.action.kind !== "file" && !CORE_CHANGE_KINDS.has(e.action.kind) && !env.eventKinds.has(e.action.kind))
    .map((e) => ({ id: e.id, kind: e.action.kind }));
}

export async function runWorld(o: RunWorldOptions): Promise<RunResult> {
  const { world, env, store, llm, resume, runId } = o;
  // 分岐では分岐元の日付で続ける（途中で日付が変わる世界は作らない）
  if (resume?.date && o.scenario.date && o.scenario.date !== resume.date) {
    throw new Error(`分岐の Scenario の日付 ${o.scenario.date} が、分岐元の日付 ${resume.date} と違います（date は省くか、同じにしてください）`);
  }
  const date = resume?.date ?? o.scenario.date ?? DEFAULT_DATE;
  // 記録と控えに残る Scenario は、日付を省いたものでも使った日付を持つ
  const scenario: Scenario = { ...o.scenario, date };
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
  const work = world.work_time ?? [];
  const allConds = [scenario.stop.when, ...scenario.events.map((e) => e.when), ...scenario.goals.map((g) => g.when), ...work.map((r) => r.when)].filter((c): c is Condition => Boolean(c));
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

  let before: CondEnv | undefined;
  let completing = false;
  const engine = new Engine(startMs, stopAt, {
    onAdvance: env.setTime?.bind(env),
    beforeTurn: work.length ? async () => { before = await liveEnv(); } : undefined,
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
    afterTurn: async (now, actor) => {
      if (await mail.check(now)) dirty = true;
      let workEnd = now;
      if (before) {
        const current = await liveEnv();
        for (const rule of work) {
          if (!evalCondition(rule.when, current, before)) continue;
          const ids = [...new Set([actor, ...(rule.people ?? [])])];
          const { people, start, end } = engine.reserveWork(ids, rule.minutes * 60_000);
          workEnd = end;
          for (const rt of runtimes) if (people.includes(rt.id)) rt.recordWork(rule.name, rule.minutes);
          log.fact(now, "work_time", {
            actor, name: rule.name, people, start: formatClock(start), end: formatClock(end), minutes: rule.minutes,
          });
          dirty = true;
        }
      }
      await holdMails(absenceIo, now);
      if (!dirty) return;
      dirty = false;
      const fire = await firePending(now);
      await checkGoals(now);
      if (!completing && scenario.stop.when && (await evalCond(scenario.stop.when))) {
        if (workEnd > now) {
          completing = true;
          engine.completeAt(workEnd);
          return { fire };
        }
        log.fact(now, "stop_condition_met", {});
        return { fire, stop: "stop_condition" as const };
      }
      return { fire };
    },
    // 条件で起きる出来事は、誰の手も無くても起こす（全員が欠勤していても、届いたメールを条件にした出来事は起きる）
    afterEvent: async (now) => {
      await holdMails(absenceIo, now);
      return { fire: await firePending(now) };
    },
    // 仮想時計を進める前に、世界の側の返事が終わるのを待つ（LLM の待ちは仮想時間に入れない）
    beforeAdvance: async (now, next) => {
      const waited = (await env.settle?.(now, next)) ?? false;
      // 返事やアプリの処理を待った後に届いたメール
      const arrived = await mail.check(engine.now);
      if (arrived) dirty = true;
      return waited || arrived;
    },
    atRest: async (now, next) => (await env.atRest?.(run, now, next)) ?? null,
  });

  /** 条件を満たした、条件で起きる出来事を取り出す。 */
  async function firePending(now: number): Promise<EngineEvent[]> {
    const fire: EngineEvent[] = [];
    for (const e of pending.splice(0)) {
      if (await evalCond(e.when!)) fire.push(makeEvent(e, now));
      else pending.push(e);
    }
    return fire;
  }

  // ---- 席と声 ----
  const locationOf = (actorId: string) => world.infrastructure.workstations[world.actors.find((x) => x.id === actorId)!.workstation].location;
  const isAway = (actorId: string) => Boolean(runtimes.find((r) => r.id === actorId)?.awayAt(engine.now));

  const ctx: RunContext = {
    log,
    llm,
    date,
    limits,
    counters,
    limitHit: null,
    heard: new Map(structuredClone(Object.entries(resume?.heard ?? {}))),
    wake: (id) => engine.wake(id),
    listenersOf: (id) => {
      const here = locationOf(id);
      const voice = (to: string) => world.topology.access.some((acc) => (acc.from === here && acc.to === to) || (acc.to === here && acc.from === to));
      return world.actors.filter((a) => a.id !== id && (locationOf(a.id) === here || voice(locationOf(a.id)))).map((a) => ({ id: a.id, name: a.name, ...(isAway(a.id) ? { away: true } : {}) }));
    },
    emptySeats: (id) => world.actors.filter((a) => a.id !== id && locationOf(a.id) === locationOf(id) && isAway(a.id)).map((a) => a.name),
    actorByAddress: (addr) => world.actors.find((a) => world.infrastructure.workstations[a.workstation].mail === addr)?.id,
    markDirty: () => {
      dirty = true;
    },
    noteBrowserAction: (id) => env.onBrowserAction?.(id),
    actions: o.actions,
    browser: env.hasBrowser,
    signal: o.signal,
    notify: async ({ to, subject, body, by, now, author, step }) => {
      const a = world.actors.find((x) => x.id === to);
      if (!a) throw new Error(`知らせの宛先 ${to} は World の誰でもない`);
      const address = world.infrastructure.workstations[a.workstation].mail;
      const r = await env.deliverMail({ from: APP_ADDRESS, from_name: "業務システム", to: [address], subject, body });
      if (!r.ok) throw new Error(`知らせを送れない: ${r.error ?? "?"}`);
      log.fact(now, "mail_sent", { by, author, step, body, from: APP_ADDRESS, to: [address], subject, mail_id: r.id });
      engine.wake(to, now);
    },
  };

  // 親の事実番号はこの試行の別の事実と重なる。持ち越した声に新しい番号を振る。
  for (const [listener, queue] of ctx.heard) {
    for (const h of queue) {
      const speaker = world.actors.find(a => a.name === h.from);
      h.fact = log.fact(startMs, "carried_voice", { actor: speaker?.id, text: h.text, heard_by: [listener] }).id;
    }
  }

  const mail = mailWatch({ env, log, authorOf: (body, id) => {
    const names = world.actors.filter(a => personNames(a.name).some(name => body.split("\n", 1)[0].includes(name)));
    return names.length === 1 && names[0].id === id;
  }, actorByAddress: ctx.actorByAddress, wake: (id, at) => engine.wake(id, at) });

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
    isWaiting: (id) => engine.isWaiting(id),
    passTo: (at) => engine.passTo(at),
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

  /** 届けたメールを事実に残し、宛先の人を起こす。 */
  const delivered = (now: number, by: string, mail: OutgoingMail, result: { id?: string }) => {
    log.fact(now, "mail_sent", { by, body: mail.body, from: mail.from, to: mail.to, subject: mail.subject, mail_id: result.id });
    for (const t of mail.to) {
      const id = ctx.actorByAddress(t);
      if (id) engine.wake(id, now);
    }
    dirty = true;
  };
  const writeFile = (workstation: string, path: string, content: string) => env.workstation(workstation).call("fs.write", { path, content });
  const wrote = (now: number, by: string, r: WorkstationResponse, content: string) => {
    if (r.ok) log.fact(now, r.result.created ? "file_created" : "file_modified", { by, content, path: r.result.path, bytes: r.result.bytes });
  };
  const absenceIo: AbsenceIo = {
    env,
    engine: { suspend: (id) => engine.suspend(id), resume: (id, at) => engine.resume(id, at) },
    log,
    actors: runtimes,
    person: (id) => ({ name: world.actors.find((a) => a.id === id)!.name, address: actorAddr(id)! }),
    hasHeard: (id) => Boolean(ctx.heard.get(id)?.length),
    delivered,
  };

  const makeEvent = (e: ScenarioEvent, at: number): EngineEvent => ({
    id: e.id,
    at,
    fire: async (now) => {
      const act = e.action as any;
      const by = `event:${e.id}`;
      const fired = (result: { ok: boolean; error?: string } & Record<string, unknown>) => {
        const { ok, error, ...detail } = result;
        log.fact(now, "event_fired", { event_id: e.id, event_type: e.type, kind: act.kind, ok, ...detail, error });
      };
      const mail = (from: string, from_name: string | undefined, to: string[], subject: string, body: string): OutgoingMail => ({ from, from_name, to, subject, body: renderTemplate(body, urls) });

      if (act.kind === "mail") {
        const m = mail(act.from, act.from_name, act.to, act.subject, act.body);
        const r = await env.deliverMail(m);
        fired({ ok: r.ok, error: r.error });
        delivered(now, by, m, r);
      } else if (act.kind === "file") {
        const r = await writeFile(act.workstation, act.path, act.content);
        fired({ ok: r.ok, error: r.error?.message });
        wrote(now, by, r, act.content);
      } else if (act.kind === "request_burst") {
        const sent: [OutgoingMail, { ok: boolean; id?: string; error?: string }][] = [];
        for (const q of act.requests) {
          const m = mail(act.from, act.from_name, act.to, q.subject, q.body);
          sent.push([m, await env.deliverMail(m)]);
        }
        fired({ ok: sent.every(([, r]) => r.ok), requests: sent.length, error: sent.find(([, r]) => !r.ok)?.[1].error });
        for (const [m, r] of sent) delivered(now, by, m, r);
      } else if (act.kind === "rule_change") {
        // 手順書を差し替えてから知らせる（知らせを読んだ人が開くのは、新しい中身）
        const written: WorkstationResponse[] = [];
        for (const f of act.files) written.push(await writeFile(f.workstation, f.path, f.content));
        const n = act.notice;
        const m = n ? mail(n.from, n.from_name, n.to, n.subject, n.body) : null;
        const r = m ? await env.deliverMail(m) : null;
        fired({ ok: written.every((w) => w.ok) && (r?.ok ?? true), error: written.find((w) => !w.ok)?.error?.message ?? r?.error });
        written.forEach((w, i) => wrote(now, by, w, act.files[i].content));
        if (m && r) delivered(now, by, m, r);
      } else if (act.kind === "absence" || act.kind === "return") {
        const r = act.kind === "absence" ? await startAbsence(absenceIo, e.id, act, now) : await endAbsence(absenceIo, e.id, act, now);
        fired({ ...r, actor: act.actor });
      } else {
        fired(await env.fire(e, run));
      }
      firedEvents.push(e.id);
      env.onFired?.(e.id);
      dirty = true;
    },
  });
  /** 同じ時刻なら、欠勤と復帰を先に起こす（その時刻に届く依頼は、いない人には届いて待ち、戻った人はそのまま受け取る）。 */
  const seatsFirst = (events: ScenarioEvent[]) => {
    const rank = (e: ScenarioEvent) => (e.action.kind === "absence" || e.action.kind === "return" ? 0 : 1);
    return [...events].sort((a, b) => rank(a) - rank(b));
  };

  try {
    log.fact(startMs, "run_started", { run_id: runId, trial: o.trial ?? null, world: world.name, scenario: scenario.name, date, llm: llm.name, limits, ...env.facts?.() });
    await env.start(run);
    for (const f of resume ? resume.baselineFiles.map((path) => ({ path })) : await env.files(SHARED_DIR)) baseline.add(f.path);
    await mail.prime();
    urls = env.serviceUrls();
    await env.attach?.(run);

    if (resume) {
      // 分岐: 親で起きた出来事と、分岐の時刻より前の出来事は流さない。残りを Scenario のとおりに
      for (const e of seatsFirst(resume.timedEvents)) engine.addEvent(makeEvent(e, parseClock(e.at!)));
      pending.push(...seatsFirst(resume.pendingEvents));
    } else {
      for (const e of seatsFirst(scenario.events)) {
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
        // 欠勤に入ったが、手の途中だった人は、その手を終えてからいなくなる
        const finishing = rt.absence && rt.absence.since > startMs ? rt.absence.since : undefined;
        engine.addActor(rt, finishing ?? e?.next_at ?? startMs, e ? { idle: e.idle && !finishing, interruptible: e.interruptible, acting: e.acting, booked: e.booked } : undefined);
        if (rt.absence) {
          // 分岐の時点で欠勤していた人は、戻るまで止めておく。この記録だけで動けなかった時間が分かるように、事実も残す
          engine.suspend(rt.id);
          log.fact(startMs, "actor_absent", { actor: rt.id, carried_over: true, ...(finishing ? { finishing_ms: finishing - startMs } : {}) });
        }
      } else engine.addActor(rt, startMs);
    }
    await env.afterSetup?.(run);

    const res = await engine.run();
    stopReason = res.reason;
    if (completing && res.reason === "stop_condition") log.fact(res.now, "stop_condition_met", {});
    engineEnd = res.now;
    if (res.reason.startsWith("limit:")) log.fact(res.now, "limit_exceeded", { limit: res.reason.slice(6), llm_calls: counters.llmCalls, cost_usd: counters.costUsd });
    await holdMails(absenceIo, res.now);
    await checkGoals(res.now);
    for (const rt of runtimes) rt.leaveUnfinished(res.now);
    env.finishing?.(run, res.now);
    log.fact(res.now, "run_finished", { reason: res.reason });
    await env.collect?.(run, baseline);
  } catch (e) {
    if (!o.signal?.aborted) {
      log.fact(engineEnd, "run_error", { message: String((e as Error).stack ?? e).slice(0, 1500) });
      throw e;
    }
    // 立ち上げや出来事の途中で中止された。誤りではないので、そこまでの記録で終わる
    stopReason = "aborted";
    engineEnd = engine.now;
    log.fact(engineEnd, "run_finished", { reason: stopReason });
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
      date,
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

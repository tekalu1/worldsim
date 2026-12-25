// Run(World, Scenario): インフラを上げ → Actor と Scenario のイベントを離散イベントループで回し → 記録して → 片付ける。
// 1 回の試行（trial）がこのファイル。N 回の試行・並列は trials.ts。
import fs from "node:fs";
import path from "node:path";
import { ActorRuntime, type RunContext } from "./actor.ts";
import { writeAnalysis, type RunMeta } from "./analyze.ts";
import {
  captureCheckpoint,
  CheckpointPlan,
  compareActorStates,
  compareEngine,
  compareObservations,
  loadCheckpoint,
  observeVolumes,
  parseCheckpointState,
  planBranchEvents,
  restoreVolumes,
  runIdWithoutTrialSuffix,
  type CheckItem,
  type CheckpointManifest,
  type CheckpointSpec,
  type LoadedCheckpoint,
} from "./checkpoint.ts";
import { conditionDirs, evalCondition, mailOrderFromFacts, needsMailBodies, needsSays, saysFromFacts, type CondEnv, type FactLike, type FileRec, type MessageRec } from "./conditions.ts";
import { Engine, type EngineEvent } from "./engine.ts";
import { gitResolveRef, Infra, toSlash } from "./infra/infra.ts";
import { resolveWorld, type ResolvedWorld } from "./load.ts";
import { ClaudeCliProvider, defaultClaudeOptions } from "./llm/claude.ts";
import { demoScripts } from "./llm/demo.ts";
import { ScriptedProvider } from "./llm/scripted.ts";
import type { LlmProvider } from "./llm/types.ts";
import { RunLog } from "./logs.ts";
import { parseClock, type Condition, type Scenario, type ScenarioEvent, type World } from "./schema.ts";
import { AiRelay, cannedReply, relayPrompt, relaySystem, type RelayRequest } from "./standin.ts";

export interface RunOptions {
  world: World;
  baseDir: string;
  scenario: Scenario;
  outDir: string;
  /** compose の project 名などに使う id（省略は outDir の名前）。 */
  runId?: string;
  llm?: "claude" | "scripted";
  model?: string;
  profile?: "inherit" | "isolated";
  /** true なら終わっても down しない（画面を見に行くとき用）。 */
  keep?: boolean;
  maxLlmCalls?: number;
  maxWallMinutes?: number;
  maxCostUsd?: number;
  /** 差し替え（テスト用）。 */
  provider?: LlmProvider;
  /** 何回目の試行か（1 始まり）。 */
  trial?: number;
  /** イメージは呼び出し側で用意済み（並列の試行でビルドを重ねない）。 */
  imagesReady?: boolean;
  /** 進み具合の表示（既定は標準エラー）。 */
  log?: (m: string) => void;
  /** 取る Checkpoint の指定（--checkpoint-at / --checkpoint-on）。世界が静止した所で取り、<outDir>/checkpoints/<id>/ に書く。 */
  checkpoints?: CheckpointSpec[];
  /** true なら、指定の Checkpoint を全部取ったところで Run を止める（stop_reason = checkpoint_done）。 */
  checkpointStop?: boolean;
  /** 分岐元の Checkpoint のフォルダー（<run>/<trial>/checkpoints/<id>）。World は Checkpoint の中の World を使い、仮想時計は Checkpoint の時刻から始まる。 */
  from?: string;
}

export function makeProvider(o: Pick<RunOptions, "llm" | "model" | "profile" | "provider">): LlmProvider {
  if (o.provider) return o.provider;
  if (o.llm === "scripted") return new ScriptedProvider(demoScripts());
  const base = defaultClaudeOptions();
  return new ClaudeCliProvider({ ...base, model: o.model ?? base.model, profile: o.profile ?? base.profile });
}

/** 本文の {{service.<id>.url}} を、世界の中から見える URL に置き換える。 */
export function renderTemplate(text: string, urls: Record<string, string>): string {
  return text.replace(/\{\{service\.([a-z0-9_-]+)\.url\}\}/g, (m, id) => urls[id] ?? m);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FALLBACK = "（応答を取得できませんでした。少し時間をおいて、もう一度送ってください）";

export interface TrialSummary {
  run_id: string;
  trial: number | null;
  stop_reason: string;
  out_dir: string;
  steps: number;
  llm_calls: number;
  cost_usd: number;
  wall_ms: number;
  llm_share: number;
  browser_op_success_rate: number | null;
  agent_blocked_rate: number | null;
}

export async function runSimulation(o: RunOptions): Promise<TrialSummary> {
  const say = o.log ?? ((m: string) => console.error(m));
  const outDir = path.resolve(o.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const runId = o.runId ?? path.basename(outDir);
  const wallStart = Date.now();
  const scenario = o.scenario;
  const limits = {
    ...scenario.limits,
    ...(o.maxLlmCalls ? { max_llm_calls: o.maxLlmCalls } : {}),
    ...(o.maxWallMinutes ? { max_wall_minutes: o.maxWallMinutes } : {}),
    ...(o.maxCostUsd ? { max_cost_usd: o.maxCostUsd } : {}),
  };

  // 分岐: Checkpoint の世界（World の解決結果ごと）を初期状態にする。World を読み直さない（Pleiad の commit も元のまま）
  const cp: LoadedCheckpoint | null = o.from ? loadCheckpoint(o.from) : null;
  const rw: ResolvedWorld = cp ? (JSON.parse(cp.resolvedWorldJson) as ResolvedWorld) : resolveWorld(o.world, o.baseDir, gitResolveRef);
  const world = rw.world;
  fs.writeFileSync(path.join(outDir, "resolved_world.json"), JSON.stringify(rw, null, 2));
  // analyze の spec の実行が、同じ初期状態の世界を立て直すのに使う
  fs.writeFileSync(path.join(outDir, "scenario.json"), JSON.stringify(scenario, null, 2));
  const log = new RunLog(outDir);
  const infra = new Infra(rw, runId, outDir);
  const llm = makeProvider(o);
  const startMs = cp ? cp.manifest.virtual_t_ms : parseClock(scenario.start);
  const stopAt = parseClock(scenario.stop.at);
  if (cp && startMs >= stopAt) throw new Error(`分岐の時刻 ${cp.manifest.virtual_t} が Scenario の終わり ${scenario.stop.at} 以降です`);
  const cpState = cp ? parseCheckpointState(cp) : null;
  const branchPlan = cp ? planBranchEvents(scenario, cp.manifest) : null;
  const cpDirRel = cp ? (path.relative(process.cwd(), cp.dir).startsWith("..") ? cp.dir : toSlash(path.relative(process.cwd(), cp.dir))) : null;
  const si = infra.standIn;
  const branchInfo = cp
    ? {
        parent_run_id: runIdWithoutTrialSuffix(cp.manifest.parent.run_id, cp.manifest.parent.trial, cp.manifest.parent.dir),
        parent_trial: cp.manifest.parent.trial,
        parent_scenario: cp.manifest.parent.scenario,
        checkpoint_id: cp.manifest.id,
        checkpoint_dir: cpDirRel,
        virtual_t_ms: cp.manifest.virtual_t_ms,
        virtual_t: cp.manifest.virtual_t,
        scenario: scenario.name,
        same_scenario: scenario.name === cp.manifest.parent.scenario,
        events_added: [...(branchPlan?.timed ?? []), ...(branchPlan?.pending ?? [])].map((e) => e.id),
        events_skipped: branchPlan?.skipped ?? [],
      }
    : null;
  log.fact(startMs, "run_started", {
    run_id: runId,
    trial: o.trial ?? null,
    world: world.name,
    scenario: scenario.name,
    llm: llm.name,
    limits,
    ai_stand_in: si ? { mode: si.mode, label: si.label, model: si.mode === "relay" ? si.model : null } : null,
    ...(branchInfo ? { branch: branchInfo } : {}),
  });
  if (cp) {
    // 親の世界のトークンで Pleiad を起こし、共有フォルダーは初期ファイルで上書きしない
    infra.seedShared = false;
    infra.fixedPleiadToken = cp.pleiadToken;
  }

  // AI の代役の返事を作る口（relay）。Actor とは別の呼び出しとして数える
  const scripted = o.llm === "scripted" || Boolean(o.provider);
  const aiLlm: LlmProvider | null = si && si.mode === "relay" && !scripted ? new ClaudeCliProvider({ ...defaultClaudeOptions(), model: si.model, profile: "isolated" }) : null;
  const ai = { requests: 0, calls: 0, cost_usd: 0, input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, llm_wall_ms: 0, errors: 0 };

  let engineEnd = startMs;
  let stopReason = "error";
  let infraOk = false;
  const counters = { llmCalls: 0, costUsd: 0, step: 0, llmWallMs: 0 };
  const downMs: { v: number | null } = { v: null };
  let relay: AiRelay | null = null;
  const takenCheckpoints: CheckpointManifest[] = [];
  const restoreInfo: { value: Record<string, unknown> | null } = { value: null };
  try {
    if (!o.imagesReady) await infra.prepareImages((m) => say(`[infra] ${m}`));
    else await infra.useImages();
    infra.writeCompose();
    const restoreChecks: CheckItem[] = [];
    if (cp) {
      // 作るだけ（起動しない）→ ボリュームへ Checkpoint の中身を書く → 書いた直後のボリュームを観測して、取った時と突き合わせる → 起動
      const t0 = Date.now();
      await infra.create();
      const rr = await restoreVolumes(infra, cp);
      const obs = await observeVolumes(infra);
      restoreChecks.push(...rr.integrity, ...compareObservations(cp.manifest.observed, obs.observation));
      const imgNote = cp.manifest.images.pleiad === infra.pleiadImage ? "同じ" : `違う（取った時 ${cp.manifest.images.pleiad} → 今 ${infra.pleiadImage}）`;
      restoreChecks.push({ name: "Pleiad のイメージ", ok: cp.manifest.images.pleiad === infra.pleiadImage, detail: `取った時と${imgNote}` });
      restoreInfo.value = { volumes_ms: rr.ms, observe_ms: obs.ms, bytes: rr.bytes, prepare_ms: Date.now() - t0 };
      say(`[restore ${runId}] ボリュームを戻した: ${rr.ms} ms・${rr.bytes} bytes・観測 ${obs.ms} ms`);
    }
    await infra.up();
    infraOk = true;
    log.fact(startMs, "infra_ready", { ...infra.timings });
    say(`[infra ${runId}] ready: up→ready ${infra.timings.up_to_ready_ms} ms`);

    const wsIds = Object.keys(world.infrastructure.workstations);
    const rpc0 = infra.rpc(wsIds[0]);
    const baseline = new Set<string>(cpState ? cpState.baseline_files : ((await rpc0.call("sys.files_list", { dir: "/mnt/shared" })).result?.files ?? []).map((f: { path: string }) => f.path));
    const urls: Record<string, string> = {
      [infra.pleiadId]: infra.pleiadUrl(),
      [infra.mailId]: "http://mailpit:8025",
      ...Object.fromEntries(Object.entries(rw.resolved.web_apps ?? {}).map(([id, app]) => [id, `http://${id}:${app.port}/`])),
    };

    // ---- コンテキスト ----
    const locOf = (id: string) => rw.resolved.actor_locations[id];
    const voice = new Set<string>();
    for (const acc of world.topology.access) {
      voice.add(`${acc.from}>${acc.to}`);
      voice.add(`${acc.to}>${acc.from}`);
    }
    const addrToActor = new Map(world.actors.map((a) => [world.infrastructure.workstations[a.workstation].mail, a.id]));
    const runtimes: ActorRuntime[] = [];
    let dirty = false;
    let lastPressWall = 0;
    // 発火済みのイベント（Checkpoint に残す。分岐では親で発火済みのものを引き継ぐ）
    const firedEvents: string[] = cp ? [...cp.manifest.fired_events] : [];
    const plan = o.checkpoints?.length ? new CheckpointPlan(o.checkpoints) : null;
    // 親の Run で積み上げた分（分岐は自分の分だけ数えるので、Checkpoint には親の累計を残す）
    const parentCounters = cpState ? cpState.parent_counters : { llm_calls: 0, cost_usd: 0, steps: 0 };
    // AI の代役の返事が終わるのを待つ。待ったら true（予定が変わったかもしれない）
    const settleRelay = async (): Promise<boolean> => {
      if (!relay) return false;
      const since = Date.now() - lastPressWall;
      if (since < 400) await sleep(400 - since); // 送信から依頼が中継に届くまでの間
      if (!relay.busy) return false;
      await relay.settle();
      await sleep(800); // 返事が画面に流れ終わるまで
      return true;
    };
    const engine = new Engine(startMs, stopAt, {
      shouldStop: () => {
        if (ctx.limitHit) return `limit:${ctx.limitHit}`;
        if (Date.now() - wallStart > limits.max_wall_minutes * 60_000) {
          ctx.limitHit = "max_wall_minutes";
          return "limit:max_wall_minutes";
        }
        if (counters.costUsd >= limits.max_cost_usd) {
          ctx.limitHit = "max_cost_usd";
          return "limit:max_cost_usd";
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
        if (scenario.stop.when && (await evalCond(scenario.stop.when))) {
          log.fact(now, "stop_condition_met", {});
          return { fire, stop: "stop_condition" as const };
        }
        return { fire };
      },
      // 仮想時計を進める前に、AI の代役の返事が終わるのを待つ（LLM の待ちは仮想時間に入れない）
      beforeAdvance: () => settleRelay(),
      // 世界が静止した所で Checkpoint を取る
      atRest: async (now, next) => {
        if (!plan) return null;
        const due = plan.due(next);
        if (!due.length) return o.checkpointStop && plan.done ? "checkpoint_done" : null;
        // AI の代役の返事の途中では取らない（返事が済んで予定が変わったら、見直してからもう一度来る）
        if (await settleRelay()) return "again";
        for (const spec of due) {
          const vt = plan.virtualTime(spec, now, next);
          const m = await captureCheckpoint({
            infra,
            outDir,
            rootDir: process.cwd(),
            spec,
            vnow: vt,
            engine: engine.snapshot(),
            actors: Object.fromEntries(runtimes.map((r) => [r.id, r.exportState()])),
            heard: Object.fromEntries(ctx.heard),
            baselineFiles: [...baseline],
            firedEvents,
            pendingEvents: pending.map((e) => e.id),
            wsIds,
            parent: { run_id: runId, trial: o.trial ?? null, world: world.name, scenario: scenario.name },
            counters: { llm_calls: parentCounters.llm_calls + counters.llmCalls, cost_usd: parentCounters.cost_usd + counters.costUsd, steps: parentCounters.steps + counters.step },
            resolvedWorldJson: JSON.stringify(rw, null, 2),
            scenarioJson: JSON.stringify(scenario, null, 2),
            token: infra.token,
          });
          plan.markTaken(spec.id);
          takenCheckpoints.push(m);
          log.fact(vt, "checkpoint_taken", { id: m.id, trigger: m.trigger, virtual_t: m.virtual_t, dir: `checkpoints/${m.id}`, sizes: m.sizes, timings: m.timings, mail_count: m.observed.mailpit.mail_count, fired_events: m.fired_events.length });
          say(`[checkpoint ${runId}] ${m.id} @ ${m.virtual_t}: ${(m.sizes.total_bytes / 1024 / 1024).toFixed(1)} MB・世界を固めた ${m.timings.frozen_ms} ms・合計 ${m.timings.total_ms} ms`);
        }
        return o.checkpointStop && plan.done ? "checkpoint_done" : null;
      },
    });
    const ctx: RunContext = {
      log,
      llm,
      limits,
      counters,
      limitHit: null,
      heard: new Map(Object.entries(cpState?.heard ?? {})),
      wake: (id) => engine.wake(id),
      listenersOf: (id) =>
        world.actors
          .filter((a) => a.id !== id && (locOf(a.id) === locOf(id) || voice.has(`${locOf(id)}>${locOf(a.id)}`)))
          .map((a) => ({ id: a.id, name: a.name })),
      actorByAddress: (addr) => addrToActor.get(addr),
      markDirty: () => {
        dirty = true;
      },
      noteBrowserAction: () => {
        lastPressWall = Date.now();
      },
    };

    // ---- AI の代役（relay / canned） ----
    if (si) {
      relay = new AiRelay(infra.container(infra.pleiadId), async (req: RelayRequest) => {
        const at = engine.now;
        ai.requests++;
        const reqFact = log.fact(at, "ai_request", { session: req.sessionId, cwd: req.cwd, chars: req.text.length, text_excerpt: req.text.slice(0, 300), history: req.history.length });
        let text: string;
        let wall = 0;
        let usage: Record<string, number> = {};
        if (!aiLlm) {
          text = cannedReply(si, req.text);
        } else if (counters.costUsd >= limits.max_cost_usd) {
          text = FALLBACK;
        } else {
          const r = await aiLlm.complete({ actorId: "ai-stand-in", system: relaySystem(si, req.cwd), prompt: relayPrompt(req) });
          ai.calls++;
          ai.cost_usd += r.costUsd;
          ai.input_tokens += r.usage.inputTokens;
          ai.output_tokens += r.usage.outputTokens;
          ai.cache_creation_tokens += r.usage.cacheCreationTokens;
          ai.cache_read_tokens += r.usage.cacheReadTokens;
          ai.llm_wall_ms += r.wallMs;
          counters.costUsd += r.costUsd;
          wall = r.wallMs;
          usage = { input_tokens: r.usage.inputTokens, output_tokens: r.usage.outputTokens, cost_usd: r.costUsd, wall_ms: r.wallMs };
          if (r.error || !r.text.trim()) {
            ai.errors++;
            text = FALLBACK;
          } else text = r.text.trim();
        }
        // 返事が見えるまでの仮想の遅れ（LLM の実時間を 3〜60 秒に丸める）
        const latency = Math.min(Math.max(wall, 3000), 60_000);
        log.fact(at, "ai_reply", { request: reqFact.id, session: req.sessionId, chars: text.length, text_excerpt: text.slice(0, 300), virtual_latency_ms: latency, fallback: text === FALLBACK, ...usage });
        // 開いている Pleiad の画面が変わる。待っている人だけ起こす（終わった人・手の途中の人は起こさない）
        for (const a of runtimes) if (a.browserHost === infra.pleiadId) engine.wake(a.id, at + latency, { onlyWaiting: true });
        return text;
      });
      await relay.start();
      log.fact(startMs, "ai_stand_in_ready", { mode: si.mode });
    }

    // ---- 条件 ----
    // Mailpit・共有フォルダー・この試行の facts から、条件を当てる控え（伝達・ファイル）を作る。条件の評価そのものは src/conditions.ts（再評価と共通）
    // 伝達の順番は facts の並び順で揃える（メールは mail_sent の mail_id で Mailpit の id と結ぶ。facts に無いメール＝分岐の親で送られたものは、この試行の facts より前に置く）
    const allConds = [scenario.stop.when, ...scenario.events.map((e) => e.when)].filter((c): c is Condition => Boolean(c));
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
      const q = await rpc0.call("sys.mail_query", { limit: 200 });
      const order = mailOrderFromFacts(log.facts as FactLike[]);
      const messages: MessageRec[] = [];
      for (const m of (q.result?.messages ?? []) as { id: string; from: string; to: string[]; cc?: string[]; subject: string; created: string }[]) {
        let rec = mailCache.get(m.id);
        if (!rec) {
          let body = "";
          if (wantBodies) {
            const r = await rpc0.call("mail.read", { id: m.id, max: 6000 });
            if (!r.ok) continue; // 読めなかったら今回は数えない（次の評価でもう一度）
            body = String(r.result.text ?? "");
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
        const r = await rpc0.call("sys.files_list", { dir });
        for (const f of (r.result?.files ?? []) as { path: string }[]) files.push({ path: f.path, fresh: !baseline.has(f.path) });
      }
      return { messages, files };
    }
    async function evalCond(c: Condition): Promise<boolean> {
      return evalCondition(c, await liveEnv());
    }

    // ---- Scenario のイベント ----
    const pending: ScenarioEvent[] = [];
    const makeEvent = (e: ScenarioEvent, at: number): EngineEvent => ({
      id: e.id,
      at,
      fire: async (now) => {
        const act = e.action;
        if (act.kind === "mail") {
          const body = renderTemplate(act.body, urls);
          const r = await rpc0.call("sys.mail_inject", { from: act.from, from_name: act.from_name, to: act.to, subject: act.subject, body });
          log.fact(now, "event_fired", { event_id: e.id, event_type: e.type, kind: "mail", ok: r.ok, error: r.error?.message });
          log.fact(now, "mail_sent", { by: `event:${e.id}`, from: act.from, to: act.to, subject: act.subject, mail_id: r.result?.id });
          for (const t of act.to) {
            const id = addrToActor.get(t);
            if (id) engine.wake(id, now);
          }
        } else if (act.kind === "file") {
          const r = await infra.rpc(act.workstation).call("fs.write", { path: act.path, content: act.content });
          log.fact(now, "event_fired", { event_id: e.id, event_type: e.type, kind: "file", ok: r.ok, error: r.error?.message });
          if (r.ok) log.fact(now, r.result.created ? "file_created" : "file_modified", { by: `event:${e.id}`, path: r.result.path, bytes: r.result.bytes });
        } else {
          let res: any;
          try {
            res = await infra.pleiadConfig({ login: act.login, work_folder: act.work_folder, first_message: act.first_message });
            // 事前設定の会話の返事が終わってから進む
            await relay?.settle();
          } catch (err) {
            res = { error: String((err as Error).message ?? err).slice(0, 400) };
          }
          const ok = !res.error && (res.steps ?? []).every((s: { ok: boolean }) => s.ok);
          log.fact(now, "event_fired", { event_id: e.id, event_type: e.type, kind: "pleiad_config", ok, steps: res.steps, error: res.error });
        }
        firedEvents.push(e.id);
        plan?.noteFired(e.id);
        dirty = true;
      },
    });
    if (branchPlan) {
      // 分岐: 親で発火済みのイベントと、分岐の時刻より前のイベントは流さない。残りを Scenario のとおりに
      for (const e of branchPlan.timed) engine.addEvent(makeEvent(e, parseClock(e.at!)));
      pending.push(...branchPlan.pending);
    } else {
      for (const e of scenario.events) {
        if (e.at !== undefined) engine.addEvent(makeEvent(e, parseClock(e.at)));
        else pending.push(e);
      }
    }

    // ---- Actor ----
    // 分岐では、Checkpoint の時点の「動く順」で積む（同じ時刻に動く Actor の順番を元の Run と揃える）
    const rank = (id: string) => {
      const i = cp?.manifest.engine.actor_order?.indexOf(id) ?? -1;
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    const actorsInOrder = cp ? [...world.actors].sort((x, y) => rank(x.id) - rank(y.id)) : world.actors;
    for (const a of actorsInOrder) {
      const rt = new ActorRuntime(a, world, infra.rpc(a.workstation), ctx);
      runtimes.push(rt);
      const saved = cpState?.actors[a.id];
      if (cp && cpState && saved) {
        rt.importState(saved);
        const e = cp.manifest.engine.actors[a.id];
        engine.addActor(rt, e?.next_at ?? startMs, e ? { idle: e.idle, interruptible: e.interruptible } : undefined);
      } else engine.addActor(rt, startMs);
    }

    if (cp && cpState) {
      // 戻した世界が取った時と同じか: 起動後の画面の外の状態・Actor の記憶・エンジンの予定を突き合わせる（ボリュームは起動の前に済ませた）
      const tLive = Date.now();
      restoreChecks.push({ name: "Pleiad のトークンが元のまま", ok: infra.token === cp.pleiadToken, detail: infra.token === cp.pleiadToken ? "同じ（AGENT_HOST_TOKEN で固定）" : "違う" });
      const mq = await rpc0.call("sys.mail_query", { limit: 1 });
      const wantMail = cp.manifest.observed.mailpit.mail_count;
      restoreChecks.push({ name: "起動後のメールの件数（Mailpit の API）", ok: mq.ok && Number(mq.result.total) === wantMail, detail: `${mq.ok ? mq.result.total : "取れない"} 通（取った時 ${wantMail} 通）` });
      const fl = await rpc0.call("sys.files_list", { dir: "/mnt/shared" });
      const got = new Map(((fl.result?.files ?? []) as { path: string; size: number }[]).map((f) => [f.path, f.size]));
      const lost = cp.manifest.observed.shared.filter((f) => got.get(`/mnt/shared${f.path}`) !== f.size).map((f) => f.path);
      restoreChecks.push({ name: "起動後の共有フォルダー（Workstation から見たファイルとサイズ）", ok: fl.ok && lost.length === 0, detail: lost.length ? `違う: ${lost.slice(0, 5).join(", ")}` : `${cp.manifest.observed.shared.length} 件が一致` });
      restoreChecks.push(...compareActorStates(cp.manifest.actor_digests, Object.fromEntries(runtimes.map((r) => [r.id, r.exportState()]))));
      restoreChecks.push(...compareEngine(cp.manifest.engine, engine.snapshot()));
      // ブラウザー: cookie・localStorage を戻し、開いていたページを開き直す（画面の一覧 ref を今のものに揃える）
      for (const a of world.actors) {
        const b = cpState.browsers[a.workstation];
        if (b?.open) await infra.rpc(a.workstation).call("sys.browser_restore", { storage_state: b.storage_state }, 60_000);
      }
      for (const rt of runtimes) {
        const r = await rt.rehydrateBrowser();
        if (r) restoreChecks.push({ name: `開いていたページを開き直した: ${rt.id}`, ok: r.ok, detail: r.url.replace(/token=[A-Za-z0-9._~-]+/g, "token=***") });
      }
      const failed = restoreChecks.filter((c) => !c.ok);
      const check = { ok: failed.length === 0, checked: restoreChecks.length, failed: failed.length, live_check_ms: Date.now() - tLive, restore: restoreInfo.value, checks: restoreChecks };
      fs.writeFileSync(path.join(outDir, "restore_check.json"), JSON.stringify(check, null, 2));
      restoreInfo.value = { ...restoreInfo.value, ...{ ok: check.ok, checked: check.checked, failed: check.failed } };
      log.fact(startMs, "branch_restored", { checkpoint: cp.manifest.id, virtual_t: cp.manifest.virtual_t, ok: check.ok, checked: check.checked, failed: failed.map((c) => `${c.name}: ${c.detail}`), restore: restoreInfo.value });
      say(`[restore ${runId}] 戻した世界の突き合わせ: ${check.ok ? "全部一致" : `不一致 ${failed.length}`}（${check.checked} 項目）`);
      if (failed.length) for (const c of failed) say(`[restore ${runId}]   不一致: ${c.name}: ${c.detail}`);
    }

    const res = await engine.run();
    stopReason = res.reason;
    engineEnd = res.now;
    if (res.reason.startsWith("limit:")) log.fact(res.now, "limit_exceeded", { limit: res.reason.slice(6), llm_calls: counters.llmCalls, cost_usd: counters.costUsd });
    for (const s of plan?.untaken() ?? []) log.fact(res.now, "checkpoint_missed", { id: s.id, reason: "Run が終わるまでに条件に当たらなかった" });
    log.fact(res.now, "run_finished", { reason: res.reason });

    // ---- 証跡を取り出す（片付ける前に） ----
    await collectEvidence(infra, rpc0, outDir, baseline, wsIds[0]);
  } catch (e) {
    log.fact(engineEnd, "run_error", { message: String((e as Error).stack ?? e).slice(0, 1500) });
    throw e;
  } finally {
    relay?.stop();
    if (infraOk) {
      try {
        const pl = await infra.logs(infra.pleiadId, 400);
        fs.writeFileSync(path.join(outDir, "pleiad.log"), pl.replace(/token=[A-Za-z0-9._~-]+/g, "token=***"));
      } catch {}
    }
    if (!o.keep) {
      const t0 = Date.now();
      await infra.down(true).catch(() => {});
      downMs.v = Date.now() - t0;
    }
    if (llm instanceof ClaudeCliProvider) llm.dispose();
    if (aiLlm instanceof ClaudeCliProvider) aiLlm.dispose();
    const meta: RunMeta = {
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
      pleiad_commit: rw.resolved.pleiad.commit,
      pleiad_image: infra.pleiadImage,
      ai_stand_in: si ? { mode: si.mode, label: si.label, model: aiLlm ? si.model : null, ...ai } : null,
      infra: { ...infra.timings, teardown_ms: downMs.v },
      branch: branchInfo ? { ...branchInfo, restore: restoreInfo.value } : null,
      checkpoints: takenCheckpoints.map((m) => ({
        id: m.id,
        trigger: m.trigger,
        virtual_t: m.virtual_t,
        virtual_t_ms: m.virtual_t_ms,
        dir: `checkpoints/${m.id}`,
        sizes: m.sizes,
        timings: m.timings,
        mail_count: m.observed.mailpit.mail_count,
        fired_events: [...m.fired_events],
        pending_events: [...m.pending_events],
      })),
    };
    fs.writeFileSync(path.join(outDir, "run_meta.json"), JSON.stringify(meta, null, 2));
    try {
      writeAnalysis(outDir, log.facts, log.steps, meta);
    } catch (e) {
      console.error("analyze が失敗:", e);
    }
  }

  const metrics = JSON.parse(fs.readFileSync(path.join(outDir, "metrics.json"), "utf8"));
  return {
    run_id: runId,
    trial: o.trial ?? null,
    stop_reason: stopReason,
    out_dir: outDir,
    steps: metrics.steps.total,
    llm_calls: metrics.llm.calls,
    cost_usd: metrics.llm.cost_usd,
    wall_ms: metrics.wall.total_ms,
    llm_share: metrics.wall.llm_share,
    browser_op_success_rate: metrics.browser_ops.success_rate,
    agent_blocked_rate: metrics.agent_blocked.rate,
  };
}

/** 共有フォルダーの新しいファイルの中身と、全メールの控えを Run のフォルダーに写す。 */
async function collectEvidence(infra: Infra, rpc0: ReturnType<Infra["rpc"]>, outDir: string, baseline: Set<string>, _ws: string): Promise<void> {
  try {
    const files = ((await rpc0.call("sys.files_list", { dir: "/mnt/shared" })).result?.files ?? []) as { path: string; size: number }[];
    const dir = path.join(outDir, "outputs");
    fs.mkdirSync(dir, { recursive: true });
    const listing: { path: string; size: number; new: boolean }[] = [];
    for (const f of files) {
      const isNew = !baseline.has(f.path);
      listing.push({ path: f.path, size: f.size, new: isNew });
      if (!isNew) continue;
      const r = await rpc0.call("fs.read", { path: f.path, max: 20000 });
      if (r.ok && r.result.text !== undefined) fs.writeFileSync(path.join(dir, path.basename(f.path)), r.result.text);
    }
    fs.writeFileSync(path.join(outDir, "shared_files.json"), JSON.stringify(listing, null, 2));
    const q = await rpc0.call("sys.mail_query", { limit: 200 });
    const mails: unknown[] = [];
    for (const m of (q.result?.messages ?? []) as { id: string }[]) {
      const r = await rpc0.call("mail.read", { id: m.id, max: 6000 });
      if (r.ok) mails.push(r.result);
    }
    fs.writeFileSync(path.join(outDir, "mails.json"), JSON.stringify(mails, null, 2));
  } catch (e) {
    console.error("証跡の取り出しに失敗:", e);
  }
  void infra;
}

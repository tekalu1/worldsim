// ディスクとコンテナで 1 回の試行を回す: World を解決し（または控えを読み）、実行環境と記録の置き場を組み立てて、core/run.ts に渡す。
// N 回の試行・並列は trials.ts。
import path from "node:path";
import {
  CheckpointPlan,
  loadCheckpoint,
  parseCheckpointState,
  planBranchEvents,
  runIdWithoutTrialSuffix,
  type CheckpointSpec,
  type LoadedCheckpoint,
} from "./checkpoint.ts";
import { withBudget, type CostBudget } from "./core/budget.ts";
import type { LlmProvider } from "./core/llm.ts";
import { runWorld } from "./core/run.ts";
import { parseClock, type Scenario, type World } from "./core/schema.ts";
import { MemoryEnvironment } from "./core/memory-env.ts";
import { DockerEnvironment } from "./infra/docker-env.ts";
import { gitResolveRef, Infra, toSlash } from "./infra/infra.ts";
import { actorTuning, createProvider, type ProviderOptions } from "./llm/index.ts";
import { needsContainers, resolveWorld, type ResolvedWorld } from "./load.ts";
import { fsStore } from "./store-fs.ts";

export { renderTemplate } from "./core/run.ts";

export interface RunOptions {
  world: World;
  baseDir: string;
  scenario: Scenario;
  outDir: string;
  /** compose の project 名などに使う id（省略は outDir の名前）。 */
  runId?: string;
  /** AI の口。省くと（claude も同じ）llm/index.ts の既定。 */
  llm?: "claude" | "api" | "cli" | "scripted";
  model?: string;
  profile?: "inherit" | "isolated";
  /** true なら終わっても down しない（画面を見に行くとき用）。 */
  keep?: boolean;
  maxLlmCalls?: number;
  maxWallMinutes?: number;
  maxCostUsd?: number;
  /** 並んだ試行で分け合う、まとまりの費用の上限。 */
  budget?: CostBudget;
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
  /** 解決済みの World（直した版を指して流し直すとき。省くと World から解決する）。 */
  resolved?: ResolvedWorld;
  /** 中止の合図。そこまでの記録を残し、世界を片付けて終わる（stop_reason = aborted）。 */
  signal?: AbortSignal;
}

export function makeProvider(
  o: Pick<RunOptions, "llm" | "model" | "profile" | "provider">,
  demo?: ProviderOptions["demo"],
): LlmProvider {
  return o.provider ?? createProvider({ kind: o.llm, model: o.model, profile: o.profile, demo, ...actorTuning() });
}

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
  llm_error_steps: number;
  actor_blocked_rate: number | null;
  /** 台本（scripted）の手のうち失敗したもの。台本は全部の手が通る前提なので、1 つでもあれば実走は失敗。 */
  script_failures?: string[];
}

/** コンテナの要らない世界の実行環境。共有フォルダーの初めのファイルを持つ。 */
function memoryEnvironment(rw: ResolvedWorld): MemoryEnvironment {
  const files = rw.resolved.shared_files.map((f) => {
    if (f.content === undefined) throw new Error(`コンテナなしの世界には文字のファイルだけを置けます: ${f.path}`);
    return [`/mnt/shared/${f.path}`, f.content];
  });
  return new MemoryEnvironment(rw.world, { files: Object.fromEntries(files) });
}

export async function runSimulation(o: RunOptions): Promise<TrialSummary> {
  const say = o.log ?? ((m: string) => console.error(m));
  const outDir = path.resolve(o.outDir);
  const runId = o.runId ?? path.basename(outDir);
  const scenario = o.scenario;
  const store = fsStore(outDir);

  // 分岐: 控えの世界（World の解決結果ごと）を初期状態にする。World を読み直さない（対象アプリの commit も元のまま）
  const cp: LoadedCheckpoint | null = o.from ? loadCheckpoint(o.from) : null;
  const rw: ResolvedWorld = cp ? (JSON.parse(cp.resolvedWorldJson) as ResolvedWorld) : (o.resolved ?? resolveWorld(o.world, o.baseDir, gitResolveRef));
  if (cp && cp.manifest.virtual_t_ms >= parseClock(scenario.stop.at)) throw new Error(`分岐の時刻 ${cp.manifest.virtual_t} が Scenario の終わり ${scenario.stop.at} 以降です`);
  const state = cp ? parseCheckpointState(cp) : null;
  const branchPlan = cp ? planBranchEvents(scenario, cp.manifest) : null;
  const cpDirRel = cp ? (path.relative(process.cwd(), cp.dir).startsWith("..") ? cp.dir : toSlash(path.relative(process.cwd(), cp.dir))) : null;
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

  const inMemory = !needsContainers(rw.world);
  if (inMemory && (cp || o.checkpoints?.length)) throw new Error("コンテナなしの世界では、Checkpoint と分岐はまだ使えません");
  const llm = withBudget(makeProvider(o, { scenario: scenario.name, actors: state?.actors }), o.budget);
  const containers = () => {
    const infra = new Infra(rw, runId, outDir, undefined, o.signal);
    const si = infra.standIn;
    // AI の代役の返事を作る口（relay）。Actor とは別の呼び出しとして数える
    const scripted = llm.name === "scripted" || Boolean(o.provider);
    const relayLlm = si && si.mode === "relay" && !scripted ? withBudget(createProvider({ kind: o.llm, model: si.model, profile: "isolated" }), o.budget) : null;
    return new DockerEnvironment({
      rw,
      infra,
      store,
      outDir,
      relayLlm,
      imagesReady: o.imagesReady,
      signal: o.signal,
      keep: o.keep,
      ...(o.checkpoints?.length ? { checkpoints: { plan: new CheckpointPlan(o.checkpoints), stopWhenDone: Boolean(o.checkpointStop) } } : {}),
      ...(cp && state && branchInfo ? { restore: { cp, state, branch: branchInfo } } : {}),
    });
  };
  const env = inMemory ? memoryEnvironment(rw) : containers();

  const r = await runWorld({
    world: rw.world,
    scenario,
    env,
    store,
    llm,
    budget: o.budget,
    runId,
    trial: o.trial,
    limits: {
      ...(o.maxLlmCalls ? { max_llm_calls: o.maxLlmCalls } : {}),
      ...(o.maxWallMinutes ? { max_wall_minutes: o.maxWallMinutes } : {}),
      ...(o.maxCostUsd ? { max_cost_usd: o.maxCostUsd } : {}),
    },
    worldRecord: rw,
    say,
    signal: o.signal,
    ...(cp && state && branchPlan
      ? {
          resume: {
            startMs: cp.manifest.virtual_t_ms,
            date: (JSON.parse(cp.scenarioJson) as Scenario).date,
            baselineFiles: state.baseline_files,
            firedEvents: cp.manifest.fired_events,
            timedEvents: branchPlan.timed,
            pendingEvents: branchPlan.pending,
            actors: state.actors,
            engineActors: cp.manifest.engine.actors,
            actorOrder: cp.manifest.engine.actor_order ?? [],
            heard: state.heard,
          },
        }
      : {}),
  });

  const m = r.metrics;
  const failures = llm.name === "scripted" ? r.facts.filter((f) => f.type === "action_result" && f.ok === false).map((f) => `${f.actor} の ${f.step} 手目 ${f.desc}（${f.error_code ?? "失敗"}）`) : [];
  return {
    run_id: runId,
    trial: o.trial ?? null,
    stop_reason: r.stop_reason,
    out_dir: outDir,
    steps: m.steps.total,
    llm_calls: m.llm.calls,
    cost_usd: m.llm.cost_usd,
    wall_ms: m.wall.total_ms,
    llm_share: m.wall.llm_share,
    browser_op_success_rate: m.browser_ops.success_rate,
    llm_error_steps: m.actor_blocked.by_reason.llm_error ?? 0,
    actor_blocked_rate: m.actor_blocked.rate,
    ...(failures.length ? { script_failures: failures } : {}),
  };
}

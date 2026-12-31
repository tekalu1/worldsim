// 「この課題が直ったか」を 1 回で確かめる: 直した版を指して、(1) 自動テストを走らせ、
// (2) 同じ世界・同じシナリオを流し直して評価し、(3) 直す前の run と比べて、この課題の判定を出す。
import fs from "node:fs";
import path from "node:path";
import { compareRuns } from "./compare.ts";
import { CostBudget } from "./core/budget.ts";
import { verifyVerdict, type Verdict } from "./core/handoff.ts";
import { requireJudged, type RunJudgement } from "./core/judge.ts";
import type { Scenario } from "./core/schema.ts";
import { appVersions, cliCommand, trialDir } from "./handoff.ts";
import { gitResolveRef, toSlash } from "./infra/infra.ts";
import { loadScenario, loadWorld, resolveWorld, type ResolvedWorld } from "./load.ts";
import { INITIAL_VERSION, type AppSpec } from "./parts/app.ts";
import type { RunOptions } from "./run.ts";
import { analyzeRun } from "./run-analysis.ts";
import { runSpecInFreshWorld, type SpecsReport } from "./specs.ts";
import { runTrials } from "./trials.ts";

export interface VerifyOptions {
  /** 包みのフォルダー <run>/handoff/<課題>。 */
  packageDir: string;
  /** サービスの id → 直した版（World の versions の名前・ソースのフォルダー・git の版）。 */
  apps?: Record<string, string>;
  /** サービスの id → 足す環境変数。 */
  env?: Record<string, Record<string, string>>;
  /** 直した World・Scenario（決まりや手順書の直し）。省くと、直す前に流したもの。 */
  world?: string;
  scenario?: string;
  runs?: number;
  testOnly?: boolean;
  llm?: RunOptions["llm"];
  /** 流し直しの 1 試行の費用の上限。 */
  maxCostUsd?: number;
  /** 流し直しと評価を合わせた費用の上限。 */
  maxRunCostUsd?: number;
  concurrency?: number;
  log?: (m: string) => void;
}

export interface VerifyResult {
  cluster: string;
  title: string;
  verdict: Verdict;
  reason: string;
  apps: { id: string; version: string }[];
  test: { status: "passed" | "failed" | "error"; error?: string } | null;
  rerun: { run: string; compare: string; before: { k: number; n: number }; after: { k: number; n: number } | null; status: string } | null;
  /** 直した版で新しく出た課題。 */
  new_frictions: string[];
  cost_usd: number;
}

const readJson = <T>(f: string): T => JSON.parse(fs.readFileSync(f, "utf8")) as T;

/** 解決済みの World に、直した版と環境変数を当てる。版は、World の versions の名前・ソースのフォルダー・git の版のどれか。 */
export function applyVersion(rw: ResolvedWorld, apps: Record<string, string>, env: Record<string, Record<string, string>>, resolveRef: (repo: string, ref: string) => string | null = gitResolveRef): ResolvedWorld {
  const out = structuredClone(rw);
  for (const id of new Set([...Object.keys(apps), ...Object.keys(env)])) {
    const app = out.resolved.apps[id];
    if (!app) throw new Error(`アプリ ${id} はこの世界に無い。指せるのは: ${Object.keys(out.resolved.apps).join(", ")}`);
    if (apps[id] !== undefined) pointVersion(out, id, app, apps[id], resolveRef);
    if (env[id]) {
      // 途中の版の入れ替えがあっても効くように、どの版の画面のコンテナにも足す
      for (const containers of [app.containers, ...Object.values(app.versions).map((x) => x.containers)]) {
        const web = containers[app.web.container];
        containers[app.web.container] = { ...web, environment: { ...web.environment, ...env[id] } };
      }
    }
  }
  return out;
}

function pointVersion(rw: ResolvedWorld, id: string, app: AppSpec, to: string, resolveRef: (repo: string, ref: string) => string | null): void {
  if (to === INITIAL_VERSION) return;
  const named = app.versions[to];
  if (named) {
    app.containers = named.containers;
    app.setup = [...app.setup, ...named.setup];
    return;
  }
  const from = app.containers[app.web.container].build;
  if (!from) throw new Error(`${id}: 取ってくるイメージのアプリは、World の services.${id}.versions に直した版を書いて、その名前を指す`);
  // 同じ作り方（同じ置き場・同じ版）のコンテナは、まとめて差し替える
  const same = [app.containers, ...Object.values(app.versions).map((x) => x.containers)].flatMap((x) => Object.values(x)).filter((c) => c.build?.context === from.context && c.build.ref === from.ref);
  const dir = path.resolve(to);
  if (!from.recipe && fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
    if (!fs.existsSync(path.resolve(dir, from.dockerfile))) throw new Error(`${id}: ${from.dockerfile} が無い: ${toSlash(dir)}`);
    for (const c of same) {
      c.build = { ...c.build!, context: dir, ref: undefined };
      c.volumes = c.volumes.map((m) => {
        const rel = m.type === "bind" ? path.relative(from.context, m.source) : null;
        return rel !== null && !rel.startsWith("..") && !path.isAbsolute(rel) ? { ...m, source: path.join(dir, rel) } : m;
      });
    }
    return;
  }
  const commit = resolveRef(from.context, to);
  if (!commit) throw new Error(`${id}: ${to} は、World の版の名前でも、フォルダーでも、git の版でもない（リポジトリ ${toSlash(from.context)}）`);
  for (const c of same) c.build = { ...c.build!, ref: commit };
  if (from.recipe === "pleiad") rw.resolved.pleiad = { ...rw.resolved.pleiad, ref: to, commit };
}

export async function verify(o: VerifyOptions): Promise<VerifyResult> {
  const say = o.log ?? ((m: string) => console.error(m));
  const pkg = path.resolve(o.packageDir);
  if (!fs.existsSync(path.join(pkg, "handoff.json"))) throw new Error(`包みが無い: ${toSlash(pkg)}（${cliCommand()} handoff <run> で作る）`);
  const runDir = path.dirname(path.dirname(pkg));
  const cid = path.basename(pkg);
  const j = readJson<RunJudgement>(path.join(runDir, "judge.json"));
  if (j) requireJudged(j);
  const cluster = j.clusters.find((c) => c.id === cid);
  if (!cluster) throw new Error(`${toSlash(runDir)} の judge.json につまずき ${cid} が無い（analyze し直したら handoff もし直す）`);
  const repTrial = trialDir(runDir, j.trials.find((t) => t.trial === cluster.trials[0])!.dir);
  const original = readJson<ResolvedWorld>(path.join(repTrial, "resolved_world.json"));
  let scenario = readJson<Scenario>(path.join(repTrial, "scenario.json"));
  let base = original;
  if (o.world) {
    const w = loadWorld(o.world);
    base = resolveWorld(w.world, w.baseDir, gitResolveRef);
  }
  const rw = applyVersion(base, o.apps ?? {}, o.env ?? {});
  if (o.scenario) scenario = loadScenario(o.scenario, rw.world);
  if (!o.world && !o.scenario && !Object.keys(o.apps ?? {}).length && !Object.keys(o.env ?? {}).length)
    say("[verify] 直した版の指定（--app・--env・--world・--scenario）が無いので、直す前と同じ版で確かめる");

  const result: VerifyResult = { cluster: cid, title: cluster.title, verdict: "言えない", reason: "", apps: appVersions(rw, o.env), test: null, rerun: null, new_frictions: [], cost_usd: 0 };
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(4, 14);
  const workDir = path.join(runDir, "handoff", `.verify-${cid}-${stamp}`);
  const save = () => {
    fs.writeFileSync(path.join(pkg, "verify.json"), JSON.stringify(result, null, 2) + "\n");
    return result;
  };

  const specs = fs.existsSync(path.join(runDir, "specs", "results.json")) ? readJson<SpecsReport>(path.join(runDir, "specs", "results.json")) : null;
  const spec = specs?.specs.find((s) => s.cluster === cid && s.status === "adopted");
  if (spec) {
    say(`[verify] 自動テストを直した版で走らせる（まっさらな世界）`);
    try {
      const pw = await runSpecInFreshWorld({
        rw,
        scenario,
        events: scenario.events.filter((e) => spec.events.includes(e.id)),
        specFile: path.join(runDir, spec.file),
        app: spec.app,
        runId: `${path.basename(runDir)}-verify-${cid}-${stamp}`,
        workDir,
        log: say,
      });
      result.test = pw.status === "passed" ? { status: "passed" } : { status: pw.status === "error" ? "error" : "failed", error: pw.error };
    } catch (e) {
      result.test = { status: "error", error: (e as Error).message };
    }
    say(`[verify] 自動テスト: ${result.test.status}`);
    if (result.test.status === "error") {
      result.reason = `自動テストを走らせられなかった: ${result.test.error?.slice(0, 500)}`;
      return save();
    }
  } else if (o.testOnly) throw new Error(`${cid} には自動テストが無い。--test-only を外して流し直しで確かめる`);
  const testStatus = result.test ? (result.test.status as "passed" | "failed") : null;

  // テストが落ちたら、費用のかかる流し直しはしない
  if (o.testOnly || testStatus === "failed") {
    Object.assign(result, verifyVerdict({ test: testStatus }));
    return save();
  }

  const newRun = path.join(path.dirname(runDir), `${path.basename(runDir)}-verify-${cid}-${stamp}`);
  const runs = o.runs ?? j.n;
  say(`[verify] 同じ世界・シナリオを直した版で ${runs} 回流し直す → ${toSlash(newRun)}`);
  const summary = await runTrials({ world: rw.world, baseDir: runDir, scenario, outDir: newRun, resolved: rw, runs, concurrency: o.concurrency, llm: o.llm, ...(o.maxCostUsd ? { maxCostUsd: o.maxCostUsd } : {}), ...(o.maxRunCostUsd ? { budget: new CostBudget(o.maxRunCostUsd) } : {}), log: say });
  result.cost_usd = summary.totals.cost_usd + summary.totals.ai_stand_in_cost_usd;
  if (!summary.trials.some((t) => t.status === "ok")) {
    result.reason = `流し直しの試行が全部失敗した: ${summary.trials[0]?.error?.slice(0, 500) ?? ""}`;
    return save();
  }
  let cmp;
  try {
    await analyzeRun(newRun, { specs: "none", log: say });
    cmp = await compareRuns(runDir, newRun, { target: cid });
  } catch (e) {
    result.reason = `判定または比較に失敗: ${(e as Error).message}`;
    return save();
  }
  result.cost_usd += readJson<RunJudgement>(path.join(newRun, "judge.json")).llm.cost_usd + cmp.match.cost_usd + (cmp.recheck?.cost_usd ?? 0);
  const d = cmp.frictions.find((f) => f.a && (f.a.id === cid || f.a_members?.includes(cid))) ?? null;
  const counts = d?.counts;
  const scene = d?.scene_gone ?? d?.scene_new;
  result.rerun = {
    run: toSlash(newRun), compare: toSlash(cmp.out_dir),
    before: counts ? { k: counts.a.k, n: scene?.a ?? counts.a.reached } : { k: cluster.k, n: cluster.n },
    after: counts ? { k: counts.b.k, n: scene?.b ?? counts.b.reached } : null,
    status: d?.status ?? "not_found",
  };
  result.new_frictions = cmp.frictions.flatMap((f) => (f.status === "new" || f.status === "scene_new") && f.counts
    ? [`${(f.b ?? f.a)!.title}（${f.scene_new?.b ?? f.counts.b.reached} 回中 ${f.counts.b.k} 回）${f.scene_new?.note ?? ""}`] : []);
  Object.assign(result, verifyVerdict({ test: testStatus, diff: d }));
  result.cost_usd = Math.round(result.cost_usd * 1e4) / 1e4;
  return save();
}

export function renderVerify(r: VerifyResult, packageDir: string): string {
  const L = [`## つまずき ${r.cluster}: ${r.title}`, "", `判定: **${r.verdict}** — ${r.reason}`, ""];
  if (r.test) L.push(`- 自動テスト: ${r.test.status}${r.test.error ? `\n\n\`\`\`\n${r.test.error.slice(0, 1500)}\n\`\`\`` : ""}`);
  if (r.rerun) {
    L.push(`- 流し直し${r.rerun.status === "scene_gone" || r.rerun.status === "scene_new" ? "（不明を除き、未到達を含む）" : ""}: 直す前 ${r.rerun.before.n} 回中 ${r.rerun.before.k} 回 → 直した版 ${r.rerun.after ? `${r.rerun.after.n} 回中 ${r.rerun.after.k} 回` : "不明"}`);
    L.push(`- 流し直しの記録: ${r.rerun.run}（何が起きたかは digest.md）`);
    L.push(`- 比較: ${r.rerun.compare}`);
  }
  if (r.new_frictions.length) L.push("", "直した版で新しく出たつまずき:", ...r.new_frictions.map((t) => `- ${t}`));
  if (r.cost_usd) L.push("", `AI の費用: $${r.cost_usd}`);
  if (r.verdict === "テストは通った") L.push("", `次: 流し直しで確かめる（--test-only を外して、同じコマンドを打つ。AI の費用がかかる）`);
  else if (r.rerun?.status === "scene_new") L.push("", "次に、流し直しの digest.md で、前は来なかった場面に進んだ理由を確かめてください。");
  else if (r.rerun?.status === "scene_gone") L.push("", "次に、流し直しの digest.md で、問題の場面を通らずに仕事を終えたか確認してください。");
  else if (r.verdict !== "直った") L.push("", `次: ${toSlash(packageDir)}/handoff.md の「起きたこと」と上の結果を見て直し、同じコマンドをもう一度打つ`);
  return L.join("\n") + "\n";
}

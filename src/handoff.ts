// run フォルダーから、課題ごとの受け渡しの包み <run>/handoff/<課題>/ を作る。
// 中身の組み立ては core/handoff.ts。ここはディスクの読み書きと、次に打つコマンドの組み立てを持つ。
import fs from "node:fs";
import path from "node:path";
import { buildHandoff, renderHandoff, type Handoff, type HandoffCommand, type HandoffTest, type HandoffTrial } from "./core/handoff.ts";
import { requireJudged, type RunJudgement } from "./core/judge.ts";
import type { ActorStepRecord, FactBase } from "./core/records.ts";
import type { Scenario } from "./core/schema.ts";
import { findRoot, toSlash } from "./infra/infra.ts";
import type { ResolvedWorld } from "./load.ts";
import type { AppSpec } from "./parts/app.ts";
import type { SpecsReport } from "./specs.ts";

const readJson = <T>(f: string): T | null => (fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as T) : null);
const readJsonl = <T>(f: string): T[] => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : []);

/** 判定の記録にある試行のフォルダー（判定したときの作業場所からの相対パス）を、run フォルダーから解く。 */
export function trialDir(runDir: string, recorded: string): string {
  if (fs.existsSync(path.join(runDir, "facts.jsonl"))) return runDir;
  return path.join(runDir, recorded.replace(/\\/g, "/").split("/").pop()!);
}

/** この WorldSim のコマンドの打ち方（どの場所からでも打てる形）。 */
export const cliCommand = () => `node "${toSlash(path.join(findRoot(), "dist", "src", "cli.js"))}"`;

export interface PackageRef {
  id: string;
  title: string;
  kind: Handoff["kind"];
  k: number;
  n: number;
  test: boolean;
  dir: string;
}

function loadTrials(runDir: string, j: RunJudgement, trialNos: number[]): (HandoffTrial & { rw: ResolvedWorld; abs: string })[] {
  return j.trials
    .filter((t) => t.trial !== null && trialNos.includes(t.trial))
    .map((t) => {
      const abs = trialDir(runDir, t.dir);
      const rw = readJson<ResolvedWorld>(path.join(abs, "resolved_world.json"));
      const scenario = readJson<Scenario>(path.join(abs, "scenario.json"));
      if (!rw || !scenario) throw new Error(`${abs} に resolved_world.json・scenario.json が無い`);
      const m = readJson<{ goals?: { name: string; reached: boolean }[]; outcome?: { completed: boolean } }>(path.join(abs, "metrics.json"));
      return {
        trial: t.trial!,
        dir: toSlash(path.relative(runDir, abs)),
        abs,
        rw,
        world: rw.world,
        scenario,
        facts: readJsonl<FactBase>(path.join(abs, "facts.jsonl")),
        steps: readJsonl<ActorStepRecord>(path.join(abs, "actors.jsonl")),
        goals: (m?.goals ?? []).map((g) => ({ name: g.name, reached: g.reached })),
        completed: m?.outcome?.completed ?? null,
      };
    });
}

/** ソースのフォルダーから作るアプリなら、そのフォルダー（直すのはここ）。 */
function sourceDir(app: AppSpec): string | null {
  const b = app.containers[app.web.container]?.build;
  return b && !b.ref && !b.recipe ? toSlash(b.context) : null;
}

/** 流した版の指し方。env は、確かめ直しで足した環境変数。 */
export function appVersions(rw: ResolvedWorld, env: Record<string, Record<string, string>> = {}): { id: string; version: string }[] {
  return Object.entries(rw.resolved.apps).map(([id, app]) => {
    const c = app.containers[app.web.container];
    const b = c.build;
    const version = !b ? `イメージ ${c.image}` : b.ref ? `git ${b.ref.slice(0, 12)}（リポジトリ ${toSlash(b.context)}）` : `ソース ${toSlash(b.context)}`;
    const added = Object.entries(env[id] ?? {}).map(([k, v]) => `${k}=${v}`);
    return { id, version: added.length ? `${version}（環境変数 ${added.join(" ")}）` : version };
  });
}

function testOf(runDir: string, specs: SpecsReport | null, id: string): { test: HandoffTest | null; source?: string; noTest?: string } {
  if (!specs) return { test: null, noTest: `作っていない。${cliCommand()} analyze "${toSlash(runDir)}" --specs run で作れる` };
  const s = specs.specs.find((x) => x.cluster === id);
  if (s?.status === "adopted") {
    const source = path.join(runDir, "specs", `${id}.spec.ts`);
    if (fs.existsSync(source)) return { test: { file: `${id}.spec.ts`, run: `APP_URL=<${s.app} の入口の URL> npx playwright test ${id}.spec.ts`, app: s.app, expected: s.expected, setup: s.setup }, source };
  }
  const why = s ? (s.status === "written" ? "書いただけで、直す前の版で確かめていない" : (s.reason ?? s.error ?? s.status)) : specs.skipped_clusters.find((x) => x.cluster === id)?.reason;
  return { test: null, noTest: why ? why.split("\n")[0].slice(0, 200) : undefined };
}

function commandsFor(pkgDir: string, h: { kind: Handoff["kind"]; runs: number; app: string | null; hasTest: boolean; source: string | null }): HandoffCommand[] {
  const cli = cliCommand();
  const pkg = `"${toSlash(pkgDir)}"`;
  // ソースのフォルダーで指すアプリは、流した版のフォルダーを入れておく（その場で直せば、そのまま打てる）
  const appArg = `--app ${h.app ?? "<アプリの id>"}=${h.source ? `"${h.source}"` : "<直した版: git の版か World の versions の名前>"}`;
  // 費用の上限: 1 試行と、流し直し + 評価の合計
  const full = `--runs ${h.runs} --max-cost-usd 0.5 --max-run-cost-usd 3`;
  if (h.kind === "work") {
    return [
      { label: "この包みを読み、決まり・手順書・役割（World / Scenario の YAML）か、アプリを直す。流した世界は run の resolved_world.json にある", command: "" },
      { label: "直ったかを確かめる（直した World か Scenario で流し直して比べる。AI の費用がかかる）", command: `${cli} verify ${pkg} --world <直した World の YAML> --scenario <直した Scenario の YAML> ${full}` },
    ];
  }
  return [
    { label: h.source ? `この包みを読み、アプリのソースを直す: ${h.source}（別の写しで直したら、下の --app のフォルダーを差し替える）` : "この包みを読み、アプリを直して commit する（流した版は下の「アプリの版」）", command: "" },
    ...(h.hasTest ? [{ label: "先に自動テストだけで確かめる（数分。AI の費用はかからない）", command: `${cli} verify ${pkg} ${appArg} --test-only` }] : []),
    { label: "直ったかを確かめる（自動テストと、同じシナリオの流し直しと比較。AI の費用がかかる）。終了コード 0 なら直った。10〜30 分かかるので、実行時間に上限のある道具では裏で流して終わりを待つ（結果はこの包みの verify.json にも書かれる）", command: `${cli} verify ${pkg} ${appArg} ${full}` },
  ];
}

/** 課題（模擬の都合で起きたものを除く）ごとの包みを作り、handoff/index.md に並べる。 */
export function writeHandoffs(runDirIn: string, opts: { log?: (m: string) => void } = {}): { out_dir: string; packages: PackageRef[]; index: string } {
  const say = opts.log ?? (() => {});
  const runDir = path.resolve(runDirIn);
  // 名前は架空にしてあるが、書いてある仕事の中身からどこの職場かが分かりうる
  if (fs.existsSync(path.join(runDir, "intake.json"))) throw new Error(`${runDir} は資料から作った職場の Run なので、まだ人に渡さない（伏せ方の確かめがまだ無い）`);
  const j = readJson<RunJudgement>(path.join(runDir, "judge.json"));
  if (j) requireJudged(j);
  if (!j?.clusters) throw new Error(`${runDir} に judge.json が無い。先に analyze する`);
  const specs = readJson<SpecsReport>(path.join(runDir, "specs", "results.json"));
  const outDir = path.join(runDir, "handoff");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const runId = path.basename(runDir);
  const packages: PackageRef[] = [];
  for (const cluster of j.clusters) {
    if (cluster.cause === "simulation_artifact") continue;
    const trials = loadTrials(runDir, j, cluster.trials);
    if (!trials.length) continue;
    const { rw } = trials[0];
    const dir = path.join(outDir, cluster.id);
    fs.mkdirSync(path.join(dir, "screenshots"), { recursive: true });
    const { test, source, noTest } = testOf(runDir, specs, cluster.id);
    if (test && source) fs.copyFileSync(source, path.join(dir, test.file));
    const kind = cluster.cause === "work_process" ? "work" : "app";
    // 直すアプリ: テストが開くアプリ。無ければ、ソースのフォルダーから作るアプリが 1 つならそれ
    const sources = Object.keys(rw.resolved.apps).filter((id) => sourceDir(rw.resolved.apps[id]));
    const app = test?.app ?? (sources.length === 1 ? sources[0] : null);
    const src = app && rw.resolved.apps[app] ? sourceDir(rw.resolved.apps[app]) : null;
    const h = buildHandoff({
      runId,
      judgement: j,
      cluster,
      trials,
      apps: appVersions(rw),
      test,
      noTest,
      commands: commandsFor(dir, { kind, runs: j.n, app, hasTest: Boolean(test), source: src }),
    });
    h.records.screenshots = h.records.screenshots.filter((s) => {
      const from = path.join(trials.find((t) => t.trial === s.trial)!.abs, s.source);
      if (!fs.existsSync(from)) return false;
      fs.copyFileSync(from, path.join(dir, s.file));
      return true;
    });
    fs.writeFileSync(path.join(dir, "handoff.json"), JSON.stringify(h, null, 2) + "\n");
    fs.writeFileSync(path.join(dir, "handoff.md"), renderHandoff(h));
    packages.push({ id: cluster.id, title: cluster.title, kind: h.kind, k: cluster.k, n: cluster.n, test: Boolean(test), dir: toSlash(dir) });
    say(`[handoff] ${cluster.id} → ${toSlash(dir)}/handoff.md`);
  }
  const index = [
    `# 受け渡しの包み — ${runId}（${j.n} 試行）`,
    "",
    ...(packages.length
      ? packages.map((p) => `- [${p.id}: ${p.title.replace(/\s+/g, " ")}](${p.id}/handoff.md) — ${p.n} 回中 ${p.k} 回・${p.kind === "app" ? "アプリ" : "人と仕事の流れ"}・自動テスト${p.test ? "あり" : "なし"}`)
      : ["渡すつまずきはありません。"]),
    "",
  ].join("\n");
  fs.writeFileSync(path.join(outDir, "index.md"), index);
  return { out_dir: toSlash(outDir), packages, index };
}

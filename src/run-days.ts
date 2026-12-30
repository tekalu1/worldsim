// いくつかの 1 日を動かし、続けて課題を探す。コマンド（run・intake）も Studio も、ここを通る。
import fs from "node:fs";
import path from "node:path";
import type { PaperReport } from "./core/intake.ts";
import type { Scenario, World } from "./core/schema.ts";
import { analyzeRun, type AnalyzeRunOptions, type RunAnalysis } from "./run-analysis.ts";
import { track, type TrialMark } from "./run-progress.ts";
import { runTrials, type RunsSummary, type TrialsOptions } from "./trials.ts";

export interface RunDaysOptions extends Omit<TrialsOptions, "onTrial" | "onStart"> {
  /** 資料から作った職場なら、課題の一覧に渡す物。 */
  paper?: PaperReport | null;
  /** Run の後に、続けて課題を探す。人が止めたときと、全部の試行が失敗したときは探さない。 */
  analyze?: boolean;
}

/** 動かす。課題を探すまで進めば analysis が付く。止めたときは signal が中止になっている。 */
export async function runDays({ paper, analyze, ...o }: RunDaysOptions): Promise<{ summary: RunsSummary; analysis?: RunAnalysis }> {
  let before = 0;
  const trials: TrialMark[] = [], keep = () => paper && fs.writeFileSync(path.join(o.outDir, "intake.json"), JSON.stringify(paper, null, 2));
  const progress = track(o.outDir, { stage: "run", ...(paper ? { intake: paper.name } : {}), ...(analyze ? { analyze } : {}), ...(o.days ? { days: o.days } : {}), n: o.runs, before: 0, trials });
  try {
    if (!fs.existsSync(path.join(o.outDir, "summary.json"))) keep(); // 動いている間も、どの職場の Run かが分かるように
    const summary = await runTrials({
      ...o,
      onStart: (s) => {
        before = s.before;
        progress.step(s);
      },
      onTrial: (t) => {
        const i = trials.findIndex((x) => x.trial === t.trial);
        if (i < 0) trials.push(t);
        else trials[i] = t;
        progress.step({ trials });
      },
    });
    const mine = summary.trials.filter((t) => t.trial! > before), ok = mine.filter((t) => t.status === "ok").length;
    if (summary.stopped) return progress.end("stopped"), { summary };
    if (o.append) keep();
    if (!analyze || !ok) return progress.end(ok && (analyze || ok === mine.length) ? "ok" : "error"), { summary };
    progress.step({ stage: "analyze", started: Date.now() });
    const analysis = await analyzeRun(o.outDir, { specs: "none", maxRunCostUsd: o.budget?.limitUsd, signal: o.signal, onProgress: (steps) => progress.step({ steps }), log: o.log });
    progress.end("ok");
    return { summary, analysis };
  } catch (e) {
    progress.end(o.signal?.aborted ? "stopped" : "error");
    throw e;
  }
}

/** もうある Run の課題を探す。 */
export async function analyzeAgain(runDir: string, o: AnalyzeRunOptions): Promise<RunAnalysis> {
  const progress = track(runDir, { stage: "analyze" });
  try {
    const a = await analyzeRun(runDir, { ...o, onProgress: (steps) => progress.step({ steps }) });
    progress.end("ok");
    return a;
  } catch (e) {
    progress.end(o.signal?.aborted ? "stopped" : "error");
    throw e;
  }
}

const readObject = <T>(file: string): T | null => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as T) : null);

/** その Run に、今の職場の 1 日を足してよいか。直した後の職場や、途中で止めた Run の記録とは混ぜない。 */
export function sameWorkplace(runDir: string, world: World, days: Scenario[]): boolean {
  if (readObject<{ stopped?: true }>(path.join(runDir, "summary.json"))?.stopped !== undefined) return false;
  const ran = fs.readdirSync(runDir).filter((d) => /^trial-\d+$/.test(d)).map((d) => path.join(runDir, d));
  const content = (s: Scenario) => JSON.stringify([s.name, s.start, s.stop, s.events]);
  return ran.length > 0 && ran.every((dir) => {
    const s = readObject<Scenario>(path.join(dir, "scenario.json")), was = readObject<{ world: World }>(path.join(dir, "resolved_world.json"))?.world;
    return !s || days.some((d) => content(d) === content(s)) && Boolean(was?.actors.every((a) => world.actors.find((p) => p.id === a.id)?.goal === a.goal));
  });
}

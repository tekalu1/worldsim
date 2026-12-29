// 2 つの simulate の結果を比べる。結果の files だけを読むので、保存しておいた結果どうしでも比べられる。
// 数え方と判定は CLI の compare と同じ（core/compare.ts）。結果の files をメモリの置き場に戻して、そのまま渡す。
import { compareStores, type IssueRow } from "../core/compare.ts";
import { analyzeStore } from "../core/analyze.ts";
import { trialStores } from "../core/judge.ts";
import { aggregate } from "../core/run-analysis.ts";
import { MemoryStore, writeJson } from "../core/store.ts";
import type { Model } from "./models.ts";
import { embedParts, providerFor } from "./simulate.ts";
import type { Comparison, SimulationResult } from "./types.ts";

export interface CompareOptions {
  /** 課題を見直す AI。省くと見直さず、課題はどれも「まだ分からない」になる（目標は比べる）。 */
  model?: Model;
  signal?: AbortSignal;
}

type Compared = Pick<SimulationResult, "goals" | "judge" | "files">;

const STATUS = { scene_new: "scene_new", scene_gone: "scene_gone", resolved: "resolved", reduced: "reduced", unclear: "unclear", increased: "increased", new: "new", unchecked: "unclear" } as const;

/** 結果の files を置き場に戻す。課題の調べがそろっていなければ、課題が無いものとして analysis.json を作り直す。 */
function storeOf(label: string, r: Compared, judged: boolean): MemoryStore {
  const store = new MemoryStore(label);
  for (const f of r.files) store.write(f.path, f.content);
  if (!judged) writeJson(store, "analysis.json", { aggregate: aggregate(label, trialStores(store).map((t) => analyzeStore(t)), null, null), clusters: [], specs: null });
  return store;
}

const share = (f: IssueRow, side: "a" | "b") => {
  const c = f.counts?.[side];
  if (!c) return { rate: f[side]?.rate ?? null, count: null };
  return { rate: c.reached ? Math.round((c.k / c.reached) * 1000) / 1000 : null, count: { happened: c.k, reached: c.reached } };
};

export async function compare(before: Compared, after: Compared, o: CompareOptions = {}): Promise<Comparison> {
  const issuesCompared = [before, after].every((r) => r.judge.status === "done" && r.files.some((f) => f.path === "analysis.json"));
  const a = storeOf("before", before, issuesCompared);
  const b = storeOf("after", after, issuesCompared);
  const { model } = o;
  const signal = o.signal ?? new AbortController().signal;
  const res = await compareStores(a, b, {
    llm: () => (model ? providerFor(model, "compare", 0, signal) : null),
    model: model?.name ?? "",
    match: model ? "llm" : "cause",
    parts: embedParts(),
    out: () => new MemoryStore("compare"),
    burden: false,
  });
  const rateOf = (r: Compared, name: string) => r.goals.find((g) => g.name === name)?.rate ?? null;
  return {
    goals: res.goals.map((g) => {
      const x = rateOf(before, g.name);
      const y = rateOf(after, g.name);
      const change = x === null || y === null ? null : Math.round((y - x) * 1000) / 1000;
      return { name: g.name, before: x, after: y, change, verdict: g.verdict, ...(g.more_runs !== undefined ? { moreRuns: g.more_runs } : {}) };
    }),
    issuesCompared,
    issues: res.frictions.map((f) => {
      const c = (f.b ?? f.a)!;
      const [x, y] = [share(f, "a"), share(f, "b")];
      return {
        status: STATUS[f.status],
        ...(f.scene_new ? { sceneNew: { beforeKnown: f.scene_new.a, afterKnown: f.scene_new.b, p: f.scene_new.p, note: f.scene_new.note } } : {}),
        ...(f.scene_gone ? { sceneGone: { beforeKnown: f.scene_gone.a, afterKnown: f.scene_gone.b, p: f.scene_gone.p, note: f.scene_gone.note } } : {}),
        title: c.title,
        cause: c.cause,
        severity: c.severity,
        beforeRate: x.rate,
        afterRate: y.rate,
        before: x.count,
        after: y.count,
        ...(f.more_runs !== undefined ? { moreRuns: f.more_runs } : {}),
      };
    }),
    costUsd: res.match.cost_usd + (res.recheck?.cost_usd ?? 0),
  };
}

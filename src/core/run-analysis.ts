// Run（N 試行）の分析: 試行ごとの分析 → 評価役 → 再現の手順（渡されれば）→ 数の集計。置き場の口だけで読み書きする。
import { analyzeStore, cutText, type Cut, type Metrics } from "./analyze.ts";
import { burdenLines, summarizeBurden, type BurdenSummary } from "./burden.ts";
import type { DoubtReport } from "./doubts.ts";
import { incomplete, judgeRun, scenarioOf, trialStores, type Cluster, type JudgeOptions, type RunJudgement } from "./judge.ts";
import { CAUSE_TEXT, causeText, type CountUnit, ISSUE_KIND_TEXT, lackText, occurrenceText, WORK_KIND_TEXT } from "./human.ts";
import { readTrial, type TrialRecord } from "./issue-finds.ts";
import type { PaperReport } from "./intake.ts";
import { buildIssues, sizeText, type Issue, type IssueView, type Lack, SEEN_TEXT } from "./issues.ts";
import type { LlmProvider } from "./llm.ts";
import { personOf, withNames, type Named } from "./names.ts";
import type { RuleText } from "./rules-text.ts";
import { formatClock } from "./schema.ts";
import { readJson, writeJson, type RecordStore } from "./store.ts";

export interface RunAggregate {
  run_id: string;
  world: string;
  scenario: string;
  n: number;
  completed: number;
  completion_rate: number;
  /** 終わりの条件を満たした試行の完了時間（仮想の分）の中央値。満たさなかった試行は入れない（completion_rate と並べて読む）。 */
  completion_min_median: number | null;
  completion_min: (number | null)[];
  /** HTTP / JS のエラーの数 ÷ ブラウザー操作の数（全試行の合計で割る）。 */
  app_error_rate: number | null;
  app_errors: number;
  browser_ops: number;
  outside_target_rate: number | null;
  retries_total: number;
  retries_per_trial: number[];
  actor_blocked_rate: number | null;
  /** 目標ごとの、達した試行の割合。終わりの条件を満たした割合（completion_rate）とは別。 */
  goals: { name: string; reached: number; n: number; rate: number; /** 達していない回のうち、途中で止まっていて、しなかったとは言えない回。 */ cut?: number }[];
  /** 予定した所まで動かなかった試行。無ければ、全部が最後まで動いた。 */
  cuts?: (Cut & { trial: number; at: string; stop_reason: string })[];
  notes_total: number;
  reread_ratio: number | null;
  /** メール・ファイルを A,B,A,B… と往復して読み直したループの数・その中の読み直しの数（全試行の合計）。 */
  alternation_loops: number;
  alternation_reads: number;
  cost: { actor_usd: number; ai_stand_in_usd: number; judge_usd: number; spec_usd: number; /** 決まりの迷いを調べた分。 */ doubts_usd?: number; total_usd: number; per_trial_usd: number[] };
  tokens: { actor_input: number; actor_output: number; actor_cache_creation: number; actor_cache_read: number };
  llm_calls: { actor: number; ai_stand_in: number; judge: number; spec: number };
}

/** 自動テストを作る段の結果。作り方は中核の外が持つ（対象のアプリと道具による）。status は adopted / rejected / written / error。 */
export interface SpecsSummary {
  convention: string;
  min_k: number;
  specs: { cluster: string; title: string; file: string; status: string; reason?: string; attempts: unknown[]; error?: string }[];
  skipped_clusters: { cluster: string; title: string; reason: string }[];
  llm?: { calls: number; cost_usd: number };
}

export interface RunAnalysis<S extends SpecsSummary | Omit<SpecsSummary, "llm"> = Omit<SpecsSummary, "llm">> {
  aggregate: RunAggregate;
  clusters: Cluster[];
  /** 手間と疲れ（課題とは別の種類。原因の分類には入れない）。人の時間が記録に無ければ無い。 */
  burden?: BurdenSummary;
  /** 画面と書き出しに出す課題・決まりの迷い・人ごとの 1 日。 */
  issues?: IssueView;
  specs: S | null;
  /** この分析にかかった時間（ミリ秒）と、その中で判定した試行の数。 */
  wall_ms?: number;
  judged?: number;
}

const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : round((s[m - 1] + s[m]) / 2, 2);
}

export function aggregate(runId: string, ms: Metrics[], j: RunJudgement | null, sp: SpecsSummary | null, doubtsUsd = 0): RunAggregate {
  const ops = ms.reduce((a, m) => a + m.browser_ops.total, 0);
  const errs = ms.reduce((a, m) => a + m.rates.app_errors, 0);
  const out = ms.reduce((a, m) => a + m.app_signals.outside_target, 0);
  const steps = ms.reduce((a, m) => a + m.steps.total, 0);
  const blocked = ms.reduce((a, m) => a + m.actor_blocked.count, 0);
  const done = ms.filter((m) => m.outcome.completed && m.outcome.completion_min !== null);
  const rr = ms.reduce((a, m) => a + m.memory.rereads, 0);
  const reads = ms.reduce((a, m) => a + (m.steps.by_action.read_mail ?? 0) + (m.steps.by_action.read_file ?? 0), 0);
  const aiCost = ms.reduce((a, m) => a + Number((m.ai_stand_in as any)?.cost_usd ?? 0), 0);
  const actorCost = ms.reduce((a, m) => a + m.llm.cost_usd, 0);
  // m.llm.cost_usd は試行の合計（Actor + AI の代役）。Actor の分は AI の代役を引く
  const actorOnly = actorCost - aiCost;
  const cuts = ms.flatMap((m, i) => (m.cut ? [{ trial: m.trial ?? i + 1, at: m.virtual.end.slice(0, 5), stop_reason: m.stop_reason, ...m.cut }] : []));
  const judgeUsd = j?.llm.cost_usd ?? 0;
  const specUsd = sp?.llm?.cost_usd ?? 0;
  return {
    run_id: runId,
    world: ms[0]?.world ?? "",
    scenario: ms[0]?.scenario ?? "",
    n: ms.length,
    completed: done.length,
    completion_rate: ms.length ? round(done.length / ms.length) : 0,
    completion_min_median: median(done.map((m) => m.outcome.completion_min!)),
    completion_min: ms.map((m) => m.outcome.completion_min),
    app_error_rate: ops ? round(errs / ops) : null,
    app_errors: errs,
    browser_ops: ops,
    outside_target_rate: ops ? round(out / ops) : null,
    retries_total: ms.reduce((a, m) => a + m.rates.retries, 0),
    retries_per_trial: ms.map((m) => m.rates.retries),
    actor_blocked_rate: steps ? round(blocked / steps) : null,
    goals: [...new Set(ms.flatMap((m) => m.goals.map((g) => g.name)))].map((name) => {
      const had = ms.flatMap((m) => m.goals.filter((g) => g.name === name).slice(0, 1).map((g) => ({ ...g, cut: m.cut }))), reached = had.filter((g) => g.reached).length;
      const cut = had.filter((g) => !g.reached && g.cut).length;
      return { name, reached, n: had.length, rate: round(reached / had.length), ...(cut ? { cut } : {}) };
    }),
    ...(cuts.length ? { cuts } : {}),
    notes_total: ms.reduce((a, m) => a + m.memory.notes, 0),
    reread_ratio: reads ? round(rr / reads) : null,
    alternation_loops: ms.reduce((a, m) => a + (m.memory.alternation_loops ?? 0), 0),
    alternation_reads: ms.reduce((a, m) => a + (m.memory.alternation_reads ?? 0), 0),
    cost: {
      actor_usd: round(actorOnly, 5),
      ai_stand_in_usd: round(aiCost, 5),
      judge_usd: round(judgeUsd, 5),
      spec_usd: round(specUsd, 5),
      doubts_usd: round(doubtsUsd, 5),
      total_usd: round(actorCost + judgeUsd + specUsd + doubtsUsd, 5),
      per_trial_usd: ms.map((m) => m.llm.cost_usd),
    },
    tokens: {
      actor_input: ms.reduce((a, m) => a + m.llm.input_tokens, 0),
      actor_output: ms.reduce((a, m) => a + m.llm.output_tokens, 0),
      actor_cache_creation: ms.reduce((a, m) => a + m.llm.cache_creation_tokens, 0),
      actor_cache_read: ms.reduce((a, m) => a + m.llm.cache_read_tokens, 0),
    },
    llm_calls: {
      actor: ms.reduce((a, m) => a + m.llm.calls, 0),
      ai_stand_in: ms.reduce((a, m) => a + Number((m.ai_stand_in as any)?.calls ?? 0), 0),
      judge: j?.llm.calls ?? 0,
      spec: sp?.llm?.calls ?? 0,
    },
  };
}

export interface AnalyzeStoreOptions extends Omit<JudgeOptions, "outStore"> {
  /** judge.json があっても判定し直す。 */
  rejudge?: boolean;
  /** 評価役の AI（判定が要るときだけ呼ぶ）。 */
  judge: () => { llm: LlmProvider; model: string };
  /** 決まりの文書から迷う所を探す段。省くと、前に調べた doubts.json があれば使う。 */
  doubts?: () => Promise<DoubtReport<RuleText>>;
  /** 資料の困りごとと、見つけた課題を合わせる段（資料から作った職場の Run だけで、評価が終わった後に呼ぶ）。 */
  match?: (paper: PaperReport, issues: { id: string; title: string; note?: string }[]) => Promise<{ trouble: string; issue: string | null }[]>;
  /** 再現の手順を作る段。省くと作らない。 */
  specs?: (judgement: RunJudgement) => Promise<SpecsSummary | null>;
  /** 済んだ数と、全部の数: 試行ごとの判定・1 日ごとのまとめ・資料との照らし合わせ。 */
  onProgress?: (steps: { done: number; total: number }) => void;
  log?: (m: string) => void;
}

/** 止めた直後は、終わりきっていない AI の処理が一時フォルダーを使っていて、片付けられないことがある。 */
const quietly = (f: () => void) => {
  try {
    f();
  } catch {
    /* 次の片付けに任せる */
  }
};

/** Run を分析して analysis.json・digest.md を書く。 */
export async function analyzeRunStore(store: RecordStore, o: AnalyzeStoreOptions): Promise<RunAnalysis> {
  const t0 = Date.now(), trials = trialStores(store);
  if (!trials.length) throw new Error(`試行の記録が無い: ${store.label}`);
  const ms = trials.map((t) => analyzeStore(t));
  const matching = Boolean(o.match && readJson(store, "intake.json"));
  const steps = { done: 0, total: trials.length + new Set(trials.map(scenarioOf)).size + (matching ? 1 : 0) };
  const step = (n = 1) => {
    steps.done += n;
    o.onProgress?.({ ...steps });
  };
  step(0);
  const written = o.rejudge ? undefined : readJson<RunJudgement>(store, "judge.json");
  let judged = 0, j: RunJudgement;
  if (written && !incomplete(written, trials.length)) {
    j = written;
    step(steps.total - (matching ? 1 : 0));
  } else {
    const { llm, model } = o.judge();
    try {
      j = await judgeRun(store, { ...o, llm, model, onStep: (fresh) => {
        if (fresh) judged++;
        step();
      } });
    } catch (e) {
      if (o.signal?.aborted) quietly(() => llm.dispose?.());
      throw e;
    }
  }
  const sp = o.specs ? await o.specs(j) : null;
  const runId = store.label.split(/[\\/]/).filter(Boolean).pop() ?? store.label;
  const doubts = o.doubts ? await o.doubts() : readJson<DoubtReport<RuleText>>(store, "doubts.json");
  const records = trials.map(readTrial);
  // 資料の困りごとは、判定が全部終わったここで初めて読む
  let paper = readJson<PaperReport>(store, "intake.json");
  if (paper && o.match && (!paper.matches || j !== written)) {
    const { issues } = buildIssues(records, j, doubts);
    const matches = await o.match(paper, issues.map((i) => ({ id: i.id, title: i.title, note: i.note?.text })));
    // 番号は並べ直すと変わるので、題で覚える
    o.signal?.throwIfAborted();
    paper = { ...paper, matches: matches.map((m) => ({ ...m, issue: issues.find((i) => i.id === m.issue)?.title ?? null })) };
    writeJson(store, "intake.json", paper);
  }
  if (matching) step();
  o.signal?.throwIfAborted();
  const works = records.flatMap((r) => r.work ?? []);
  const ag = aggregate(runId, ms, j, sp, doubts?.llm.cost_usd);
  const out: RunAnalysis = { aggregate: ag, clusters: j.clusters, ...(works.length === records.length ? { burden: summarizeBurden(works) } : {}), issues: buildIssues(records, j, doubts, paper), specs: sp ? { convention: sp.convention, min_k: sp.min_k, specs: sp.specs, skipped_clusters: sp.skipped_clusters } : null, wall_ms: Date.now() - t0, judged };
  writeJson(store, "analysis.json", out);
  store.write("digest.md", renderRunDigest(store.label, out, j, peopleOf(records), paper, records.length > 1 && new Set(records.map((r) => r.scenario)).size === records.length));
  return out;
}

const pct = (x: number | null) => (x === null ? "-" : `${round(x * 100, 1)}%`);

const hhmm = (ms: number) => formatClock(ms).slice(0, 5);
const clip = (s: string) => (s.length > 80 ? `${s.slice(0, 80)}…` : s);
const testLabel = (status: string) => ({ adopted: "採用（直す前の版で失敗した）", rejected: "不採用", written: "書いただけ（走らせていない）", error: "作れなかった" })[status] ?? status;

/** 全部の回に出る人。 */
const peopleOf = (records: TrialRecord[]) => records.flatMap((r) => r.people).filter((p, i, all) => all.findIndex((x) => x.id === p.id) === i);

/** eachDay は、違う 1 日を 1 回ずつ動かした Run。全部の試行をまたぐ数を「日」で書く。 */
export function renderRunDigest(runLabel: string, a: RunAnalysis, j: RunJudgement, people: Named[] = [], paper?: PaperReport, eachDay = false): string {
  const unit: CountUnit = (total) => (eachDay && total === a.aggregate.n ? "日" : "回");
  const name = (id: string) => personOf(people, id)?.name ?? id;
  const text = (s: string) => withNames(people, s.replace(/\n/g, " "));
  const g = a.aggregate;
  const L: string[] = [];
  L.push(`# Friction Digest — ${g.run_id}（${g.n} 試行）`);
  L.push("");
  L.push(`- World: ${g.world} / Scenario: ${g.scenario}`);
  for (const c of g.cuts ?? []) L.push(`- **最後まで動いていない**（trial ${c.trial}）: ${cutText(c, name)}`);
  L.push(`- 完了: ${g.n} ${unit(g.n)}中 ${g.completed} ${unit(g.n)}（完了時間の中央値 ${g.completion_min_median ?? "-"} 分。各試行: ${g.completion_min.map((x) => x ?? "未完").join(", ")}）`);
  L.push(`- HTTP/JS エラー率: ${pct(g.app_error_rate)}（${g.app_errors}/${g.browser_ops}）/ 対象外への逸脱率: ${pct(g.outside_target_rate)} / やり直し: ${g.retries_total}（${g.retries_per_trial.join(", ")}）/ actor_blocked: ${pct(g.actor_blocked_rate)}`);
  if (g.goals.length) L.push(`- 目標に達した試行: ${g.goals.map((x) => `${x.name} ${x.n} 回中 ${x.reached} 回${x.cut ? `（${x.cut} 回は途中で止まり、分からない）` : ""}`).join(" / ")}`);
  L.push(`- 読み直し: ${pct(g.reread_ratio)}（読む手のうち、読んだことのあるものをもう一度読んだ割合）/ 往復して読み直したループ: ${g.alternation_loops}（その中の読み直し ${g.alternation_reads}）`);
  L.push(`- 費用: 計 $${g.cost.total_usd}（Actor $${g.cost.actor_usd} / AI の代役 $${g.cost.ai_stand_in_usd} / Judge $${g.cost.judge_usd} / spec $${g.cost.spec_usd}${g.cost.doubts_usd ? ` / 決まりの迷い $${g.cost.doubts_usd}` : ""}）`);
  L.push(`- Judge: ${j.model}。根拠（facts の id）を確かめられなかった判定は採っていない（${j.trials.reduce((s, t) => s + t.rejected.length, 0)} 件）。`);
  L.push("");
  L.push("> 対象アプリの AI は代役のことがあります（World の ai_stand_in）。AI の返事の中身は実物の AI ではなく、表示と返事の出どころだけを差し替えています。");
  L.push("");
  const kindOf = (c: Cluster) => {
    const kind = c.members.map((m) => j.trials.find((t) => t.trial === m.trial)?.findings[m.index]?.work_process_kind).find(Boolean);
    return kind ? `: ${WORK_KIND_TEXT[kind] ?? kind}` : "";
  };
  const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
  /** 評価役が書いた、起きたことと根拠。 */
  const judged = (c: Cluster) => {
    for (const m of c.members) {
      const t = j.trials.find((x) => x.trial === m.trial);
      const f = t?.findings[m.index];
      if (!t || !f) continue;
      const rel = (t.dir.startsWith(runLabel) ? t.dir.slice(runLabel.length).replace(/^[\\/]/, "") : t.dir).replace(/\\/g, "/");
      L.push(`- **trial ${m.trial}**（${f.actor ? name(f.actor) : "-"}・${f.evidence.time ?? ""}・手 ${f.steps.join(", ") || "-"}）: ${text(f.observed)}`);
      if (f.simulation === "possible") L.push("  - **模擬の作りが原因かもしれない。実物で確かめる。**");
      if (f.actor_view) L.push(`  - 本人の受け取り方（主観）: ${text(f.actor_view)}`);
      if (f.effect === "screen_only") L.push("  - 画面の食い違い（この回では誰も止まらなかった）");
      else if (f.impact) L.push(`  - 失ったもの: ${text(f.impact)}`);
      if (f.evidence.quotes?.length) L.push(`  - 画面の引用: ${f.evidence.quotes.map(q => `「${q}」`).join("、")}`);
      L.push(`  - 根拠: ${f.evidence.facts.map((id) => `${rel}/facts.jsonl#${id}`).join(", ")}${f.evidence.screenshots.length ? ` / 画面: ${f.evidence.screenshots.map((s) => `[${s}](${rel}/${s})`).join(", ")}` : ""}`);
    }
    const s = a.specs?.specs.find((x) => x.cluster === c.id);
    if (s) L.push(`- 自動テスト: [${s.file}](${s.file}) → **${testLabel(s.status)}**（${s.attempts.length} 回書いた）`);
  };
  const { issues, rules } = a.issues ?? { issues: [], rules: [] };
  /** 記録に無かったこと。書類や連絡の文と混ざらないように、文の外に書く。その物についてはすぐ後ろ、連絡が無いことは終わりに 1 回だけ。 */
  const lacksOf = (x: { lacks?: Lack[]; seen?: number | null }) => (x.lacks ?? []).filter((l) => l.of !== "send" && !(l.of === "open" && x.seen === null && !l.before)).map((l) => `（${lackText(l, name)}）`).join("");
  const unsent = (xs: { lacks?: Lack[] }[]) => [...new Set(xs.flatMap((x) => (x.lacks ?? []).filter((l) => l.of === "send").map((l) => ` / ${lackText(l, name)}`)))].join("");
  /** 記録から測ったことを 1 行にする。 */
  const measured = (e: Issue["evidence"]): string => {
    if (e?.type === "docs") return `${e.sources.map((d) => `「${d.title}」${lacksOf(d)}`).join("")}${e.sources.length ? " → " : ""}${e.outputs.map((o) => `「${o.doc.title}」${lacksOf(o.doc)}${o.min} 分`).join("、")}${unsent([...e.sources, ...e.outputs.map((o) => o.doc)])}（trial ${e.trial}）`;
    if (e?.type === "messages") return `${e.list.map((m) => `${"own" in m ? `${hhmm(m.at)} ${name(m.own)} ${oneLine(m.text)}` : `${hhmm(m.at)} ${name(m.from)}→${name(m.to)}「${clip(oneLine(m.text))}」${m.seen === undefined ? "" : m.seen === null ? "（開いていない）" : `（${hhmm(m.seen)} に見た）`}`}${lacksOf(m)}`).join(" / ")}${unsent(e.list)}（trial ${e.trial}）`;
    if (e?.type === "day") return `${hhmm(e.span.from)}〜${hhmm(e.span.to)}${(e.span.cases ?? []).map((x) => `「${x}」`).join("")}（trial ${e.trial}）`;
    if (e?.type === "source") return `${e.doc}「${clip(oneLine(rules.find((r) => r.doc === e.doc)?.clauses.find((c) => c.id === e.at)?.text ?? e.quote))}」`;
    return "";
  };
  const open = issues.filter((i) => !i.folded), folded = issues.filter((i) => i.folded);
  L.push(`## つまずき（1 回あたりに失う分の多い順、${open.length} 件）`);
  if (!open.length) L.push("", "つまずきは見つかりませんでした。");
  for (const i of open) {
    const c = a.clusters.find((x) => x.id === i.cluster);
    const size = i.size.unit === "trials" ? "" : sizeText(i.size, i.n); // 起きた回は、題の後にもう書いてある
    L.push("", `### ${i.id}. ${i.title} — ${i.seen ? `[${SEEN_TEXT[i.seen]}] ` : ""}${i.kind === "doubt" && !i.trials.length ? "この試行では誰も通らなかった" : i.seen && !i.trials.length ? (g.cuts ? "途中で止まった 1 日があり、起きるかは分からない" : "この試行では起きなかった") : occurrenceText({ ...(c && String(i.trials) === String(c.trials) ? c : { k: i.trials.length, n: i.n }) }, unit)}（${[ISSUE_KIND_TEXT[i.kind], size].filter(Boolean).join("、")}）`, "");
    if (i.actor || i.work) L.push(`- 困る人・仕事: ${[i.actor && name(i.actor), i.work && `「${i.work}」`].filter(Boolean).join("、")}`);
    // 評価役だけが見つけたものは、下に根拠の全部が出る
    const what = i.title === c?.title ? "" : measured(i.evidence);
    if (what) L.push(`- 記録: ${what}`);
    for (const p of i.paper ?? []) L.push(`- 資料: ${p.doc} ${p.at}「${clip(oneLine(p.quote))}」`);
    if (i.guess) L.push(`- **推測を含む: ${i.guess.map((g) => g.text).join("、")}**`);
    if (i.note) L.push(`- 中身: ${oneLine(i.note.text)}（trial ${i.note.trial}）`);
    for (const x of i.asks) L.push(`- 聞く（${name(x.to)}）: ${oneLine(x.text)}`);
    if (c) {
      L.push(`- 評価役: ${c.id}. ${text(c.title)}（${causeText(c.cause)}${kindOf(c)} / ${c.severity}）`);
      judged(c);
    } else if (i.refs.length) L.push(`- 根拠の手: ${i.refs.map((x) => `trial ${x.trial} の ${x.steps.join(", ")}`).join(" / ")}`);
  }
  if (folded.length) {
    L.push("", `## 資料にあったほかの困りごと（${folded.length} 件）`, "");
    for (const i of folded) L.push(`- ${i.id}. ${i.title}${(i.paper ?? []).map((p) => `（${p.doc} ${p.at}「${clip(oneLine(p.quote))}」）`).join("")}`);
  }
  const waiting = paper?.jobs?.filter((x) => x.day === null) ?? [];
  if (waiting.length) {
    L.push("", `## まだ動かしていない仕事（資料にある ${paper!.jobs!.length} 種類のうち ${waiting.length}）`, "");
    for (const x of waiting) L.push(`- ${x.id}. ${x.name}${x.cannot ? `（動かせなかった: ${oneLine(x.cannot)}）` : x.later ? `（ほかの日にする: ${oneLine(x.later)}）` : ""}`);
  }
  if (paper?.cannot.length) {
    L.push("", "## この模擬では動かせない範囲", "");
    for (const x of paper.cannot) L.push(`- ${x.what}: ${x.why}`);
  }
  const artifacts = a.clusters.filter((c) => c.cause === "simulation_artifact");
  if (artifacts.length) {
    L.push("");
    L.push(`## 模擬の都合で起きたもの（つまずきの数に入れない、${artifacts.length} まとまり）`);
    L.push("");
    for (const c of artifacts) L.push(`- ${c.id}. ${text(c.title)} — ${occurrenceText(c, unit)}`);
  }
  if (a.burden) {
    const cell = (s: string) => s.replace(/\|/g, "｜").replace(/\s+/g, " ");
    L.push("", "## 手間と疲れ", "", ...burdenLines(a.burden), "");
    L.push("| 人 | 用件 | 分 | 読んだ字 | 打った字 | うち写した字 | 探した場所 | 切り替え | 途中で届いた連絡 | 待ち（分） | 席を離れた仕事（分） |", "|---|---|---|---|---|---|---|---|---|---|---|");
    for (const c of a.burden.cases) L.push(`| ${[name(c.actor), cell(c.title), c.minutes, c.read_chars, c.typed_chars, c.copied_chars, c.scanned, c.switches, c.interruptions, c.waited_min, c.away_min].join(" | ")} |`);
  }
  if (a.specs) {
    // specs の理由は JSON の値なので、ここで読む書き方にする
    const skipText = (s: { cluster: string; reason: string }) => {
      const c = a.clusters.find((x) => x.id === s.cluster);
      return s.reason
        .replace(/^再現 \d+\/\d+ が (\d+) 未満$/, (all, need) => (c ? `起きたのは ${occurrenceText(c)}で、${need} 回に届かない` : all))
        .replace(new RegExp(Object.keys(CAUSE_TEXT).join("|"), "g"), causeText);
    };
    L.push("");
    L.push("## 自動テスト");
    L.push("");
    L.push(`> ${a.specs.convention}（テストにする基準: ソフトの側のつまずきで、起きた回が ${a.specs.min_k} 回以上）`);
    L.push("");
    if (!a.specs.specs.length) L.push("基準に合う摩擦がありませんでした。");
    for (const s of a.specs.specs) {
      const why = s.reason ?? (s.status === "adopted" ? undefined : s.error);
      L.push(`- ${s.cluster} ${s.title}: **${testLabel(s.status)}**${why ? ` — ${why.split("\n")[0].slice(0, 200)}` : ""}`);
    }
    for (const s of a.specs.skipped_clusters) L.push(`- （作らなかった）${s.cluster} ${s.title}: ${skipText(s)}`);
  }
  L.push("");
  return L.join("\n");
}

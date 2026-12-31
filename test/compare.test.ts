// 比較の数え方・判定・見直し。AI は使わない（見直し役は、記録に書いた印を読むだけの代役）。
import assert from "node:assert/strict";
import test from "node:test";
import { compareStores, decide, displayOrder, type CompareResult } from "../src/core/compare.ts";
import { recheckClusters, trialStores, type Burden, type Cluster, type TrialJudgement, type RunJudgement, type RuleIssue } from "../src/core/judge.ts";
import { askJson } from "../src/core/judge-json.ts";
import type { LlmProvider } from "../src/core/llm.ts";
import { createParts } from "../src/core/parts.ts";
import { countChecks, recheckTrial, type RecheckIssue } from "../src/core/recheck.ts";
import { MemoryStore, readJson, writeJson } from "../src/core/store.ts";
import { fisherP, Q_RATES, rankTest, rateVerdict, requiredRuns, significant } from "../src/core/verdict.ts";

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);

test("割合の検定と、数の検定", () => {
  close(fisherP(6, 6, 0, 6), 2 / 924);
  close(fisherP(2, 3, 1, 3), 1);
  close(rankTest([1, 2, 3], [4, 5, 6]).p, 0.1);
  close(rankTest([5, 5, 5], [5, 5, 5]).p, 1);
  assert.ok(rankTest([1, 1, 1, 100], [2, 2, 2, 2]).rankDelta > 0);
});

test("まとめて比べるときは、どう偏っても言えない行を数に入れない", () => {
  const strong = { p: 0.05, minP: 0.002 };
  const rare = { p: 1, minP: 1 };
  assert.deepEqual(significant([strong, rare, rare, rare], 0.08).flags, [true, false, false, false]);
  // 言える行が増えるほど、線は厳しくなる
  assert.deepEqual(significant([strong, { p: 1, minP: 0.002 }, { p: 1, minP: 0.002 }, { p: 1, minP: 0.002 }], 0.08).flags, [false, false, false, false]);
});

test("判定の名前", () => {
  assert.equal(rateVerdict(6, 6, 0, 6, true), "resolved");
  assert.equal(rateVerdict(6, 6, 1, 6, true), "reduced");
  assert.equal(rateVerdict(0, 6, 6, 6, true), "new");
  assert.equal(rateVerdict(1, 6, 6, 6, true), "increased");
  assert.equal(rateVerdict(2, 3, 1, 3, false), "unclear");
  assert.equal(rateVerdict(3, 3, 0, 0, true), "unclear");
});

// docs/architecture.md の「何回流せば言えるか」の表。数え方を変えたら、表も直す
test("必要な回数の表", () => {
  const table: [number, number, number, number][] = [
    [1, 0, 4, 5],
    [1, 0.1, 6, 7],
    [0.9, 0.1, 7, 10],
    [0.8, 0, 7, 9],
    [0.6, 0.1, 17, 22],
    [0.5, 0, 12, 17],
    [0.3, 0, 25, 33],
    [0.9, 0.5, 24, 33],
  ];
  for (const [a, b, one, several] of table) assert.deepEqual([requiredRuns(a, b, 0.04), requiredRuns(a, b, 0.01)], [one, several], `${a} → ${b}`);
  assert.equal(requiredRuns(0.5, 0.5, 0.05), null);
});

// ---- 試行ごとの見直しと、2 つの Run の比較 ----

test("見直しが失敗したら、直ったと判定せず比較を止める", async () => {
  const a = run("a", Array(6).fill({ occurred: ["例"] }), ["例"]);
  const b = run("b", Array(6).fill({}), []);
  const good = reader();
  const broken = { ...good, complete: async (req: Parameters<LlmProvider["complete"]>[0]) =>
    ({ ...await good.complete(req), error: "429" }) };
  const compare = () => compareStores(a, b, { model: "fake", llm: () => broken, out: () => new MemoryStore("out") });
  await assert.rejects(compare, /見直し.*429/);
  // 答えが揃わないだけなら比較は続け、「直った」とは言わない
  const silent = { ...good, complete: async (req: Parameters<LlmProvider["complete"]>[0]) =>
    ({ ...await good.complete(req), ...(req.actorId === "recheck" ? { text: '{"results":[]}' } : {}) }) };
  const vague = await compareStores(a, b, { model: "fake", llm: () => silent, out: () => new MemoryStore("out") });
  assert.ok(vague.recheck!.unknown > 0);
  assert.notEqual(vague.decision.result, "yes");
  writeJson(b, "judge.json", { trials: [{ trial: 1, llm: { error: "429" } }] });
  await assert.rejects(compare, /判定できなかった試行/);
});

interface TrialSpec {
  /** この試行で見直し役が「起きた」と答える課題。 */
  occurred?: string[];
  /** 場面まで進まない課題。 */
  unreached?: string[];
  completed?: boolean;
  goal?: boolean;
  retries?: number;
  minutes?: number;
}

/** 記録の「手の結果」に印を書いた Run を作る。listed は、評価役の一覧に載る課題。 */
function run(id: string, trials: TrialSpec[], listed: string[]): MemoryStore {
  const store = new MemoryStore(id);
  trials.forEach((t, i) => {
    const dir = `trial-${String(i + 1).padStart(2, "0")}`;
    const mark = [...(t.occurred ?? []).map((x) => `[起きた ${x}]`), ...(t.unreached ?? []).map((x) => `[未到達 ${x}]`)].join("");
    store.write(`${dir}/facts.jsonl`, JSON.stringify({ id: "f0001", t: 0, tc: "09:00:00", type: "action_result", actor: "a", step: 1, ok: true }) + "\n");
    store.write(`${dir}/actors.jsonl`, JSON.stringify({ step: 1, t: 0, tc: "09:00:00", actor: "a", action: { type: "look" }, result: `画面${mark}`, thought: "" }) + "\n");
    writeJson(store, `${dir}/metrics.json`, {
      outcome: { completed: t.completed ?? true, completion_min: (t.completed ?? true) ? (t.minutes ?? 10) : null },
      rates: { app_error_rate: 0, outside_target_rate: 0, retries: t.retries ?? 0 },
      goals: [{ name: "届く", reached: t.goal ?? true }],
    });
  });
  const has = (x: string, t: TrialSpec) => (t.occurred ?? []).includes(x);
  const clusters = listed.map((x, i) => ({
    id: `c${i + 1}`,
    title: `課題 ${x}`,
    cause: "app_ux",
    severity: "mid",
    members: trials.flatMap((t, n) => (has(x, t) ? [{ trial: n + 1, index: 0 }] : [])),
    trials: trials.flatMap((t, n) => (has(x, t) ? [n + 1] : [])),
    k: trials.filter((t) => has(x, t)).length,
    n: trials.length,
    rate: trials.filter((t) => has(x, t)).length / trials.length,
  }));
  const completed = trials.filter((t) => t.completed ?? true).length;
  writeJson(store, "analysis.json", {
    aggregate: { run_id: id, scenario: "s", n: trials.length, completed, completion_rate: completed / trials.length, completion_min_median: completed ? 10 : null, app_error_rate: 0, outside_target_rate: 0, retries_total: 0, goals: [{ name: "届く" }] },
    clusters,
  });
  return store;
}

/** 印を読むだけの見直し役。seen に、受け取った指示を残す。 */
function reader(seen: string[] = []): LlmProvider {
  return {
    name: "reader",
    async complete(req) {
      seen.push(req.prompt);
      const usage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
      // 一覧の突き合わせは、題名が同じものを組にする
      if (req.actorId === "compare") {
        const listed = (side: string) => [...req.prompt.matchAll(new RegExp(`^- ${side}:(\\S+) .*題名=(.+)$`, "gm"))];
        const pairs = listed("a").flatMap(([, id, title]) => listed("b").filter((x) => x[2] === title).map((x) => [`a:${id}`, `b:${x[1]}`]));
        return { text: JSON.stringify({ pairs }), costUsd: 0, wallMs: 0, usage };
      }
      const record = req.prompt.slice(0, req.prompt.indexOf("## 確かめる課題"));
      const results = [...req.prompt.matchAll(/^### (p\d+): 課題 (\S+)$/gm)].map(([, id, x]) => {
        const occurred = record.includes(`[起きた ${x}]`);
        return { id, reached: !record.includes(`[未到達 ${x}]`), occurred, facts: occurred ? ["f0001"] : [], reason: "", parts: [same] };
      });
      return { text: JSON.stringify({ results }), costUsd: 0, wallMs: 0, usage };
    },
  };
}

const parts = createParts();
/** 題と比べた答え。wrong は、題と違う所。 */
const same = { say: "題", who: "", facts: ["f0001"], words: "", ok: true };
const partsOf = (wrong = "") => [wrong ? { ...same, words: wrong, ok: false } : same];
async function compare(a: MemoryStore, b: MemoryStore, seen?: string[], target?: string) {
  const out = new MemoryStore("out");
  const res = await compareStores(a, b, { target, llm: () => reader(seen), model: "reader", match: "llm", parts, out: () => out });
  return { res, out };
}
const rowOf = (r: CompareResult, x: string) => r.frictions.find((f) => (f.a ?? f.b)!.title === `課題 ${x}`)!;
const itemsOf = (r: CompareResult, label: string) => r.decision.rows.find((x) => x.label === label)!.items.map((x) => x.text);
const times = (n: number, f: (i: number) => TrialSpec) => Array.from({ length: n }, (_, i) => f(i));

test("評価役が片方で挙げ忘れただけの課題は、直ったことにしない。新しく起きた課題は分かる", async () => {
  const a = run("a", times(6, (i) => ({ occurred: ["送信", ...(i < 3 ? ["忘れ"] : [])] })), ["送信", "忘れ"]);
  // B の一覧には「忘れ」が無いが、記録では同じだけ起きている
  const b = run("b", times(6, (i) => ({ occurred: ["新画面", ...(i < 3 ? ["忘れ"] : [])] })), ["新画面"]);
  const seen: string[] = [];
  const { res, out } = await compare(a, b, seen);
  assert.equal(rowOf(res, "送信").status, "resolved");
  assert.equal(rowOf(res, "忘れ").status, "unclear");
  assert.deepEqual(rowOf(res, "忘れ").counts!.b, { trials: 6, k: 3, reached: 6, not_reached: 0, unknown: 0 });
  assert.equal(rowOf(res, "新画面").status, "new");
  assert.equal(res.decision.result, "no");
  // 見直し役には、全部の試行で同じ課題の一覧を同じ順で渡し、A か B かは伝えない
  const lists = seen.filter((p) => p.includes("## 確かめる課題")).map((p) => p.slice(p.indexOf("## 確かめる課題")));
  assert.equal(lists.length, 12);
  assert.equal(new Set(lists).size, 1);
  // 文書の最初の数行で、入れ替えてよいかと、まだ残っている所が分かる
  assert.deepEqual(out.readText("compare.md")!.split("\n").slice(0, 5), [
    "**入れ替えないでください。悪くなった所があります。**  ",
    "まだ残っている所: 「課題 忘れ」（6 回中 3 回）  ",
    "良くなったと言える所: 直った: 「課題 送信」  ",
    "悪くなったと言える所: 新しく起きた: 「課題 新画面」",
    "",
  ]);
  assert.equal(readJson<any>(out, "recheck.json").b.length, 6);
});

test("原因の鍵が同じでも、別の課題は 1 行にまとめない（A と B の同じ課題は、AI が組にする）", async () => {
  const blank = "下書きを開き直すと欄が空";
  const message = "保存しただけで「送信しました」と出る";
  const a = run("a", times(6, () => ({ occurred: [blank, message] })), [blank, message]);
  const b = run("b", times(6, () => ({ occurred: [message] })), [message]);
  const findings = [
    { observed: blank, root_cause: "初期値がない", fix: "保存値をフォームに戻す" },
    { observed: message, root_cause: "保存と送信で通知が共通", fix: "保存専用の通知にする" },
  ];
  for (const store of [a, b]) {
    const analysis = readJson<any>(store, "analysis.json");
    for (const [index, c] of analysis.clusters.entries()) {
      c.cause_key = { key: "app_ux|agent_behavior|read_materials|reread" };
      c.members = [{ trial: 1, index }];
    }
    writeJson(store, "judge.json", { trials: [{ trial: 1, findings: store === a ? findings : findings.slice(1) }] });
    writeJson(store, "analysis.json", analysis);
  }
  const seen: string[] = [];
  const { res } = await compare(a, b, seen);
  for (const f of findings) assert.ok(seen[0].includes(JSON.stringify(f)));
  assert.equal(res.frictions.length, 2);
  assert.equal(rowOf(res, blank).status, "resolved");
  assert.equal(rowOf(res, blank).b, undefined);
  assert.equal(rowOf(res, message).status, "unclear");
  assert.equal(rowOf(res, message).b?.id, "c1");
  assert.equal(res.match.method, "llm");
});

test("片方にしかない目標を、もう一方で全員が未達だったと数えない", async () => {
  const a = run("a", times(6, () => ({})), []);
  const b = run("b", times(6, () => ({})), []);
  for (let i = 1; i <= 6; i++) {
    const path = `trial-0${i}/metrics.json`;
    writeJson(b, path, { ...readJson<any>(b, path), goals: [] });
  }
  const { res, out } = await compare(a, b);
  assert.equal(res.goals[0].b.n, 0);
  assert.equal(res.goals[0].verdict, "unclear");
  assert.match(out.readText("compare.md")!, /100%）.*記録なし/);
});

test("少ない回数の差は、あと何回かを出す。場面まで進まなかった回は、起きなかったことにしない", async () => {
  const a = run("a", times(3, (i) => ({ occurred: i < 2 ? ["時々"] : [] })).map((t, i) => ({ ...t, occurred: [...(t.occurred ?? []), ...(i < 3 ? ["奥の画面"] : [])] })), ["時々", "奥の画面"]);
  const b = run("b", times(3, (i) => ({ occurred: i < 1 ? ["時々"] : [], unreached: ["奥の画面"] })), ["時々"]);
  const { res } = await compare(a, b);
  const some = rowOf(res, "時々");
  assert.equal(some.status, "unclear");
  assert.ok(some.more_runs! > 3, `あと ${some.more_runs} 回`);
  const far = rowOf(res, "奥の画面");
  assert.equal(far.status, "unclear");
  assert.equal(far.counts!.b.not_reached, 3);
  assert.equal(far.counts!.b.reached, 0);
  assert.equal(far.more_runs, undefined);
});

test("「起きた」は、記録にある事実の id が無ければ採らない（聞き直して、駄目なら確かめられなかった）", async () => {
  const store = run("a", [{ occurred: ["x"] }], []);
  let calls = 0;
  const llm: LlmProvider = {
    name: "no-facts",
    async complete() {
      calls++;
      return { text: JSON.stringify({ results: [{ id: "p1", reached: true, occurred: true, facts: ["f9999"], parts: [same] }] }), costUsd: 0.001, wallMs: 1, usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 } };
    },
  };
  const issues: RecheckIssue[] = [{ key: "k", title: "課題 x", description: "" }];
  const trial = { readText: (n: string) => store.readText(`trial-01/${n}`), readBytes: () => undefined, write: () => {}, append: () => {}, list: () => [], label: "t" };
  const r = await recheckTrial(trial, issues, llm, parts);
  assert.equal(calls, 2);
  assert.equal(r.results[0].result, "unknown");
  assert.deepEqual(countChecks([r], "k"), { trials: 1, k: 0, reached: 0, not_reached: 0, unknown: 1 });
});

test("場面が消えたら完了と目標を添え、完了が減った場合も直ったとは言わない", async () => {
  const a = run("a", times(5, () => ({ occurred: ["確認"] })), ["確認"]);
  for (const target of [undefined, "c1"]) {
    const b = run("b", times(4, i => ({ unreached: ["確認"], completed: i > 0, goal: i > 0 })), []);
    const { res, out } = await compare(a, b, [], target);
    const row = rowOf(res, "確認");
    assert.equal(row.status, "scene_gone");
    assert.equal(row.scene_gone?.p, 0.0079);
    assert.equal(res.decision.result, "check");
    assert.deepEqual(itemsOf(res, "良くなったと言える所"), []);
    assert.match(out.readText("compare.md")!, /完了 5\/5 → 3\/4（割合が低下）。目標「届く」/);
    assert.match(row.scene_gone!.note, /途中で止まって/);
  }
});

test("前は未到達 4 回で、今は 5 回とも発生したら、逆向きと同じ検定で確認を促す", async () => {
  const before = run("a", times(4, () => ({ unreached: ["確認"] })), []);
  const after = run("b", times(5, () => ({ occurred: ["確認"] })), ["確認"]);
  const { res, out } = await compare(before, after);
  const row = rowOf(res, "確認");
  assert.equal(row.status, "scene_new");
  assert.equal(row.scene_new?.p, 0.0079);
  assert.equal(row.scene_new?.a, 4);
  assert.equal(row.scene_new?.b, 5);
  assert.equal(res.decision.result, "check");
  const lines = out.readText("compare.md")!.split("\n");
  assert.match(lines[0], /確かめてください.*以前から/);
  // 新しく起きたものは「悪くなったと言える所」だけに出し、「まだ残っている所」に重ねない
  assert.equal(lines[1], "まだ残っている所: なし  ");
  assert.equal(lines[3], "悪くなったと言える所: 新しく起きた（前は場面に来ていない）: 「課題 確認」");
  const reverse = rowOf((await compare(after, before)).res, "確認");
  assert.equal(reverse.status, "scene_gone");
  assert.equal(reverse.scene_gone?.p, row.scene_new?.p);
});

test("未到達 1 回から 5 回中 1 回でも確認候補に残し、冒頭は差が大きい順に 3 件、表は全件出す", async () => {
  const names = ["一", "二", "三", "四"];
  const before = run("a", [{ unreached: names }], []);
  const after = run("b", times(5, i => ({ occurred: names.slice(i) })), names);
  const { res, out } = await compare(before, after);
  assert.equal(rowOf(res, "一").status, "unclear");
  assert.equal(res.decision.result, "check");
  const suspects = res.decision.rows.find((r) => r.label === "言い切れないが確かめたい所")!;
  assert.deepEqual([suspects.items.map((x) => x.text), suspects.more], [["「課題 四」", "「課題 三」", "「課題 二」"], 1]);
  const table = out.readText("compare.md")!.split("## つまずき")[1].split("## 目標")[0];
  for (const name of names) assert.ok(table.includes(`| 課題 ${name} |`));
});

test("新規の悪化と前は未到達だった課題が混在するときは、新規を先に示し、見出しに注意文を付けない", async () => {
  const scenes = ["甲", "乙", "丙"];
  const names = [...scenes, "新規"];
  const before = run("a", times(5, () => ({ unreached: scenes })), []);
  const after = run("b", times(5, () => ({ occurred: names })), names);
  const { res } = await compare(before, after);
  assert.equal(rowOf(res, "新規").status, "new");
  for (const name of scenes) assert.equal(rowOf(res, name).status, "scene_new");
  assert.equal(res.decision.result, "no");
  assert.doesNotMatch(res.decision.text, /以前から/);
  assert.match(itemsOf(res, "悪くなったと言える所")[0], /課題 新規/);
  assert.match(itemsOf(res, "悪くなったと言える所")[1], /前は場面に来ていない/);
  assert.equal(res.decision.rows[2].more, 1);
});

test("毎回起きている課題が残っていれば、直ったものが多くても結論の「まだ残っている所」に出す", async () => {
  const fixed = ["甲", "乙", "丙", "丁"];
  // 「毎回」は 5 回とも起き続け、「時々」は前も後も 5 回中 2 回
  const before = run("a", times(5, (i) => ({ occurred: [...fixed, "毎回", ...(i < 2 ? ["時々"] : [])] })), [...fixed, "時々", "毎回"]);
  const after = run("b", times(5, (i) => ({ occurred: ["毎回", ...(i < 2 ? ["時々"] : [])] })), ["時々", "毎回"]);
  const { res, out } = await compare(before, after);
  const left = res.decision.rows[0];
  assert.deepEqual(left, { label: "まだ残っている所", items: [{ text: "「課題 毎回」", count: "5 回中 5 回", severity: "mid" }], more: 1 });
  assert.equal(out.readText("compare.md")!.split("\n")[1], "まだ残っている所: 「課題 毎回」（5 回中 5 回） ほか 1 件  ");
});

test("「まだ残っている所」は画面の一覧と同じ順に 3 件まで出し、残りは件数にする", async () => {
  const names = ["一", "二", "三", "四", "五"];
  const store = (id: string) => run(id, times(4, () => ({ occurred: names })), names);
  const after = store("b");
  const analysis = readJson<any>(after, "analysis.json");
  for (const [i, severity] of ["low", "medium", "low", "high", "medium"].entries()) analysis.clusters[i].severity = severity;
  writeJson(after, "analysis.json", analysis);
  const { res } = await compare(store("a"), after);
  const listed = displayOrder(res.frictions).map((i) => `「${res.frictions[i].b!.title}」`);
  assert.deepEqual(listed, ["「課題 四」", "「課題 二」", "「課題 五」", "「課題 一」", "「課題 三」"]);
  assert.deepEqual([itemsOf(res, "まだ残っている所"), res.decision.rows[0].more], [listed.slice(0, 3), 2]);
});

test("一覧の順は、直ったもの・直っていないもの（重さ、直した後の割合）・比べられないもの", () => {
  const counts = (k: number, reached = 4) => ({ trials: 4, k, reached, not_reached: 4 - reached, unknown: 0 });
  const row = (status: string, severity: string, k: number, reachedA = 4) => ({ status, a: { id: "c", title: "t", severity }, counts: { a: counts(1, reachedA), b: counts(k) } });
  const rows = [row("unclear", "high", 4, 0), row("unclear", "medium", 1), row("unclear", "medium", 3), row("scene_gone", "low", 0), row("reduced", "high", 1), row("resolved", "low", 0), row("resolved", "high", 0)];
  assert.deepEqual(displayOrder(rows as never), [5, 6, 4, 2, 1, 0, 3]);
});

test("結論は、compare.json のほかの値だけから作り直せる", async () => {
  const before = run("a", times(6, (i) => ({ occurred: ["直る", ...(i < 3 ? ["残る"] : [])] })), ["直る", "残る"]);
  const after = run("b", times(6, (i) => ({ occurred: ["新規", ...(i < 4 ? ["残る"] : [])] })), ["新規", "残る"]);
  for (const target of [undefined, "c1"]) {
    const saved = readJson<CompareResult>((await compare(before, after, [], target)).out, "compare.json")!;
    const { decision, ...rest } = saved;
    assert.deepEqual(decide(rest), decision);
  }
});

test("手間と疲れは、結論では分を出さず、重い側だけを言う", () => {
  const text = (verdict: string) => decide({ frictions: [], goals: [], metrics: [{ name: "burden", a: 200.3, b: 174.3, verdict }] } as never).rows.flatMap((r) => r.items.map((x) => x.text)).filter((x) => x.includes("手間"));
  assert.deepEqual([text("better"), text("worse")], [["手間と疲れは A のほうが重い"], ["手間と疲れは B のほうが重い"]]);
});

// ---- 合格の線 ----
// 見直し役が 5% 見逃し、2% 取り違えるとして、片方 6 回を何度も振る。
// 本当に直した課題が「直った」と出るのは 8 割以上。同じ版どうしで、どこかに差があると出るのは 1 割以下。

const MISS = 0.05;
const FALSE_HIT = 0.02;
const RUNS = 6;
const ROUNDS = 2000;

test("指定した課題だけは他の行の数にかかわらず判定し、追加回数も単独で計算する", async () => {
  const issues = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛"];
  const before = (n: number) => run("a", times(n, () => ({ occurred: issues })), issues);
  const after = (n: number) => run("b", times(n, () => ({ occurred: [] })), []);
  const { res, out } = await compare(before(5), after(3), [], "c2");
  assert.equal(res.frictions[0].status, "resolved");
  assert.equal(res.frictions[0].p, 0.0179);
  assert.ok(res.frictions.slice(1).every((f) => f.status === "unclear"));
  assert.match(out.readText("compare.md")!, /^\*\*指定したつまずき「課題 乙」.*直った/);
  const small = await compare(before(1), after(1), [], "c2");
  assert.equal(small.res.frictions[0].more_runs, 3);
  assert.equal(small.res.frictions[1].more_runs, 4);
  await assert.rejects(compare(before(1), after(1), [], "c9"), /指定したつまずき/);
});

test("指定課題の模擬（各条件 2,000 組）", () => {
  const random = rng(20261226);
  for (const n of [3, 4, 5, 6]) {
    const count = (p: number) => Array.from({ length: n }, () => random() < p).filter(Boolean).length;
    const judge = (a: number, b: number) => rateVerdict(a, n, b, n, fisherP(a, n, b, n) <= Q_RATES);
    let fixed = 0, falseAlarm = 0, half = 0;
    for (let i = 0; i < ROUNDS; i++) {
      if (judge(count(1 - MISS), count(FALSE_HIT)) === "resolved") fixed++;
      if (judge(count(1 - MISS), count(1 - MISS)) !== "unclear") falseAlarm++;
      const p = (1 - MISS + FALSE_HIT) / 2;
      if (judge(count(p), count(p)) !== "unclear") half++;
    }
    console.log("指定課題", n, fixed, falseAlarm, half);
    if (n >= 5) assert.ok(fixed >= ROUNDS * 0.8);
    assert.ok(Math.max(falseAlarm, half) <= ROUNDS * 0.1);
  }
});

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("合格の線: 未到達を含む同じ版どうしで差が出るのは 1 割以下", async () => {
  const random = rng(20261227);
  const issues = ["常時", "半分", "まれ"];
  const draw = (id: string) => run(id, times(RUNS, () => {
    const unreached = issues.filter((_, i) => random() < [0, 0.5, 0.8][i]);
    const occurred = issues.filter(x => !unreached.includes(x) && random() < (random() < 0.8 ? 1 - MISS : FALSE_HIT));
    return { occurred, unreached, completed: random() < 0.8, goal: random() < 0.8, retries: Math.floor(random() * 4), minutes: 8 + Math.floor(random() * 10) };
  }), issues);
  let noisy = 0;
  for (let i = 0; i < ROUNDS; i++) if (anyDifference((await compare(draw("a"), draw("b"))).res)) noisy++;
  console.log("未到達を含む同じ版", noisy, ROUNDS);
  assert.ok(noisy <= ROUNDS * 0.1);
});

/** 課題ごとの起きる確率どおりに Run を振る。 */
function sample(random: () => number, id: string, rates: Record<string, number>): MemoryStore {
  const trials = times(RUNS, () => ({
    occurred: Object.entries(rates).flatMap(([x, p]) => {
      const truth = random() < p;
      return (truth ? random() >= MISS : random() < FALSE_HIT) ? [x] : [];
    }),
    completed: random() < 0.8,
    goal: random() < 0.8,
    retries: Math.floor(random() * 4),
    minutes: 8 + Math.floor(random() * 10),
  }));
  return run(id, trials, Object.keys(rates));
}

const anyDifference = (r: CompareResult) =>
  r.frictions.some((f) => f.status !== "unclear") || r.goals.some((g) => g.verdict !== "unclear") || r.metrics.some((m) => m.verdict !== "unclear");

test("合格の線: 直したものは 8 割以上「直った」、同じもの同士で差が出るのは 1 割以下", async () => {
  const same = { 直す: 1, よく: 0.9, 半分: 0.5, ときどき: 0.3, まれ: 0.1 };
  const random = rng(20261225);
  let fixed = 0;
  let noisy = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const changed = await compare(sample(random, "a", same), sample(random, "b", { ...same, 直す: 0 }));
    if (rowOf(changed.res, "直す").status === "resolved") fixed++;
    const control = await compare(sample(random, "a", same), sample(random, "b", same));
    if (anyDifference(control.res)) noisy++;
  }
  console.log(`直った: ${fixed}/${ROUNDS}、同じ版で差: ${noisy}/${ROUNDS}`);
  assert.ok(fixed / ROUNDS >= 0.8, `直った: ${fixed}/${ROUNDS}`);
  assert.ok(noisy / ROUNDS <= 0.1, `同じ版どうしで差: ${noisy}/${ROUNDS}`);
});

test("単独の評価は全部の課題を試行ごとに 1 回で見直し、未到達と不明を除く", async () => {
  const store = run("a", [{ occurred: ["X","Y"] }, { occurred: ["X"], unreached: ["Y"] }, {}], ["X","Y"]);
  const analysis = readJson<{ clusters: Cluster[] }>(store, "analysis.json")!;
  const [x,y] = analysis.clusters;
  x.members = [{ trial: 1, index: 0 }];
  x.trials = [1];
  const artifact: Cluster = { ...y, id: "z", cause: "simulation_artifact" };
  const trials = trialStores(store).map(({ label }, i) => ({ trial: i + 1, dir: label, findings: [{ steps: [], evidence: { facts: ["f0001"] } }] })) as unknown as TrialJudgement[];
  const seen: string[] = [];
  const usage: RunJudgement["llm"] = { calls: 0, cost_usd: 0, wall_ms: 0 };
  await recheckClusters(trialStores(store), trials, [x,y,artifact], reader(seen), parts, usage);
  assert.equal(seen.length, 3, "題と違う回が無ければ、試行の数だけ聞く");
  assert.deepEqual([x.title, y.title], ["課題 X", "課題 Y"]);
  assert.equal(artifact.rechecks, undefined);
  assert.deepEqual([x.k,x.n,y.k,y.n,y.not_reached], [2,3,1,2,1]);
  assert.deepEqual(x.rechecks?.[0].facts, ["f0001"]);
  assert.deepEqual(x.trials, [1,2]);
  assert.equal(x.members.length, 1);
  writeJson(store, "analysis.json", analysis);
  writeJson(store, "judge.json", { n: 3, trials, clusters: analysis.clusters, model: "reader", provider: "reader" });
  const { res } = await compare(store, run("b", [{},{}], []));
  assert.equal(res.recheck?.calls, 2);
  assert.equal(rowOf(res,"Y").counts?.a.not_reached, 1);
  const bad = reader();
  const missing = { ...y, rechecks: undefined };
  await recheckClusters(trialStores(store), trials, [missing], { ...bad, complete: async req => ({ ...await bad.complete(req), text: req.actorId === "judge-title" ? JSON.stringify({ titles: [{ id: y.id, title: y.title, parts: ["題"], trials: [{ trial: 1, checks: [{ no: 1, ok: true }], holds: true }] }] }) : '{"results":[]}' }) }, parts, usage);
  assert.deepEqual([missing.unknown, missing.n], [2,1]);
  await recheckClusters(trialStores(store), trials, [y], { ...bad, complete: async req => ({ ...await bad.complete(req), error: "429" }) }, parts, usage);
  assert.match(usage.error!, /判定できなかった.*429/);
});

/** 回ごとに答えを決めた見直し役。differs は、起きたが題と違う所（null は、起きなかった）。titles は、題を直す係の答え（呼ばれるたびに 1 つ）。untold は、一緒に出す文の違う所。 */
function titled(differs: Record<number, string | null>, titles: unknown[] = [], untold = "", more?: { facts: string[]; who: string }) {
  const store = run("a", times(3, (i) => ({ occurred: [`X${i + 1}`, "9 月の表と 10 月の表"] })), []);
  if (more) store.append("trial-03/facts.jsonl", JSON.stringify({ id: "f0002", t: 1, tc: "09:01:00", type: "action_result", actor: "a", step: 1, ok: true }) + "\n");
  const finding = (n: number) => ({ title: "9 月の表を 10 月の表に写した", signature: "表", observed: `回 ${n} に起きたこと`, severity: n === 1 ? "high" : "low", steps: [1], evidence: { facts: ["f0001"] } });
  const trials = trialStores(store).map(({ label }, i) => ({ trial: i + 1, dir: label, findings: i < 2 ? [finding(i + 1)] : [] })) as unknown as TrialJudgement[];
  const c: Cluster = { id: "c1", title: "9 月の表を 10 月の表に写した", cause: "work_process", severity: "high", members: [{ trial: 1, index: 0 }, { trial: 2, index: 0 }], trials: [1, 2], k: 2, n: 3, rate: 2 / 3 };
  const asked: string[] = [];
  const usage: RunJudgement["llm"] = { calls: 0, cost_usd: 0, wall_ms: 0 };
  const llm: LlmProvider = {
    name: "titled",
    async complete(req) {
      const trial = Number(/\[起きた X(\d)\]/.exec(req.prompt)?.[1]);
      const text = req.actorId === "judge-title"
        ? JSON.stringify({ titles: [{ parts: ["題"], ...titles[Math.min(asked.push(req.prompt), titles.length) - 1] as object }] })
        : JSON.stringify({ results: [{ id: "p1", reached: true, occurred: differs[trial] !== null, facts: (trial === 3 && more?.facts) || ["f0001"], reason: "見た", parts: partsOf(differs[trial] ?? "").map((p) => ({ ...p, who: more?.who ?? p.who })), told: [{ no: 1, seen: untold, ok: !untold }], shows: [{ fact: "f0001", quote: `写した ${trial}` }] }] });
      return { text, costUsd: 0.01, wallMs: 1, usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 } };
    },
  };
  return { c, asked, usage, trials, go: () => recheckClusters(trialStores(store), trials, [c], llm, parts, usage) };
}
const holds = (...ok: boolean[]) => ok.map((h, i) => ({ trial: i + 1, reason: `理由 ${i + 1}`, holds: h, checks: [{ no: 1, ok: h }] }));

test("題が全部の回で本当なら、題も回も変えず、題を直す係を呼ばない", async () => {
  const { c, asked, usage, trials, go } = titled({});
  await go();
  // 題を示す引用は、挙げた回の指摘に残す
  assert.deepEqual([trials.flatMap((t) => t.findings.map((f) => f.evidence.shows)), c.rechecks!.some((r) => "shows" in r)], [[[{ fact: "f0001", quote: "写した 1" }], [{ fact: "f0001", quote: "写した 2" }]], false]);
  assert.deepEqual([c.title, c.trials, c.members.length, c.k, c.n], ["9 月の表を 10 月の表に写した", [1, 2, 3], 2, 3, 3]);
  assert.deepEqual([asked.length, usage.calls], [0, 3]);
});

test("題と違う回があれば、全部の回の記録を並べて 1 度だけ題を言い直す。最初に挙げた回も同じ", async () => {
  for (const trial of [3, 1]) {
    const { c, asked, usage, go } = titled({ [trial]: "「10 月の表」: 見出しは 9 月のまま" }, [{ id: "c1", title: "9 月の表をそのまま写した", trials: holds(true, true, true) }]);
    await go();
    assert.deepEqual([c.title, c.trials, c.k, c.members.length], ["9 月の表をそのまま写した", [1, 2, 3], 3, 2]);
    assert.deepEqual([asked.length, usage.calls], [1, 4]);
    // どの回の記録も、違うと言われた所も渡す
    for (const x of ["[起きた X1]", "[起きた X2]", "[起きた X3]", "見出しは 9 月のまま", "回 2 に起きたこと"]) assert.ok(asked[0].includes(x), x);
    assert.deepEqual(c.rechecks, [{ key: "c1", trial: 3, result: "occurred", facts: ["f0001"], reason: "理由 3" }]);
  }
});

test("言い直した題でも違う回は、最初に挙げた回でも数から外す", async () => {
  const { c, go } = titled({ 1: "「10 月の表」: 11 月の表" }, [{ id: "c1", title: "9 月の表を 10 月の表に写した", trials: holds(false, true, true) }]);
  await go();
  assert.deepEqual([c.trials, c.members, c.k, c.n], [[2, 3], [{ trial: 2, index: 0 }], 2, 3]);
  assert.equal(c.severity, "low", "重さは、残った回から決める");
  assert.deepEqual(c.rechecks?.find((r) => r.trial === 1), { key: "c1", trial: 1, result: "not_occurred", facts: ["f0001"], reason: "理由 1" });
});

test("起きていないとした回も、言い直した題がそのまま本当なら数える。題が合っていても回が分かれれば、並べて見比べ、題は変えない", async () => {
  const title = { id: "c1", title: "9 月の表をそのまま写した", trials: holds(true, true, true) };
  const { c, asked, go } = titled({ 1: "「10 月の表」: 9 月のまま", 3: null }, [title]);
  await go();
  assert.deepEqual([c.trials, c.rechecks?.[0].result, c.rechecks?.[0].facts], [[1, 2, 3], "occurred", ["f0001"]]);
  assert.match(asked[0], /回 3（起きていないとした）/);
  for (const third of [true, false]) {
    const same = titled({ 3: null }, [{ ...title, trials: holds(true, true, third) }]);
    await same.go();
    assert.deepEqual([same.c.trials, same.c.title, same.asked.length], [third ? [1, 2, 3] : [1, 2], "9 月の表を 10 月の表に写した", 1]);
  }
});

test("起きたと決め直した回の根拠は、見比べた手を入れず、題の動きをした手だけにする", async () => {
  for (const who of ["a", ""]) {
    const { c, go } = titled({ 3: null }, [{ id: "c1", title: "9 月の表を写した", trials: holds(true, true, true) }], "", { facts: ["f0002", "f0001"], who });
    await go();
    // 動きをした手を挙げていなければ、答えの根拠をそのまま使う
    assert.deepEqual([c.trials, c.rechecks!.map((r) => [r.trial, r.facts, "near" in r])], [[1, 2, 3], [[3, who ? ["f0001"] : ["f0002", "f0001"], false]]]);
  }
});

test("題の答えに回が欠けるか、挙げた回が 1 つも残らなければ聞き直し、駄目なら割合を出さない", async () => {
  const good = { id: "c1", title: "写した", trials: holds(true, true, true) };
  const { c, asked, go } = titled({ 3: "違う" }, [{ ...good, trials: holds(true, true) }, { ...good, trials: holds(false, false, true) }, good]);
  await go();
  assert.deepEqual([asked.length, c.title, c.k], [3, "写した", 3]);
  const bad = titled({ 3: "違う" }, [{ ...good, title: "" }]);
  await bad.go();
  assert.match(bad.usage.error!, /題/);
});

test("まとまりの聞くことが記録に無い動きを前提にしていれば、題と一緒に直す。数が合わなければ聞き直す", async () => {
  const title = { id: "c1", title: "9 月の表を 10 月の表に写した", trials: holds(true, true, true) };
  const { c, asked, trials, go } = titled({}, [title, { ...title, asks: ["表は、いつ写しますか"] }], "「写し直した」: 写し直していない");
  trials[0].findings[0].asks = [{ to: "a", text: "写し直したのは、いつですか" }];
  await go();
  assert.deepEqual([asked.length, c.asks, trials[0].findings[0].asks], [2, [{ to: "a", text: "表は、いつ写しますか" }], [{ to: "a", text: "写し直したのは、いつですか" }]]);
  for (const x of ["聞くこと 1（a へ）: 写し直したのは、いつですか", "記録と違う所: 聞くこと（a へ）: 写し直したのは、いつですか → 「写し直した」: 写し直していない"]) assert.ok(asked[0].includes(x), x);
});

/** 手間・疲れ 1 件を見直しにかける。answers は回ごとの答え、title は題を直す係の答え。 */
async function burden(answers: Record<number, object>, title?: object, more: object = {}) {
  const store = run("a", times(3, (i) => ({ occurred: [`X${i + 1}`] })), []);
  const trials = trialStores(store).map(({ label }, i) => ({ trial: i + 1, dir: label, findings: [] })) as unknown as TrialJudgement[];
  const b = { id: "b1", trial: 2, actor: "a", title: "出なければ画面を開き直す", text: "2 回開き直した。", ask: "何回開き直しますか", kind: "effort", quotes: [], spans: [], count: "operate", ...more } as unknown as Burden;
  const asked: { id: string; prompt: string }[] = [];
  const usage: RunJudgement["llm"] = { calls: 0, cost_usd: 0, wall_ms: 0 };
  const llm: LlmProvider = {
    name: "burden",
    async complete(req) {
      asked.push({ id: req.actorId, prompt: req.prompt });
      const trial = Number(/\[起きた X(\d)\]/.exec(req.prompt)?.[1]);
      const text = JSON.stringify(req.actorId === "judge-title" ? { titles: [{ id: "b1", common: "", parts: ["題"], ...title }] }
        : { results: [{ id: "p1", reached: true, parts: [same], occurred: true, facts: ["f0001"], reason: "見た", told: [], ...answers[trial] }] });
      return { text, costUsd: 0, wallMs: 0, usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 } };
    },
  };
  await recheckClusters(trialStores(store), trials, [], llm, parts, usage, [b]);
  return { b, asked, usage, results: b.rechecks?.map((r) => r.result) };
}

test("手間・疲れも、まとまりと同じ見直しを通す。挙がった回でも起きたかから聞き、画面に出す文はその回だけで照らす", async () => {
  const { b, asked, results } = await burden({ 3: { occurred: false } }, { title: "別の題", text: "2 回開いた。", asks: ["何回開きますか"], trials: holds(true, true, false) });
  assert.deepEqual([results, asked.map((x) => x.id), b.title, b.text, b.ask], [["occurred", "occurred", "not_occurred"], ["recheck", "recheck", "recheck", "judge-title"], "出なければ画面を開き直す", "2 回開き直した。", "何回開き直しますか"]);
  assert.deepEqual(asked.slice(0, 3).map((x) => x.prompt.includes("この記録について画面に出す文:\n  1. 2 回開き直した。\n  2. 聞くこと（a へ）: 何回開き直しますか")), [false, true, false]);
});

test("した手が記録に無い動きは題と違う所にして、題・説明・聞くことを直す。どの回でも起きていなければ、数えない", async () => {
  const none = { parts: [same, { ...same, say: "開き直す", who: "a", facts: ["f9999"] }] };
  const fixed = await burden({ 1: none, 2: { ...none, told: [{ no: 1, seen: "「2 回」: 開き直していない", ok: false }, { no: 2, seen: "開いた", ok: true }, { no: 9, seen: "無い番号", ok: false }] }, 3: none }, { title: "画面を開いて読む", text: "画面を開いた。", asks: ["何回開きますか"], trials: holds(true, true, true) });
  assert.deepEqual([fixed.b.title, fixed.b.text, fixed.b.ask, fixed.results], ["画面を開いて読む", "画面を開いた。", "何回開きますか", ["occurred", "occurred", "occurred"]]);
  const { prompt } = fixed.asked.at(-1)!;
  for (const x of ["「開き直す」: それをした手が、この記録に無い", "回 2（挙がった）", "一緒に出す文（回 2 のこと）", "2 回開き直した。 → 「2 回」: 開き直していない"]) assert.ok(prompt.includes(x), x);
  assert.ok(!prompt.includes("無い番号") && !prompt.includes("何回開き直しますか →"));
  const never = await burden({ 1: { occurred: false }, 2: { occurred: false }, 3: { occurred: false } }, { title: "出なければ画面を開き直す", trials: holds(false, false, false) });
  assert.deepEqual([never.usage.error, never.results], [undefined, ["not_occurred", "not_occurred", "not_occurred"]]);
  // 説明と聞くことが言う動きも、手が無ければ違う所にする（AI が合うと答えていても）。手のある動きは、そのまま
  const planned = await burden({ 2: { told: [{ no: 1, did: [{ act: "決まりを見て写す", facts: ["f9999"] }], seen: "決まりにある", ok: true }, { no: 2, did: [{ act: "開く", facts: ["f0001"] }], seen: "開いた", ok: true }] } }, { title: "別の題", text: "画面を開いた。", asks: ["何回開きますか"], trials: holds(true, true, true) });
  assert.equal(planned.b.text, "画面を開いた。");
  const wrongs = planned.asked.at(-1)!.prompt.split("記録と違う所: ")[1];
  assert.ok(wrongs.startsWith("2 回開き直した。 → 「決まりを見て写す」: それをした手が、この記録に無い") && !wrongs.includes("「開く」"), wrongs);
  // 場面まで進んでいない回は、題を直しても「起きなかった」にせず、全部の回の数から外したままにする
  const early = await burden({ 1: none, 2: { reached: false, occurred: false } }, { title: "画面を開いて読む", text: "画面を開いた。", asks: ["何回開きますか"], trials: holds(true, false, true) });
  assert.deepEqual(early.results, ["occurred", "not_reached", "occurred"]);
});

test("日付と金額が記録のどこにも無ければ、AI が合うと答えていても、題・説明・聞くことの全部の行で違う所にする", async () => {
  const told = [{ no: 1, seen: "合う", ok: true }, { no: 2, seen: "合う", ok: true }];
  const { asked } = await burden({ 2: { told } }, { title: "別の題", text: "画面を開いた。", asks: ["何回開きますか"], trials: holds(true, true, true) }, { title: "4,800 円の表のために開き直す", ask: "9 月分は、何回開き直しますか" });
  const { prompt } = asked.at(-1)!;
  for (const x of ["「4800円」: この記録のどこにも書いていない", "聞くこと（a へ）: 9 月分は、何回開き直しますか → 「9月」: この記録のどこにも書いていない"]) assert.ok(prompt.includes(x), x);
  assert.ok(!prompt.includes("2 回開き直した。 →"));
});

test("規則で拾った課題も、同じ見直しと題の言い直しを通す", async () => {
  const store = run("a", times(3, (i) => ({ occurred: [`X${i + 1}`] })), []);
  const trials = trialStores(store).map(({ label }, i) => ({ trial: i + 1, dir: label, findings: [] })) as unknown as TrialJudgement[];
  const rule: RuleIssue = { id: "r1", key: "scratch", title: "「表」と同じ形の物を、3 回はじめから書いている", actor: "a", trial: 2, asks: [{ to: "a", text: "ひな形を開いていますか" }], seen: [{ trial: 2, text: "「表」と同じ形の物を、3 回はじめから書いている。", steps: [1], facts: ["f0001"] }] };
  const asked: { id: string; prompt: string }[] = [];
  const llm: LlmProvider = {
    name: "rule",
    async complete(req) {
      asked.push({ id: req.actorId, prompt: req.prompt });
      const first = req.prompt.includes("[起きた X1]");
      const text = JSON.stringify(req.actorId === "judge-title" ? { titles: [{ id: "r1", common: "", parts: ["題"], title: "表を、件ごとにはじめから書いている", text: "", asks: ["ひな形を開いていますか"], trials: holds(true, true, false) }] }
        : { results: [{ id: "p1", reached: true, parts: partsOf(first ? "4 回" : ""), occurred: true, facts: ["f0001"], reason: "見た", told: [] }] });
      return { text, costUsd: 0, wallMs: 0, usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 } };
    },
  };
  const usage: RunJudgement["llm"] = { calls: 0, cost_usd: 0, wall_ms: 0 };
  await recheckClusters(trialStores(store), trials, [], llm, parts, usage, [], [rule]);
  assert.deepEqual([usage.error, asked.map((x) => x.id)], [undefined, ["recheck", "recheck", "recheck", "judge-title"]]);
  assert.deepEqual([rule.title, rule.rechecks!.map((r) => r.result)], ["表を、件ごとにはじめから書いている", ["occurred", "occurred", "not_occurred"]]);
  assert.ok(asked[0].prompt.includes("1 つ残らず挙げる"));
});

test("題の条件が 1 つでも示されなければ、AI が題は本当だと答えていても、その回を数えない。条件の答えが欠ければ聞き直す", async () => {
  const ok = (no: number, x = true) => ({ no, ok: x }), row = (trial: number, ...checks: object[]) => ({ trial, reason: "", holds: true, checks });
  const title = { id: "c1", title: "9 月の表をそのまま写した", parts: ["9 月の表を", "そのまま写した"] };
  const { c, asked, go } = titled({ 3: "似た表" }, [{ ...title, trials: [row(1, ok(1), ok(2)), row(2, ok(1), ok(2)), row(3, ok(1))] }, { ...title, trials: [row(1, ok(1), ok(2)), row(2, ok(1), ok(2)), row(3, ok(1), ok(2, false))] }]);
  await go();
  assert.deepEqual([asked.length, c.trials, c.rechecks![0].result], [2, [1, 2], "not_occurred"]);
  // 示す行を挙げない条件も、違う所に入れる
  const bare = await burden({ 1: { parts: [{ ...same, say: "出なければ", facts: [] }] } }, { title: "画面を開き直す", text: "2 回開き直した。", asks: ["何回開き直しますか"], trials: holds(true, true, true) });
  assert.ok(bare.asked.at(-1)!.prompt.includes("「出なければ」: それを示す行が、この記録に無い"));
});

test("起きたのに題との違いを答えなければ、合うとみなさず聞き直す", async () => {
  const store = run("a", [{ occurred: ["x"] }], []);
  let calls = 0;
  const llm: LlmProvider = {
    name: "silent",
    async complete() {
      const compared = calls++ ? { parts: [same] } : {};
      return { text: JSON.stringify({ results: [{ id: "p1", reached: true, occurred: true, facts: ["f0001"], ...compared }] }), costUsd: 0, wallMs: 0, usage: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 } };
    },
  };
  const r = await recheckTrial(trialStores(store)[0], [{ key: "k", title: "課題 x", description: "" }], llm, parts);
  assert.deepEqual([calls, r.results[0].result], [2, "occurred"]);
});

test("壊れた日本語の付近を添えて再度頼み、両方の費用を数える", async () => {
  const seen: string[] = [];
  const model = reader(seen);
  let calls = 0;
  const result = await askJson({ ...model, complete: async req => {
    const reply = await model.complete(req);
    return calls ? reply : { ...reply, text: '{"pairs":["引用"壊れた""]}' };
  } }, { actorId: "compare", prompt: "照合", system: "" }, () => calls++);
  assert.equal(calls, 2);
  assert.match(seen[1], /壊れた/);
  assert.deepEqual(JSON.parse(result.text), { pairs: [] });
});
